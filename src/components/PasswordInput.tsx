"use client";

import { Check, Eye, EyeOff, WandSparkles } from "lucide-react";
import { useState } from "react";
import { cx, inputClass } from "@/components/ui";

// No look-alike characters (0/O, 1/l/I), so a generated password can be read out or typed from paper.
const UPPER = "ABCDEFGHJKLMNPQRSTUVWXYZ";
const LOWER = "abcdefghijkmnopqrstuvwxyz";
const DIGITS = "23456789";
const SYMBOLS = "@#$%&*!?";

function pick(set: string, n: number) {
  const buf = new Uint32Array(n);
  crypto.getRandomValues(buf);
  return Array.from(buf, (x) => set[x % set.length]);
}

/** A random password with upper and lower case letters, digits and a symbol (meets validatePassword). */
export function generatePassword(length = 14) {
  const chars = [...pick(UPPER, 2), ...pick(LOWER, 2), ...pick(DIGITS, 2), ...pick(SYMBOLS, 1)];
  chars.push(...pick(UPPER + LOWER + DIGITS, Math.max(0, length - chars.length)));
  // Fisher–Yates shuffle with crypto randomness, so the required characters are not always first.
  const r = new Uint32Array(chars.length);
  crypto.getRandomValues(r);
  for (let i = chars.length - 1; i > 0; i--) {
    const j = r[i] % (i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join("");
}

type Props = Omit<React.InputHTMLAttributes<HTMLInputElement>, "type" | "value" | "onChange"> & {
  value: string;
  onChange: (value: string) => void;
  /** Shows a "Generate" button. Called with the new password (e.g. to fill a confirm field too). */
  onGenerate?: (password: string) => void;
};

/** Password field with show / hide, and optionally a strong-password generator that also copies it. */
export function PasswordInput({ value, onChange, onGenerate, className, ...rest }: Props) {
  const [show, setShow] = useState(false);
  const [copied, setCopied] = useState(false);

  function generate() {
    const pw = generatePassword();
    onChange(pw);
    onGenerate?.(pw);
    setShow(true);
    navigator.clipboard?.writeText(pw).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }, () => {});
  }

  const btn = "grid size-7 place-items-center rounded-lg text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-700 disabled:opacity-50";
  return (
    <div className="relative">
      <input
        {...rest}
        type={show ? "text" : "password"}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        spellCheck={false}
        className={cx(inputClass, className, onGenerate ? "pr-[6.5rem]" : "pr-10", show && value && "font-mono")}
      />
      <div className="absolute inset-y-0 right-1.5 flex items-center gap-0.5">
        {onGenerate && (
          <button type="button" onClick={generate} disabled={rest.disabled} title="Generate a strong password (copied to the clipboard)"
            className="inline-flex h-7 items-center gap-1 rounded-lg px-2 text-xs font-medium text-brand-700 transition-colors hover:bg-brand-50 disabled:opacity-50">
            {copied ? <Check className="size-3.5" aria-hidden /> : <WandSparkles className="size-3.5" aria-hidden />}
            {copied ? "Copied" : "Generate"}
          </button>
        )}
        <button type="button" onClick={() => setShow((s) => !s)} className={btn} aria-label={show ? "Hide password" : "Show password"} title={show ? "Hide password" : "Show password"}>
          {show ? <EyeOff className="size-4" aria-hidden /> : <Eye className="size-4" aria-hidden />}
        </button>
      </div>
    </div>
  );
}
