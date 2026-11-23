"""
Phase P4 — Gemma 4 and Custom AI running locally / offline, through the real provider classes and the
router, against an in-process OpenAI-compatible runtime over real sockets (tests/local_runtime_fake.py).
No database. See that module's docstring for what this does and does not prove.
"""

from __future__ import annotations

import asyncio
import json

import pytest

from app.providers import provider_settings as ps
from app.providers.base import AnalysisContext
from app.providers.local_runtime import LocalRuntimeConfig, LocalRuntimeUnreachableError
from app.providers.model_registry import get_model_registry

ENV = (
    "XAI_API_KEY", "GOOGLE_AI_API_KEY", "GEMMA_TRANSPORT", "GEMMA_LOCAL_BASE_URL", "GROK_MODEL_ID", "GEMMA_MODEL_ID",
    "CUSTOM_AI_BASE_URL", "CUSTOM_AI_MODEL_ID", "CUSTOM_AI_API_KEY", "CUSTOM_AI_SOURCE_TAG", "DATABASE_URL",
)


@pytest.fixture(autouse=True)
def _clean(monkeypatch):
    for name in ENV:
        monkeypatch.delenv(name, raising=False)
    yield


def _configure(provider: str, **kw):
    """Store a local-runtime config as the runtime-config loader would."""
    ps.set_overrides({**ps._overrides, provider: ps.ProviderOverrides(local_runtime=LocalRuntimeConfig(**kw))})


def _context() -> AnalysisContext:
    from app.indicators import compute_indicators, generate_synthetic_ohlcv

    bars = generate_synthetic_ohlcv("P4UNIT", 60)
    return AnalysisContext(symbol="P4UNIT", indicators=compute_indicators(bars),
                           last_bars=[{"timestamp": b.timestamp, "close": b.close} for b in bars[-5:]])


def _gemma():
    from app.providers.gemma_provider import GemmaProvider

    return GemmaProvider()


def _custom():
    from app.providers.custom_ai_provider import CustomAIProvider

    return CustomAIProvider()


class _SdkError(Exception):
    def __init__(self, code: int, message: str = "boom"):
        super().__init__(message)
        self.code = code


class FakeGenaiClient:
    """Stands in for google-genai's client: `aio.models.generate_content` / `.list`."""

    def __init__(self, script):
        self.script = list(script)  # each item: an exception to raise, or a response text
        self.calls = 0
        outer = self

        class _Resp:
            def __init__(self, text):
                self.text = text

        class _Models:
            async def generate_content(self, model, contents):
                outer.calls += 1
                item = outer.script.pop(0) if outer.script else outer.script_default
                if isinstance(item, BaseException):
                    raise item
                if item == "HANG":
                    await asyncio.sleep(30)
                return _Resp(item)

        class _Aio:
            models = _Models()

        self.aio = _Aio()
        self.script_default = json.dumps({"direction": "LONG", "confidence": 61, "reasoning_summary": "hosted", "supporting_evidence": ["rsi14"]})


def _use_hosted_client(monkeypatch, client):
    from app.providers.gemma_provider import GemmaProvider

    monkeypatch.setattr(GemmaProvider, "_new_client", lambda self, api_key: client)


def _forbid_hosted_client(monkeypatch):
    from app.providers.gemma_provider import GemmaProvider

    def boom(self, api_key):  # noqa: ANN001
        raise AssertionError("a hosted (Google) client was constructed")

    monkeypatch.setattr(GemmaProvider, "_new_client", boom)


# --------------------------------------------------------------------------
# Gemma 4 — which transport answers
# --------------------------------------------------------------------------


def test_gemma_is_hosted_by_default():
    g = _gemma()
    assert g.transport() == "hosted_api" and g.transport_source() == "default" and g.is_configured() is False
    assert g.missing_configuration() == ["GOOGLE_AI_API_KEY"]


def test_enabling_local_inference_in_the_admin_config_switches_the_transport():
    _configure("gemma", enabled=True)
    g = _gemma()
    assert (g.transport(), g.transport_source()) == ("local_model", "admin_enabled")
    assert g.is_configured() is True and g.missing_configuration() == []  # a local runtime needs no key


@pytest.mark.parametrize("value", ["local", "LOCAL", "local_model", "offline"])
def test_the_environment_can_select_the_local_transport(monkeypatch, value):
    monkeypatch.setenv("GEMMA_TRANSPORT", value)
    assert (_gemma().transport(), _gemma().transport_source()) == ("local_model", "environment")


@pytest.mark.parametrize("value", ["hosted", "hosted_api", "google", "HOSTED"])
def test_the_environment_can_select_hosted_even_when_local_is_enabled(monkeypatch, value):
    _configure("gemma", enabled=True)
    monkeypatch.setenv("GEMMA_TRANSPORT", value)
    assert (_gemma().transport(), _gemma().transport_source()) == ("hosted_api", "environment")  # env wins over "enabled"


def test_offline_mode_is_a_hard_constraint_that_beats_the_environment(monkeypatch):
    _configure("gemma", offline_mode=True)
    monkeypatch.setenv("GEMMA_TRANSPORT", "hosted")
    monkeypatch.setenv("GOOGLE_AI_API_KEY", "g" * 20)
    g = _gemma()
    assert (g.transport(), g.transport_source(), g.offline_mode()) == ("local_model", "admin_offline_mode", True)


def test_the_local_base_url_precedence_chain(monkeypatch):
    g = _gemma()
    assert g.local_base_url_info() == ("http://localhost:11434/v1", "default")
    monkeypatch.setenv("GEMMA_LOCAL_BASE_URL", "http://env.lan:1111/v1/")
    assert g.local_base_url_info() == ("http://env.lan:1111/v1", "environment")
    ps.set_overrides({"gemma": ps.ProviderOverrides(base_url="http://override.lan:2222/v1")})
    assert g.local_base_url_info() == ("http://override.lan:2222/v1", "admin_override")
    _configure("gemma", host="runtime.lan", port=3333)
    assert g.local_base_url_info() == ("http://runtime.lan:3333/v1", "admin_runtime")
    _configure("gemma", enabled=True, runtime="vllm")          # active + a runtime with a known port
    assert g.local_base_url() == "http://localhost:8000/v1"


def test_the_runtimes_own_model_name_replaces_the_registry_model_only_for_local():
    assert _gemma().own_model_name() is None
    _configure("gemma", enabled=True, model_name="gemma3:4b")
    assert _gemma().own_model_name() == "gemma3:4b"
    _configure("gemma", model_name="gemma3:4b")  # configured but not enabled: still hosted, still the registry's model
    assert _gemma().own_model_name() is None


def test_local_configured_means_there_is_a_runtime_to_report_on(monkeypatch):
    assert _gemma().local_configured() is False
    monkeypatch.setenv("GEMMA_LOCAL_BASE_URL", "http://x:1/v1")
    assert _gemma().local_configured() is True
    monkeypatch.delenv("GEMMA_LOCAL_BASE_URL")
    _configure("gemma", host="runtime.lan")
    assert _gemma().local_configured() is True


# --------------------------------------------------------------------------
# Gemma 4 — local inference, end to end through the router
# --------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_a_local_gemma_answer_is_tagged_local_model_and_names_the_runtimes_model(fake_runtime):
    from app.providers.registry import execute_provider, source_tag_for

    _configure("gemma", enabled=True, host="127.0.0.1", port=fake_runtime.port, model_name="gemma3:4b")
    fake_runtime.models = ["gemma3:4b"]
    result = await execute_provider("gemma", _context(), allow_fallback=False)
    assert (result.provider_id, result.source_tag, result.model_id, result.fell_back) == ("gemma", "local_model", "gemma3:4b", False)
    assert source_tag_for("gemma") == "local_model"
    assert fake_runtime.chat_requests()[0]["body"]["model"] == "gemma3:4b"
    assert result.reasoning.direction == "LONG" and result.reasoning.confidence == 64


@pytest.mark.asyncio
async def test_the_google_key_is_never_sent_to_a_local_runtime(fake_runtime, monkeypatch):
    from app.providers.registry import execute_provider

    monkeypatch.setenv("GOOGLE_AI_API_KEY", "AIza-super-secret-key")
    _configure("gemma", enabled=True, host="127.0.0.1", port=fake_runtime.port)
    await execute_provider("gemma", _context(), allow_fallback=False)
    assert all(r["auth"] is None for r in fake_runtime.requests)  # not on the probe, not on the chat


@pytest.mark.asyncio
async def test_the_local_model_bypasses_registry_selection_and_substitution(fake_runtime):
    from app.providers.registry import execute_provider

    get_model_registry().get("gemma", "gemma-4-4b-it").status = "retired"  # the REGISTRY's model is gone...
    _configure("gemma", enabled=True, host="127.0.0.1", port=fake_runtime.port, model_name="gemma3:4b")
    result = await execute_provider("gemma", _context(), allow_fallback=False)
    assert result.model_id == "gemma3:4b" and result.model_note is None  # ...which is irrelevant to a runtime's own model


@pytest.mark.asyncio
async def test_without_a_runtime_model_name_the_registry_model_is_sent(fake_runtime):
    from app.providers.registry import execute_provider

    _configure("gemma", enabled=True, host="127.0.0.1", port=fake_runtime.port)
    result = await execute_provider("gemma", _context(), allow_fallback=False)
    assert result.model_id == "gemma-4-4b-it" and fake_runtime.chat_requests()[0]["body"]["model"] == "gemma-4-4b-it"


@pytest.mark.asyncio
async def test_a_configured_fallback_model_answers_and_the_result_says_so(fake_runtime):
    from app.providers.registry import execute_provider

    fake_runtime.missing = {"gemma3:12b"}
    _configure("gemma", enabled=True, host="127.0.0.1", port=fake_runtime.port, model_name="gemma3:12b", fallback_model_name="gemma3:4b")
    result = await execute_provider("gemma", _context(), allow_fallback=False)
    assert result.model_id == "gemma3:4b" and result.source_tag == "local_model" and result.fell_back is False
    assert "'gemma3:12b' is not available" in result.model_note


@pytest.mark.asyncio
async def test_an_unreachable_runtime_is_a_controlled_error_never_a_pretence(fake_runtime):
    from app.providers.circuit_breaker import get_circuit_breakers
    from app.providers.registry import execute_provider

    _configure("gemma", enabled=True, host="127.0.0.1", port=fake_runtime.port)
    fake_runtime.stop()
    with pytest.raises(LocalRuntimeUnreachableError) as raised:
        await execute_provider("gemma", _context(), allow_fallback=False)
    assert "not reachable" in str(raised.value)
    degraded = await execute_provider("gemma", _context(), allow_fallback=True)
    # single-provider mode degrades to mock and says so: tagged "fallback", never "local_model"
    assert (degraded.provider_id, degraded.source_tag, degraded.fell_back) == ("mock", "fallback", True)
    assert "not reachable" in degraded.fallback_reason
    assert (await get_circuit_breakers().snapshot("gemma")).total_failures == 2  # an outage IS a failure


@pytest.mark.asyncio
async def test_a_dead_runtime_trips_the_breaker_quickly(fake_runtime):
    from app.providers.circuit_breaker import CircuitBreakerOpen
    from app.providers.registry import execute_provider

    _configure("gemma", enabled=True, host="127.0.0.1", port=fake_runtime.port)
    fake_runtime.stop()
    for _ in range(5):
        with pytest.raises(LocalRuntimeUnreachableError):
            await execute_provider("gemma", _context(), allow_fallback=False)
    with pytest.raises(CircuitBreakerOpen):
        await execute_provider("gemma", _context(), allow_fallback=False)


@pytest.mark.asyncio
async def test_a_comparison_reports_an_unreachable_runtime_as_its_own_reason_code(fake_runtime):
    from app.comparison import run_comparison
    from app.indicators import compute_indicators, generate_synthetic_ohlcv

    bars = generate_synthetic_ohlcv("P4CMP", 60)
    _configure("gemma", enabled=True, host="127.0.0.1", port=fake_runtime.port)
    fake_runtime.stop()
    slots = await run_comparison(["mock", "gemma"], "P4CMP", compute_indicators(bars),
                                 [{"timestamp": b.timestamp, "close": b.close} for b in bars[-5:]],
                                 lambda pid: f"{pid}-m", False, bars[-1].timestamp, False)
    by_id = {s.providerId: s for s in slots}
    assert by_id["mock"].outcome == "ok"
    assert (by_id["gemma"].outcome, by_id["gemma"].reasonCode) == ("unavailable", "runtime_unreachable")


# --------------------------------------------------------------------------
# Gemma 4 — hosted transport parity (timeouts / retries) and offline mode
# --------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_the_hosted_transport_retries_transient_google_errors(monkeypatch):
    monkeypatch.setenv("GOOGLE_AI_API_KEY", "g" * 20)
    real_sleep = asyncio.sleep  # `app.providers.transport.asyncio` IS the asyncio module: patching it patches every sleep
    monkeypatch.setattr("app.providers.transport.asyncio.sleep", lambda d: real_sleep(0))
    client = FakeGenaiClient([_SdkError(503), _SdkError(429)])
    _use_hosted_client(monkeypatch, client)
    reasoning = await _gemma().reason(_context())
    assert client.calls == 3 and reasoning.reasoning_summary == "hosted"
    assert reasoning.model_used is None  # a hosted answer needs no model override


@pytest.mark.asyncio
async def test_the_admin_retry_override_applies_to_the_hosted_transport(monkeypatch):
    monkeypatch.setenv("GOOGLE_AI_API_KEY", "g" * 20)
    ps.set_overrides({"gemma": ps.ProviderOverrides(retry_count=0)})
    client = FakeGenaiClient([_SdkError(503)])
    _use_hosted_client(monkeypatch, client)
    with pytest.raises(_SdkError):
        await _gemma().reason(_context())
    assert client.calls == 1  # retry_count=0 means exactly one attempt


@pytest.mark.asyncio
async def test_a_hung_hosted_call_is_cut_off_by_the_timeout(monkeypatch):
    monkeypatch.setenv("GOOGLE_AI_API_KEY", "g" * 20)
    ps.set_overrides({"gemma": ps.ProviderOverrides(timeout_ms=100, retry_count=0)})
    client = FakeGenaiClient(["HANG"])
    _use_hosted_client(monkeypatch, client)
    started = asyncio.get_event_loop().time()
    with pytest.raises(TimeoutError):
        await _gemma().reason(_context())
    assert asyncio.get_event_loop().time() - started < 3  # before P4 this waited on Google indefinitely


@pytest.mark.asyncio
async def test_permanent_hosted_errors_are_not_retried(monkeypatch):
    monkeypatch.setenv("GOOGLE_AI_API_KEY", "g" * 20)
    client = FakeGenaiClient([_SdkError(400, "invalid argument"), _SdkError(400, "invalid argument")])
    _use_hosted_client(monkeypatch, client)
    with pytest.raises(_SdkError):
        await _gemma().reason(_context())
    assert client.calls == 1


@pytest.mark.asyncio
async def test_a_hosted_model_not_found_retires_the_model_without_retrying(monkeypatch):
    monkeypatch.setenv("GOOGLE_AI_API_KEY", "g" * 20)
    client = FakeGenaiClient([_SdkError(404, "models/gemma-4-4b-it is not found for API version v1beta")])
    _use_hosted_client(monkeypatch, client)
    with pytest.raises(_SdkError):
        await _gemma().reason(_context())
    assert client.calls == 1 and get_model_registry().get("gemma", "gemma-4-4b-it").status == "retired"


@pytest.mark.asyncio
async def test_an_empty_hosted_response_is_an_error(monkeypatch):
    monkeypatch.setenv("GOOGLE_AI_API_KEY", "g" * 20)
    _use_hosted_client(monkeypatch, FakeGenaiClient(["   "]))
    with pytest.raises(RuntimeError, match="empty response"):
        await _gemma().reason(_context())


@pytest.mark.asyncio
async def test_offline_mode_never_constructs_a_hosted_client(fake_runtime, monkeypatch):
    from app.providers.registry import execute_provider

    _forbid_hosted_client(monkeypatch)
    monkeypatch.setenv("GOOGLE_AI_API_KEY", "g" * 20)
    monkeypatch.setenv("GEMMA_TRANSPORT", "hosted")
    _configure("gemma", offline_mode=True, host="127.0.0.1", port=fake_runtime.port)
    result = await execute_provider("gemma", _context(), allow_fallback=False)
    assert result.source_tag == "local_model"
    health = await _gemma().health_check()
    hosted = next(t for t in health.transports if t.transport == "hosted_api")
    assert hosted.probed is False and "offline mode" in hosted.detail
    assert await _gemma().list_available_models() is None          # the availability poll makes no Google call either
    assert (await _gemma().probe("hosted_api")).probed is False
    with pytest.raises(RuntimeError, match="offline mode"):
        await _gemma()._reason_hosted(_context(), "gemma-4-4b-it")   # the hard guard behind the transport rule


@pytest.mark.asyncio
async def test_the_hosted_model_list_is_never_read_in_offline_mode_even_if_the_transport_were_inconsistent(monkeypatch):
    """Defence in depth behind the transport rule: the guard itself, with the transport forced to 'hosted'."""
    from app.providers.gemma_provider import GemmaProvider

    constructed: list[str] = []

    class _Exploding:
        class aio:  # noqa: N801
            class models:  # noqa: N801
                @staticmethod
                async def list():
                    raise RuntimeError("must not be reached")

    def record(self, api_key):  # noqa: ANN001
        constructed.append(api_key)
        return _Exploding()

    monkeypatch.setattr(GemmaProvider, "_new_client", record)
    monkeypatch.setenv("GOOGLE_AI_API_KEY", "g" * 20)
    _configure("gemma", offline_mode=True)
    monkeypatch.setattr(GemmaProvider, "transport", lambda self: "hosted_api")  # a state the guard must survive
    assert await _gemma().list_available_models() is None
    assert constructed == [], "a hosted client was constructed while offline mode was on"


# --------------------------------------------------------------------------
# Gemma 4 — health reports both transports (Passage 1 §10)
# --------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_health_reports_hosted_and_local_and_the_top_level_follows_the_transport_in_use(fake_runtime, monkeypatch):
    monkeypatch.setenv("GOOGLE_AI_API_KEY", "g" * 20)
    _use_hosted_client(monkeypatch, FakeGenaiClient(["pong"]))
    _configure("gemma", enabled=True, host="127.0.0.1", port=fake_runtime.port, model_name="gemma3:4b")
    fake_runtime.models = ["gemma3:4b"]
    health = await _gemma().health_check()
    by_transport = {t.transport: t for t in health.transports}
    assert set(by_transport) == {"hosted_api", "local_model"} and all(t.ok and t.probed for t in by_transport.values())
    assert (health.transport, health.ok, health.model_checked) == ("local_model", True, "gemma3:4b")  # local is in use
    assert by_transport["hosted_api"].model_checked == "gemma-4-4b-it"
    assert "answered" in by_transport["local_model"].detail


@pytest.mark.asyncio
async def test_the_top_level_health_is_the_active_transports_even_when_the_other_is_down(fake_runtime, monkeypatch):
    monkeypatch.setenv("GOOGLE_AI_API_KEY", "g" * 20)
    _use_hosted_client(monkeypatch, FakeGenaiClient([_SdkError(500, "google is down")]))
    _configure("gemma", enabled=True, host="127.0.0.1", port=fake_runtime.port)
    health = await _gemma().health_check()
    assert health.ok is True and health.transport == "local_model"
    assert {t.transport: t.ok for t in health.transports} == {"hosted_api": False, "local_model": True}


@pytest.mark.asyncio
async def test_a_stopped_runtime_is_reported_unhealthy_not_healthy(fake_runtime):
    _configure("gemma", enabled=True, host="127.0.0.1", port=fake_runtime.port)
    fake_runtime.stop()
    health = await _gemma().health_check()
    assert health.ok is False and health.transport == "local_model" and "not reachable" in health.detail


@pytest.mark.asyncio
async def test_a_reachable_runtime_whose_model_is_missing_is_unhealthy_with_the_reason(fake_runtime):
    fake_runtime.missing = {"gemma-4-4b-it"}
    _configure("gemma", enabled=True, host="127.0.0.1", port=fake_runtime.port)
    health = await _gemma().health_check()
    assert health.ok is False and "reachable but the model did not answer" in health.detail


@pytest.mark.asyncio
async def test_hosted_only_health_when_no_local_runtime_is_configured(monkeypatch):
    monkeypatch.setenv("GOOGLE_AI_API_KEY", "g" * 20)
    _use_hosted_client(monkeypatch, FakeGenaiClient(["pong"]))
    health = await _gemma().health_check()
    assert [t.transport for t in health.transports] == ["hosted_api"] and health.transport == "hosted_api"
    monkeypatch.delenv("GOOGLE_AI_API_KEY")
    health = await _gemma().health_check()
    assert health.ok is False and health.transport == "none" and "GOOGLE_AI_API_KEY is not set" in health.detail


@pytest.mark.asyncio
async def test_an_unconfigured_hosted_transport_is_listed_as_not_probed_rather_than_omitted(fake_runtime):
    _configure("gemma", enabled=True, host="127.0.0.1", port=fake_runtime.port)
    health = await _gemma().health_check()
    hosted = next(t for t in health.transports if t.transport == "hosted_api")
    assert hosted.probed is False and "GOOGLE_AI_API_KEY is not set" in hosted.detail
    assert health.ok is True and health.transport == "local_model"  # the transport in use is what the top level says


@pytest.mark.asyncio
async def test_a_single_transport_can_be_probed_by_name(fake_runtime, monkeypatch):
    monkeypatch.setenv("GOOGLE_AI_API_KEY", "g" * 20)
    _use_hosted_client(monkeypatch, FakeGenaiClient(["pong"]))
    _configure("gemma", host="127.0.0.1", port=fake_runtime.port)
    assert (await _gemma().probe("hosted_api")).ok is True
    assert (await _gemma().probe("local_model")).ok is True


# --------------------------------------------------------------------------
# Gemma 4 naming (the Correction Prompt's hard rule)
# --------------------------------------------------------------------------


def test_gemini_is_never_a_provider_name_id_or_label(monkeypatch):
    from app.providers.registry import list_providers, provider_ids

    monkeypatch.setenv("GOOGLE_AI_API_KEY", "g" * 20)
    assert "gemini" not in " ".join(provider_ids()).lower()
    text = json.dumps(list_providers()).lower()
    assert "gemini" not in text
    gemma = next(p for p in list_providers() if p["id"] == "gemma")
    assert gemma["displayName"] == "Gemma 4" and "gemma-4" in json.dumps(gemma["models"])
    assert _gemma().id == "gemma" and _gemma().display_name == "Gemma 4"


# --------------------------------------------------------------------------
# The public provider list's offline block
# --------------------------------------------------------------------------


def test_the_provider_list_renders_grok_offline_as_unavailable_and_reports_the_others(monkeypatch):
    from app.providers.registry import list_providers

    rows = {p["id"]: p for p in list_providers()}
    assert rows["grok"]["offline"] == {"available": False, "enabled": False, "offlineMode": False,
                                      "transport": "hosted_api", "reason": "Unavailable — hosted API only"}
    assert rows["grok"]["offlineStatus"] == "Unavailable — hosted API only"
    assert rows["gemma"]["offline"]["available"] is True and rows["gemma"]["offline"]["enabled"] is False
    _configure("gemma", offline_mode=True)
    gemma = {p["id"]: p for p in list_providers()}["gemma"]["offline"]
    assert (gemma["enabled"], gemma["offlineMode"], gemma["transport"]) == (True, True, "local_model")
    assert rows["mock"]["offline"]["available"] is True
    text = json.dumps(list_providers())
    assert "127.0.0.1" not in text and "modelPath" not in text  # the public list reveals no host or path


# --------------------------------------------------------------------------
# Custom AI
# --------------------------------------------------------------------------


@pytest.mark.parametrize(
    "url,local",
    [("http://localhost:11434/v1", True), ("http://127.0.0.1:8080/v1", True), ("http://[::1]:8080/v1", True),
     ("https://localhost.evil.example/v1", False), ("https://api.example.com/v1?h=localhost", False),
     ("https://127.0.0.1.evil.example/v1", False), ("http://192.168.1.20:8080/v1", False)],
)
def test_custom_ai_decides_locality_from_the_hostname(monkeypatch, url, local):
    monkeypatch.setenv("CUSTOM_AI_BASE_URL", url)
    monkeypatch.setenv("CUSTOM_AI_MODEL_ID", "m")
    c = _custom()
    assert c.is_local() is local and c.source_tag() == ("local_model" if local else "hosted_api")
    assert c.is_configured() is local  # only a genuinely local runtime is allowed to go without a key
    if not local:
        assert any("CUSTOM_AI_API_KEY" in m for m in c.missing_configuration())
        monkeypatch.setenv("CUSTOM_AI_API_KEY", "k" * 12)
        assert c.is_configured() is True and c.source_tag() == "hosted_api"


def test_a_person_can_declare_a_lan_runtime_local(monkeypatch):
    monkeypatch.setenv("CUSTOM_AI_BASE_URL", "http://192.168.1.20:8080/v1")
    monkeypatch.setenv("CUSTOM_AI_MODEL_ID", "m")
    assert _custom().is_local() is False
    monkeypatch.setenv("CUSTOM_AI_SOURCE_TAG", "local_model")
    assert _custom().is_local() is True and _custom().is_configured() is True
    monkeypatch.setenv("CUSTOM_AI_SOURCE_TAG", "hosted_api")  # an explicit hosted tag beats the loopback inference
    monkeypatch.setenv("CUSTOM_AI_BASE_URL", "http://localhost:1/v1")
    assert _custom().is_local() is False
    monkeypatch.delenv("CUSTOM_AI_SOURCE_TAG")
    monkeypatch.delenv("CUSTOM_AI_BASE_URL")
    _configure("custom", enabled=True, host="192.168.1.20", port=8080, model_name="my-llama")
    c = _custom()
    assert (c.is_local(), c.base_url(), c.model_id(), c.is_configured()) == (True, "http://192.168.1.20:8080/v1", "my-llama", True)


def test_custom_models_resolve_admin_then_environment_then_registry(monkeypatch):
    assert _custom().model_id() == ""
    get_model_registry().load_rows([])  # no-op: an empty list still marks the registry loaded
    monkeypatch.setenv("CUSTOM_AI_MODEL_ID", "env-model")
    assert _custom().model_id() == "env-model"
    _configure("custom", enabled=True, model_name="admin-model")
    assert _custom().model_id() == "admin-model" and _custom().own_model_name() == "admin-model"


def test_offline_mode_refuses_a_remote_custom_endpoint(monkeypatch):
    monkeypatch.setenv("CUSTOM_AI_BASE_URL", "https://api.example.com/v1")
    monkeypatch.setenv("CUSTOM_AI_MODEL_ID", "m")
    monkeypatch.setenv("CUSTOM_AI_API_KEY", "k" * 12)
    assert _custom().is_configured() is True
    _configure("custom", offline_mode=True)
    c = _custom()
    assert c.is_configured() is False and c.is_local() is True
    assert any("offline mode is on" in m for m in c.missing_configuration())


@pytest.mark.parametrize("how", ["loopback", "admin_host", "env_tag"])
def test_offline_mode_accepts_a_genuinely_local_custom_endpoint(monkeypatch, how):
    monkeypatch.setenv("CUSTOM_AI_MODEL_ID", "m")
    if how == "loopback":
        monkeypatch.setenv("CUSTOM_AI_BASE_URL", "http://127.0.0.1:8080/v1")
        _configure("custom", offline_mode=True)
    elif how == "admin_host":
        _configure("custom", offline_mode=True, host="192.168.1.20", port=8080)
    else:
        monkeypatch.setenv("CUSTOM_AI_BASE_URL", "http://192.168.1.20:8080/v1")
        monkeypatch.setenv("CUSTOM_AI_SOURCE_TAG", "local_model")
        _configure("custom", offline_mode=True)
    assert _custom().is_configured() is True


@pytest.mark.asyncio
async def test_custom_ai_runs_locally_without_a_key_and_names_the_model(fake_runtime, monkeypatch):
    from app.providers.registry import execute_provider

    _configure("custom", enabled=True, host="127.0.0.1", port=fake_runtime.port, model_name="my-llama")
    result = await execute_provider("custom", _context(), allow_fallback=False)
    assert (result.provider_id, result.source_tag, result.model_id) == ("custom", "local_model", "my-llama")
    assert fake_runtime.chat_requests()[0]["auth"] is None


@pytest.mark.asyncio
async def test_custom_ai_sends_its_own_key_to_a_runtime_that_wants_one(fake_runtime, monkeypatch):
    fake_runtime.require_key = "runtime-key"
    monkeypatch.setenv("CUSTOM_AI_API_KEY", "runtime-key")
    _configure("custom", enabled=True, host="127.0.0.1", port=fake_runtime.port, model_name="m")
    assert (await _custom().reason(_context())).direction == "LONG"
    assert fake_runtime.chat_requests()[0]["auth"] == "Bearer runtime-key"


@pytest.mark.asyncio
async def test_custom_ai_uses_the_fallback_model_and_reports_it(fake_runtime):
    fake_runtime.missing = {"big"}
    _configure("custom", enabled=True, host="127.0.0.1", port=fake_runtime.port, model_name="big", fallback_model_name="small")
    reasoning = await _custom().reason(_context())
    assert (reasoning.model_used, "fallback model 'small'" in reasoning.model_note) == ("small", True)


@pytest.mark.asyncio
async def test_custom_ai_reports_an_unreachable_runtime_and_does_not_spend_retries(fake_runtime):
    _configure("custom", enabled=True, host="127.0.0.1", port=fake_runtime.port, model_name="m")
    fake_runtime.stop()
    with pytest.raises(LocalRuntimeUnreachableError):
        await _custom().reason(_context())
    health = await _custom().health_check()
    assert health.ok is False and health.transport == "local_model" and "not reachable" in health.detail
    assert [t.transport for t in health.transports] == ["local_model"]


@pytest.mark.asyncio
async def test_custom_ai_health_is_ok_for_a_live_local_runtime(fake_runtime):
    _configure("custom", enabled=True, host="127.0.0.1", port=fake_runtime.port, model_name="m")
    health = await _custom().health_check()
    assert (health.ok, health.transport, health.model_checked) == (True, "local_model", "m")


@pytest.mark.asyncio
async def test_a_hosted_custom_endpoint_still_works_and_reports_no_model_override(monkeypatch):
    import app.providers.custom_ai_provider as cp

    monkeypatch.setenv("CUSTOM_AI_BASE_URL", "https://api.example.com/v1")
    monkeypatch.setenv("CUSTOM_AI_MODEL_ID", "hosted-model")
    monkeypatch.setenv("CUSTOM_AI_API_KEY", "k" * 12)
    seen = {}

    async def fake_post(url, *, headers, payload, provider_id, policy=None, trust_env=True):  # noqa: ANN001
        seen.update(url=url, auth=headers.get("Authorization"), model=payload["model"], trust_env=trust_env)
        return {"choices": [{"message": {"content": json.dumps({"direction": None, "confidence": None, "reasoning_summary": "no setup", "supporting_evidence": []})}}]}

    monkeypatch.setattr(cp, "post_json", fake_post)
    reasoning = await _custom().reason(_context())
    assert seen == {"url": "https://api.example.com/v1/chat/completions", "auth": "Bearer " + "k" * 12, "model": "hosted-model", "trust_env": True}
    assert reasoning.model_used is None


@pytest.mark.asyncio
async def test_an_unconfigured_custom_provider_refuses_to_complete():
    with pytest.raises(RuntimeError, match="not configured"):
        await _custom().complete("hi")
