"use client";

import { Clock, LogIn } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "@/lib/client";
import { Button, Modal } from "./ui";

declare global {
  interface Window {
    /** Set while SessionKeeper is mounted: a 401 then opens its dialog instead of jumping to /login. */
    __sessionKeeper?: boolean;
  }
}

type SessionInfo = { expiresIn: number; ttl: number };

const TICK_MS = 30_000;
/** Activity in this window counts as "still working". */
const ACTIVE_MS = 10 * 60_000;
/** An active user's sign-in is renewed once it is this old, so it never runs out mid-work. */
const RENEW_AFTER_MS = 30 * 60_000;
/** An idle user is warned this long before the sign-in ends. */
const WARN_MS = 5 * 60_000;

const mmss = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

/**
 * Keeps the sign-in (a 10-hour shift) alive while the user works, warns an idle user 5 minutes
 * before it ends, and on expiry shows a dialog instead of throwing away the page.
 */
export function SessionKeeper() {
  const deadline = useRef(0);
  const ttl = useRef(0);
  const lastActive = useRef(0);
  const busy = useRef(false);
  const [state, setState] = useState<"ok" | "warn" | "expired">("ok");
  const [left, setLeft] = useState(0);

  const apply = useCallback((s: SessionInfo) => {
    deadline.current = Date.now() + s.expiresIn * 1000;
    ttl.current = s.ttl * 1000;
  }, []);

  const renew = useCallback(async () => {
    if (busy.current) return;
    busy.current = true;
    try {
      apply((await api<SessionInfo>("/api/auth/session", { method: "POST" })).data);
      setState("ok");
    } catch {
      /* a 401 opens the expired dialog through the event below */
    } finally {
      busy.current = false;
    }
  }, [apply]);

  const check = useCallback(async () => {
    if (busy.current || !deadline.current) return;
    const now = Date.now();
    const remaining = deadline.current - now;
    const active = now - lastActive.current < ACTIVE_MS;
    if (remaining <= 0) return setState("expired");
    if (active && ttl.current - remaining > RENEW_AFTER_MS) return renew();
    if (remaining <= WARN_MS) {
      // Another tab may have renewed it already: ask the server before warning.
      try {
        apply((await api<SessionInfo>("/api/auth/session")).data);
      } catch {
        return;
      }
      const fresh = deadline.current - Date.now();
      setLeft(fresh);
      setState(fresh <= 0 ? "expired" : fresh <= WARN_MS ? "warn" : "ok");
    }
  }, [apply, renew]);

  useEffect(() => {
    window.__sessionKeeper = true;
    lastActive.current = Date.now();
    api<SessionInfo>("/api/auth/session").then(({ data }) => apply(data), () => {});
    const touch = () => {
      lastActive.current = Date.now();
    };
    const onExpired = () => setState("expired");
    const onVisible = () => document.visibilityState === "visible" && check();
    window.addEventListener("pointerdown", touch, { passive: true });
    window.addEventListener("keydown", touch, { passive: true });
    window.addEventListener("session:expired", onExpired);
    document.addEventListener("visibilitychange", onVisible);
    const t = setInterval(check, TICK_MS);
    return () => {
      window.__sessionKeeper = false;
      window.removeEventListener("pointerdown", touch);
      window.removeEventListener("keydown", touch);
      window.removeEventListener("session:expired", onExpired);
      document.removeEventListener("visibilitychange", onVisible);
      clearInterval(t);
    };
  }, [apply, check]);

  // Second-by-second countdown only while the warning is up.
  useEffect(() => {
    if (state !== "warn") return;
    const t = setInterval(() => {
      const remaining = deadline.current - Date.now();
      setLeft(remaining);
      if (remaining <= 0) setState("expired");
    }, 1000);
    return () => clearInterval(t);
  }, [state]);

  const signIn = () => {
    // A full load on purpose: the expired session's client state should go.
    // eslint-disable-next-line @next/next/no-location-assign-relative-destination
    window.location.href = `/login?next=${encodeURIComponent(window.location.pathname + window.location.search)}`;
  };

  if (state === "warn") {
    return (
      <Modal open onClose={renew} size="md" title="Still there?"
        footer={<><Button variant="secondary" onClick={signIn}>Sign in again</Button><Button onClick={renew}>Stay signed in</Button></>}>
        <p className="flex items-center gap-2 text-sm text-slate-700">
          <Clock className="size-4 text-amber-600" aria-hidden />
          You will be signed out in <span className="font-mono font-semibold tabular-nums">{mmss(left)}</span> because of inactivity.
        </p>
      </Modal>
    );
  }
  if (state === "expired") {
    return (
      <Modal open onClose={() => setState("ok")} size="md" title="Session ended"
        footer={<><Button variant="secondary" onClick={() => setState("ok")}>Stay on this page</Button><Button onClick={signIn}><LogIn className="size-4" /> Sign in again</Button></>}>
        <p className="text-sm text-slate-700">
          Your sign-in has ended, so nothing more can be saved from this page. Sign in again to continue; you will come back to this page.
        </p>
      </Modal>
    );
  }
  return null;
}
