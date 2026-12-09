/**
 * Pure presentation helpers for rendering an analysis (P5, defect 20).
 *
 * The API has been returning regime, structure, risk, contradicting evidence, validation warnings,
 * knowledge sources, transport, latency and per-slot `reasonCode`s since P1–P4 — the page rendered
 * none of it. Every label and formatting rule for those fields lives here, free of React, so it is
 * unit-tested (lib/analysis-view.test.mjs) rather than trusted by eye (no browser is available in
 * the sandbox this was built in).
 */

import type {
  ComparisonResponse,
  RegimeName,
  ScoreAxis,
  SlotReasonCode,
  StructureBias,
} from "@/lib/types";

// ---------------------------------------------------------------------------
// Source / transport / model badge  (Passage 4 §3.6: the active-model badge)
// ---------------------------------------------------------------------------

const SOURCE_LABELS: Record<string, string> = {
  mock: "offline mock",
  hosted_api: "hosted API",
  local_model: "local model",
  cache: "cached",
  fallback: "fallback",
};

export function sourceLabel(source: string | null | undefined): string {
  if (!source) return "unknown source";
  return SOURCE_LABELS[source] ?? source.replace(/_/g, " ");
}

export interface ModelBadgeInput {
  providerId?: string | null;
  model: string;
  /** Which transport answered; falls back to `source` when the API did not send it. */
  transport?: string | null;
  source?: string | null;
}

/**
 * The label for the small badge next to every response, e.g. “Grok 4.6” or “Gemma 4 · local”.
 *
 * The model name comes from the admin-managed registry (never hard-coded) — pass a
 * `modelId → displayName` map (see `buildModelDisplayNames`) and the admin's display name wins;
 * without one the raw model id is shown. Providers that have two transports (Gemma 4, Custom AI)
 * always say which one answered, so a local response can never be mistaken for a hosted one
 * (Passage 1 §4.4); a fallback or cached answer says so too.
 */
export function modelBadgeLabel(input: ModelBadgeInput, displayNames?: Record<string, string> | null): string {
  const name = displayNames?.[input.model] || input.model;
  const via = input.transport || input.source || "";
  let suffix = "";
  if (via === "local_model") suffix = "local";
  else if (via === "hosted_api") suffix = input.providerId === "gemma" || input.providerId === "custom" ? "hosted" : "";
  else if (via === "fallback") suffix = "fallback";
  else if (via === "cache") suffix = "cached";
  return suffix ? `${name} · ${suffix}` : name;
}

/** `GET /api/ai/providers` → `modelId → displayName`, so a badge can show the registry's name. */
export function buildModelDisplayNames(
  providers: ReadonlyArray<{ models?: ReadonlyArray<{ modelId: string; displayName: string }> }> | null | undefined
): Record<string, string> {
  const names: Record<string, string> = {};
  for (const provider of providers ?? []) {
    for (const model of provider.models ?? []) {
      if (model.modelId && model.displayName && !(model.modelId in names)) names[model.modelId] = model.displayName;
    }
  }
  return names;
}

// ---------------------------------------------------------------------------
// Why a comparison slot has no analysis (ComparisonSlotUnavailable.reasonCode)
// ---------------------------------------------------------------------------

export interface ReasonInfo {
  label: string;
  hint: string;
}

export const REASON_INFO: Record<SlotReasonCode, ReasonInfo> = {
  not_configured: {
    label: "Not configured",
    hint: "This provider has no credentials or endpoint set. An administrator can configure it in the Admin Panel.",
  },
  circuit_open: {
    label: "Temporarily paused",
    hint: "Recent failures tripped the circuit breaker; calls resume after the cool-down.",
  },
  call_failed: {
    label: "Call failed",
    hint: "The provider was reached but the request failed. Other providers are unaffected.",
  },
  unknown_provider: {
    label: "Unknown provider",
    hint: "This provider id is not known to the API.",
  },
  disabled: {
    label: "Disabled",
    hint: "An administrator has switched this provider off.",
  },
  no_model: {
    label: "No usable model",
    hint: "The registry has no active model for this provider. Add or re-activate one in the Admin Panel.",
  },
  runtime_unreachable: {
    label: "Local runtime unreachable",
    hint: "The local runtime did not answer. Check that it is running and that the host and port are right.",
  },
};

export function reasonInfo(code: string | null | undefined): ReasonInfo | null {
  if (!code) return null;
  return (REASON_INFO as Record<string, ReasonInfo>)[code] ?? { label: code.replace(/_/g, " "), hint: "" };
}

export function formatRetryAfter(seconds: number | null | undefined): string | null {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds) || seconds <= 0) return null;
  const s = Math.ceil(seconds);
  if (s < 90) return `retry in about ${s} s`;
  return `retry in about ${Math.ceil(s / 60)} min`;
}

// ---------------------------------------------------------------------------
// Engine output: regime, structure, risk
// ---------------------------------------------------------------------------

export const REGIME_LABELS: Record<RegimeName, string> = {
  trending_up: "Trending up",
  trending_down: "Trending down",
  ranging: "Ranging",
  high_volatility: "High volatility",
  unknown: "Unclassified",
};

export function regimeLabel(name: string | null | undefined): string {
  if (!name) return "Unclassified";
  return (REGIME_LABELS as Record<string, string>)[name] ?? name.replace(/_/g, " ");
}

export const STRUCTURE_LABELS: Record<StructureBias, string> = {
  higher_highs: "Higher highs",
  lower_lows: "Lower lows",
  sideways: "Sideways",
  unknown: "Unclassified",
};

export function structureLabel(bias: string | null | undefined): string {
  if (!bias) return "Unclassified";
  return (STRUCTURE_LABELS as Record<string, string>)[bias] ?? bias.replace(/_/g, " ");
}

export function formatPrice(value: number | null | undefined, digits = 2): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  return value.toFixed(digits);
}

export function formatPercent(value: number | null | undefined, digits = 1): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  return `${value.toFixed(digits)}%`;
}

// ---------------------------------------------------------------------------
// Scores and latency
// ---------------------------------------------------------------------------

/** A computed axis shows its number; a not-yet-computable one shows the specified placeholder (G10). */
export function formatScoreAxis(value: ScoreAxis | null | undefined): string {
  if (value === "not_enough_data") return "not enough data";
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  return String(Math.round(value));
}

/** Milliseconds for display: one decimal under 10 ms, whole numbers above; a dash when unknown. */
export function formatMs(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  return value < 10 ? `${value.toFixed(1)} ms` : `${Math.round(value)} ms`;
}

/**
 * Passage 4 §3.3 (G11): providers run concurrently, so total latency ≈ the slowest provider, not
 * the sum of them. Shown only when the API reported the figures and there is something to compare.
 */
export function formatLatencySummary(
  response: Pick<ComparisonResponse, "totalLatencyMs" | "maxProviderLatencyMs" | "sumProviderLatencyMs">
): string | null {
  const total = response.totalLatencyMs;
  const max = response.maxProviderLatencyMs;
  const sum = response.sumProviderLatencyMs;
  const ok = (n: number | null | undefined): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0;
  if (!ok(total)) return null;
  const parts = [`Ran concurrently: ${formatMs(total)} total`];
  if (ok(max)) parts.push(`slowest provider ${formatMs(max)}`);
  if (ok(sum) && ok(max) && sum > max) parts.push(`sequentially it would take about ${formatMs(sum)}`);
  return parts.length > 1 ? `${parts[0]} (${parts.slice(1).join("; ")})` : parts[0];
}
