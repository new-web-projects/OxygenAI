// Small presentational primitives shared by the Admin Panel. They carry the same palette as the
// main page (app/page.tsx) so the panel looks like part of the app, and they hold no logic.

import type { ButtonHTMLAttributes, ReactNode } from "react";

export const inputClass =
  "w-full rounded-md border border-[#232830] bg-[#0A0C10] px-3 py-1.5 font-mono text-sm text-[#E8EAED] outline-none placeholder:text-[#5B6470] focus:border-[#4FD1C5] focus:ring-1 focus:ring-[#4FD1C5] disabled:opacity-50";

export type Tone = "neutral" | "ok" | "warn" | "error" | "info";

const BADGE_TONES: Record<Tone, string> = {
  neutral: "border-[#232830] text-[#7C8591]",
  ok: "border-[#34D399]/40 bg-[#34D399]/10 text-[#34D399]",
  warn: "border-[#FBBF24]/40 bg-[#FBBF24]/10 text-[#FBBF24]",
  error: "border-[#F87171]/40 bg-[#F87171]/10 text-[#F87171]",
  info: "border-[#4FD1C5]/40 bg-[#4FD1C5]/10 text-[#4FD1C5]",
};

export function Badge({ tone = "neutral", title, children }: { tone?: Tone; title?: string; children: ReactNode }) {
  return (
    <span
      title={title}
      className={`inline-flex items-center rounded border px-1.5 py-0.5 font-mono text-[11px] ${BADGE_TONES[tone]}`}
    >
      {children}
    </span>
  );
}

const NOTICE_TONES: Record<Tone, string> = {
  neutral: "border-[#232830] bg-[#12151B] text-[#C7CCD3]",
  ok: "border-[#34D399]/40 bg-[#34D399]/10 text-[#34D399]",
  warn: "border-[#FBBF24]/40 bg-[#FBBF24]/10 text-[#E8C26A]",
  error: "border-[#F87171]/40 bg-[#F87171]/10 text-[#F87171]",
  info: "border-[#4FD1C5]/30 bg-[#4FD1C5]/5 text-[#C7CCD3]",
};

export function Notice({ tone = "info", children }: { tone?: Tone; children: ReactNode }) {
  return (
    <div role={tone === "error" ? "alert" : "status"} className={`rounded-md border px-3 py-2 text-xs ${NOTICE_TONES[tone]}`}>
      {children}
    </div>
  );
}

export function ErrorList({ errors, title }: { errors: readonly string[]; title?: string }) {
  if (errors.length === 0) return null;
  return (
    <div role="alert" className={`rounded-md border px-3 py-2 text-xs ${NOTICE_TONES.error}`}>
      {title && <p className="mb-1 font-medium">{title}</p>}
      <ul className="list-disc space-y-0.5 pl-4">
        {errors.map((e, i) => (
          <li key={`${i}-${e}`}>{e}</li>
        ))}
      </ul>
    </div>
  );
}

type Variant = "primary" | "secondary" | "danger";

const BUTTON_VARIANTS: Record<Variant, string> = {
  primary: "bg-[#4FD1C5] text-[#0A0C10] hover:opacity-90",
  secondary: "border border-[#232830] text-[#C7CCD3] hover:border-[#4FD1C5] hover:text-[#E8EAED]",
  danger: "border border-[#F87171]/50 text-[#F87171] hover:bg-[#F87171]/10",
};

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: Variant;
  busy?: boolean;
}

export function Button({ variant = "secondary", busy = false, disabled, className = "", children, ...rest }: ButtonProps) {
  return (
    <button
      type="button"
      {...rest}
      disabled={disabled || busy}
      aria-busy={busy || undefined}
      className={`rounded-md px-3 py-1.5 text-xs font-medium transition disabled:cursor-not-allowed disabled:opacity-50 ${BUTTON_VARIANTS[variant]} ${className}`}
    >
      {children}
    </button>
  );
}

export function Field({
  label,
  htmlFor,
  hint,
  error,
  children,
}: {
  label: string;
  htmlFor: string;
  hint?: ReactNode;
  error?: string | null;
  children: ReactNode;
}) {
  return (
    <div>
      <label htmlFor={htmlFor} className="mb-1 block font-mono text-[11px] uppercase tracking-wider text-[#7C8591]">
        {label}
      </label>
      {children}
      {hint && <p className="mt-1 text-[11px] text-[#5B6470]">{hint}</p>}
      {error && <p className="mt-1 text-[11px] text-[#F87171]">{error}</p>}
    </div>
  );
}

export function Checkbox({
  id,
  checked,
  onChange,
  label,
  hint,
  disabled,
}: {
  id: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: string;
  hint?: ReactNode;
  disabled?: boolean;
}) {
  return (
    <div>
      <label htmlFor={id} className="flex cursor-pointer items-center gap-2 text-sm text-[#C7CCD3]">
        <input
          id={id}
          type="checkbox"
          checked={checked}
          disabled={disabled}
          onChange={(e) => onChange(e.target.checked)}
          className="h-4 w-4 accent-[#4FD1C5]"
        />
        {label}
      </label>
      {hint && <p className="mt-0.5 pl-6 text-[11px] text-[#5B6470]">{hint}</p>}
    </div>
  );
}

export function LoadingLine({ label = "Loading…" }: { label?: string }) {
  return (
    <p role="status" className="font-mono text-xs text-[#7C8591]">
      {label}
    </p>
  );
}

/** Label/value rows for read-only facts (resource estimates, effective values, …). */
export function Facts({ rows }: { rows: ReadonlyArray<readonly [string, ReactNode]> }) {
  return (
    <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 text-xs">
      {rows.map(([k, v]) => (
        <div key={k} className="contents">
          <dt className="font-mono text-[#7C8591]">{k}</dt>
          <dd className="break-words text-[#C7CCD3]">{v}</dd>
        </div>
      ))}
    </dl>
  );
}
