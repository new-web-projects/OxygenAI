"""
Gemma 4 - Passage 1 §4.3, §4.4, §4.4.1 and §10.

The rule, stated by Passage 1 and reinforced by the Correction Prompt:
Gemma 4 is the PROVIDER IDENTITY; Google's Gemini API is only the
HOSTED TRANSPORT that reaches it. Nothing in this file is named, typed,
exposed, or registered as a "Gemini" provider. The class is
GemmaProvider, the id is "gemma", and the credential is deliberately
GOOGLE_AI_API_KEY rather than GEMINI_API_KEY.

Two transports, one provider:

* hosted_api  — Google's `google-genai` SDK. Since P4 it has the same timeout / retry discipline as
                every httpx-based provider (it had none), and the admin timeout/retry overrides apply.
* local_model — an OpenAI-compatible local runtime (llama.cpp, MLX, LiteRT-LM, vLLM, Ollama, ... see
                `local_runtime.py`). Configured by the admin (host, port, runtime, model identifier,
                quantization, GPU/CPU, context, enable, offline mode, fallback model — §4.4.1) or, as
                before, by GEMMA_TRANSPORT / GEMMA_LOCAL_BASE_URL.

Which transport answers (first match wins):
  1. the admin's OFFLINE MODE is on            -> local. Offline mode is a hard constraint: no hosted
                                                  call is ever made, whatever the environment says;
  2. GEMMA_TRANSPORT in the environment        -> as it says (local / hosted);
  3. the admin enabled local inference         -> local;
  4. otherwise                                 -> hosted.

§4.4's closing rule holds by construction: the source tag follows the transport, and no response
from a local Gemma runtime is ever labelled `hosted_api`. An unreachable runtime raises
`LocalRuntimeUnreachableError` — a controlled failure the router turns into a fallback or an
"unavailable" slot — never a silent pretence that offline inference worked.

The Google AI key is never sent to a local runtime (a mistyped host must not receive it).
"""

from __future__ import annotations

import asyncio
import os
import time
from typing import Any, Literal

from ..observability import get_logger
from .base import AnalysisContext, HealthResult, ProviderReasoning, TransportHealth
from .lifecycle import is_model_not_found, retire_model
from .local_runtime import (
    LocalRuntimeConfig,
    cached_probe,
    local_chat,
    probe_runtime,
)
from .model_registry import configured_model_id
from .normalize import parse_reasoning_payload
from .prompt import build_prompt
from .provider_settings import (
    base_url_source,
    effective_api_key,
    effective_base_url,
    effective_policy,
    get_local_runtime,
    get_overrides,
)
from .transport import TransportPolicy, retry_sdk_call

logger = get_logger("providers.gemma")

Transport = Literal["hosted_api", "local_model"]

_LOCAL_ALIASES = ("local", "local_model", "offline")
_HOSTED_ALIASES = ("hosted", "hosted_api", "google")
DEFAULT_LOCAL_URL = "http://localhost:11434/v1"  # Ollama's default


def _is_transient_sdk_error(err: BaseException) -> bool:
    """google-genai raises APIError subclasses carrying the HTTP status as `.code`."""
    code = getattr(err, "code", None)
    return isinstance(code, int) and code in (408, 429, 500, 502, 503, 504)


class GemmaProvider:
    id = "gemma"
    display_name = "Gemma 4"
    # Passage 1 §4.3: Gemma 4 supports native function calling, so it is
    # a fully capable tool-calling provider with no gap to fill.
    supports_tools = True
    # Passage 1 §4.4: first-party open weights, multiple officially
    # documented local runtimes.
    supports_local_runtime = True

    # ---- configuration ----------------------------------------------------

    def local_config(self) -> LocalRuntimeConfig | None:
        return get_local_runtime("gemma")

    def offline_mode(self) -> bool:
        cfg = self.local_config()
        return bool(cfg and cfg.offline_mode)

    def transport_source(self) -> str:
        if self.offline_mode():
            return "admin_offline_mode"
        env = os.environ.get("GEMMA_TRANSPORT", "").strip().lower()
        if env in _LOCAL_ALIASES or env in _HOSTED_ALIASES:
            return "environment"
        cfg = self.local_config()
        if cfg and cfg.enabled:
            return "admin_enabled"
        return "default"

    def transport(self) -> Transport:
        if self.offline_mode():
            return "local_model"
        env = os.environ.get("GEMMA_TRANSPORT", "").strip().lower()
        if env in _LOCAL_ALIASES:
            return "local_model"
        if env in _HOSTED_ALIASES:
            return "hosted_api"
        cfg = self.local_config()
        return "local_model" if cfg and cfg.enabled else "hosted_api"

    def local_base_url_info(self) -> tuple[str, str]:
        """(url, source). Admin runtime config (host/port) > settings base URL > GEMMA_LOCAL_BASE_URL > Ollama default."""
        cfg = self.local_config()
        from_admin = cfg.endpoint_url() if cfg else None
        if from_admin:
            return from_admin, "admin_runtime"
        url = effective_base_url("gemma", "GEMMA_LOCAL_BASE_URL", DEFAULT_LOCAL_URL)
        return url, base_url_source("gemma", "GEMMA_LOCAL_BASE_URL")

    def local_base_url(self) -> str:
        return self.local_base_url_info()[0]

    def local_configured(self) -> bool:
        """Is there a local runtime to report on? (Passage 1 §10: "where a local runtime is configured")."""
        cfg = self.local_config()
        return bool(
            self.transport() == "local_model"
            or (cfg and (cfg.active or cfg.host or cfg.port))
            or get_overrides("gemma").base_url
            or os.environ.get("GEMMA_LOCAL_BASE_URL", "").strip()
        )

    def _api_key(self) -> str:
        # Admin override (ai_provider_settings) > GOOGLE_AI_API_KEY. Hosted transport only.
        return effective_api_key("gemma", "GOOGLE_AI_API_KEY")

    def is_configured(self) -> bool:
        if self.transport() == "local_model":
            # A local runtime needs no API key - that is the point of it.
            return bool(self.local_base_url())
        return bool(self._api_key())

    def missing_configuration(self) -> list[str]:
        if self.transport() == "local_model":
            return [] if self.local_base_url() else ["GEMMA_LOCAL_BASE_URL"]
        return [] if self._api_key() else ["GOOGLE_AI_API_KEY"]

    def _model_id(self) -> str:
        return configured_model_id("gemma")

    def own_model_name(self) -> str | None:
        """
        The model identifier the local RUNTIME serves, when the admin set one. A runtime names its
        models its own way (an Ollama tag is not a Google model id), so when this is set the router's
        registry-based model selection and substitution do not apply to the local transport.
        """
        cfg = self.local_config()
        if self.transport() == "local_model" and cfg and cfg.model_name:
            return cfg.model_name
        return None

    def _local_model_name(self, model_id: str) -> str:
        return self.own_model_name() or model_id

    # ---- hosted transport -------------------------------------------------

    def _new_client(self, api_key: str) -> Any:
        """The SDK client. Imported here, not at module scope, so a missing/broken google-genai
        degrades this one provider instead of breaking the API's import graph (the same fail-safe
        principle the native layer uses). A seam for tests."""
        try:
            from google import genai  # type: ignore[import-not-found]
        except ImportError as err:  # pragma: no cover - dependency is pinned
            raise RuntimeError(
                "google-genai is not installed; cannot reach the hosted Gemma transport"
            ) from err
        return genai.Client(api_key=api_key)

    async def _reason_hosted(self, context: AnalysisContext, model_id: str) -> str:
        if self.offline_mode():
            # Unreachable by construction (offline forces the local transport); kept as a hard guard.
            raise RuntimeError("Gemma 4 is in offline mode: no hosted call is permitted")
        api_key = self._api_key()
        if not api_key:
            raise RuntimeError("GOOGLE_AI_API_KEY is not set")
        client = self._new_client(api_key)
        prompt = build_prompt(context)
        try:
            response = await retry_sdk_call(
                lambda: client.aio.models.generate_content(model=model_id, contents=prompt),
                provider_id="Gemma 4 (hosted)",
                policy=effective_policy("gemma"),
                is_transient=_is_transient_sdk_error,
            )
        except Exception as err:  # noqa: BLE001
            # G02g applies "identically to Gemma's model list" (Passage 4 §3.2). The SDK raises
            # its own exception types, so classify on the status code it carries (when it has
            # one) and the text, which must name this very model.
            status = getattr(err, "code", None) or getattr(err, "status_code", None)
            if is_model_not_found(status if isinstance(status, int) else None, str(err), model_id):
                await retire_model("gemma", model_id, f"Google rejected the model: {str(err)[:200]}", detected_by="runtime")
            raise
        text = response.text or ""
        if not text.strip():
            raise RuntimeError("Gemma 4 returned an empty response")
        return text

    # ---- local transport --------------------------------------------------

    async def reason(
        self, context: AnalysisContext, model_id: str | None = None
    ) -> ProviderReasoning:
        model_id = model_id or self._model_id()
        model_used: str | None = None
        model_note: str | None = None

        if self.transport() == "local_model":
            cfg = self.local_config()
            result = await local_chat(
                base_url=self.local_base_url(),
                model_name=self._local_model_name(model_id),
                fallback_model_name=cfg.fallback_model_name if cfg else None,
                prompt=build_prompt(context),
                provider_label="Gemma 4 (local runtime)",
                policy=effective_policy("gemma"),
            )
            content, model_used, model_note = result.content, result.model_used, result.fallback_note
        else:
            content = await self._reason_hosted(context, model_id)

        parsed = parse_reasoning_payload(content)
        return ProviderReasoning(
            direction=parsed["direction"],
            confidence=parsed["confidence"],
            reasoning_summary=parsed["reasoning_summary"],
            supporting_evidence=parsed["supporting_evidence"],
            contradicting_evidence=parsed["contradicting_evidence"],
            model_used=model_used,
            model_note=model_note,
        )

    # ---- health -----------------------------------------------------------

    async def _probe_local(self) -> TransportHealth:
        """Reachability first (cheap, answers "is anything there"), then a one-token chat that proves
        the configured model actually answers."""
        base_url = self.local_base_url()
        model = self._local_model_name(self._model_id())
        started = time.perf_counter()
        probe = await probe_runtime(base_url, timeout=5.0)
        if probe.status == "unreachable":
            return TransportHealth(
                "local_model", False, probe.latency_ms, model,
                f"Local Gemma runtime at {base_url} is not reachable: {probe.detail}",
            )
        try:
            from .local_runtime import is_loopback_url
            from .transport import post_json

            await post_json(
                f"{base_url}/chat/completions",
                headers={"Content-Type": "application/json"},
                payload={"model": model, "messages": [{"role": "user", "content": "ping"}], "max_tokens": 1},
                provider_id="Gemma 4 (local runtime)",
                policy=TransportPolicy(timeout_seconds=15.0, max_attempts=1),
                trust_env=not is_loopback_url(base_url),
            )
        except Exception as err:  # noqa: BLE001
            return TransportHealth(
                "local_model", False, round((time.perf_counter() - started) * 1000, 2), model,
                f"Local Gemma runtime at {base_url} is reachable but the model did not answer: "
                f"{type(err).__name__}: {str(err)[:200]}",
            )
        return TransportHealth(
            "local_model", True, round((time.perf_counter() - started) * 1000, 2), model,
            f"Local Gemma runtime reachable at {base_url}; model '{model}' answered",
        )

    async def _probe_hosted(self) -> TransportHealth:
        model = self._model_id()
        if not self._api_key():
            return TransportHealth("hosted_api", False, None, model, "GOOGLE_AI_API_KEY is not set")
        started = time.perf_counter()
        try:
            client = self._new_client(self._api_key())
            await retry_sdk_call(
                lambda: client.aio.models.generate_content(model=model, contents="ping"),
                provider_id="Gemma 4 (hosted)",
                policy=TransportPolicy(timeout_seconds=8.0, max_attempts=1),
                is_transient=_is_transient_sdk_error,
            )
        except Exception as err:  # noqa: BLE001
            return TransportHealth(
                "hosted_api", False, round((time.perf_counter() - started) * 1000, 2), model,
                f"{type(err).__name__}: {str(err)[:200]}",
            )
        return TransportHealth(
            "hosted_api", True, round((time.perf_counter() - started) * 1000, 2), model,
            "Credentials verified against the hosted Gemma transport",
        )

    async def probe(self, transport: Transport) -> TransportHealth:
        """Probe one named transport (`POST /api/ai/gemma/test?transport=...`)."""
        if transport == "hosted_api":
            if self.offline_mode():
                return TransportHealth("hosted_api", False, None, self._model_id(),
                                       "Not probed: Gemma 4 is in offline mode (no hosted call is permitted)", probed=False)
            return await self._probe_hosted()
        return await self._probe_local()

    async def health_check(self) -> HealthResult:
        """
        Passage 1 §10's GET /api/ai/gemma/health: "Reports both hosted and local-runtime health where a
        local runtime is configured." Top-level fields describe the transport IN USE; `transports`
        carries every transport that applies, each probed concurrently.
        """
        active = self.transport()
        want_local = self.local_configured()
        want_hosted = not self.offline_mode() and (bool(self._api_key()) or active == "hosted_api")

        coros: dict[str, Any] = {}
        if want_hosted:
            coros["hosted_api"] = self._probe_hosted()
        if want_local:
            coros["local_model"] = self._probe_local()
        outcomes = dict(zip(coros, await asyncio.gather(*coros.values())))

        transports: list[TransportHealth] = []
        for name in ("hosted_api", "local_model"):
            if name in outcomes:
                transports.append(outcomes[name])
            elif name == "hosted_api":
                # Listed, never silently omitted — but marked not probed, so no `down` row is written
                # to the health history for a transport nobody uses.
                reason = (
                    "Not probed: Gemma 4 is in offline mode (no hosted call is permitted)"
                    if self.offline_mode()
                    else "Not probed: GOOGLE_AI_API_KEY is not set (the hosted transport is not configured)"
                )
                transports.append(TransportHealth("hosted_api", False, None, self._model_id(), reason, probed=False))
        current = outcomes.get(active)
        if current is None:  # the active transport was not probed (e.g. hosted with no key)
            current = (await self._probe_hosted()) if active == "hosted_api" else await self._probe_local()
            transports.append(current)
        return HealthResult(
            ok=current.ok,
            latency_ms=current.latency_ms,
            model_checked=current.model_checked,
            detail=current.detail,
            # No key and nothing to call: report "none" as before rather than claiming a transport.
            transport="none" if (active == "hosted_api" and not self._api_key()) else active,
            transports=transports,
        )

    # ---- model list (the periodic half of G02g) ------------------------------

    async def list_available_models(self) -> set[str] | None:
        """
        Model ids the hosted transport can serve for this key — the periodic half of G02g for
        Gemma. None = "could not tell" (local transport, offline mode, no key, SDK shape differs,
        network). Never called in offline mode: that mode promises no hosted traffic at all.
        Not live-verified: it needs a real Google AI key (see docs/implementation/PLAN.md, P3).
        """
        if self.offline_mode() or self.transport() != "hosted_api" or not self._api_key():
            return None
        try:
            client = self._new_client(self._api_key())
            names: set[str] = set()
            async for model in await client.aio.models.list():
                name = getattr(model, "name", None)
                if isinstance(name, str) and name:
                    names.add(name.split("/")[-1])
            return names or None
        except Exception:  # noqa: BLE001 — inconclusive, never "nothing available"
            return None


gemma_provider = GemmaProvider()
