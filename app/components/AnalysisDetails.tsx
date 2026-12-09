import type { TradeAnalysis } from "@/lib/types";
import {
  formatPercent,
  formatPrice,
  modelBadgeLabel,
  regimeLabel,
  sourceLabel,
  structureLabel,
} from "@/lib/analysis-view";

/**
 * Everything the API returns about HOW an analysis was reached that the page used to ignore
 * (P5, defect 20): the engine's regime, market structure and risk output (Passage 4 §4), the
 * evidence AGAINST the setup, the labelled knowledge sources behind it (Passage 1 §7), and the
 * warnings the verification stage raised. All of it is optional on the type — an older API simply
 * omits it — so each block renders only when its data is present.
 */

/** Which model answered and over which transport, e.g. “Grok 4.6” or “Gemma 4 4B · local”. */
export function ModelBadge({
  analysis,
  providerId,
  displayNames,
}: {
  analysis: TradeAnalysis;
  providerId?: string;
  displayNames?: Record<string, string> | null;
}) {
  const label = modelBadgeLabel(
    { providerId: providerId ?? analysis.provider, model: analysis.model, transport: analysis.transport, source: analysis.source },
    displayNames
  );
  return (
    <span
      title={`${analysis.model} · ${sourceLabel(analysis.transport ?? analysis.source)}`}
      className="inline-block rounded border border-[#4FD1C5]/30 bg-[#4FD1C5]/5 px-1.5 py-0.5 font-mono text-[10px] text-[#4FD1C5]"
    >
      {label}
    </span>
  );
}

// Units, per apps/api/app/schemas.py: `regime.atrPercentile` is a FRACTION (0.35 = the 35th percentile)
// and is scaled here; `risk.maxRiskPerTradePct` and `risk.position.riskPctOfEquity` already are percents.
export function AnalysisDetails({ analysis, compact = false }: { analysis: TradeAnalysis; compact?: boolean }) {
  const warnings = analysis.validationWarnings ?? [];
  const against = analysis.contradictingEvidence ?? [];
  const sources = analysis.knowledgeSources ?? [];
  const { regime, structure, risk } = analysis;
  const answeredInstead = analysis.requestedProvider && analysis.requestedProvider !== analysis.provider;
  const text = compact ? "text-[11px]" : "text-xs";

  if (!answeredInstead && warnings.length === 0 && against.length === 0 && sources.length === 0 && !regime && !structure && !risk)
    return null;

  return (
    <div className={`mt-3 space-y-3 ${text}`}>
      {(answeredInstead || warnings.length > 0) && (
        <div role="status" className="rounded-md border border-[#FBBF24]/40 bg-[#FBBF24]/10 px-3 py-2 text-[#E8C26A]">
          {answeredInstead && (
            <p className="font-medium">
              You asked for {analysis.requestedProvider}; {analysis.provider} answered instead.
            </p>
          )}
          {warnings.length > 0 && (
            <ul className="list-disc space-y-0.5 pl-4">
              {warnings.map((w, i) => (
                <li key={i}>{w}</li>
              ))}
            </ul>
          )}
        </div>
      )}

      {against.length > 0 && (
        <div>
          <p className="mb-1 font-mono text-[10px] uppercase tracking-wider text-[#F87171]">Evidence against</p>
          <ul className="space-y-0.5 font-mono text-[#7C8591]">
            {against.map((ev, i) => (
              <li key={i}>· {ev}</li>
            ))}
          </ul>
        </div>
      )}

      {(regime || structure || risk) && (
        <details open={!compact} className="rounded-md border border-[#232830] bg-[#0A0C10]">
          <summary className="cursor-pointer px-3 py-1.5 font-mono text-[10px] uppercase tracking-wider text-[#7C8591]">
            Engine details
          </summary>
          <dl className="grid gap-x-4 gap-y-1.5 px-3 pb-3 font-mono sm:grid-cols-[max-content_1fr]">
            {regime && (
              <>
                <dt className="text-[#5B6470]">regime</dt>
                <dd className="text-[#E8EAED]">
                  {regimeLabel(regime.regime)}
                  <span className="text-[#5B6470]">
                    {regime.adx != null ? ` · ADX ${formatPrice(regime.adx, 1)}` : ""}
                    {regime.atrPercentile != null ? ` · ATR percentile ${formatPercent(regime.atrPercentile * 100, 0)}` : ""}
                  </span>
                  {regime.rationale && <span className="block font-sans text-[#7C8591]">{regime.rationale}</span>}
                </dd>
              </>
            )}
            {structure && (
              <>
                <dt className="text-[#5B6470]">structure</dt>
                <dd className="text-[#E8EAED]">
                  {structureLabel(structure.structureBias)}
                  <span className="text-[#5B6470]">
                    {structure.nearestSupport != null ? ` · support ${formatPrice(structure.nearestSupport)}` : ""}
                    {structure.nearestResistance != null ? ` · resistance ${formatPrice(structure.nearestResistance)}` : ""}
                  </span>
                  {structure.breakout && (
                    <span className="block font-sans text-[#7C8591]">
                      Breakout {structure.breakout.direction} through {formatPrice(structure.breakout.level)} —{" "}
                      {structure.breakout.confirmed ? "volume-confirmed" : "not volume-confirmed"}. {structure.breakout.reason}
                    </span>
                  )}
                </dd>
              </>
            )}
            {risk && (
              <>
                <dt className="text-[#5B6470]">risk</dt>
                <dd className="text-[#E8EAED]">
                  R:R {formatPrice(risk.riskReward)}
                  <span className="text-[#5B6470]"> (minimum {formatPrice(risk.minRiskReward)})</span>
                  <span className={risk.passesMinRiskReward ? "text-[#34D399]" : "text-[#F87171]"}>
                    {" "}
                    · {risk.passesMinRiskReward ? "meets minimum" : "below minimum"}
                  </span>
                  <span className={risk.passesMaxRisk ? "text-[#34D399]" : "text-[#F87171]"}>
                    {" "}
                    · {risk.passesMaxRisk ? "within max risk" : "exceeds max risk"} ({formatPercent(risk.maxRiskPerTradePct)}
                    /trade)
                  </span>
                  {risk.position && (
                    <span className="block font-sans text-[#7C8591]">
                      Size {risk.position.quantity} units · risking {formatPrice(risk.position.riskAmount)} (
                      {formatPercent(risk.position.riskPctOfEquity, 2)} of equity, {risk.position.method})
                      {risk.position.rejectedReason ? ` — ${risk.position.rejectedReason}` : ""}
                    </span>
                  )}
                  {risk.rejectedReason && <span className="block font-sans text-[#E8C26A]">{risk.rejectedReason}</span>}
                </dd>
              </>
            )}
          </dl>
        </details>
      )}

      {sources.length > 0 && (
        <div>
          <p className="mb-1 font-mono text-[10px] uppercase tracking-wider text-[#7C8591]">Knowledge sources</p>
          <ul className="flex flex-wrap gap-1.5">
            {sources.map((s, i) => (
              <li key={i} className="rounded border border-[#232830] px-1.5 py-0.5 font-mono text-[10px] text-[#7C8591]">
                {s}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
