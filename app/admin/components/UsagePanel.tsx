"use client";

import { adminApi } from "@/lib/admin";
import { providerOrder } from "@/lib/admin-forms";
import type { BreakerSnapshot } from "@/lib/admin-types";
import { useLoader } from "./session";
import { Badge, Button, LoadingLine, Notice, type Tone } from "./ui";

const STATE_TONES: Record<string, Tone> = { closed: "ok", half_open: "warn", open: "error" };

function successRate(b: BreakerSnapshot): string {
  const total = b.totalSuccesses + b.totalFailures;
  return total === 0 ? "—" : `${((b.totalSuccesses / total) * 100).toFixed(1)}%`;
}

/**
 * Provider usage & quota.
 *
 * Passage 1 §4.3 asks for a usage widget that reads the account's ACTUAL quota rather than a
 * hard-coded assumption. The API exposes no provider quota, rate-limit or token-usage figure today
 * (usage_logs is written but there is no read endpoint until the monitoring/usage phases), so this
 * widget shows the one live per-provider signal that does exist — the circuit breaker's counters —
 * and says plainly that quota is not available. It never displays an estimated or placeholder number
 * as if it were real.
 */
export default function UsagePanel() {
  const breakers = useLoader(() => adminApi.getBreaker(), []);
  const providers = useLoader(() => adminApi.listProviders(), []);

  const names = new Map((providers.data ?? []).map((p) => [p.id, p.displayName]));
  const rows = [...(breakers.data?.breakers ?? [])].sort((a, b) => providerOrder(a.providerId) - providerOrder(b.providerId));

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-[#7C8591]">Live per-provider call counters from the circuit breaker.</p>
        <Button
          onClick={() => {
            breakers.reload();
            providers.reload();
          }}
          busy={breakers.loading}
        >
          Refresh
        </Button>
      </div>

      <Notice tone="info">
        <strong className="text-[#E8EAED]">Provider quota is not available.</strong> The API does not expose any provider
        quota, rate-limit or token-usage figure yet, so none is shown — rather than a hard-coded or estimated number. Check
        each provider&apos;s own console (xAI console, Google AI Studio) for live quota. This panel will read it from the
        API once the usage and monitoring endpoints exist.
      </Notice>

      {breakers.error && <Notice tone="error">Could not load breaker state: {breakers.error}</Notice>}
      {breakers.loading && rows.length === 0 && <LoadingLine label="Loading counters…" />}

      {rows.length > 0 && (
        <div className="overflow-x-auto rounded-lg border border-[#232830]">
          <table className="w-full min-w-[720px] text-left text-xs" aria-label="provider call counters">
            <thead className="bg-[#12151B] font-mono text-[11px] uppercase tracking-wider text-[#7C8591]">
              <tr>
                <th className="px-3 py-2">Provider</th>
                <th className="px-3 py-2">Circuit</th>
                <th className="px-3 py-2">Successes</th>
                <th className="px-3 py-2">Failures</th>
                <th className="px-3 py-2">Success rate</th>
                <th className="px-3 py-2">Short-circuited</th>
                <th className="px-3 py-2">Recent failures</th>
                <th className="px-3 py-2">Last error</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((b) => (
                <tr key={b.providerId} className="border-t border-[#232830] align-top">
                  <td className="px-3 py-2">
                    <div className="text-[#E8EAED]">{names.get(b.providerId) ?? b.providerId}</div>
                    <div className="font-mono text-[11px] text-[#5B6470]">{b.providerId}</div>
                  </td>
                  <td className="px-3 py-2">
                    <Badge tone={STATE_TONES[b.state] ?? "neutral"}>{b.state.replace("_", "-")}</Badge>
                    {b.retryAfterSeconds !== null && b.state !== "closed" && (
                      <div className="mt-1 text-[11px] text-[#7C8591]">retry in ~{Math.ceil(b.retryAfterSeconds)} s</div>
                    )}
                  </td>
                  <td className="px-3 py-2 font-mono text-[#C7CCD3]">{b.totalSuccesses}</td>
                  <td className="px-3 py-2 font-mono text-[#C7CCD3]">{b.totalFailures}</td>
                  <td className="px-3 py-2 font-mono text-[#C7CCD3]">{successRate(b)}</td>
                  <td className="px-3 py-2 font-mono text-[#C7CCD3]">{b.totalShortCircuits}</td>
                  <td className="px-3 py-2 font-mono text-[#C7CCD3]">
                    {b.recentFailures} / {b.failureThreshold}
                    <div className="text-[11px] text-[#5B6470]">in {b.windowSeconds} s window</div>
                  </td>
                  <td className="max-w-[260px] break-words px-3 py-2 text-[#7C8591]">{b.lastError ?? "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="text-[11px] text-[#5B6470]">
        Counters are held in memory by this API instance and start again from zero when it restarts.
        {breakers.data ? ` Breaker thresholds come from the ${breakers.data.source}.` : ""}
      </p>
    </div>
  );
}
