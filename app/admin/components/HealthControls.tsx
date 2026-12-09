"use client";

import { useState } from "react";
import { adminApi } from "@/lib/admin";
import { formatLatency } from "@/lib/admin-forms";
import type { BreakerSnapshot, HealthResponse, RouteDecision, TransportName } from "@/lib/admin-types";
import { useAction } from "./session";
import { Badge, Button, Notice, inputClass } from "./ui";

const TRANSPORT_LABELS: Record<string, string> = {
  hosted_api: "Hosted API",
  local_model: "Local runtime",
};

export function transportLabel(transport: string): string {
  return TRANSPORT_LABELS[transport] ?? transport.replace(/_/g, " ");
}

type Busy = "test" | "health" | "route" | "reset" | null;

/**
 * The provider's operational buttons.
 *
 * • Test credentials — POST /api/ai/{id}/test: verifies what is stored, without exposing it.
 * • Check health — GET /api/ai/{id}/health: the same probe; Gemma 4 reports its hosted API and its
 *   local runtime SEPARATELY, so one being down can never hide behind the other, and a local answer
 *   is never labelled hosted (Passage 1 §4.4).
 * • Preview routing — POST /api/ai/route: what the router would resolve for this provider right now
 *   (the active model, whether it is available, the circuit state) without making an AI call.
 * • Reset circuit breaker — shown only while the breaker has something to reset.
 *
 * Results are the API's own words; nothing is inferred or softened here. Every probe is also
 * recorded server-side (ai_health_checks).
 */
export default function HealthControls({
  providerId,
  hasTwoTransports,
  breaker,
  onBreakerChanged,
}: {
  providerId: string;
  hasTwoTransports: boolean;
  breaker?: BreakerSnapshot;
  onBreakerChanged?: () => void;
}) {
  const act = useAction();
  const [transport, setTransport] = useState<"" | TransportName>("");
  const [busy, setBusy] = useState<Busy>(null);
  const [health, setHealth] = useState<{ kind: "test" | "health"; data: HealthResponse } | null>(null);
  const [route, setRoute] = useState<RouteDecision[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);

  const chosen = hasTwoTransports && transport ? transport : null;

  async function probe(kind: "test" | "health") {
    if (busy) return;
    setBusy(kind);
    setError(null);
    setInfo(null);
    const result = await act(() =>
      kind === "test" ? adminApi.testProvider(providerId, chosen) : adminApi.providerHealth(providerId, chosen)
    );
    setBusy(null);
    if (result.ok) setHealth({ kind, data: result.value });
    else setError(result.message);
  }

  async function preview() {
    if (busy) return;
    setBusy("route");
    setError(null);
    setInfo(null);
    const result = await act(() => adminApi.routePreview(providerId));
    setBusy(null);
    if (result.ok) setRoute(result.value.decisions);
    else setError(result.message);
  }

  async function resetBreaker() {
    if (busy) return;
    setBusy("reset");
    setError(null);
    const result = await act(() => adminApi.resetBreaker(providerId));
    setBusy(null);
    if (result.ok) {
      setInfo("Circuit breaker reset — calls to this provider are allowed again.");
      onBreakerChanged?.();
    } else setError(result.message);
  }

  const breakerHasState = !!breaker && (breaker.state !== "closed" || breaker.recentFailures > 0);

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        {hasTwoTransports && (
          <select
            aria-label={`${providerId} transport to probe`}
            value={transport}
            onChange={(e) => setTransport(e.target.value as "" | TransportName)}
            className={`${inputClass} w-auto`}
          >
            <option value="">Both transports</option>
            <option value="hosted_api">Hosted API only</option>
            <option value="local_model">Local runtime only</option>
          </select>
        )}
        <Button onClick={() => void probe("test")} busy={busy === "test"} disabled={busy !== null}>
          {busy === "test" ? "Testing…" : "Test credentials"}
        </Button>
        <Button onClick={() => void probe("health")} busy={busy === "health"} disabled={busy !== null}>
          {busy === "health" ? "Checking…" : "Check health"}
        </Button>
        <Button onClick={() => void preview()} busy={busy === "route"} disabled={busy !== null}>
          {busy === "route" ? "Resolving…" : "Preview routing"}
        </Button>
        {breakerHasState && (
          <Button variant="danger" onClick={() => void resetBreaker()} busy={busy === "reset"} disabled={busy !== null}>
            Reset circuit breaker
          </Button>
        )}
      </div>

      {error && <Notice tone="error">{error}</Notice>}
      {info && <Notice tone="ok">{info}</Notice>}
      {health && <HealthResult kind={health.kind} data={health.data} />}
      {route && <RouteResult decisions={route} />}
    </div>
  );
}

function HealthResult({ kind, data }: { kind: "test" | "health"; data: HealthResponse }) {
  const rows = data.transports.length > 0 ? data.transports : null;
  return (
    <div className="space-y-2 rounded-md border border-[#232830] bg-[#0A0C10] p-3 text-xs" aria-label="health result">
      <div className="flex flex-wrap items-center gap-2">
        <Badge tone={data.ok ? "ok" : "error"}>{data.ok ? "OK" : "FAILED"}</Badge>
        <span className="text-[#7C8591]">{kind === "test" ? "Credential test" : "Health check"}</span>
        <span className="font-mono text-[#7C8591]">
          {formatLatency(data.latencyMs)}
          {data.modelChecked ? ` · ${data.modelChecked}` : ""}
        </span>
      </div>
      {rows ? (
        <ul className="space-y-1.5">
          {rows.map((t) => (
            <li key={t.transport} className="flex flex-wrap items-baseline gap-2">
              <Badge tone={t.ok ? "ok" : t.probed ? "error" : "neutral"}>{transportLabel(t.transport)}</Badge>
              <span className="font-mono text-[#7C8591]">
                {t.probed ? `${t.ok ? "OK" : "failed"} · ${formatLatency(t.latencyMs)}` : "not probed"}
                {t.modelChecked ? ` · ${t.modelChecked}` : ""}
              </span>
              <span className="text-[#C7CCD3]">{t.detail}</span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-[#C7CCD3]">{data.detail}</p>
      )}
    </div>
  );
}

function RouteResult({ decisions }: { decisions: RouteDecision[] }) {
  return (
    <div className="space-y-2 rounded-md border border-[#232830] bg-[#0A0C10] p-3 text-xs" aria-label="routing preview">
      <p className="font-mono text-[11px] uppercase tracking-wider text-[#7C8591]">Routing preview — no AI call was made</p>
      {decisions.map((d) => (
        <div key={`${d.requestedProviderId}-${d.resolvedProviderId}`} className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone={d.available ? "ok" : "error"}>{d.available ? "available" : "unavailable"}</Badge>
            <span className="font-mono text-[#E8EAED]">
              {d.resolvedProviderId} · {d.modelId}
            </span>
            <Badge>{d.sourceTag}</Badge>
            <Badge tone={d.circuitState === "closed" ? "neutral" : "warn"}>circuit {d.circuitState}</Badge>
            {d.fellBack && <Badge tone="warn">fell back from {d.requestedProviderId}</Badge>}
          </div>
          <p className="text-[#C7CCD3]">{d.reason}</p>
          {d.missingConfiguration.length > 0 && (
            <p className="text-[#E8C26A]">Missing: {d.missingConfiguration.join(", ")}</p>
          )}
          {d.modelRedirectNote && <p className="text-[#7C8591]">{d.modelRedirectNote}</p>}
        </div>
      ))}
    </div>
  );
}
