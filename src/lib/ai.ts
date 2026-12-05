import "server-only";
import { AIMessage, HumanMessage, SystemMessage, type BaseMessage } from "@langchain/core/messages";
import type { Runnable } from "@langchain/core/runnables";
import type { StructuredToolInterface } from "@langchain/core/tools";
import { ChatGoogleGenerativeAI } from "@langchain/google-genai";
import { ApiError } from "./api";

/**
 * LLM access through LangChain, backed by Google Gemini. Server-side only — the
 * API key never reaches the browser. Configure in .env.local:
 *   GEMINI_API_KEY, GEMINI_MODEL (default gemini-3.5-flash),
 *   GEMINI_FALLBACK_MODEL (tried when the main model fails, e.g. rate-limited).
 */

const TIMEOUT_MS = 60_000;

export interface GenerateOptions {
  prompt: string;
  /** System instruction: role, tone, rules. */
  system?: string;
  /** Ask the model to answer with JSON only; use generateJson to parse it. */
  json?: boolean;
  temperature?: number;
  maxOutputTokens?: number;
}

export interface GenerateResult {
  text: string;
  model: string;
}

export function aiConfigured() {
  return Boolean(process.env.GEMINI_API_KEY);
}

function modelNames(): string[] {
  return [process.env.GEMINI_MODEL || "gemini-3.5-flash", process.env.GEMINI_FALLBACK_MODEL].filter(
    (m, i, all): m is string => Boolean(m) && all.indexOf(m) === i
  );
}

/** One LangChain chat model per configured Gemini model, main model first. */
function chatModels(opts: { temperature?: number; maxOutputTokens?: number; json?: boolean } = {}): ChatGoogleGenerativeAI[] {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new ApiError(503, "AI is not configured. Ask your administrator to add the AI API key.");
  return modelNames().map(
    (model) =>
      new ChatGoogleGenerativeAI({
        model,
        apiKey,
        // One quick retry per model; the fallback model covers longer outages.
        maxRetries: 1,
        ...(opts.temperature !== undefined ? { temperature: opts.temperature } : {}),
        ...(opts.maxOutputTokens ? { maxOutputTokens: opts.maxOutputTokens } : {}),
        ...(opts.json ? { json: true } : {}),
      })
  );
}

/**
 * Chains the models with LangChain fallbacks: the next model runs when one fails.
 * Each answer is tagged with the model that produced it (response_metadata.model_name).
 */
function withFallbacks(runnables: Runnable<BaseMessage[], AIMessage>[]): Runnable<BaseMessage[], AIMessage> {
  const names = modelNames();
  const tagged = runnables.map((r, i) =>
    r.pipe((message: AIMessage) => {
      message.response_metadata = { ...message.response_metadata, model_name: names[i] };
      return message;
    })
  );
  const [main, ...rest] = tagged;
  return rest.length ? main.withFallbacks(rest) : main;
}

/** Turns LangChain / Gemini errors into user-facing API errors. */
export function toApiError(err: unknown): ApiError {
  if (err instanceof ApiError) return err;
  const e = err as { status?: number; message?: string; name?: string };
  const message = e?.message ?? String(err);
  console.error("[ai] model call failed:", e?.status ?? "", message);
  if (e?.name === "TimeoutError" || e?.name === "AbortError" || /timed? ?out/i.test(message)) return new ApiError(504, "The AI took too long to answer. Please try again.");
  if (e?.status === 400 && /API key/i.test(message)) return new ApiError(503, "AI is not configured correctly (invalid API key)");
  if (e?.status === 401 || e?.status === 403) return new ApiError(503, "AI API key was rejected");
  if (e?.status === 429 || (e?.status ?? 0) >= 500 || /fetch failed|ECONN|ENOTFOUND/i.test(message)) {
    return new ApiError(503, "AI service is busy or out of quota. Please try again later.");
  }
  if (/SAFETY|blocked/i.test(message)) return new ApiError(422, "The AI declined this request");
  return new ApiError(502, "AI request failed");
}

/** Plain text of a model message, without thinking or tool-call parts. */
export function messageText(message: BaseMessage): string {
  const { content } = message;
  if (typeof content === "string") return content.trim();
  return content
    .map((block) => (block.type === "text" && typeof (block as { text?: unknown }).text === "string" ? (block as { text: string }).text : ""))
    .join("")
    .trim();
}

function modelOf(message: AIMessage, fallback: string): string {
  const meta = message.response_metadata as { model_name?: string; modelName?: string } | undefined;
  return meta?.model_name ?? meta?.modelName ?? fallback;
}

/** Generates text, falling back to GEMINI_FALLBACK_MODEL when the main model fails. */
export async function generateText(opts: GenerateOptions): Promise<GenerateResult> {
  const chain = withFallbacks(chatModels(opts));
  const messages: BaseMessage[] = [...(opts.system ? [new SystemMessage(opts.system)] : []), new HumanMessage(opts.prompt)];
  let reply: AIMessage;
  try {
    reply = await chain.invoke(messages, { timeout: TIMEOUT_MS });
  } catch (err) {
    throw toApiError(err);
  }
  const text = messageText(reply);
  if (!text) throw new ApiError(502, "AI returned an empty response");
  return { text, model: modelOf(reply, modelNames()[0]) };
}

/** Generates and parses a JSON answer. Describe the expected shape in the prompt. */
export async function generateJson<T>(opts: Omit<GenerateOptions, "json">): Promise<T> {
  const { text } = await generateText({ ...opts, json: true });
  try {
    return JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g, "")) as T;
  } catch {
    throw new ApiError(502, "AI returned malformed data");
  }
}

/**
 * A chat model with tools bound (LangChain `bindTools`), with fallbacks.
 * Invoke it with the full message history; it answers with an AIMessage
 * whose `tool_calls` the caller executes.
 */
export function toolCallingModel(tools: StructuredToolInterface[], opts: { temperature?: number } = {}) {
  const models = chatModels(opts).map((m) => m.bindTools(tools) as Runnable<BaseMessage[], AIMessage>);
  const chain = withFallbacks(models);
  return {
    async invoke(messages: BaseMessage[]): Promise<{ message: AIMessage; model: string }> {
      try {
        const message = await chain.invoke(messages, { timeout: TIMEOUT_MS });
        return { message, model: modelOf(message, modelNames()[0]) };
      } catch (err) {
        throw toApiError(err);
      }
    },
  };
}
