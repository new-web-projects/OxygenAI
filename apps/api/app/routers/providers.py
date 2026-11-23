"""
Provider/model administrative endpoints.

* GET  /api/ai/providers        — Passage 1 §10: "Unchanged in shape;
                                    now returns three rows instead of two."
* POST /api/ai/route             — Passage 4 §6.1 (G08a): restores the
                                    endpoint Passage 1's table dropped.
                                    Exposes resolve() without executing a
                                    chat call.
* POST /api/ai/{id}/test         — Passage 1 §10: "Mirrors
                                    /api/ai/grok/test — verifies stored
                                    credentials ... without exposing
                                    them." Generalised to every provider
                                    id rather than duplicated per
                                    provider, matching the "already
                                    generic over provider_id" pattern
                                    Passage 1 itself uses for models CRUD.
* GET  /api/ai/{id}/health       — Passage 1 §10's gemma/grok health,
                                    generalised the same way. Reports
                                    both hosted and local-runtime health
                                    where a local runtime is configured
                                    (§4.4).

Administration added in P3 (all admin-only, all audited):

* PATCH /api/ai/providers/{id}            — enable/disable a provider, set its priority.
* GET   /api/ai/providers/{id}/settings   — effective settings and where each value comes from
                                            (never the API key, only whether one is stored).
* PATCH /api/ai/providers/{id}/settings   — admin overrides: API key (write-only, encrypted at
                                            rest), base URL, timeout, retries, region.
* GET/PUT/DELETE /api/ai/circuit-breaker[/settings], POST /api/ai/circuit-breaker/{id}/reset
                                          — Passage 4 §3.3 (G03): "5 failures / 60 seconds,
                                            admin-configurable", live state, manual reset.

Auth (this pass): `/route` requires any authenticated user;
`/{id}/test` and `/{id}/health` require the admin role, per Passage 4
§6.2's explicit "Both admin-only." `GET /providers` stays open — it
returns configuration booleans and catalogue data (never a credential),
and Passage 1 §10 doesn't mark it admin-only; the live frontend also
never calls any endpoint in this router, so none of this changes
existing behaviour for anyone using the product today.
"""

from __future__ import annotations

import os
from typing import Any
from urllib.parse import urlparse

from fastapi import APIRouter, Depends, Query

from ..db.audit import record_audit
from ..db.health import record_health_check
from ..db.provider_settings import (
    get_provider_settings,
    update_provider_flags,
    upsert_provider_settings,
)
from ..db.system_settings import delete_setting, get_setting, set_setting
from ..errors import ConfigurationError, NotFoundError, ValidationError
from ..providers.base import HealthResult, TransportHealth
from ..providers.circuit_breaker import get_circuit_breakers
from ..providers.local_runtime import (
    LOCAL_CAPABLE_PROVIDERS,
    OFFLINE_UNAVAILABLE_REASON,
    RUNTIME_CATALOG,
    LocalRuntimeConfig,
    estimate_resources,
    get_runtime,
    is_loopback_host,
    launch_hint,
    model_availability,
    probe_runtime,
    runtime_to_json,
    server_is_apple_silicon,
    validate_config,
)
from ..providers.model_health import get_model_health
from ..providers.provider_settings import (
    api_key_source,
    base_url_source,
    effective_base_url,
    effective_policy,
    get_overrides,
    is_provider_enabled,
    provider_priority,
)
from ..providers.registry import (
    VALID_PROVIDER_IDS,
    describe_route,
    get_provider_strict,
    list_providers,
    provider_ids,
)
from ..providers.runtime_config import (
    BREAKER_KEY,
    parse_breaker_config,
    reload_breaker_settings,
    reload_provider_settings,
)
from ..schemas import (
    BreakerSettingsRequest,
    HealthResponse,
    LocalRuntimePatchRequest,
    TransportHealthItem,
    ProviderPatchRequest,
    ProviderSettingsPatchRequest,
    RouteDecisionResponse,
    RouteRequest,
    RouteResponse,
)
from ..security import secret_store
from ..security.dependencies import AuthenticatedUser, get_current_user, require_role

router = APIRouter(prefix="/api/ai", tags=["providers"])


@router.get("/providers")
async def get_providers() -> list[dict]:
    return list_providers()


@router.post("/route", dependencies=[Depends(get_current_user)])
async def route(body: RouteRequest) -> RouteResponse:
    """
    Passage 4 §6.1 (G08a): "exposes the Provider Router's resolve() ...
    for cases where a caller wants routing decided without immediately
    executing a chat call."
    """
    if body.providers:
        ids = body.providers
    elif body.mode and body.mode != "multi":
        ids = [body.mode]
    elif body.provider:
        ids = [body.provider]
    else:
        ids = ["mock"]

    decisions = []
    for provider_id in ids:
        decision = await describe_route(provider_id, allow_fallback=body.allowFallback)
        decisions.append(
            RouteDecisionResponse(
                requestedProviderId=decision.requested_provider_id,
                resolvedProviderId=decision.resolved_provider_id,
                modelId=decision.model_id,
                sourceTag=decision.source_tag,
                available=decision.available,
                reason=decision.reason,
                circuitState=decision.circuit_state,
                fellBack=decision.fell_back,
                missingConfiguration=decision.missing_configuration,
                modelRedirectNote=decision.model_redirect_note,
            )
        )

    return RouteResponse(mode="multi" if len(ids) > 1 else ids[0], decisions=decisions)


async def _probe_named_transport(provider, provider_id: str, transport: str) -> HealthResult:
    """`?transport=` — probe ONE transport of a provider that has two (Gemma 4)."""
    if provider_id != "gemma":
        raise ValidationError(f"'{provider_id}' has a single transport; omit the transport parameter")
    if transport not in ("hosted_api", "local_model"):
        raise ValidationError("transport must be 'hosted_api' or 'local_model'")
    probed = await provider.probe(transport)
    return HealthResult(
        ok=probed.ok, latency_ms=probed.latency_ms, model_checked=probed.model_checked,
        detail=probed.detail, transport=probed.transport, transports=[probed],
    )


def _transport_items(result: HealthResult) -> list[TransportHealth]:
    """Every transport the result speaks for (a single-transport provider speaks for one)."""
    if result.transports:
        return list(result.transports)
    if result.transport in ("hosted_api", "local_model"):
        return [TransportHealth(result.transport, result.ok, result.latency_ms, result.model_checked, result.detail)]  # type: ignore[arg-type]
    return []


@router.post("/{provider_id}/test", dependencies=[Depends(require_role("admin"))])
async def test_provider(
    provider_id: str,
    transport: str | None = Query(
        default=None, description="Probe one transport only (Gemma 4: hosted_api | local_model)"
    ),
) -> HealthResponse:
    if provider_id not in provider_ids():
        raise NotFoundError(f"Unknown provider id: {provider_id}")
    provider = get_provider_strict(provider_id)
    result = (
        await _probe_named_transport(provider, provider_id, transport)
        if transport is not None
        else await provider.health_check()
    )
    items = _transport_items(result)
    # What a probe learns about a model feeds the router's health stage (providers/model_health.py).
    # An unconfigured provider says nothing about its model, so it is not recorded.
    if provider.is_configured():
        for item in items:
            if item.probed and item.model_checked not in (None, "", "unset"):
                get_model_health().record_probe(provider_id, str(item.model_checked), item.ok, item.detail)
    # Passage 1 §9.1: probe history is persisted for the monitoring dashboard — one row per
    # transport actually probed (migration 0008 records which). Best-effort: the result below is
    # returned either way.
    if items:
        for item in items:
            if item.probed:
                await record_health_check(
                    provider_id, item.model_checked, item.ok, item.latency_ms, item.detail, item.transport
                )
    else:
        await record_health_check(provider_id, result.model_checked, result.ok, result.latency_ms, result.detail)
    return HealthResponse(
        ok=result.ok,
        latencyMs=result.latency_ms,
        modelChecked=result.model_checked,
        detail=result.detail,
        transport=result.transport,
        transports=[
            TransportHealthItem(
                transport=i.transport, ok=i.ok, latencyMs=i.latency_ms, modelChecked=i.model_checked,
                detail=i.detail, probed=i.probed,
            )
            for i in result.transports
        ],
    )


@router.get("/{provider_id}/health", dependencies=[Depends(require_role("admin"))])
async def provider_health(
    provider_id: str, transport: str | None = Query(default=None)
) -> HealthResponse:
    return await test_provider(provider_id, transport)


# ---------------------------------------------------------------------------
# P3 — provider administration
# ---------------------------------------------------------------------------

_API_KEY_ENV = {"grok": "XAI_API_KEY", "gemma": "GOOGLE_AI_API_KEY", "custom": "CUSTOM_AI_API_KEY"}
_BASE_URL_ENV = {"grok": None, "gemma": "GEMMA_LOCAL_BASE_URL", "custom": "CUSTOM_AI_BASE_URL"}
_BASE_URL_DEFAULT = {"grok": "https://api.x.ai/v1", "gemma": "http://localhost:11434/v1", "custom": ""}


def _administrable(provider_id: str) -> str:
    if provider_id not in VALID_PROVIDER_IDS:
        raise NotFoundError(f"Unknown provider id: {provider_id}")
    if provider_id == "mock":
        raise ValidationError("The offline mock provider has no settings to administer")
    return provider_id


def _clean_base_url(provider_id: str, raw: str) -> str:
    parsed = urlparse(raw.strip())
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise ValidationError("baseUrl must be an absolute http(s) URL")
    if parsed.username or parsed.password:
        raise ValidationError("baseUrl must not embed credentials; use the API key setting")
    if parsed.query or parsed.fragment:
        raise ValidationError("baseUrl must not contain a query string or fragment")
    if provider_id == "grok" and parsed.scheme != "https":
        # The xAI key is sent to this URL; a hosted vendor API is never reached over plain http.
        raise ValidationError("Grok's baseUrl must use https")
    return raw.strip().rstrip("/")


def _settings_view(provider_id: str, row=None) -> dict:
    """What is in effect for a provider and where each value comes from. Never contains a key."""
    ovr = get_overrides(provider_id)
    policy = effective_policy(provider_id)
    env_key = _API_KEY_ENV.get(provider_id)
    return {
        "providerId": provider_id,
        "enabled": is_provider_enabled(provider_id),
        "priority": provider_priority(provider_id),
        "apiKey": {
            "stored": ovr.key_stored,
            "source": api_key_source(provider_id, env_key) if env_key else "none",
            # Set when a stored key cannot be decrypted; the provider is then using its environment.
            "error": ovr.key_error,
        },
        "baseUrl": {
            "override": ovr.base_url,
            "effective": effective_base_url(provider_id, _BASE_URL_ENV.get(provider_id), _BASE_URL_DEFAULT.get(provider_id, "")),
            "source": base_url_source(provider_id, _BASE_URL_ENV.get(provider_id)),
        },
        "timeoutMs": {"override": ovr.timeout_ms, "effective": round(policy.timeout_seconds * 1000)},
        "retryCount": {"override": ovr.retry_count, "effective": policy.max_attempts - 1},
        "region": ovr.region,  # stored only; no provider consumes it yet (see providers/provider_settings.py)
        "secretStoreConfigured": secret_store.is_configured(),
        "updatedAt": row.updated_at.isoformat() if row and row.updated_at else None,
        "updatedBy": row.updated_by if row else None,
    }


def _audit_settings_state(row) -> dict:
    """The audit-safe projection of a settings row: ciphertext is never written to audit_logs."""
    if row is None:
        return {}
    return {
        "apiKeySet": bool(row.api_key_encrypted),
        "baseUrl": row.base_url,
        "timeoutMs": row.timeout_ms,
        "retryCount": row.retry_count,
        "region": row.region,
    }


@router.patch("/providers/{provider_id}")
async def patch_provider(
    provider_id: str,
    body: ProviderPatchRequest,
    admin: AuthenticatedUser = Depends(require_role("admin")),
) -> dict:
    _administrable(provider_id)
    if not body.model_fields_set:
        raise ValidationError("No fields were provided")
    before, after = await update_provider_flags(
        provider_id, enabled=body.enabled, priority=body.priority
    )
    await record_audit(
        actor_id=admin.id,
        action="provider.update",
        resource=f"ai_provider:{provider_id}",
        before=before,
        after=after,
    )
    await reload_provider_settings()
    return {"providerId": provider_id, **after}


@router.get("/providers/{provider_id}/settings")
async def get_provider_settings_view(
    provider_id: str, _admin: AuthenticatedUser = Depends(require_role("admin"))
) -> dict:
    _administrable(provider_id)
    return _settings_view(provider_id, await get_provider_settings(provider_id))


@router.patch("/providers/{provider_id}/settings")
async def patch_provider_settings(
    provider_id: str,
    body: ProviderSettingsPatchRequest,
    admin: AuthenticatedUser = Depends(require_role("admin")),
) -> dict:
    _administrable(provider_id)
    provided = body.model_fields_set
    if not provided:
        raise ValidationError("No fields were provided")

    updates: dict = {}
    if "apiKey" in provided:
        if body.apiKey is None:
            updates["api_key_encrypted"] = None  # clear the override; the environment key applies again
        else:
            key = body.apiKey.strip()
            if len(key) < 8:
                raise ValidationError("apiKey is too short")
            try:
                updates["api_key_encrypted"] = secret_store.encrypt_secret(key)
            except secret_store.SecretStoreError as err:
                # Never fall back to storing plaintext.
                raise ConfigurationError(str(err)) from err
    if "baseUrl" in provided:
        updates["base_url"] = None if body.baseUrl is None else _clean_base_url(provider_id, body.baseUrl)
    if "timeoutMs" in provided:
        updates["timeout_ms"] = body.timeoutMs
    if "retryCount" in provided:
        updates["retry_count"] = body.retryCount
    if "region" in provided:
        updates["region"] = (body.region or "").strip() or None

    before, after = await upsert_provider_settings(provider_id, admin.id, **updates)
    await record_audit(
        actor_id=admin.id,
        action="provider.settings_update",
        resource=f"ai_provider:{provider_id}",
        before=_audit_settings_state(before),
        after={**_audit_settings_state(after), "apiKeyChanged": "api_key_encrypted" in updates},
    )
    await reload_provider_settings()
    return _settings_view(provider_id, after)


async def _breaker_view() -> dict:
    breakers = get_circuit_breakers()
    stored = await get_setting(BREAKER_KEY)
    default, per_provider = parse_breaker_config(stored)
    snapshots = [await breakers.snapshot(pid) for pid in VALID_PROVIDER_IDS]
    return {
        "source": "database" if stored is not None else "environment",
        "defaults": {
            "failureThreshold": default.failure_threshold,
            "windowSeconds": default.window_seconds,
            "cooldownSeconds": default.cooldown_seconds,
        },
        "providers": {
            name: {
                "failureThreshold": s.failure_threshold,
                "windowSeconds": s.window_seconds,
                "cooldownSeconds": s.cooldown_seconds,
            }
            for name, s in per_provider.items()
        },
        "breakers": [
            {
                "providerId": s.provider_id,
                "state": s.state,
                "recentFailures": s.recent_failures,
                "failureThreshold": s.failure_threshold,
                "windowSeconds": s.window_seconds,
                "cooldownSeconds": s.cooldown_seconds,
                "retryAfterSeconds": s.retry_after_seconds,
                "lastError": s.last_error,
                "totalFailures": s.total_failures,
                "totalSuccesses": s.total_successes,
                "totalShortCircuits": s.total_short_circuits,
            }
            for s in snapshots
        ],
    }


@router.get("/circuit-breaker")
async def get_circuit_breaker(_admin: AuthenticatedUser = Depends(require_role("admin"))) -> dict:
    return await _breaker_view()


@router.put("/circuit-breaker/settings")
async def put_circuit_breaker_settings(
    body: BreakerSettingsRequest, admin: AuthenticatedUser = Depends(require_role("admin"))
) -> dict:
    """Replaces the stored thresholds (omitted fields = the environment defaults)."""
    value = body.model_dump(exclude_none=True, exclude={"providers"})
    if body.providers:
        unknown = sorted(set(body.providers) - set(VALID_PROVIDER_IDS))
        if unknown:
            raise ValidationError(f"Unknown provider id(s): {', '.join(unknown)}")
        value["providers"] = {
            name: limits.model_dump(exclude_none=True) for name, limits in body.providers.items()
        }
    previous = await set_setting(BREAKER_KEY, value, admin.id)
    await record_audit(
        actor_id=admin.id,
        action="circuit_breaker.settings_update",
        resource=f"system_setting:{BREAKER_KEY}",
        before=previous,
        after=value,
    )
    await reload_breaker_settings()
    return await _breaker_view()


@router.delete("/circuit-breaker/settings")
async def delete_circuit_breaker_settings(
    admin: AuthenticatedUser = Depends(require_role("admin")),
) -> dict:
    """Removes the admin overrides; the environment defaults (CB_*) apply again."""
    previous = await get_setting(BREAKER_KEY)
    await delete_setting(BREAKER_KEY)
    await record_audit(
        actor_id=admin.id,
        action="circuit_breaker.settings_reset",
        resource=f"system_setting:{BREAKER_KEY}",
        before=previous,
    )
    await reload_breaker_settings()
    return await _breaker_view()


@router.post("/circuit-breaker/{provider_id}/reset")
async def reset_circuit_breaker(
    provider_id: str, admin: AuthenticatedUser = Depends(require_role("admin"))
) -> dict:
    if provider_id not in VALID_PROVIDER_IDS:
        raise NotFoundError(f"Unknown provider id: {provider_id}")
    breakers = get_circuit_breakers()
    before = await breakers.snapshot(provider_id)
    await breakers.reset(provider_id)
    get_model_health().reset(provider_id)
    await record_audit(
        actor_id=admin.id,
        action="circuit_breaker.reset",
        resource=f"ai_provider:{provider_id}",
        before={"state": before.state, "recentFailures": before.recent_failures},
        after={"state": "closed"},
    )
    return {"providerId": provider_id, "state": "closed"}


# ---------------------------------------------------------------------------
# P4 — local / offline runtimes (Passage 1 §4.4, §4.4.1)
# ---------------------------------------------------------------------------

# Passage 1 §4.4.1's own recommendations, verbatim in effect: llama.cpp for server/CPU and general
# portability, MLX for Apple Silicon, vLLM when a GPU server is already planned, Ollama for
# desktop/workstation development, LiteRT-LM for a future edge/desktop-app target.
_RECOMMENDED = {
    "serverCpu": "llama.cpp",
    "appleSilicon": "mlx",
    "gpuServer": "vllm",
    "desktopDevelopment": "ollama",
    "edge": "litert-lm",
}


@router.get("/local-runtimes")
async def list_local_runtimes(_admin: AuthenticatedUser = Depends(require_role("admin"))) -> dict:
    """The runtime catalog the admin chooses from (reference data; no live probing)."""
    return {
        "runtimes": [runtime_to_json(r) for r in RUNTIME_CATALOG],
        "recommended": _RECOMMENDED,
        "capableProviders": list(LOCAL_CAPABLE_PROVIDERS),
        "serverPlatform": {"appleSilicon": server_is_apple_silicon()},
        "offlineUnavailableReason": OFFLINE_UNAVAILABLE_REASON,
    }


def _local_capable(provider_id: str) -> str:
    if provider_id not in VALID_PROVIDER_IDS:
        raise NotFoundError(f"Unknown provider id: {provider_id}")
    if provider_id == "grok":
        raise ValidationError(OFFLINE_UNAVAILABLE_REASON)
    if provider_id not in LOCAL_CAPABLE_PROVIDERS:
        raise ValidationError("The offline mock provider has no local runtime to administer")
    return provider_id


def _provider_url_info(provider_id: str, provider: Any) -> tuple[str, str]:
    return provider.local_base_url_info() if provider_id == "gemma" else provider.base_url_info()


def _transport_source(provider_id: str, provider: Any, cfg: LocalRuntimeConfig | None) -> str:
    if provider_id == "gemma":
        return provider.transport_source()
    if provider.offline_mode():
        return "admin_offline_mode"
    if cfg and (cfg.enabled or cfg.host):
        return "admin_enabled"
    return "environment" if os.environ.get("CUSTOM_AI_SOURCE_TAG", "").strip() else "default"


async def _local_runtime_view(provider_id: str, *, probe: bool) -> dict:
    """
    Everything the Admin Panel's local-runtime screen needs for one provider: the stored
    configuration, what is EFFECTIVE (and where each value comes from), the runtime's catalog entry,
    the resource estimate, a reference launch command, and — when `probe` — a live reachability and
    model-availability check. Never contains a credential.
    """
    provider: Any = get_provider_strict(provider_id)
    cfg = get_overrides(provider_id).local_runtime
    url, url_source = _provider_url_info(provider_id, provider)
    transport = provider.transport() if provider_id == "gemma" else provider.source_tag()
    model_name = (cfg.model_name if cfg and cfg.model_name else None) or (
        provider.model_id() if provider_id == "custom" else provider._model_id()
    )
    effective_cfg = cfg or LocalRuntimeConfig()
    descriptor = get_runtime(effective_cfg.runtime)
    check = validate_config(provider_id, effective_cfg) if cfg else None

    probe_view = None
    availability = {"status": "not_checked", "detail": "Pass probe=true to check the runtime."}
    if probe:
        api_key = provider.api_key() if provider_id == "custom" else ""
        result = await probe_runtime(url, api_key=api_key, timeout=3.0)
        probe_view = {
            "status": result.status, "latencyMs": result.latency_ms, "detail": result.detail,
            "httpStatus": result.http_status, "authRequired": result.auth_required,
            "modelsListed": list(result.models) if result.models is not None else None,
        }
        availability = model_availability(result, model_name, effective_cfg.runtime)

    model_path_exists = None
    if effective_cfg.model_path and is_loopback_host(urlparse(url).hostname):
        # Only for a runtime on THIS machine: the one case where the path can be checked at all.
        model_path_exists = os.path.exists(effective_cfg.model_path)

    return {
        "providerId": provider_id,
        "supported": True,
        "offline": {"available": True, "reason": None},
        "config": cfg.to_json() if cfg else None,
        "effective": {
            "transport": transport,
            "transportSource": _transport_source(provider_id, provider, cfg),
            "baseUrl": url,
            "baseUrlSource": url_source,
            "modelName": model_name,
            "localInferenceEnabled": bool(cfg and cfg.active),
            "offlineMode": bool(cfg and cfg.offline_mode),
            "hostedCallsPermitted": not (cfg and cfg.offline_mode),
            "fallbackModelName": cfg.fallback_model_name if cfg else None,
        },
        "runtime": runtime_to_json(descriptor) if descriptor else None,
        "resources": estimate_resources(effective_cfg, model_name),
        "launchHint": launch_hint(effective_cfg) if cfg else None,
        "availability": {**availability, "modelPathExists": model_path_exists},
        "probe": probe_view,
        "warnings": check.warnings if check else [],
        "errors": check.errors if check else [],
        "notes": [
            "The runtime is configured when it is launched; this API reads it. Quantization, GPU/CPU and "
            "context are declarations that drive the resource estimate and the reference launch command, "
            "which is never executed.",
        ],
    }


@router.get("/providers/{provider_id}/local-runtime")
async def get_local_runtime_view(
    provider_id: str,
    probe: bool = Query(default=True, description="Probe the runtime now (reachability + model availability)"),
    _admin: AuthenticatedUser = Depends(require_role("admin")),
) -> dict:
    if provider_id not in VALID_PROVIDER_IDS:
        raise NotFoundError(f"Unknown provider id: {provider_id}")
    if provider_id == "grok":
        # Passage 1 §4.4: Grok's offline row renders as unavailable, not as a toggle.
        return {"providerId": "grok", "supported": False, "offline": {"available": False, "reason": OFFLINE_UNAVAILABLE_REASON}}
    _local_capable(provider_id)
    return await _local_runtime_view(provider_id, probe=probe)


@router.patch("/providers/{provider_id}/local-runtime")
async def patch_local_runtime(
    provider_id: str,
    body: LocalRuntimePatchRequest,
    admin: AuthenticatedUser = Depends(require_role("admin")),
) -> dict:
    _local_capable(provider_id)
    provided = body.model_fields_set
    if not provided:
        raise ValidationError("No fields were provided")

    row = await get_provider_settings(provider_id)
    before_json = dict(row.local_runtime) if row and row.local_runtime else {}
    merged = dict(before_json)
    for name in provided:
        value = getattr(body, name)
        if value is None:
            merged.pop(name, None)  # an explicit null clears the field back to its default
        else:
            merged[name] = value.strip() if isinstance(value, str) else value
    cfg = LocalRuntimeConfig.from_json(merged) or LocalRuntimeConfig()

    check = validate_config(provider_id, cfg)
    if check.errors:
        raise ValidationError(
            "; ".join(check.errors), details={"errors": check.errors, "warnings": check.warnings}
        )
    stored = None if cfg == LocalRuntimeConfig() else cfg.to_json()
    _, after = await upsert_provider_settings(provider_id, admin.id, local_runtime=stored)
    await record_audit(
        actor_id=admin.id,
        action="provider.local_runtime_update",
        resource=f"ai_provider:{provider_id}",
        before=before_json,
        after=after.local_runtime or {},
    )
    await reload_provider_settings()
    view = await _local_runtime_view(provider_id, probe=False)
    view["warnings"] = check.warnings
    return view
