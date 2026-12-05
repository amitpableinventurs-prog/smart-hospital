"use client";

import { CircleCheck, CircleAlert, Maximize, ScanFace, UserX, WifiOff } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { descriptorDistance, loadFaceApi, readFace, startCamera, stopCamera, type FaceSample } from "@/lib/face-client";

/**
 * Face attendance kiosk at /kiosk/<token>: a tablet or PC with a camera at the gate.
 * It looks for a face, and when one is close and steady sends its 128 numbers to the
 * server, which finds the employee and records the punch. No photo is sent or kept.
 */

interface KioskInfo {
  name: string;
  location: string | null;
  hospital: string;
  enrolled: number;
}
interface PunchResult {
  matched: boolean;
  reason?: "not-enrolled" | "unsure";
  staffName?: string;
  staffCode?: string | null;
  time?: string;
  firstIn?: string;
  punches?: number;
  note?: string | null;
  inserted?: boolean;
}

type Phase =
  | { kind: "loading"; text: string }
  | { kind: "fatal"; text: string }
  | { kind: "scanning"; hint: string }
  | { kind: "checking" }
  | { kind: "result"; result: PunchResult }
  | { kind: "offline"; text: string };

/** Face must fill this share of the picture width: about an arm's length from the camera. */
const MIN_FACE = 0.2;
const MIN_SCORE = 0.7;
/** Two frames in a row this close together: the person is holding still. */
const STEADY = 0.35;
const SCAN_EVERY_MS = 350;
const RESULT_MS = 4000;
const UNKNOWN_MS = 2500;

async function call<T>(url: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, body === undefined ? { cache: "no-store" } : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  } catch {
    throw Object.assign(new Error("No connection to the server"), { offline: true });
  }
  const json = (await res.json().catch(() => null)) as { success?: boolean; data?: T; error?: { message?: string } } | null;
  if (!res.ok || !json?.success) throw Object.assign(new Error(json?.error?.message ?? `Request failed (${res.status})`), { status: res.status });
  return json.data as T;
}

function useClock() {
  const [now, setNow] = useState<Date | null>(null);
  useEffect(() => {
    const tick = () => setNow(new Date());
    tick();
    const t = setInterval(tick, 1000);
    return () => clearInterval(t);
  }, []);
  return now;
}

export function FaceKiosk({ token }: { token: string }) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const [info, setInfo] = useState<KioskInfo | null>(null);
  const [phase, setPhase] = useState<Phase>({ kind: "loading", text: "Checking the kiosk link…" });
  const [box, setBox] = useState<(FaceSample["box"] & { vw: number; vh: number }) | null>(null);
  const now = useClock();
  const api = `/api/public/kiosk/${encodeURIComponent(token)}`;

  // Start: kiosk details, camera, face models.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const data = await call<KioskInfo>(api);
        if (cancelled) return;
        setInfo(data);
        setPhase({ kind: "loading", text: "Starting the camera…" });
        streamRef.current = await startCamera(videoRef.current!);
        if (cancelled) return stopCamera(streamRef.current);
        setPhase({ kind: "loading", text: "Loading face recognition…" });
        await loadFaceApi();
        if (!cancelled) setPhase({ kind: "scanning", hint: "Look at the camera" });
      } catch (err) {
        if (!cancelled) setPhase({ kind: "fatal", text: (err as Error).message });
      }
    })();
    // Keep the screen on.
    let lock: { release(): Promise<void> } | null = null;
    const wake = () => (navigator as Navigator & { wakeLock?: { request(t: "screen"): Promise<{ release(): Promise<void> }> } }).wakeLock?.request("screen").then((l) => (lock = l)).catch(() => undefined);
    wake();
    const onVisible = () => document.visibilityState === "visible" && wake();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      cancelled = true;
      stopCamera(streamRef.current);
      document.removeEventListener("visibilitychange", onVisible);
      lock?.release().catch(() => undefined);
    };
  }, [api]);

  // Kiosk details refresh every few minutes (and show if the kiosk was switched off).
  useEffect(() => {
    const t = setInterval(() => call<KioskInfo>(api).then(setInfo, (e: Error & { status?: number }) => { if (e.status === 403 || e.status === 404) setPhase({ kind: "fatal", text: e.message }); }), 5 * 60_000);
    return () => clearInterval(t);
  }, [api]);

  const scanning = phase.kind === "scanning";
  const last = useRef<number[] | null>(null);

  const punch = useCallback(async (descriptor: number[]) => {
    setPhase({ kind: "checking" });
    try {
      const result = await call<PunchResult>(api, { descriptor });
      setPhase({ kind: "result", result });
      setTimeout(() => setPhase({ kind: "scanning", hint: "Look at the camera" }), result.matched ? RESULT_MS : UNKNOWN_MS);
    } catch (err) {
      const e = err as Error & { offline?: boolean; status?: number };
      if (e.status === 403 || e.status === 404) return setPhase({ kind: "fatal", text: e.message });
      setPhase({ kind: "offline", text: e.offline ? "No connection to the server. Retrying…" : e.message });
      setTimeout(() => setPhase({ kind: "scanning", hint: "Look at the camera" }), 3000);
    } finally {
      last.current = null;
    }
  }, [api]);

  // Scan loop: runs while scanning, one frame at a time.
  useEffect(() => {
    if (!scanning) return;
    let stop = false;
    let timer: ReturnType<typeof setTimeout>;
    const step = async () => {
      if (stop) return;
      try {
        const v = videoRef.current!;
        const t0 = performance.now();
        const face = await readFace(v);
        console.log("TMPDEBUG", ((await import("@vladmandic/face-api")).tf.getBackend()), Math.round(performance.now() - t0) + "ms", face ? `score ${face.score.toFixed(2)} size ${face.size.toFixed(2)}` : "no face");
        if (stop) return;
        setBox(face ? { ...face.box, vw: v.videoWidth, vh: v.videoHeight } : null);
        if (!face || face.score < MIN_SCORE) {
          last.current = null;
          setPhase((p) => (p.kind === "scanning" && p.hint !== "Look at the camera" ? { kind: "scanning", hint: "Look at the camera" } : p));
        } else if (face.size < MIN_FACE) {
          last.current = null;
          setPhase((p) => (p.kind === "scanning" && p.hint !== "Come a little closer" ? { kind: "scanning", hint: "Come a little closer" } : p));
        } else if (last.current && descriptorDistance(last.current, face.descriptor) < STEADY) {
          stop = true;
          setBox(null);
          await punch(face.descriptor);
          return;
        } else {
          last.current = face.descriptor;
          setPhase((p) => (p.kind === "scanning" && p.hint !== "Hold still…" ? { kind: "scanning", hint: "Hold still…" } : p));
        }
      } catch (err) {
        console.log("TMPDEBUG error", (err as Error).message);
        // A frame that cannot be read is skipped.
      }
      if (!stop) timer = setTimeout(step, SCAN_EVERY_MS);
    };
    timer = setTimeout(step, SCAN_EVERY_MS);
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, [scanning, punch]);

  const overlay = box ? {
    // The picture is mirrored, so the box is too.
    left: `${(1 - (box.x + box.width) / box.vw) * 100}%`,
    top: `${(box.y / box.vh) * 100}%`,
    width: `${(box.width / box.vw) * 100}%`,
    height: `${(box.height / box.vh) * 100}%`,
  } : null;

  return (
    <div className="flex min-h-dvh flex-col bg-slate-950 text-white">
      <header className="flex items-center justify-between gap-4 px-6 py-4">
        <div className="min-w-0">
          <p className="truncate text-lg font-semibold">{info?.hospital ?? "Attendance"}</p>
          <p className="truncate text-sm text-slate-400">{info ? [info.name, info.location].filter(Boolean).join(" · ") : "Face attendance"}</p>
        </div>
        <div className="flex items-center gap-4">
          {now && (
            <div className="text-right tabular-nums">
              <p className="text-3xl font-semibold">{now.toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" })}</p>
              <p className="text-sm text-slate-400">{now.toLocaleDateString("en-IN", { weekday: "long", day: "numeric", month: "long" })}</p>
            </div>
          )}
          <button type="button" onClick={() => document.documentElement.requestFullscreen?.().catch(() => undefined)} className="rounded-lg p-2 text-slate-400 hover:bg-white/10 hover:text-white" aria-label="Full screen" title="Full screen">
            <Maximize className="size-5" />
          </button>
        </div>
      </header>

      <main className="flex flex-1 flex-col items-center justify-center gap-6 px-6 pb-8">
        <div className="relative aspect-[4/3] w-full max-w-2xl overflow-hidden rounded-3xl bg-black ring-1 ring-white/10">
          <video ref={videoRef} className="size-full -scale-x-100 object-cover" muted playsInline aria-label="Camera" />
          {overlay && <div className="pointer-events-none absolute rounded-2xl border-4 border-emerald-400/80 transition-all duration-200" style={overlay} />}
          {phase.kind === "result" && <ResultCard result={phase.result} />}
          {phase.kind === "checking" && (
            <div className="absolute inset-x-0 bottom-0 bg-slate-950/70 px-6 py-4 text-center text-xl font-medium backdrop-blur">Checking…</div>
          )}
        </div>

        <div className="min-h-16 text-center" aria-live="polite">
          {phase.kind === "loading" && <p className="text-xl text-slate-300">{phase.text}</p>}
          {phase.kind === "scanning" && (
            <p className="inline-flex items-center gap-3 text-2xl font-medium"><ScanFace className="size-7 text-emerald-400" /> {phase.hint}</p>
          )}
          {phase.kind === "offline" && <p className="inline-flex items-center gap-3 text-xl text-amber-300"><WifiOff className="size-6" /> {phase.text}</p>}
          {phase.kind === "fatal" && (
            <div className="mx-auto max-w-lg rounded-2xl bg-red-500/15 px-6 py-4 text-red-200 ring-1 ring-red-400/30">
              <p className="inline-flex items-center gap-2 text-lg font-semibold"><CircleAlert className="size-5" /> Kiosk not available</p>
              <p className="mt-1">{phase.text}</p>
            </div>
          )}
          {info && info.enrolled === 0 && phase.kind !== "fatal" && <p className="mt-2 text-sm text-amber-300">No faces are enrolled yet. HR enrols employees under HR → Biometric Attendance.</p>}
        </div>
        <p className="text-xs text-slate-500">Only a face measurement is sent to the hospital server. No photo is taken or stored.</p>
      </main>
    </div>
  );
}

function ResultCard({ result }: { result: PunchResult }) {
  if (!result.matched) {
    return (
      <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-red-950/80 text-center backdrop-blur-sm">
        <UserX className="size-16 text-red-300" />
        <p className="text-3xl font-semibold">Not recognised</p>
        <p className="max-w-sm text-lg text-red-100">{result.reason === "unsure" ? "Please look straight at the camera and try again." : "Try again, or see HR if your face is not enrolled."}</p>
      </div>
    );
  }
  const out = (result.punches ?? 1) > 1;
  return (
    <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-emerald-950/80 px-6 text-center backdrop-blur-sm">
      <CircleCheck className="size-16 text-emerald-300" />
      <p className="text-3xl font-semibold">{result.staffName}</p>
      {result.staffCode && <p className="font-mono text-emerald-200">{result.staffCode}</p>}
      <p className="text-2xl">
        {out ? "Out" : "In"} at <span className="font-semibold tabular-nums">{result.time}</span>
      </p>
      {out && <p className="text-emerald-100">In since {result.firstIn}</p>}
      {!result.inserted && <p className="text-sm text-emerald-200">Already marked a moment ago</p>}
      {result.note && <p className="max-w-md rounded-lg bg-amber-400/20 px-3 py-1.5 text-sm text-amber-100">{result.note}</p>}
    </div>
  );
}
