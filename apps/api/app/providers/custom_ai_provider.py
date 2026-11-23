"""
Custom AI ("Oxygen AI" in the UI) - Passage 1 §4.1, §4.4.

Passage 1 is precise that this is "an orchestrating agent, not a single
model call": base model any strong tool-calling LLM behind the
AIProvider interface, grounding via already-computed features, never
self-computed numbers.

This file is the provider/transport layer. The orchestrating-agent half
(the loop that drives the 15-tool registry of Passage 4 §3.5) is a later
phase of docs/implementation/PLAN.md (P6) and does not exist yet.

Being "your own AI" does not automatically mean an external API key.
Three transports are supported and auto-detected:

  * a local OpenAI-compatible runtime (llama.cpp, MLX, LiteRT-LM, vLLM,
    Ollama, ... see `local_runtime.py`) - no key required, tagged
    local_model;
  * a hosted OpenAI-compatible endpoint - key required, tagged
    hosted_api;
  * unconfigured - reported honestly as unavailable, never faked.

Since P4 the local path has the same administration as Gemma 4's
(Passage 1 §4.4.1's list: runtime, host, port, model identifier,
quantization, GPU/CPU, context, enable, offline mode, fallback model)
and the same behaviour: a reachability probe before inference, a
controlled `LocalRuntimeUnreachableError` rather than a hung request,
and a configured fallback model when the primary is not installed in
the runtime.

"Is this endpoint local?" is decided by PARSING the URL's host
(`local_runtime.is_loopback_host`) — not by looking for the word
"localhost" anywhere in the string, which used to tag
`https://localhost.attacker.example/v1` as a key-free local runtime.
A runtime on a LAN address is local only when the admin says so
(local-inference enabled / a host in the local-runtime config, or
CUSTOM_AI_SOURCE_TAG=local_model).

Passage 1 §4.4 notes Gemma 4 is "a natural candidate to also serve as
Custom AI's reference local model": point Custom AI's host/port at the
runtime Gemma 4 uses — one set of weights serves both. (Whether to make
that the default is, per the blueprint, a later decision; nothing here
forces it.)
"""

from __future__ import annotations

import os
import time

from ..observability import get_logger
from .base import AnalysisContext, HealthResult, ProviderReasoning, TransportHealth
from .local_runtime import (
    LocalChatResult,
    LocalRuntimeConfig,
    is_loopback_url,
    local_chat,
    probe_runtime,
)
from .model_registry import get_model_registry
from .normalize import parse_reasoning_payload
from .prompt import build_prompt
from .provider_settings import (
    base_url_source,
    effective_api_key,
    effective_base_url,
    effective_policy,
    get_local_runtime,
)
from .transport import TransportPolicy, extract_chat_content, post_json

logger = get_logger("providers.custom")


class CustomAIProvider:
    id = "custom"
    display_name = "Oxygen AI"
    supports_tools = True
    # Passage 1 §4.4: "Local path is legitimate and fully supported - a
    # self-hosted open-weight model of the owner's choice."
    supports_local_runtime = True

    # ---- configuration -------------------------------------------------

    def local_config(self) -> LocalRuntimeConfig | None:
        return get_local_runtime("custom")

    def offline_mode(self) -> bool:
        cfg = self.local_config()
        return bool(cfg and cfg.offline_mode)

    def base_url_info(self) -> tuple[str, str]:
        """(url, source): admin local-runtime host/port > settings base URL > CUSTOM_AI_BASE_URL."""
        cfg = self.local_config()
        from_admin = cfg.endpoint_url() if cfg else None
        if from_admin:
            return from_admin, "admin_runtime"
        return effective_base_url("custom", "CUSTOM_AI_BASE_URL", ""), base_url_source("custom", "CUSTOM_AI_BASE_URL")

    def base_url(self) -> str:
        return self.base_url_info()[0]

    def model_id(self) -> str:
        """The owner's model: the admin's local-runtime model identifier, else CUSTOM_AI_MODEL_ID,
        else the registry's default for Custom AI (an admin-created `ai_models` row) — never the
        catalogue's display placeholder."""
        cfg = self.local_config()
        if cfg and cfg.model_name:
            return cfg.model_name
        configured = os.environ.get("CUSTOM_AI_MODEL_ID", "").strip()
        if configured:
            return configured
        from_registry = get_model_registry().default_model_id("custom")
        return "" if from_registry in (None, "custom-configured") else str(from_registry)

    def own_model_name(self) -> str | None:
        """The model the local runtime serves, when the admin named one (see GemmaProvider.own_model_name)."""
        cfg = self.local_config()
        return cfg.model_name if self.is_local() and cfg and cfg.model_name else None

    def api_key(self) -> str:
        return effective_api_key("custom", "CUSTOM_AI_API_KEY")

    def declared_local(self) -> bool:
        """Did a person declare this a local runtime? (admin local-runtime config, or the env tag)."""
        cfg = self.local_config()
        if cfg and (cfg.active or cfg.host):
            return True
        return os.environ.get("CUSTOM_AI_SOURCE_TAG", "").strip().lower() == "local_model"

    def is_local(self) -> bool:
        """
        A local runtime is one a person declared as such, or one whose base URL's HOST is the
        loopback interface — so the common case (Ollama on localhost) needs no extra config. An
        explicit `CUSTOM_AI_SOURCE_TAG=hosted_api` still wins over the loopback inference.
        """
        if self.offline_mode():
            return True
        tag = os.environ.get("CUSTOM_AI_SOURCE_TAG", "").strip().lower()
        cfg = self.local_config()
        if (cfg and (cfg.enabled or cfg.host)) or tag == "local_model":
            return True
        if tag == "hosted_api":
            return False
        return is_loopback_url(self.base_url())

    def _endpoint_is_local_runtime(self) -> bool:
        """The configured endpoint is a runtime on this machine, or one a person explicitly named local."""
        cfg = self.local_config()
        if cfg and cfg.host:
            return True  # the admin pointed the local-runtime config at a host
        if os.environ.get("CUSTOM_AI_SOURCE_TAG", "").strip().lower() == "local_model":
            return True
        return is_loopback_url(self.base_url())

    def _offline_violation(self) -> bool:
        """Offline mode is on but the endpoint is not a local runtime (e.g. CUSTOM_AI_BASE_URL is remote)."""
        return self.offline_mode() and not self._endpoint_is_local_runtime()

    def is_configured(self) -> bool:
        # A local runtime legitimately has no API key. Requiring one was
        # the previous behaviour and it made the supported local path
        # impossible to configure.
        if not self.base_url() or not self.model_id():
            return False
        if self._offline_violation():
            return False
        return True if self.is_local() else bool(self.api_key())

    def missing_configuration(self) -> list[str]:
        missing: list[str] = []
        if not self.base_url():
            missing.append("CUSTOM_AI_BASE_URL")
        if not self.model_id():
            missing.append("CUSTOM_AI_MODEL_ID")
        if self._offline_violation():
            missing.append("a local runtime endpoint (offline mode is on, and the configured endpoint is not a local runtime)")
        elif not self.is_local() and not self.api_key():
            missing.append("CUSTOM_AI_API_KEY (not required for a local runtime)")
        return missing

    def source_tag(self) -> str:
        return "local_model" if self.is_local() else "hosted_api"

    def _headers(self) -> dict[str, str]:
        headers = {"Content-Type": "application/json"}
        key = self.api_key()
        if key:
            headers["Authorization"] = f"Bearer {key}"
        return headers

    # ---- inference -----------------------------------------------------

    async def complete_detailed(
        self, prompt: str, *, temperature: float = 0.2, model_id: str | None = None
    ) -> LocalChatResult:
        """Raw completion plus which model answered (a configured local fallback model may have)."""
        if not self.is_configured():
            raise RuntimeError(
                "Custom AI is not configured. Required: "
                + ", ".join(self.missing_configuration())
            )
        if self.is_local():
            cfg = self.local_config()
            return await local_chat(
                base_url=self.base_url(),
                model_name=model_id or self.model_id(),
                fallback_model_name=cfg.fallback_model_name if cfg else None,
                prompt=prompt,
                provider_label="Custom AI (local runtime)",
                api_key=self.api_key(),
                policy=effective_policy("custom"),
                temperature=temperature,
            )
        used = model_id or self.model_id()
        body = await post_json(
            f"{self.base_url()}/chat/completions",
            headers=self._headers(),
            payload={
                "model": used,
                "messages": [{"role": "user", "content": prompt}],
                "temperature": temperature,
            },
            provider_id="Custom AI",
            policy=effective_policy("custom"),
        )
        return LocalChatResult(extract_chat_content(body, "Custom AI"), used)

    async def complete(
        self, prompt: str, *, temperature: float = 0.2, model_id: str | None = None
    ) -> str:
        """Raw completion (the future agent orchestrator drives multi-turn tool-calling through it)."""
        return (await self.complete_detailed(prompt, temperature=temperature, model_id=model_id)).content

    async def reason(
        self, context: AnalysisContext, model_id: str | None = None
    ) -> ProviderReasoning:
        result = await self.complete_detailed(build_prompt(context), model_id=model_id)
        parsed = parse_reasoning_payload(result.content)
        return ProviderReasoning(
            direction=parsed["direction"],
            confidence=parsed["confidence"],
            reasoning_summary=parsed["reasoning_summary"],
            supporting_evidence=parsed["supporting_evidence"],
            contradicting_evidence=parsed["contradicting_evidence"],
            model_used=result.model_used if self.is_local() else None,
            model_note=result.fallback_note,
        )

    async def health_check(self) -> HealthResult:
        model_id = self.model_id() or "unset"
        if not self.is_configured():
            return HealthResult(
                ok=False,
                latency_ms=None,
                model_checked=model_id,
                detail="Not configured. Missing: " + ", ".join(self.missing_configuration()),
                transport="none",
            )
        started = time.perf_counter()
        transport = self.source_tag()
        if self.is_local():
            probe = await probe_runtime(self.base_url(), api_key=self.api_key(), timeout=5.0)
            if probe.status == "unreachable":
                return self._result(False, probe.latency_ms, model_id,
                                    f"Local runtime at {self.base_url()} is not reachable: {probe.detail}")
        try:
            await post_json(
                f"{self.base_url()}/chat/completions",
                headers=self._headers(),
                payload={
                    "model": model_id,
                    "messages": [{"role": "user", "content": "ping"}],
                    "max_tokens": 1,
                },
                provider_id="Custom AI",
                policy=TransportPolicy(timeout_seconds=15.0 if self.is_local() else 8.0, max_attempts=1),
                trust_env=not is_loopback_url(self.base_url()),
            )
        except Exception as err:  # noqa: BLE001
            return self._result(False, round((time.perf_counter() - started) * 1000, 2), model_id,
                                f"{type(err).__name__}: {str(err)[:200]}")
        return self._result(True, round((time.perf_counter() - started) * 1000, 2), model_id,
                            f"Endpoint reachable ({transport})")

    def _result(self, ok: bool, latency_ms: float | None, model_id: str, detail: str) -> HealthResult:
        transport = self.source_tag()
        return HealthResult(
            ok=ok,
            latency_ms=latency_ms,
            model_checked=model_id,
            detail=detail,
            transport=transport,  # type: ignore[arg-type]
            transports=[TransportHealth(transport, ok, latency_ms, model_id, detail)],  # type: ignore[arg-type]
        )


custom_ai_provider = CustomAIProvider()
