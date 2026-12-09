"use client";

import { useEffect, useState, type FormEvent } from "react";
import { AnalysisDetails, ModelBadge } from "@/app/components/AnalysisDetails";
import AuthPanel from "@/app/components/AuthPanel";
import { SessionExpiredError, apiFetch, fetchHealth, fetchMe, logout } from "@/lib/api";
import {
  buildModelDisplayNames,
  formatLatencySummary,
  formatMs,
  formatRetryAfter,
  formatScoreAxis,
  reasonInfo,
} from "@/lib/analysis-view";
import type {
  ApiHealth,
  AuthUser,
  ComparisonFeedback,
  ComparisonResponse,
  ComparisonSlot,
  ScoreAxis,
  TradeAnalysis,
} from "@/lib/types";

const COMPARABLE_PROVIDERS = [
  { id: "mock", label: "Mock" },
  { id: "custom", label: "Oxygen AI" },
  { id: "grok", label: "Grok" },
  { id: "gemma", label: "Gemma 4" },
];

// Passage 4 §3.6's "Copy result — copies the rendered TradeAnalysis as
// text/markdown." One shared formatter so single- and compare-mode Copy
// buttons produce the same shape.
function formatAnalysisAsText(symbol: string, providerLabel: string, a: TradeAnalysis): string {
  const lines = [
    `${symbol} — ${providerLabel}`,
    a.status === "NO_VALID_SETUP" ? "No valid setup" : `${a.direction} @ ${a.entry}`,
  ];
  if (a.status === "SETUP_FOUND") {
    lines.push(`Stop: ${a.stopLoss}  Targets: ${a.targets.join(", ")}`);
    lines.push(`Confidence: ${a.confidence ?? "n/a"}  R:R: ${a.riskReward ?? "n/a"}`);
  }
  lines.push("", a.reasoningSummary);
  if (a.supportingEvidence.length > 0) {
    lines.push("", "Evidence:", ...a.supportingEvidence.map((e) => `- ${e}`));
  }
  lines.push(
    "",
    `source: ${a.source} · provider: ${a.provider} · model: ${a.model}`,
    `data: ${a.timeframe} as of ${a.dataTimestamp.slice(0, 10)} (${a.isStale ? "stale" : "live"})`
  );
  return lines.join("\n");
}

function CopyButton({ getText }: { getText: () => string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(getText());
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        } catch {
          // Clipboard access can be denied by the browser — fails
          // silently rather than breaking the rest of the page.
        }
      }}
      className="rounded border border-[#232830] px-2 py-1 font-mono text-[10px] uppercase tracking-wide text-[#7C8591] transition hover:border-[#4FD1C5] hover:text-[#4FD1C5]"
    >
      {copied ? "Copied" : "Copy"}
    </button>
  );
}

export default function Home() {
  const [symbol, setSymbol] = useState("");
  const [mode, setMode] = useState<"single" | "compare">("single");
  const [providerId, setProviderId] = useState("mock");
  const [compareIds, setCompareIds] = useState<string[]>(["mock", "grok"]);
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<TradeAnalysis | null>(null);
  const [comparison, setComparison] = useState<ComparisonResponse | null>(null);
  const [feedback, setFeedback] = useState<ComparisonFeedback | null>(null);
  const [feedbackBusy, setFeedbackBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Login gate (Passage 4 §6.2: analyze requires a JWT). "checking" while
  // we ask the API whether auth is on and whether a stored token is still
  // valid; "login" shows the sign-in panel; "ready" shows the app.
  const [gate, setGate] = useState<"checking" | "login" | "ready">("checking");
  const [health, setHealth] = useState<ApiHealth | null>(null);
  const [user, setUser] = useState<AuthUser | null>(null);
  const [gateNotice, setGateNotice] = useState<string | null>(null);

  // modelId → the admin-managed display name, for the active-model badge on every answer
  // (Passage 4 §3.6). Cosmetic: if this fails, the badge simply shows the raw model id.
  const [modelNames, setModelNames] = useState<Record<string, string>>({});
  useEffect(() => {
    if (gate !== "ready") return;
    let cancelled = false;
    (async () => {
      try {
        const res = await apiFetch("/api/ai/providers");
        if (!res.ok || cancelled) return;
        setModelNames(buildModelDisplayNames(await res.json()));
      } catch {
        // Not worth interrupting the user for a badge label.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [gate]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const h = await fetchHealth();
        if (cancelled) return;
        setHealth(h);
        const me = await fetchMe();
        if (cancelled) return;
        setUser(me);
        // AUTH_REQUIRED=false (local development) lets the app run without
        // signing in; any stored token is still sent and honoured.
        setGate(me || !h.authRequired ? "ready" : "login");
      } catch (err) {
        if (cancelled) return;
        setGateNotice(err instanceof Error ? err.message : "Cannot reach the API");
        setGate("login");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  function endSession(message: string | null) {
    setUser(null);
    setResult(null);
    setComparison(null);
    setFeedback(null);
    setError(null);
    setGateNotice(message);
    setGate("login");
  }

  async function signOut() {
    await logout();
    endSession(null);
  }

  function toggleCompareId(id: string) {
    setCompareIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : prev.length >= 3 ? prev : [...prev, id]
    );
  }

  async function runRequest(e: FormEvent) {
    e.preventDefault();
    if (!symbol.trim()) return;
    if (mode === "compare" && (compareIds.length < 2 || compareIds.length > 3)) {
      setError("Pick 2 or 3 providers to compare");
      return;
    }
    setLoading(true);
    setError(null);
    setResult(null);
    setComparison(null);
    setFeedback(null);
    try {
      const body =
        mode === "single"
          ? { symbol: symbol.trim(), provider: providerId }
          : { symbol: symbol.trim(), providers: compareIds };
      const res = await apiFetch("/api/ai/analyze", {
        method: "POST",
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!res.ok) setError(data.error || "Request failed");
      else if (mode === "single") setResult(data);
      else setComparison(data);
    } catch (err) {
      if (err instanceof SessionExpiredError) endSession(err.message);
      else setError(err instanceof Error ? err.message : "Network error");
    } finally {
      setLoading(false);
    }
  }

  async function submitFeedback(rating?: number, preferredProviderId?: string) {
    if (!comparison?.comparisonId) return;
    setFeedbackBusy(true);
    try {
      const res = await apiFetch(`/api/ai/comparisons/${comparison.comparisonId}`, {
        method: "PATCH",
        body: JSON.stringify({ rating, preferredProviderId }),
      });
      const data = await res.json();
      if (res.ok) setFeedback(data);
      // A failed rating/preference doesn't disturb the comparison
      // already on screen — it's a secondary action, not resubmitted.
    } catch (err) {
      // An expired session is the one failure worth surfacing: the user
      // must sign in again. A network hiccup on a footer action is not.
      if (err instanceof SessionExpiredError) endSession(err.message);
    } finally {
      setFeedbackBusy(false);
    }
  }

  if (gate === "checking") {
    return (
      <main className="min-h-screen bg-[#0A0C10] px-4 py-10 text-[#E8EAED]">
        <p className="mx-auto max-w-xl font-mono text-xs text-[#7C8591]">Connecting to the API…</p>
      </main>
    );
  }

  if (gate === "login") {
    return (
      <main className="min-h-screen bg-[#0A0C10] px-4 py-10 text-[#E8EAED]">
        <AuthPanel
          health={health}
          notice={gateNotice}
          onAuthenticated={(u) => {
            setUser(u);
            setGateNotice(null);
            setGate("ready");
          }}
        />
      </main>
    );
  }

  return (
    <main className="min-h-screen bg-[#0A0C10] px-4 py-10 text-[#E8EAED]">
      <div className={mode === "compare" ? "mx-auto max-w-4xl" : "mx-auto max-w-xl"}>
        {user && (
          <div className="mb-4 flex items-center justify-end gap-3 font-mono text-xs text-[#7C8591]">
            <span>
              {user.email} · {user.role}
            </span>
            {user.role === "admin" && (
              <a
                href="/admin"
                className="rounded border border-[#232830] px-2 py-1 transition hover:border-[#4FD1C5] hover:text-[#E8EAED]"
              >
                Admin
              </a>
            )}
            <button
              type="button"
              onClick={signOut}
              className="rounded border border-[#232830] px-2 py-1 transition hover:border-[#4FD1C5] hover:text-[#E8EAED]"
            >
              Sign out
            </button>
          </div>
        )}
        <header className="mb-8">
          <p className="font-mono text-xs uppercase tracking-widest text-[#4FD1C5]">
            Oxygen AI — minimal slice
          </p>
          <h1 className="mt-1 text-2xl font-semibold">Deterministic engine, AI reasoning</h1>
          <p className="mt-2 text-sm text-[#7C8591]">
            Indicators are computed by the API, not by the model — it only reasons over them. Price
            data below is synthetic; see README.
          </p>
        </header>

        <div className="mb-4 flex gap-1 rounded-md border border-[#232830] bg-[#12151B] p-1 text-sm">
          <ModeTab active={mode === "single"} onClick={() => setMode("single")} label="Single" />
          <ModeTab active={mode === "compare"} onClick={() => setMode("compare")} label="Compare" />
        </div>

        <form onSubmit={runRequest} className="flex flex-wrap items-start gap-2">
          <input
            value={symbol}
            onChange={(e) => setSymbol(e.target.value)}
            placeholder="e.g. RELIANCE"
            className="flex-1 rounded-md border border-[#232830] bg-[#12151B] px-3 py-2 font-mono text-sm outline-none focus:border-[#4FD1C5] focus:ring-1 focus:ring-[#4FD1C5]"
          />

          {mode === "single" ? (
            <select
              value={providerId}
              onChange={(e) => setProviderId(e.target.value)}
              className="rounded-md border border-[#232830] bg-[#12151B] px-2 py-2 text-sm outline-none focus:border-[#4FD1C5]"
            >
              <option value="mock">Mock (offline)</option>
              <option value="custom">Oxygen AI</option>
              <option value="gemma">Gemma 4</option>
              <option value="grok">Grok</option>
            </select>
          ) : (
            <div className="flex flex-wrap gap-2">
              {COMPARABLE_PROVIDERS.map((p) => (
                <label
                  key={p.id}
                  className={`cursor-pointer rounded-md border px-2 py-2 font-mono text-xs ${
                    compareIds.includes(p.id)
                      ? "border-[#4FD1C5] text-[#4FD1C5]"
                      : "border-[#232830] text-[#7C8591]"
                  }`}
                >
                  <input
                    type="checkbox"
                    className="mr-1.5"
                    checked={compareIds.includes(p.id)}
                    onChange={() => toggleCompareId(p.id)}
                  />
                  {p.label}
                </label>
              ))}
            </div>
          )}

          <button
            type="submit"
            disabled={loading}
            className="rounded-md bg-[#4FD1C5] px-4 py-2 text-sm font-medium text-[#0A0C10] transition hover:opacity-90 disabled:opacity-50"
          >
            {loading ? "Analyzing…" : mode === "single" ? "Analyze" : "Compare"}
          </button>
        </form>

        {error && (
          <div className="mt-6 rounded-md border border-[#F87171]/40 bg-[#F87171]/10 px-4 py-3 text-sm text-[#F87171]">
            {error}
          </div>
        )}

        {result && <ResultCard symbol={symbol.trim().toUpperCase()} result={result} modelNames={modelNames} />}
        {comparison && (
          <ComparisonGrid
            data={comparison}
            modelNames={modelNames}
            feedback={feedback}
            feedbackBusy={feedbackBusy}
            onRate={(rating) => submitFeedback(rating, undefined)}
            onPrefer={(providerId) => submitFeedback(undefined, providerId)}
          />
        )}
      </div>
    </main>
  );
}

function ModeTab({ active, onClick, label }: { active: boolean; onClick: () => void; label: string }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`flex-1 rounded px-3 py-1.5 font-mono text-xs uppercase tracking-wide transition ${
        active ? "bg-[#4FD1C5] text-[#0A0C10]" : "text-[#7C8591] hover:text-[#E8EAED]"
      }`}
    >
      {label}
    </button>
  );
}

function ResultCard({
  symbol,
  result,
  modelNames,
}: {
  symbol: string;
  result: TradeAnalysis;
  modelNames: Record<string, string>;
}) {
  const noSetup = result.status === "NO_VALID_SETUP";
  const dirColor =
    result.direction === "LONG" ? "#34D399" : result.direction === "SHORT" ? "#F87171" : "#FBBF24";

  return (
    <div className="mt-6 rounded-lg border border-[#232830] bg-[#12151B] p-5">
      <div className="flex items-center justify-between">
        <span
          className="rounded px-2 py-1 font-mono text-xs font-semibold uppercase"
          style={{ color: dirColor, backgroundColor: `${dirColor}1A` }}
        >
          {noSetup ? "No valid setup" : result.direction}
        </span>
        <div className="flex items-center gap-3">
          {result.confidence !== null && (
            <span className="font-mono text-sm text-[#7C8591]">
              confidence <span className="text-[#E8EAED]">{result.confidence}</span>
            </span>
          )}
          <CopyButton getText={() => formatAnalysisAsText(symbol, result.provider, result)} />
        </div>
      </div>

      {!noSetup && (
        <dl className="mt-4 grid grid-cols-2 gap-3 font-mono text-sm sm:grid-cols-4">
          <Field label="entry" value={result.entry} />
          <Field label="stop" value={result.stopLoss} />
          <Field label="target 1" value={result.targets[0]} />
          <Field label="target 2" value={result.targets[1]} />
        </dl>
      )}

      <p className="mt-4 text-sm leading-relaxed text-[#C7CCD3]">{result.reasoningSummary}</p>

      {result.supportingEvidence.length > 0 && (
        <ul className="mt-3 space-y-1 font-mono text-xs text-[#7C8591]">
          {result.supportingEvidence.map((ev, i) => (
            <li key={i}>· {ev}</li>
          ))}
        </ul>
      )}

      <AnalysisDetails analysis={result} />

      <MarketDataStrip symbol={symbol} analysis={result} />

      <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-[#232830] pt-3 font-mono text-[11px] text-[#5B6470]">
        <span>source: {result.source}</span>
        <span>provider: {result.provider}</span>
        <span>
          model: <ModelBadge analysis={result} displayNames={modelNames} />
        </span>
        <span>rr: {result.riskReward ?? "n/a"}</span>
        <span>persisted: {result.persisted ? "yes" : "no"}</span>
      </div>
    </div>
  );
}

// Passage 4 §3.6's "Market data used" (instrument, timeframe, price,
// data_timestamp) and "Data freshness" (data_timestamp + stale/live
// flag) fields, combined into one strip since they share the same
// underlying data.
function MarketDataStrip({ symbol, analysis }: { symbol: string; analysis: TradeAnalysis }) {
  return (
    <div className="mt-3 flex flex-wrap gap-x-4 gap-y-1 font-mono text-[11px] text-[#5B6470]">
      <span>
        data: {symbol} · {analysis.timeframe} · {analysis.indicatorsUsed.lastClose}
      </span>
      <span className={analysis.isStale ? "text-[#FBBF24]" : "text-[#5B6470]"}>
        as of {analysis.dataTimestamp.slice(0, 10)} ({analysis.isStale ? "stale" : "live"})
      </span>
    </div>
  );
}

function Field({ label, value }: { label: string; value: number | null | undefined }) {
  return (
    <div>
      <dt className="text-[11px] uppercase tracking-wide text-[#5B6470]">{label}</dt>
      <dd className="text-[#E8EAED]">{value ?? "—"}</dd>
    </div>
  );
}

function ComparisonGrid({
  data,
  modelNames,
  feedback,
  feedbackBusy,
  onRate,
  onPrefer,
}: {
  data: ComparisonResponse;
  modelNames: Record<string, string>;
  feedback: ComparisonFeedback | null;
  feedbackBusy: boolean;
  onRate: (rating: number) => void;
  onPrefer: (providerId: string) => void;
}) {
  // The two mutating footer actions (Passage 4 §3.6) need a real,
  // persisted ai_comparisons row to attach to — there's nothing to PATCH
  // if this request ran on ephemeral synthetic data.
  const feedbackAvailable = data.persisted && Boolean(data.comparisonId);

  return (
    <div className="mt-6">
      <p className="mb-1 font-mono text-[11px] text-[#5B6470]">
        symbol: {data.symbol} · persisted: {data.persisted ? "yes" : "no"}
      </p>
      {formatLatencySummary(data) && (
        <p className="mb-3 font-mono text-[11px] text-[#5B6470]">{formatLatencySummary(data)}</p>
      )}
      <div
        className="grid gap-3"
        style={{ gridTemplateColumns: `repeat(${data.results.length}, minmax(0, 1fr))` }}
      >
        {data.results.map((slot) => (
          <ComparisonColumn
            key={slot.providerId}
            symbol={data.symbol}
            slot={slot}
            modelNames={modelNames}
            preferred={feedback?.userChoiceProviderId === slot.providerId}
            canPrefer={feedbackAvailable && !feedbackBusy}
            onPrefer={() => onPrefer(slot.providerId)}
          />
        ))}
      </div>

      {feedbackAvailable && (
        <div className="mt-3 flex items-center gap-2 rounded-lg border border-[#232830] bg-[#12151B] px-4 py-3">
          <span className="font-mono text-[11px] text-[#5B6470]">rate this comparison</span>
          <div className="flex gap-1">
            {[1, 2, 3, 4, 5].map((n) => (
              <button
                key={n}
                type="button"
                disabled={feedbackBusy}
                onClick={() => onRate(n)}
                className={`font-mono text-sm transition disabled:opacity-40 ${
                  feedback?.userRating && n <= feedback.userRating
                    ? "text-[#FBBF24]"
                    : "text-[#5B6470] hover:text-[#FBBF24]"
                }`}
              >
                ★
              </button>
            ))}
          </div>
          {feedback?.userRating && (
            <span className="font-mono text-[11px] text-[#5B6470]">{feedback.userRating}/5 saved</span>
          )}
        </div>
      )}
    </div>
  );
}

function ComparisonColumn({
  symbol,
  slot,
  modelNames,
  preferred,
  canPrefer,
  onPrefer,
}: {
  symbol: string;
  slot: ComparisonSlot;
  modelNames: Record<string, string>;
  preferred: boolean;
  canPrefer: boolean;
  onPrefer: () => void;
}) {
  if (slot.outcome === "unavailable") {
    const why = reasonInfo(slot.reasonCode);
    const retry = formatRetryAfter(slot.retryAfterSeconds);
    return (
      <div className="rounded-lg border border-[#232830] bg-[#12151B] p-4">
        <p className="font-mono text-xs uppercase tracking-widest text-[#5B6470]">{slot.providerId}</p>
        <p className="mt-3 inline-block rounded bg-[#FBBF24]/10 px-2 py-1 font-mono text-[11px] uppercase text-[#FBBF24]">
          {why?.label ?? "unavailable"}
        </p>
        <p className="mt-2 text-[11px] leading-relaxed text-[#5B6470]">{slot.reason}</p>
        {why?.hint && <p className="mt-1 text-[11px] leading-relaxed text-[#7C8591]">{why.hint}</p>}
        {retry && <p className="mt-1 font-mono text-[11px] text-[#FBBF24]">{retry}</p>}
      </div>
    );
  }

  const { analysis, scores } = slot;
  const noSetup = analysis.status === "NO_VALID_SETUP";
  const dirColor =
    analysis.direction === "LONG" ? "#34D399" : analysis.direction === "SHORT" ? "#F87171" : "#FBBF24";

  return (
    <div
      className="rounded-lg border bg-[#12151B] p-4 transition"
      style={{ borderColor: preferred ? "#4FD1C5" : "#232830" }}
    >
      <div className="flex items-start justify-between gap-2">
        <div>
          <p className="font-mono text-xs uppercase tracking-widest text-[#4FD1C5]">{slot.providerId}</p>
          {/* Active-model badge (Passage 4 §3.6) — which model actually
              answered, not just which provider, since an admin-changed
              default shouldn't leave users guessing. */}
          <ModelBadge analysis={analysis} providerId={slot.providerId} displayNames={modelNames} />
        </div>
        <CopyButton getText={() => formatAnalysisAsText(symbol, slot.providerId, analysis)} />
      </div>

      <span
        className="mt-2 inline-block rounded px-2 py-1 font-mono text-[11px] font-semibold uppercase"
        style={{ color: dirColor, backgroundColor: `${dirColor}1A` }}
      >
        {noSetup ? "No setup" : analysis.direction}
      </span>

      {!noSetup && (
        <dl className="mt-3 space-y-1 font-mono text-xs">
          <ScoreRow label="entry" value={analysis.entry} />
          <ScoreRow label="stop" value={analysis.stopLoss} />
          <ScoreRow label="target 1" value={analysis.targets[0]} />
          <ScoreRow label="confidence" value={analysis.confidence} />
          <ScoreRow label="r:r" value={analysis.riskReward} />
        </dl>
      )}

      <p className="mt-3 text-xs leading-relaxed text-[#C7CCD3]">{analysis.reasoningSummary}</p>

      {/* Key evidence (Passage 4 §3.6) — distinct from the prose
          summary above; was already sent by the API, just wasn't
          rendered in this view. */}
      {analysis.supportingEvidence.length > 0 && (
        <ul className="mt-2 space-y-0.5 font-mono text-[11px] text-[#7C8591]">
          {analysis.supportingEvidence.map((ev, i) => (
            <li key={i}>· {ev}</li>
          ))}
        </ul>
      )}

      <AnalysisDetails analysis={analysis} compact />

      <MarketDataStrip symbol={symbol} analysis={analysis} />

      <div className="mt-3 space-y-0.5 border-t border-[#232830] pt-2 font-mono text-[10px] text-[#5B6470]">
        <ScoreRow label="data completeness" value={scores.dataCompleteness} />
        <ScoreRow label="indicator agreement" value={scores.indicatorAgreement} />
        <ScoreRow label="risk/reward quality" value={scores.riskRewardQuality} />
        <ScoreRow label="rule compliance" value={scores.ruleCompliance} />
        <ScoreRow label="explanation consistency" value={scores.explanationConsistency} />
        <AxisRow label="historical validation" value={scores.historicalValidation} />
        <AxisRow label="prediction outcome" value={scores.predictionOutcome} />
        <AxisRow label="confidence calibration" value={scores.confidenceCalibration} />
        {slot.latencyMs != null && (
          <p className="flex justify-between">
            <span>latency</span>
            <span>{formatMs(slot.latencyMs)}</span>
          </p>
        )}
      </div>

      {canPrefer && (
        <button
          type="button"
          onClick={onPrefer}
          disabled={preferred}
          className={`mt-3 w-full rounded border px-2 py-1.5 font-mono text-[11px] uppercase tracking-wide transition disabled:cursor-default ${
            preferred
              ? "border-[#4FD1C5] bg-[#4FD1C5]/10 text-[#4FD1C5]"
              : "border-[#232830] text-[#7C8591] hover:border-[#4FD1C5] hover:text-[#4FD1C5]"
          }`}
        >
          {preferred ? "Preferred" : "Prefer this"}
        </button>
      )}
    </div>
  );
}

// A data-dependent axis shows its number once the API can compute one, and the specified
// "not enough data" placeholder until then (Passage 4 §3.4, G10) — read from the response, not assumed.
function AxisRow({ label, value }: { label: string; value: ScoreAxis | null }) {
  return (
    <p className="flex justify-between">
      <span>{label}</span>
      <span>{formatScoreAxis(value)}</span>
    </p>
  );
}

function ScoreRow({ label, value }: { label: string; value: number | null }) {
  return (
    <div className="flex justify-between">
      <dt className="text-[#5B6470]">{label}</dt>
      <dd className="text-[#E8EAED]">{value ?? "—"}</dd>
    </div>
  );
}
