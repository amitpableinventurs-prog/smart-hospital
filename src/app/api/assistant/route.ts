import { ApiError, clientIp, handle, ok, readJson } from "@/lib/api";
import { aiConfigured } from "@/lib/ai";
import { loadHistory, runAssistant, type PendingAction } from "@/lib/assistant/agent";
import { requireUser } from "@/lib/session";

const MAX_MESSAGE = 4_000;

/** GET /api/assistant — whether the AI assistant is available. */
export const GET = handle(async () => {
  await requireUser();
  return ok({ configured: aiConfigured() });
});

/**
 * POST /api/assistant
 *   { messages, message, page? }                     — ask something
 *   { messages, pending, decision: approve|decline }  — answer a proposed change
 *     (a message sent with decision "decline" is asked right after)
 * `messages` is the conversation as LangChain stored messages, as last returned.
 * The assistant (a LangChain agent on Gemini) reads and writes only through this server's own /api endpoints,
 * as the signed-in user. Set ASSISTANT_API_ORIGIN (e.g. http://127.0.0.1:3000)
 * when the server cannot reach itself at the address the browser used.
 */
export const POST = handle(async (req) => {
  const user = await requireUser();
  const body = await readJson(req);

  const message = typeof body.message === "string" ? body.message.trim() : "";
  if (message.length > MAX_MESSAGE) throw new ApiError(422, "Validation failed", { message: `Keep it under ${MAX_MESSAGE} characters` });
  const decision = body.decision === "approve" || body.decision === "decline" ? body.decision : undefined;
  const pending = decision && body.pending && typeof body.pending === "object" ? (body.pending as PendingAction) : null;
  if (!message && !pending) throw new ApiError(422, "Validation failed", { message: "Type a message" });

  const origin = (process.env.ASSISTANT_API_ORIGIN || new URL(req.url).origin).replace(/\/+$/, "");
  const result = await runAssistant(
    {
      user,
      origin,
      cookie: req.headers.get("cookie") ?? "",
      forwardedFor: clientIp(req),
      page: typeof body.page === "string" ? body.page.slice(0, 200) : undefined,
    },
    { history: loadHistory(body.messages), message, pending, decision }
  );
  // The model name is internal: users see "AI assistant", never the provider or model.
  const { model: _model, ...reply } = result;
  void _model;
  return ok(reply);
});
