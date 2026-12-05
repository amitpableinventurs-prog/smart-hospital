"use client";

import { Keyboard } from "lucide-react";
import { useEffect, useState } from "react";
import { Kbd, Modal, useGlobalHotkeys } from "./ui";

const GENERAL: [string, string][] = [
  ["F1", "Show this list"],
  ["F2", "New record / new bill on the current screen"],
  ["F3", "Jump to the search box"],
  ["Ctrl+S", "Save the form"],
  ["F10", "Save the form"],
  ["Ctrl+P", "Print"],
  ["Esc", "Close the dialog or menu"],
];

/** Collects the key hints shown on the screen, e.g. "New patient [F2]". */
function screenShortcuts(): [string, string][] {
  const seen = new Set<string>();
  const out: [string, string][] = [];
  for (const kbd of document.querySelectorAll<HTMLElement>("kbd")) {
    if (!kbd.getClientRects().length) continue;
    const key = kbd.textContent?.trim() ?? "";
    const owner = kbd.closest<HTMLElement>("button,a");
    const label = (owner?.textContent ?? "").replace(key, "").replace(/\s+/g, " ").trim();
    if (!key || !label || seen.has(key + label)) continue;
    seen.add(key + label);
    out.push([key, label]);
  }
  return out;
}

/** F1 anywhere in the app: the keyboard shortcuts, general and for the current screen. */
export function ShortcutHelp() {
  useGlobalHotkeys();
  const [open, setOpen] = useState(false);
  const [screen, setScreen] = useState<[string, string][]>([]);

  useEffect(() => {
    const show = () => {
      setScreen(screenShortcuts());
      setOpen(true);
    };
    window.addEventListener("hotkeys:help", show);
    return () => window.removeEventListener("hotkeys:help", show);
  }, []);

  const rows = (list: [string, string][]) => (
    <ul className="divide-y divide-slate-100 rounded-xl ring-1 ring-slate-200">
      {list.map(([key, label]) => (
        <li key={key + label} className="flex items-center justify-between gap-4 px-4 py-2 text-sm text-slate-700">
          <span>{label}</span>
          <Kbd className="text-xs">{key}</Kbd>
        </li>
      ))}
    </ul>
  );

  return (
    <Modal open={open} onClose={() => setOpen(false)} size="md" title="Keyboard shortcuts" description="Function keys also work while typing in a field.">
      <div className="space-y-5">
        {screen.length > 0 && (
          <section>
            <h3 className="mb-2 flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-slate-500"><Keyboard className="size-3.5" /> On this screen</h3>
            {rows(screen)}
          </section>
        )}
        <section>
          <h3 className="mb-2 text-xs font-semibold uppercase tracking-wider text-slate-500">Everywhere</h3>
          {rows(GENERAL)}
        </section>
      </div>
    </Modal>
  );
}
