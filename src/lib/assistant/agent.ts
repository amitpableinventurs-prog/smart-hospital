import "server-only";
import { AIMessage, HumanMessage, SystemMessage, ToolMessage, mapChatMessagesToStoredMessages, mapStoredMessagesToChatMessages, type BaseMessage, type StoredMessage } from "@langchain/core/messages";
import { tool, type StructuredToolInterface } from "@langchain/core/tools";
import type { ToolCall } from "@langchain/core/messages/tool";
import * as z from "zod";
import { ApiError } from "@/lib/api";
import { messageText, toolCallingModel } from "@/lib/ai";
import type { SessionUser } from "@/lib/session";
import { catalogText, checkCall, describeResource, type HttpMethod } from "./catalog";

/**
 * The AI assistant: a LangChain tool-calling agent on Google Gemini, whose only
 * way to read or change hospital data is the app's own HTTP API, called with the
 * signed-in user's session. Reads run straight away; every change
 * (POST/PUT/PATCH/DELETE) pauses until the user approves it in the chat
 * (human-in-the-loop).
 *
 * The server keeps no state: the browser holds the conversation as LangChain
 * stored messages, plus any pending change, and sends them back each time.
 */

const MAX_MODEL_TURNS = 10;
const MAX_RESULT_CHARS = 14_000;
const MAX_HISTORY_CHARS = 300_000;
const CALL_TIMEOUT_MS = 45_000;
const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const satisfies readonly HttpMethod[];

export interface ToolStep {
  method: string;
  path: string;
  status: number;
  ok: boolean;
  error?: string;
}

export interface PendingAction {
  /** Id of the model's tool call that proposed this change. */
  toolCallId: string;
  method: HttpMethod;
  path: string;
  body: Record<string, unknown> | null;
  summary: string;
  /** Tool results already worked out for the model's other calls in that message, in order (null for this one). */
  results: (StoredMessage | null)[];
}

export interface AssistantResult {
  /** LangChain stored messages (system prompt excluded). */
  messages: StoredMessage[];
  reply: string;
  steps: ToolStep[];
  pending: PendingAction | null;
  model?: string;
}

export interface AssistantContext {
  user: SessionUser;
  /** Origin of this server, used to call its own API. */
  origin: string;
  cookie: string;
  forwardedFor?: string;
  /** The page the user has open, e.g. /m/billing?tab=bills. */
  page?: string;
}

function systemPrompt(ctx: AssistantContext) {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const today = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  return `You are the AI assistant built into a hospital management system (HMS / ERP). You help hospital staff find information, summarise and analyse it, and carry out tasks across every module they are assigned to.
Call yourself only "the AI assistant". Never name the AI model, its maker or the provider (no "Gemini", "Google", "LLM" names); if asked what you run on, say you are this system's built-in AI assistant.

Signed-in user: ${ctx.user.name} (${ctx.user.role === "super_admin" ? "Super Admin" : "Admin"}).
Today: ${today} (${now.toLocaleString("en-IN", { weekday: "long", hour: "2-digit", minute: "2-digit" })}, hospital local time).${ctx.page ? `\nThe user currently has this page open: ${ctx.page}` : ""}

# How you work
- You have NO direct database access. All data comes from the call_api tool, which calls the system's own endpoints with the user's permissions. Never invent records, numbers, names or ids: if you did not get it from an API response, you do not know it.
- Plan the calls you need, make them, then answer. Prefer a few well-filtered calls (search, status, date filters, limit) over many broad ones. Lists are paginated (default 10, limit up to 100); check "pagination" in responses and say when results are partial.
- To act on a named record (patient, doctor, item…), first find its id with a search or lookup call. If several match, ask the user which one.
- For changes, call call_api directly with a clear "summary": the user sees an Approve/Decline card, so do NOT ask "shall I proceed?" in text first. Propose ONE change at a time and wait for its result. Ask a question first only when required information is genuinely missing or ambiguous.
- Before creating or updating a generic record, call describe_resource to get its fields. Send ref fields as the referenced record's id, dates as YYYY-MM-DD, datetimes as ISO strings, multiselect as a comma-separated string, multiref as an array of ids.
- If a call fails, read the error (422 responses list the invalid fields), fix what you can, and otherwise explain it plainly. A 403 means the user is not allowed to do that: say so; do not try to work around it.
- If the user declines a change, acknowledge it and do not retry it unless asked.

# Endpoints
Every response is JSON: { success: true, data, pagination? } or { success: false, error: { message, fields? } }.

Generic resource API (for every "module.resource" listed below):
- GET /api/m/{module}/{resource}?search=&page=&limit=&sort=<field>&order=asc|desc&<selectField>=<option>&<refField>=<id>&createdFrom=YYYY-MM-DD
- GET /api/m/{module}/{resource}/{id}
- POST /api/m/{module}/{resource} (create) · PATCH /api/m/{module}/{resource}/{id} (send only changed fields) · DELETE /api/m/{module}/{resource}/{id}
- GET /api/lookup/{module}/{resource}?q= — quick id/label search for resources other records reference.
Records come back with "id", "code" (when the resource has one), ref fields as { id, label, code }, createdAt and updatedAt.

Modules, resources and specialised endpoints available to this user:
${catalogText(ctx.user)}

# Answers
- Be concise and practical. Use Markdown: short paragraphs, bullet lists, and tables for lists of records. Amounts are in Indian Rupees (₹). Dates as DD-MMM-YYYY.
- When helpful, link to the page where the user can see or do it, using the page paths above as Markdown links, e.g. [Billing](/m/billing?tab=bills).
- You support clinical and administrative staff but you are not a doctor: present clinical data as recorded and leave diagnosis and treatment decisions to clinicians.
- Patient data is confidential: show only what the question needs.
- Reply in the language the user writes in.`;
}

/* ------------------------------ API calls ------------------------------ */

function compact(value: unknown, depth = 0): unknown {
  if (typeof value === "string") {
    if (value.startsWith("data:") && value.length > 200) return "[image]";
    return value.length > 2_000 ? `${value.slice(0, 2_000)}… [truncated]` : value;
  }
  if (Array.isArray(value)) return value.map((v) => compact(v, depth + 1));
  if (value && typeof value === "object") {
    if (depth > 8) return "[…]";
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, compact(v, depth + 1)]));
  }
  return value;
}

/** Keeps API results small enough for the model, trimming long lists first. */
function fitResult(result: Record<string, unknown>): Record<string, unknown> {
  let out = compact(result) as Record<string, unknown>;
  if (JSON.stringify(out).length <= MAX_RESULT_CHARS) return out;
  if (Array.isArray(out.data)) {
    const all = out.data as unknown[];
    let n = all.length;
    while (n > 1 && JSON.stringify({ ...out, data: all.slice(0, n) }).length > MAX_RESULT_CHARS) n = Math.floor(n * 0.7);
    out = { ...out, data: all.slice(0, n), note: `Only the first ${n} of ${all.length} returned items are shown; use filters or a smaller page for the rest.` };
    if (JSON.stringify(out).length <= MAX_RESULT_CHARS) return out;
  }
  const text = JSON.stringify(out);
  return { truncated: true, note: "Response was too large and is cut off; use narrower filters.", partial: text.slice(0, MAX_RESULT_CHARS) };
}

interface CallArgs {
  method: HttpMethod;
  path: string;
  url: URL;
  body: Record<string, unknown> | null;
  summary: string;
}

/** Validates a call_api request. Returns the parsed call, or an error message for the model. */
function parseCall(ctx: AssistantContext, args: Record<string, unknown>): CallArgs | string {
  const method = String(args.method ?? "GET").toUpperCase() as HttpMethod;
  if (!(METHODS as readonly string[]).includes(method)) return `Unsupported method ${method}.`;
  const raw = String(args.path ?? "").trim();
  let url: URL;
  try {
    url = new URL(raw, ctx.origin);
  } catch {
    return "Invalid path.";
  }
  if (url.origin !== ctx.origin) return "Only this system's own /api/ endpoints can be called.";
  const denied = checkCall(ctx.user, method, url.pathname);
  if (denied) return denied;

  let body: Record<string, unknown> | null = null;
  if (method !== "GET") {
    // Models occasionally send the body as an object instead of a JSON string.
    const rawBody = args.body_json ?? args.body;
    const text = typeof rawBody === "string" ? rawBody.trim() : rawBody && typeof rawBody === "object" ? JSON.stringify(rawBody) : "";
    if (text) {
      try {
        const parsed = JSON.parse(text);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return "body_json must be a JSON object.";
        body = parsed as Record<string, unknown>;
      } catch {
        return "body_json is not valid JSON.";
      }
    }
  }
  const summary = typeof args.summary === "string" && args.summary.trim() ? args.summary.trim().slice(0, 500) : `${method} ${url.pathname}`;
  return { method, path: url.pathname + url.search, url, body, summary };
}

async function callApi(ctx: AssistantContext, call: { method: HttpMethod; url: URL; body: Record<string, unknown> | null }) {
  const headers: Record<string, string> = { accept: "application/json", cookie: ctx.cookie, "x-requested-by": "ai-assistant" };
  if (ctx.forwardedFor) headers["x-forwarded-for"] = ctx.forwardedFor;
  const hasBody = call.method !== "GET";
  if (hasBody) headers["content-type"] = "application/json";

  let res: Response;
  try {
    res = await fetch(call.url, {
      method: call.method,
      headers,
      body: hasBody ? JSON.stringify(call.body ?? {}) : undefined,
      redirect: "manual",
      cache: "no-store",
      signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
    });
  } catch (err) {
    console.error("[assistant] API call failed:", call.method, call.url.pathname, err);
    return { status: 0, json: { success: false, error: { message: "The endpoint could not be reached." } } as Record<string, unknown> };
  }
  const type = res.headers.get("content-type") ?? "";
  if (!type.includes("application/json")) {
    return { status: res.status, json: { success: res.ok, note: `Non-JSON response (${type || "unknown type"}), not shown.` } as Record<string, unknown> };
  }
  const json = (await res.json().catch(() => ({ success: false, error: { message: "Unreadable response" } }))) as Record<string, unknown>;
  return { status: res.status, json };
}

async function runCall(ctx: AssistantContext, call: CallArgs, steps: ToolStep[]): Promise<Record<string, unknown>> {
  const { status, json } = await callApi(ctx, call);
  const ok = status >= 200 && status < 300 && json.success !== false;
  const error = (json.error as { message?: string } | undefined)?.message;
  steps.push({ method: call.method, path: call.path, status, ok, ...(ok ? {} : { error }) });
  return fitResult({ status, ...json });
}

/* ------------------------------ LangChain tools ------------------------------ */

const callApiSchema = z.object({
  method: z.enum(METHODS).describe("HTTP method"),
  path: z.string().describe("Endpoint path starting with /api/, including any query string, e.g. /api/billing/bills?status=Draft&page=1"),
  body_json: z.string().optional().describe("Request body as a JSON object string, for POST/PUT/PATCH. Omit for GET."),
  summary: z.string().optional().describe("For changes: one plain-language sentence telling the user exactly what will happen, e.g. 'Register patient Ravi Kumar (M, 42, 9876543210)'."),
});

const describeSchema = z.object({
  resource: z.string().describe("module.resource key from the catalog, e.g. patients.patients"),
});

/**
 * The agent's tools, bound to this request's user. call_api runs reads only:
 * changes never reach its function — the agent loop stops them for approval first.
 */
function makeTools(ctx: AssistantContext, steps: ToolStep[]) {
  const callApiTool = tool(
    async (args) => {
      const parsed = parseCall(ctx, args);
      if (typeof parsed === "string") {
        steps.push({ method: args.method, path: args.path, status: 0, ok: false, error: parsed });
        return JSON.stringify({ error: parsed });
      }
      if (parsed.method !== "GET") return JSON.stringify({ error: "Changes must be approved by the user first." });
      return JSON.stringify(await runCall(ctx, parsed, steps));
    },
    {
      name: "call_api",
      description:
        "Call one of the hospital system's HTTP endpoints as the signed-in user. This is the only way to read or change data. " +
        "GET requests run immediately. POST/PUT/PATCH/DELETE are shown to the user, who must approve them before they run.",
      schema: callApiSchema,
    }
  );

  const describeTool = tool(async ({ resource }) => JSON.stringify(describeResource(ctx.user, resource)), {
    name: "describe_resource",
    description: "Field definitions (names, types, required, options, references) of a generic resource such as 'patients.patients' or 'hr.staff'. Use before creating, updating or filtering its records.",
    schema: describeSchema,
  });

  return [callApiTool, describeTool] as StructuredToolInterface[];
}

function toolMessage(call: ToolCall, result: Record<string, unknown>) {
  return new ToolMessage({ content: JSON.stringify(result), tool_call_id: call.id ?? "", name: call.name });
}

/** Runs one tool call through its LangChain tool, turning failures into a result the model can read. */
async function invokeTool(tools: StructuredToolInterface[], call: ToolCall): Promise<ToolMessage> {
  const found = tools.find((t) => t.name === call.name);
  if (!found) return toolMessage(call, { error: `Unknown tool ${call.name}` });
  try {
    const out = await found.invoke({ ...call, type: "tool_call" });
    return out instanceof ToolMessage ? out : toolMessage(call, { result: out });
  } catch (err) {
    return toolMessage(call, { error: `Invalid tool arguments: ${err instanceof Error ? err.message : String(err)}` });
  }
}

/* ------------------------------ History ------------------------------ */

const ALLOWED_TYPES = new Set(["human", "ai", "tool"]);

/**
 * Validates the history sent by the browser (LangChain stored messages; system
 * messages are refused, the server adds its own) and drops the oldest exchanges
 * when it grows too large.
 */
export function loadHistory(raw: unknown): BaseMessage[] {
  if (raw === undefined || raw === null) return [];
  const valid =
    Array.isArray(raw) &&
    raw.every((m) => m && typeof m === "object" && ALLOWED_TYPES.has((m as StoredMessage).type) && (m as StoredMessage).data && typeof (m as StoredMessage).data === "object");
  if (!valid) throw new ApiError(400, "Invalid conversation history");
  let stored = raw as StoredMessage[];
  while (JSON.stringify(stored).length > MAX_HISTORY_CHARS) {
    const next = stored.findIndex((m, i) => i > 0 && m.type === "human");
    if (next === -1) throw new ApiError(413, "This conversation is too long. Start a new one.");
    stored = stored.slice(next);
  }
  try {
    return mapStoredMessagesToChatMessages(stored);
  } catch {
    throw new ApiError(400, "Invalid conversation history");
  }
}

/** Tool calls of the last message when it is a model message nobody has answered yet. */
function openToolCalls(messages: BaseMessage[]): ToolCall[] {
  const last = messages[messages.length - 1];
  return last && AIMessage.isInstance(last) ? (last.tool_calls ?? []) : [];
}

/* ------------------------------ Agent loop ------------------------------ */

/**
 * Runs the agent until it answers or proposes a change.
 * - `message`: a new user message.
 * - `pending` + `decision`: the user's answer to a proposed change (a message may follow a decline).
 */
export async function runAssistant(
  ctx: AssistantContext,
  input: { history: BaseMessage[]; message?: string; pending?: PendingAction | null; decision?: "approve" | "decline" }
): Promise<AssistantResult> {
  const history = [...input.history];
  const steps: ToolStep[] = [];
  const tools = makeTools(ctx, steps);
  const llm = toolCallingModel(tools, { temperature: 0.2 });
  const system = new SystemMessage(systemPrompt(ctx));
  let model: string | undefined;

  const open = openToolCalls(history);
  if (input.pending && input.decision) {
    // Resume after the user approved or declined the proposed change.
    const { pending } = input;
    const index = open.findIndex((c) => c.id === pending.toolCallId);
    const wellFormed =
      index >= 0 &&
      Array.isArray(pending.results) &&
      pending.results.length === open.length &&
      pending.results.every((r, i) => (i === index ? r === null : !!r && typeof r === "object" && r.type === "tool"));
    if (!wellFormed) throw new ApiError(409, "This change is no longer pending. Ask again.");

    let result: Record<string, unknown>;
    if (input.decision === "approve") {
      // Re-validate: the proposal comes back from the browser.
      const parsed = parseCall(ctx, { method: pending.method, path: pending.path, body_json: pending.body ? JSON.stringify(pending.body) : "", summary: pending.summary });
      result = typeof parsed === "string" ? { error: parsed } : await runCall(ctx, parsed, steps);
    } else {
      result = { declined: true, message: "The user declined this change. It was not made." };
    }
    const others = mapStoredMessagesToChatMessages(pending.results.filter((r): r is StoredMessage => r !== null));
    let o = 0;
    for (let i = 0; i < open.length; i++) history.push(i === index ? toolMessage(open[i], result) : others[o++]);
  } else if (open.length) {
    // A proposal was left unanswered and the user moved on.
    for (const call of open) history.push(toolMessage(call, { declined: true, message: "The user did not approve this change; it was not made." }));
  }

  const message = input.message?.trim();
  if (message) history.push(new HumanMessage(message));
  const last = history[history.length - 1];
  if (!last || AIMessage.isInstance(last)) throw new ApiError(422, "Validation failed", { message: "Type a message" });

  const done = (reply: string, pending: PendingAction | null): AssistantResult => ({
    messages: mapChatMessagesToStoredMessages(history),
    reply,
    steps,
    pending,
    model,
  });

  for (let turn = 0; turn < MAX_MODEL_TURNS; turn++) {
    const result = await llm.invoke([system, ...history]);
    model = result.model;
    const ai = result.message;
    history.push(ai);

    const calls = ai.tool_calls ?? [];
    const reply = messageText(ai);
    if (!calls.length) return done(reply || "(No answer.)", null);

    const results: (ToolMessage | null)[] = [];
    let pending: PendingAction | null = null;
    for (const call of calls) {
      const args = call.args as Record<string, unknown>;
      const isChange = call.name === "call_api" && String(args.method ?? "GET").toUpperCase() !== "GET";
      if (!isChange) {
        results.push(await invokeTool(tools, call));
        continue;
      }
      const parsed = parseCall(ctx, args);
      if (typeof parsed === "string") {
        steps.push({ method: String(args.method), path: String(args.path ?? ""), status: 0, ok: false, error: parsed });
        results.push(toolMessage(call, { error: parsed }));
      } else if (pending) {
        results.push(toolMessage(call, { error: "Only one change can be proposed at a time. Propose this again after the first one is approved or declined." }));
      } else {
        pending = { toolCallId: call.id ?? "", method: parsed.method, path: parsed.path, body: parsed.body, summary: parsed.summary, results: [] };
        results.push(null);
      }
    }

    if (pending) {
      pending.results = results.map((r) => (r ? mapChatMessagesToStoredMessages([r])[0] : null));
      return done(reply, pending);
    }
    history.push(...(results as ToolMessage[]));
  }

  return done("I could not finish this within the allowed number of steps. Please narrow the request and try again.", null);
}
