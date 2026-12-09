"""
POST /api/ai/analyze — Passage 1 §3's architecture diagram: the endpoint
the Web/Mobile UI calls directly over HTTPS, no Next.js intermediary.

Rewired this pass to close the same integration gap `comparison.py` had:
this router previously called `compute_indicators()` for the four base
indicators and `provider.reason()` directly, so the full indicator
library, the regime classifier, market structure, the Risk Engine, and
the circuit breaker built this pass were all present in the codebase but
unreachable from the one endpoint that actually serves requests. Single-
provider mode now runs the same `run_engine()` pipeline and
`execute_provider()` path multi-provider mode uses, so both modes share
one deterministic-engine call and one execution path rather than two
that could silently drift apart.

Model resolution now goes through `providers.model_registry.
configured_model_id`, which is registry-aware (Grok's retired-slug
redirects, §3.2/G02) rather than the router's own hardcoded per-provider
defaults from before this pass.

Auth: JWT is REQUIRED (Passage 4 §6.2 / G08b) via
`security.dependencies.get_analysis_user`; the interim "optional token"
behaviour of the earlier pass is retired now that the frontend ships a
login flow. `AUTH_REQUIRED=false` restores anonymous access explicitly
for local development. The authenticated user is attributed via a
`usage_logs` write (see `db/usage.py`), and a multi-provider comparison is
attached to one of that user's conversations so only they (or an admin)
can rate it.

RAG (Passage 1 §7, this pass): `AnalysisContext.knowledge` was always
empty before this pass — the field existed but nothing ever populated
it. Both modes now retrieve labelled knowledge chunks once per request
(shared, the same way indicators/regime/structure are) via
`rag.pipeline.retrieve`, gated on `AnalyzeRequest.useKnowledge` (already
existed, was previously unused) and a configured database. A retrieval
failure degrades to no knowledge context rather than failing the
request, matching every other optional-enrichment path here.
"""

from __future__ import annotations

import time

from fastapi import APIRouter, Depends

from ..comparison import run_comparison, validate_provider_set
from ..db.client import is_db_configured
from ..db.comparisons import build_scores_record, save_comparison
from ..db.conversations import create_conversation
from ..db.indicators_db import persist_indicator_bundle
from ..db.market_data import get_or_create_instrument, get_recent_bars, replace_demo_bars_if_needed
from ..db.signals import get_or_seed_model, save_signal
from ..db.usage import record_usage
from ..engine.pipeline import run_engine
from ..errors import MarketDataUnavailableError, ProviderUnavailableError, ValidationError
from ..indicators import generate_synthetic_ohlcv
from ..observability import get_logger
from ..providers.base import AnalysisContext
from ..providers.circuit_breaker import CircuitBreakerOpen
from ..providers.model_registry import configured_model_id
from ..providers.registry import (
    execute_provider,
    provider_unavailability_reason,
    resolve_provider,
)
from ..rag.pipeline import retrieve as retrieve_knowledge
from ..schemas import (
    AnalyzeRequest,
    CompareRequest,
    ComparisonResponse,
    ComparisonSlotOk,
    TradeAnalysis,
    now_iso,
)
from ..security.dependencies import AuthenticatedUser, get_analysis_user
from ..utils import compute_freshness
from ..verify import build_trade_analysis

router = APIRouter()

BARS_NEEDED = 60

logger = get_logger("routers.analyze")


async def get_or_refresh_bars(symbol: str):
    """
    Shared by both single- and multi-provider modes. Reads persisted bars from the database when
    configured; (re)generates and stores a still-synthetic set the first time a symbol is requested
    AND whenever the stored set has gone stale or incomplete (defect 19 -- it used to be returned
    forever); falls back to ephemeral synthetic data -- cleanly, not a crash -- if the database
    isn't configured or a call to it fails.
    """
    if not is_db_configured():
        return generate_synthetic_ohlcv(symbol, BARS_NEEDED), None, False
    try:
        instrument_id = await get_or_create_instrument(symbol)
        existing = await get_recent_bars(instrument_id, BARS_NEEDED)
        if len(existing) >= BARS_NEEDED and not compute_freshness(existing[-1].timestamp):
            return existing, instrument_id, True  # the common case: no lock, no write
        bars, _refreshed = await replace_demo_bars_if_needed(
            instrument_id,
            lambda: generate_synthetic_ohlcv(symbol, BARS_NEEDED),
            needed=BARS_NEEDED,
            is_stale=compute_freshness,
        )
        return bars, instrument_id, True
    except Exception as err:  # noqa: BLE001 — deliberate: any DB failure degrades, never crashes the request
        logger.warning(
            "DB path failed, falling back to ephemeral synthetic data", extra={"error": str(err)}
        )
        return generate_synthetic_ohlcv(symbol, BARS_NEEDED), None, False


@router.post("/api/ai/analyze")
async def analyze(body: AnalyzeRequest, user: AuthenticatedUser | None = Depends(get_analysis_user)):
    return await _run_analysis(body, user)


@router.post("/api/ai/compare")
async def compare(
    body: CompareRequest, user: AuthenticatedUser | None = Depends(get_analysis_user)
) -> ComparisonResponse:
    """
    Passage 1 §10: "POST /api/ai/compare — Updated to accept 2 or 3 provider_id values instead of
    an implicit pair; reads/writes the corrected ai_comparisons + ai_comparison_results shape."

    A separately specified, named endpoint, so it exists as one — but it is the same code path as
    `POST /api/ai/analyze` with `mode: "multi"` (same engine run, same providers, same scoring,
    same persistence, same auth and rate-limit bucket), so the two cannot drift apart.
    """
    request = AnalyzeRequest(
        symbol=body.symbol,
        mode="multi",
        providers=body.providers,
        timeframe=body.timeframe,
        accountEquity=body.accountEquity,
        maxRiskPerTradePct=body.maxRiskPerTradePct,
        useKnowledge=body.useKnowledge,
    )
    result = await _run_analysis(request, user)
    assert isinstance(result, ComparisonResponse)
    return result


async def _run_analysis(
    body: AnalyzeRequest, user: AuthenticatedUser | None
) -> TradeAnalysis | ComparisonResponse:
    symbol = body.symbol.upper()
    bars, instrument_id, persisted = await get_or_refresh_bars(symbol)

    try:
        engine_output = run_engine(
            bars,
            account_equity=body.accountEquity,
            max_risk_per_trade_pct=body.maxRiskPerTradePct,
        )
    except ValueError as err:
        # Passage 4 §6.2: 409 — market data problems are a conflict, not
        # a client input-validation error.
        raise MarketDataUnavailableError(str(err)) from err

    last_bars = [{"timestamp": b.timestamp, "close": b.close} for b in bars[-5:]]

    # Data freshness (Passage 4 §3.6): a property of the underlying bars,
    # not of any one provider's reasoning — computed once, shared by
    # every slot in both modes below.
    data_timestamp = bars[-1].timestamp
    is_stale = compute_freshness(data_timestamp)

    if persisted and instrument_id:
        try:
            # First write `technical_indicators` has ever received
            # (Passage 4 §3.5/G05's Technical Indicator tool reads this
            # back rather than recomputing — see db/indicators_db.py).
            await persist_indicator_bundle(
                instrument_id, data_timestamp, body.timeframe, engine_output.indicators
            )
        except Exception as err:  # noqa: BLE001 — best-effort, matches every other DB write here
            logger.warning("Failed to persist indicators", extra={"error": str(err)})

    # RAG retrieval (Passage 1 §7) — fetched once, shared by every
    # provider in both modes below, the same way indicators/regime/
    # structure are computed once and shared. `useKnowledge` (an
    # existing AnalyzeRequest field, previously unused — AnalysisContext.
    # knowledge was always empty before this pass) lets a caller opt out;
    # a missing/unconfigured database degrades to no knowledge context,
    # never an error, matching every other optional-enrichment path here.
    knowledge_chunks: list[dict] = []
    knowledge_sources: list[str] = []
    if body.useKnowledge and is_db_configured():
        try:
            knowledge_chunks = await retrieve_knowledge(
                f"{symbol} trading analysis market outlook", top_k=5
            )
            knowledge_sources = [
                f"{c['documentTitle']} ({c['sourceType']})" for c in knowledge_chunks
            ]
        except Exception as err:  # noqa: BLE001 — enrichment only, never blocks the response
            logger.warning("Knowledge retrieval failed", extra={"error": str(err)})

    # ---- Multi-provider comparison mode ----
    if body.is_multi():
        provider_list = body.providers or []
        validation_error = validate_provider_set(provider_list)
        if validation_error:
            raise ValidationError(validation_error)

        started = time.perf_counter()
        results = await run_comparison(
            provider_list,
            symbol,
            engine_output.indicators,
            last_bars,
            configured_model_id,
            persisted,
            data_timestamp,
            is_stale,
            risk_settings=engine_output.risk_settings,
            regime_info=engine_output.regime,
            structure_info=engine_output.structure,
            knowledge_sources=knowledge_sources,
            knowledge_chunks=knowledge_chunks,
        )
        total_latency_ms = round((time.perf_counter() - started) * 1000, 2)
        provider_latencies = [
            slot.latencyMs
            for slot in results
            if isinstance(slot, ComparisonSlotOk) and slot.latencyMs is not None
        ]

        comparison_id: str | None = None
        if persisted and instrument_id:
            try:
                signal_id_by_provider: dict[str, str | None] = {}
                model_id_by_provider: dict[str, str] = {}
                for slot in results:
                    model_id_by_provider[slot.providerId] = configured_model_id(slot.providerId)
                    if slot.outcome != "ok":
                        signal_id_by_provider[slot.providerId] = None
                        continue
                    seeded = await get_or_seed_model(slot.providerId, slot.analysis.model)
                    signal_id_by_provider[slot.providerId] = (
                        await save_signal(instrument_id, seeded.model_db_id, slot.analysis)
                        if slot.analysis.status == "SETUP_FOUND"
                        else None
                    )
                    # Usage is attributed per participating provider that actually
                    # answered — single mode always did this; multi mode wrote
                    # nothing to usage_logs before P2. Its own try/except: a
                    # failed usage row must not cost the comparison its persistence.
                    if user is not None:
                        try:
                            await record_usage(user.id, seeded.provider_id, seeded.model_db_id)
                        except Exception as err:  # noqa: BLE001
                            logger.warning(
                                "Failed to record usage (comparison continues)",
                                extra={"provider": slot.providerId, "error": str(err)},
                            )
                # An authenticated user's comparison hangs off one of
                # their conversations, which is what lets the feedback
                # endpoint restrict rating/preference to its owner.
                conversation_id = (
                    await create_conversation(user.id, "multi") if user is not None else None
                )
                comparison_id = await save_comparison(
                    provider_list,
                    build_scores_record(results),
                    signal_id_by_provider,
                    model_id_by_provider,
                    conversation_id=conversation_id,
                )
            except Exception as err:  # noqa: BLE001
                # The comparison result itself is still valid and already
                # computed — a failed write shouldn't turn a good
                # response into a 503, same principle as the
                # single-provider path below.
                logger.warning(
                    "Failed to persist comparison (results still returned)",
                    extra={"error": str(err)},
                )

        return ComparisonResponse(
            mode="multi",
            symbol=symbol,
            results=results,
            persisted=persisted,
            generatedAt=now_iso(),
            comparisonId=comparison_id,
            totalLatencyMs=total_latency_ms,
            maxProviderLatencyMs=max(provider_latencies) if provider_latencies else None,
            sumProviderLatencyMs=round(sum(provider_latencies), 2) if provider_latencies else None,
        )

    # ---- Single-provider mode ----
    requested_id = body.single_provider_id()
    substitution_reason = provider_unavailability_reason(requested_id)
    provider = resolve_provider(requested_id)
    context = AnalysisContext(
        symbol=symbol,
        indicators=engine_output.indicators,
        last_bars=last_bars,
        regime=engine_output.regime.model_dump(),
        structure=engine_output.structure.model_dump(),
        knowledge=knowledge_chunks,
    )

    try:
        # Passage 4 §6.2: "503 provider unavailable, fallback attempted
        # first" — allow_fallback=True tries mock before giving up, so a
        # transient failure of a real provider still returns a usable
        # (if less specific) result rather than an outright error.
        result = await execute_provider(provider.id, context, allow_fallback=True)
    except CircuitBreakerOpen as err:
        raise ProviderUnavailableError(str(err)) from err
    except Exception as err:  # noqa: BLE001
        raise ProviderUnavailableError(f"Provider call failed: {err}") from err

    # Tell the caller when someone other than the requested provider answered (P3): before this,
    # an unconfigured/failed Grok came back as a normal-looking mock result and only comparing the
    # `provider` field to what was asked revealed it.
    warnings = list(engine_output.warnings)
    substituted = result.provider_id != requested_id
    if substituted:
        why = result.fallback_reason or substitution_reason or "it was unavailable"
        warnings.append(
            f"Requested provider '{requested_id}' was not used: {why}. "
            f"This analysis was produced by '{result.provider_id}' instead."
        )
    if result.model_note:
        warnings.append(result.model_note)

    analysis: TradeAnalysis = build_trade_analysis(
        engine_output.indicators,
        result.reasoning,
        result.source_tag,  # type: ignore[arg-type]
        result.provider_id,
        result.model_id,
        persisted,
        data_timestamp,
        is_stale,
        risk_settings=engine_output.risk_settings,
        regime=engine_output.regime,
        structure=engine_output.structure,
        transport=result.source_tag,  # type: ignore[arg-type]
        engine_warnings=warnings,
        knowledge_sources=knowledge_sources,
    )
    if substituted:
        analysis = analysis.model_copy(update={"requestedProvider": requested_id})

    if persisted and instrument_id:
        try:
            # Named for the provider/model that ACTUALLY answered
            # (result.*), not the one requested: after a fallback these differ,
            # and the requested provider's label used to overwrite the mock row.
            seeded = await get_or_seed_model(result.provider_id, result.model_id)
            if analysis.status == "SETUP_FOUND":
                await save_signal(instrument_id, seeded.model_db_id, analysis)
            if user is not None:
                # Passage 1 §3's auth requirement, applied where it can be
                # today: `/api/ai/analyze` accepts but does not require a
                # token (see this file's module docstring). When one is
                # present, the request is attributed here — the first
                # write `usage_logs` has ever received.
                await record_usage(user.id, seeded.provider_id, seeded.model_db_id)
        except Exception as err:  # noqa: BLE001
            logger.warning(
                "Failed to persist signal/usage (analysis still returned)",
                extra={"error": str(err)},
            )

    return analysis