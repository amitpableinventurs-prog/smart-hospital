"use client";

import { Bot, Check, ChevronDown, CircleAlert, LoaderCircle, Plus, SendHorizontal, ShieldCheck, Sparkles, X } from "lucide-react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { ApiClientError, api } from "@/lib/client";
import type { ModuleKey } from "@/lib/modules";
import { cx } from "../ui";
import { Markdown } from "./Markdown";

/* Mirrors lib/assistant/agent.ts; the conversation (LangChain stored messages) is opaque to the browser. */
interface ToolStep {
  method: string;
  path: string;
  status: number;
  ok: boolean;
  error?: string;
}
interface PendingAction {
  toolCallId: string;
  method: string;
  path: string;
  body: Record<string, unknown> | null;
  summary: string;
  results: unknown[];
}
interface AssistantResult {
  messages: unknown[];
  reply: string;
  steps: ToolStep[];
  pending: PendingAction | null;
}

interface ChatItem {
  id: number;
  role: "user" | "assistant" | "decision" | "error";
  text: string;
  steps?: ToolStep[];
}

const SUGGESTIONS: { module?: ModuleKey; text: string }[] = [
  { module: "billing", text: "Summarise today's billing collection by payment mode" },
  { module: "patients", text: "How many patients were registered today?" },
  { module: "laboratory", text: "List lab samples still pending collection" },
  { module: "pharmacy", text: "Which medicines are low in stock?" },
  { module: "inventory", text: "Which items are at or below the reorder level?" },
  { module: "hr", text: "Show today's attendance summary" },
  { module: "ambulance", text: "What is the current ambulance fleet status?" },
  { module: "insurance", text: "Which insurance claims are waiting for action?" },
  { text: "What can you help me with?" },
];

let nextId = 1;

export function AssistantPanel({ modules }: { modules: ModuleKey[] }) {
  const pathname = usePathname();
  const search = useSearchParams().toString();
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [configured, setConfigured] = useState<boolean | null>(null);
  const [items, setItems] = useState<ChatItem[]>([]);
  const [messages, setMessages] = useState<unknown[]>([]);
  const [pending, setPending] = useState<PendingAction | null>(null);
  const [busy, setBusy] = useState<false | "thinking" | "approve" | "decline">(false);
  const [input, setInput] = useState("");
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const abortRef = useRef<AbortController | null>(null);

  const suggestions = SUGGESTIONS.filter((s) => !s.module || modules.includes(s.module)).slice(0, 4);

  useEffect(() => {
    if (!open || configured !== null) return;
    api<{ configured: boolean }>("/api/assistant")
      .then(({ data }) => setConfigured(data.configured))
      .catch(() => setConfigured(false));
  }, [open, configured]);

  useEffect(() => {
    if (open) inputRef.current?.focus();
  }, [open]);

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: "smooth" });
  }, [items, pending, busy]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open]);

  const push = (item: Omit<ChatItem, "id">) => setItems((prev) => [...prev, { ...item, id: nextId++ }]);

  async function send(body: Record<string, unknown>, mode: "thinking" | "approve" | "decline") {
    setBusy(mode);
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    try {
      const { data } = await api<AssistantResult>("/api/assistant", {
        method: "POST",
        body: { messages, page: pathname + (search ? `?${search}` : ""), ...body },
        signal: ctrl.signal,
      });
      setMessages(data.messages);
      setPending(data.pending);
      if (data.reply || data.steps.length) push({ role: "assistant", text: data.reply, steps: data.steps });
      // A change went through: refresh whatever page is open so it shows the new data.
      if (data.steps.some((s) => s.ok && s.method !== "GET")) router.refresh();
    } catch (err) {
      if ((err as Error).name === "AbortError") return;
      push({ role: "error", text: err instanceof ApiClientError ? err.message : "Something went wrong. Please try again." });
    } finally {
      abortRef.current = null;
      setBusy(false);
    }
  }

  function ask(text: string) {
    const message = text.trim();
    if (!message || busy) return;
    setInput("");
    push({ role: "user", text: message });
    // Asking something new while a change awaits approval declines that change.
    if (pending) push({ role: "decision", text: `Not approved: ${pending.summary}` });
    setPending(null);
    void send(pending ? { message, pending, decision: "decline" } : { message }, "thinking");
  }

  function decide(decision: "approve" | "decline") {
    if (!pending || busy) return;
    push({ role: "decision", text: `${decision === "approve" ? "Approved" : "Declined"}: ${pending.summary}` });
    void send({ pending, decision }, decision);
  }

  function reset() {
    abortRef.current?.abort();
    setItems([]);
    setMessages([]);
    setPending(null);
    setBusy(false);
    setInput("");
    inputRef.current?.focus();
  }

  return (
    <div className="print:hidden">
      {!open && (
        <button
          onClick={() => setOpen(true)}
          className="fixed bottom-5 right-5 z-40 flex items-center gap-2 rounded-full bg-linear-to-br from-brand-500 to-brand-700 py-3 pl-3.5 pr-4 text-sm font-medium text-white shadow-pop ring-1 ring-white/20 transition-transform hover:scale-[1.03] active:scale-95"
          aria-label="Open AI assistant"
        >
          <Sparkles className="size-5" aria-hidden />
          <span className="hidden sm:inline">Ask AI</span>
        </button>
      )}

      {open && (
        <section
          role="dialog"
          aria-label="AI assistant"
          className="fixed inset-x-2 bottom-2 z-50 flex h-[min(720px,calc(100dvh-1rem))] animate-pop-in flex-col overflow-hidden rounded-2xl bg-white shadow-pop ring-1 ring-slate-900/10 sm:inset-x-auto sm:bottom-5 sm:right-5 sm:w-[440px]"
        >
          <header className="flex items-center gap-3 border-b border-slate-100 bg-linear-to-r from-brand-600 to-brand-700 px-4 py-3 text-white">
            <span className="grid size-9 place-items-center rounded-xl bg-white/15 ring-1 ring-inset ring-white/20">
              <Bot className="size-5" aria-hidden />
            </span>
            <div className="min-w-0 flex-1">
              <p className="text-sm font-semibold leading-tight">AI Assistant</p>
              <p className="truncate text-[11px] leading-tight text-brand-100">Gemini · uses the system&apos;s APIs with your access</p>
            </div>
            <button onClick={reset} title="New conversation" aria-label="New conversation" className="rounded-lg p-1.5 text-brand-100 hover:bg-white/10 hover:text-white">
              <Plus className="size-4" />
            </button>
            <button onClick={() => setOpen(false)} title="Minimise" aria-label="Minimise assistant" className="rounded-lg p-1.5 text-brand-100 hover:bg-white/10 hover:text-white">
              <ChevronDown className="size-4" />
            </button>
          </header>

          <div ref={scrollRef} className="flex-1 space-y-3 overflow-y-auto bg-slate-50/60 px-3.5 py-4 text-sm leading-relaxed text-slate-700">
            {configured === false && (
              <div className="flex gap-2 rounded-xl bg-amber-50 p-3 text-amber-800 ring-1 ring-amber-600/20">
                <CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
                <p>The AI assistant is not set up. Ask your administrator to add a Gemini API key (GEMINI_API_KEY) to the server configuration.</p>
              </div>
            )}

            {items.length === 0 && configured !== false && (
              <div className="space-y-3 pt-2">
                <div className="rounded-xl bg-white p-3.5 ring-1 ring-slate-200">
                  <p className="font-medium text-slate-900">How can I help?</p>
                  <p className="mt-1 text-xs text-slate-500">
                    I can look things up and carry out tasks across your modules: patients, billing, lab, pharmacy, stock, HR and more. I only use the system&apos;s own endpoints, with your permissions, and I ask before changing anything.
                  </p>
                </div>
                <div className="grid gap-2">
                  {suggestions.map((s) => (
                    <button key={s.text} onClick={() => ask(s.text)} disabled={!!busy} className="rounded-xl bg-white px-3 py-2 text-left text-[13px] text-slate-700 ring-1 ring-slate-200 transition-colors hover:bg-brand-50 hover:text-brand-800 hover:ring-brand-200">
                      {s.text}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {items.map((m) => (
              <Message key={m.id} item={m} onNavigate={() => window.innerWidth < 640 && setOpen(false)} />
            ))}

            {pending && (
              <div className="rounded-xl bg-white p-3 ring-1 ring-amber-300">
                <p className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-amber-700">
                  <ShieldCheck className="size-3.5" aria-hidden /> Approval needed
                </p>
                <p className="mt-1.5 font-medium text-slate-900">{pending.summary}</p>
                <details className="mt-2 text-xs text-slate-500">
                  <summary className="cursor-pointer select-none hover:text-slate-700">Request details</summary>
                  <p className="mt-1.5 font-mono text-[11px] text-slate-600">
                    {pending.method} {pending.path}
                  </p>
                  {pending.body && <pre className="mt-1 max-h-48 overflow-auto rounded-lg bg-slate-50 p-2 font-mono text-[11px] text-slate-700 ring-1 ring-slate-200">{JSON.stringify(pending.body, null, 2)}</pre>}
                </details>
                <div className="mt-3 flex gap-2">
                  <button onClick={() => decide("approve")} disabled={!!busy} className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-brand-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-brand-700 disabled:opacity-60">
                    {busy === "approve" ? <LoaderCircle className="size-4 animate-spin" aria-hidden /> : <Check className="size-4" aria-hidden />} Approve
                  </button>
                  <button onClick={() => decide("decline")} disabled={!!busy} className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-white px-3 py-1.5 text-sm font-medium text-slate-700 ring-1 ring-slate-200 hover:bg-slate-50 disabled:opacity-60">
                    {busy === "decline" ? <LoaderCircle className="size-4 animate-spin" aria-hidden /> : <X className="size-4" aria-hidden />} Decline
                  </button>
                </div>
              </div>
            )}

            {busy === "thinking" && (
              <div className="flex items-center gap-2 text-xs text-slate-500">
                <LoaderCircle className="size-4 animate-spin text-brand-500" aria-hidden /> Working on it…
              </div>
            )}
          </div>

          <form
            onSubmit={(e) => {
              e.preventDefault();
              ask(input);
            }}
            className="flex items-end gap-2 border-t border-slate-100 bg-white p-2.5"
          >
            <textarea
              ref={inputRef}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  ask(input);
                }
              }}
              rows={1}
              maxLength={4000}
              disabled={configured === false}
              placeholder={pending ? "Approve or decline above, or ask something else…" : "Ask anything about your hospital…"}
              className="max-h-32 min-h-10 flex-1 resize-none rounded-xl border-0 bg-slate-100 px-3 py-2.5 text-sm text-slate-900 placeholder:text-slate-400 focus:bg-white focus:ring-2 focus:ring-brand-500 focus:outline-none disabled:opacity-60 field-sizing-content"
            />
            <button type="submit" disabled={!input.trim() || !!busy || configured === false} aria-label="Send" className="grid size-10 shrink-0 place-items-center rounded-xl bg-brand-600 text-white transition-colors hover:bg-brand-700 disabled:opacity-40">
              <SendHorizontal className="size-4" />
            </button>
          </form>
        </section>
      )}
    </div>
  );
}

function Message({ item, onNavigate }: { item: ChatItem; onNavigate: () => void }) {
  if (item.role === "user") {
    return (
      <div className="flex justify-end">
        <p className="max-w-[85%] whitespace-pre-wrap rounded-2xl rounded-br-md bg-brand-600 px-3.5 py-2 text-white">{item.text}</p>
      </div>
    );
  }
  if (item.role === "decision") {
    return <p className="text-center text-xs text-slate-500">{item.text}</p>;
  }
  if (item.role === "error") {
    return (
      <div className="flex gap-2 rounded-xl bg-red-50 p-3 text-red-700 ring-1 ring-red-600/15">
        <CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
        <p>{item.text}</p>
      </div>
    );
  }
  return (
    <div className="space-y-1.5">
      {!!item.steps?.length && <Steps steps={item.steps} />}
      {item.text && (
        <div className="max-w-full rounded-2xl rounded-bl-md bg-white px-3.5 py-2.5 ring-1 ring-slate-200">
          <Markdown text={item.text} onNavigate={onNavigate} />
        </div>
      )}
    </div>
  );
}

function Steps({ steps }: { steps: ToolStep[] }) {
  const failed = steps.filter((s) => !s.ok).length;
  return (
    <details className="text-[11px] text-slate-500">
      <summary className="cursor-pointer select-none hover:text-slate-700">
        Used {steps.length} API call{steps.length === 1 ? "" : "s"}
        {failed ? ` · ${failed} failed` : ""}
      </summary>
      <ul className="mt-1 space-y-0.5 font-mono">
        {steps.map((s, i) => (
          <li key={i} className={cx("truncate", !s.ok && "text-red-600")} title={s.error ?? `${s.method} ${s.path}`}>
            {s.ok ? "✓" : "✗"} {s.method} {s.path}
            {s.error ? ` — ${s.error}` : ""}
          </li>
        ))}
      </ul>
    </details>
  );
}
