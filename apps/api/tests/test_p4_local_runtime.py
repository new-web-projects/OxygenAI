"""
Phase P4 — `providers/local_runtime.py` and the transport changes under it. No database.

The probing and chat tests talk to a REAL HTTP server on 127.0.0.1 (tests/local_runtime_fake.py), so
"connection refused" is the genuine article. That proves the application's handling of the
OpenAI-compatible protocol and of runtime failure modes; it does not prove that llama.cpp, Ollama,
vLLM, LiteRT-LM or MLX behave the same — none of them exist in the development sandbox.
"""

from __future__ import annotations

import asyncio
import time

import pytest

import app.providers.local_runtime as lr
from app.providers.local_runtime import (
    OFFLINE_UNAVAILABLE_REASON,
    RUNTIME_CATALOG,
    LocalRuntimeConfig,
    LocalRuntimeUnreachableError,
    cached_probe,
    estimate_resources,
    get_runtime,
    invalidate_probe_cache,
    is_loopback_host,
    is_loopback_url,
    launch_hint,
    local_chat,
    model_availability,
    parse_model_size,
    probe_runtime,
    validate_config,
    validate_host,
)
from app.providers.transport import ProviderTransportError, TransportPolicy, retry_sdk_call

FAST = TransportPolicy(timeout_seconds=2.0, max_attempts=2, base_backoff_seconds=0.01, max_backoff_seconds=0.02)


# --------------------------------------------------------------------------
# Catalog (Passage 1 §4.4.1)
# --------------------------------------------------------------------------


def test_every_runtime_of_the_blueprint_table_is_in_the_catalog_with_its_classification():
    by_id = {r.id: r for r in RUNTIME_CATALOG}
    assert len(by_id) == len(RUNTIME_CATALOG) == 11  # unique ids
    google = "Officially documented by Google"
    partner = "Official day-one launch partner (third-party project)"
    assert by_id["llama.cpp"].classification == google and by_id["mlx"].classification == google
    assert by_id["litert-lm"].classification == "Officially documented by Google (Google's own runtime)"
    for rid in ("vllm", "ollama", "transformers", "sglang", "nvidia-nim", "lm-studio", "docker"):
        assert by_id[rid].classification == partner, rid
    assert by_id["unsloth"].classification == "Community / third-party"


def test_recommendations_and_constraints_follow_the_blueprint():
    by_id = {r.id: r for r in RUNTIME_CATALOG}
    assert {r for r, d in by_id.items() if d.tier == "recommended"} == {"llama.cpp", "mlx", "vllm"}
    assert by_id["ollama"].tier == "supported" and by_id["litert-lm"].tier == "supported"
    assert {r for r, d in by_id.items() if d.tier == "alternate"} == {"sglang", "nvidia-nim", "lm-studio", "docker"}
    assert by_id["mlx"].platforms == ("apple_silicon",)                       # "Apple Silicon only"
    assert by_id["litert-lm"].max_model_b == 4.0                              # "E2B and E4B only"
    assert all(not d.platforms for r, d in by_id.items() if r != "mlx")
    # a library and a fine-tuning toolkit are listed (the classification requirement) but cannot serve the transport
    assert {r for r, d in by_id.items() if not d.selectable} == {"transformers", "unsloth"}
    assert [r for r, d in by_id.items() if d.ignores_model_field] == ["llama.cpp"]


def test_ports_are_only_stated_where_the_projects_default_is_known():
    ports = {r.id: r.default_port for r in RUNTIME_CATALOG}
    assert ports["ollama"] == 11434 and ports["vllm"] == 8000 and ports["llama.cpp"] == 8080
    for unverified in ("litert-lm", "nvidia-nim", "docker", "transformers", "unsloth"):
        assert ports[unverified] is None, unverified  # an invented default would be worse than none


def test_get_runtime_lookup():
    assert get_runtime("vllm").display_name.startswith("vLLM")
    assert get_runtime("nope") is None and get_runtime(None) is None


# --------------------------------------------------------------------------
# Hosts and URLs
# --------------------------------------------------------------------------


@pytest.mark.parametrize("host", ["localhost", "127.0.0.1", "::1", "192.168.1.20", "10.0.0.5", "gpu-box.lan",
                                  "example.com", "a.b-c.example", "[::1]", "2001:db8::1"])
def test_valid_hosts(host):
    assert validate_host(host) is None


@pytest.mark.parametrize(
    "host,fragment",
    [
        ("", "empty"), (" x", "whitespace"), ("http://x", "bare hostname"), ("x/y", "bare hostname"),
        ("user@x", "bare hostname"), ("x:8080", "IPv6"), ("0.0.0.0", "not an address"), ("::", "not an address"),
        ("169.254.169.254", "metadata"), ("fe80::1", "link-local"), ("224.0.0.1", "multicast"),
        ("::ffff:169.254.169.254", "metadata"), ("2852039166", "dotted-quad"), ("0xA9FEA9FE", "dotted-quad"),
        ("-bad.example", "hostname"), (("a" * 64) + ".com", "hostname"), ("a..b", "hostname"),
    ],
)
def test_invalid_hosts(host, fragment):
    assert fragment in (validate_host(host) or "")


@pytest.mark.parametrize(
    "host,expected",
    [("localhost", True), ("LOCALHOST", True), ("foo.localhost", True), ("127.0.0.1", True), ("127.9.9.9", True),
     ("::1", True), ("[::1]", True), ("0.0.0.0", True), ("::ffff:127.0.0.1", True),
     ("192.168.1.20", False), ("10.0.0.5", False), ("example.com", False), ("localhost.evil.example", False),
     ("127.0.0.1.evil.example", False), ("notlocalhost", False), ("", False), (None, False)],
)
def test_loopback_detection_parses_the_host(host, expected):
    assert is_loopback_host(host) is expected


@pytest.mark.parametrize(
    "url,expected",
    [("http://localhost:11434/v1", True), ("http://127.0.0.1:8080/v1", True), ("http://[::1]:8080/v1", True),
     ("https://localhost.evil.example/v1", False),                    # the substring bug
     ("https://api.example.com/v1?proxy=localhost", False),           # "localhost" in the query
     ("https://api.example.com/localhost/v1", False),                 # ... or the path
     ("https://user:localhost@api.example.com/v1", False),            # ... or the userinfo
     ("http://192.168.1.20:8080/v1", False), ("", False), (None, False), ("not a url", False)],
)
def test_loopback_urls_are_judged_by_hostname_not_by_substring(url, expected):
    assert is_loopback_url(url) is expected


# --------------------------------------------------------------------------
# Model size parsing and resource estimate
# --------------------------------------------------------------------------


@pytest.mark.parametrize(
    "name,total,active,effective",
    [("gemma-4-4b-it", 4.0, None, None), ("gemma-4-12b-it", 12.0, None, None),
     ("gemma-4-26b-a4b-it", 26.0, 4.0, None), ("gemma-4-31b-it", 31.0, None, None),
     ("gemma-4-e4b", None, None, 4.0), ("gemma-4-E2B-it", None, None, 2.0),
     ("llama3.1:70b-instruct-q4_K_M", 70.0, None, None), ("qwen2.5:0.5b", 0.5, None, None),
     ("mistral-7b", 7.0, None, None), ("model-8bit", None, None, None), ("q4_K_M", None, None, None),
     ("custom-configured", None, None, None), ("", None, None, None), (None, None, None, None)],
)
def test_parse_model_size(name, total, active, effective):
    size = parse_model_size(name)
    assert (size.total_b, size.active_b, size.effective_b) == (total, active, effective)


def _cfg(**kw):
    return LocalRuntimeConfig(**kw)


def test_resource_estimate_is_parameters_times_bits_over_eight_plus_headroom():
    est = estimate_resources(_cfg(model_name="gemma-4-12b-it", quantization="bf16"))
    assert (est["parametersB"], est["bitsPerWeight"], est["weightsGb"], est["recommendedMemoryGb"]) == (12.0, 16, 24.0, 28.8)
    assert est["parametersSource"] == "parsed from the model name"
    q4 = estimate_resources(_cfg(model_name="x", parameters_b=10.0, quantization="Q4-K-M"))
    assert (q4["parametersSource"], q4["bitsPerWeight"], q4["weightsGb"]) == ("declared", 4.85, 6.1)
    assert any("Excludes the KV cache" in n for n in q4["notes"])  # what it does NOT estimate is stated


def test_resource_estimate_flags_moe_effective_and_unknowns():
    moe = estimate_resources(_cfg(model_name="gemma-4-26b-a4b-it", quantization="q4_0"))
    assert moe["parametersB"] == 26.0 and moe["weightsGb"] == 14.6
    assert any("all 26B must be resident" in n for n in moe["notes"])
    eff = estimate_resources(_cfg(model_name="gemma-4-e4b"))
    assert eff["parametersSource"].endswith("(effective parameters)") and any("lower bound" in n for n in eff["notes"])
    unknown = estimate_resources(_cfg(model_name="custom-model"))
    assert unknown["weightsGb"] is None and unknown["parametersSource"] == "unknown" and unknown["notes"]
    odd = estimate_resources(_cfg(model_name="x-7b", quantization="mystery"))
    assert odd["bitsPerWeight"] == 16 and any("not in the estimator's table" in n for n in odd["notes"])
    assert any("assuming 16-bit" in n for n in estimate_resources(_cfg(model_name="x-7b"))["notes"])


@pytest.mark.parametrize("mode,kind", [("gpu", "gpu_vram"), ("cpu", "system_ram"), ("auto", "gpu_vram_or_system_ram")])
def test_resource_memory_kind_follows_compute_mode(mode, kind):
    assert estimate_resources(_cfg(model_name="x-4b", compute_mode=mode))["memoryKind"] == kind


def test_the_estimate_uses_a_hint_when_no_model_name_is_configured():
    assert estimate_resources(_cfg(), "gemma-4-4b-it")["parametersB"] == 4.0


# --------------------------------------------------------------------------
# Configuration
# --------------------------------------------------------------------------


def test_config_round_trips_through_json_and_omits_unset_fields():
    cfg = _cfg(enabled=True, runtime="ollama", host="gpu.lan", port=11434, model_name="gemma3:4b",
               quantization="q4_K_M", compute_mode="gpu", gpu_layers=40, context_length=8192, parameters_b=4.0,
               fallback_model_name="gemma3:1b", model_path="/models/g.gguf", use_tls=True, base_path="/v1")
    assert LocalRuntimeConfig.from_json(cfg.to_json()) == cfg
    assert set(_cfg().to_json()) == {"enabled", "offlineMode", "useTls", "basePath", "computeMode"}  # no Nones stored


def test_config_parsing_is_tolerant_of_a_corrupted_stored_value():
    assert LocalRuntimeConfig.from_json(None) is None and LocalRuntimeConfig.from_json("nope") is None
    cfg = LocalRuntimeConfig.from_json({"enabled": "yes", "port": "8080", "host": 5, "computeMode": "quantum",
                                        "contextLength": True, "parametersB": "x", "basePath": "", "modelName": "  "})
    assert cfg == LocalRuntimeConfig()  # every wrongly-typed field fell back to its default


def test_offline_mode_implies_local_inference():
    assert _cfg(offline_mode=True).active is True and _cfg(enabled=True).active is True and _cfg().active is False


@pytest.mark.parametrize(
    "cfg,url",
    [
        (_cfg(host="gpu.lan", port=8000), "http://gpu.lan:8000/v1"),
        (_cfg(host="gpu.lan", port=8443, use_tls=True, base_path="/api/v1"), "https://gpu.lan:8443/api/v1"),
        (_cfg(host="::1", port=8080), "http://[::1]:8080/v1"),
        (_cfg(port=9000), "http://localhost:9000/v1"),                                    # host defaults to localhost
        (_cfg(enabled=True, runtime="ollama"), "http://localhost:11434/v1"),               # runtime default port, once active
        (_cfg(runtime="ollama"), None),                                                    # inactive: no implied endpoint
        (_cfg(enabled=True, runtime="litert-lm"), None),                                   # no verified default port
        (_cfg(enabled=True), None),
        (_cfg(), None),
    ],
)
def test_endpoint_url(cfg, url):
    assert cfg.endpoint_url() == url


# --------------------------------------------------------------------------
# Validation
# --------------------------------------------------------------------------


@pytest.mark.parametrize(
    "kw,fragment",
    [
        ({"runtime": "nope"}, "Unknown runtime"),
        ({"runtime": "transformers"}, "cannot be selected"),
        ({"runtime": "unsloth"}, "cannot be selected"),
        ({"host": "http://x"}, "host:"),
        ({"host": "169.254.169.254"}, "metadata"),
        ({"port": 0}, "port must be"),
        ({"port": 70000}, "port must be"),
        ({"base_path": "v1"}, "basePath"),
        ({"base_path": "/v1?x=1"}, "basePath"),
        ({"model_name": "a" * 201}, "modelName"),
        ({"model_path": "x\x00y"}, "modelPath"),
        ({"quantization": "q4 k"}, "quantization may contain"),
        ({"context_length": 100}, "contextLength"),
        ({"context_length": 3_000_000}, "contextLength"),
        ({"gpu_layers": 1001}, "gpuLayers"),
        ({"parameters_b": 0.001}, "parametersB"),
        ({"compute_mode": "quantum"}, "computeMode"),
        ({"model_name": "m", "fallback_model_name": "m"}, "must differ"),
    ],
)
def test_validation_rules(kw, fragment):
    assert any(fragment in e for e in validate_config("gemma", _cfg(**kw)).errors), kw


def test_a_valid_config_has_no_errors():
    check = validate_config("gemma", _cfg(enabled=True, runtime="vllm", host="gpu.lan", port=8000, model_name="gemma-4-12b-it",
                                          quantization="bf16", context_length=32768, fallback_model_name="gemma-4-4b-it"))
    assert check.errors == [] and check.warnings == []


def test_grok_has_no_offline_path_and_mock_has_no_local_runtime():
    assert validate_config("grok", _cfg(enabled=True)).errors == [OFFLINE_UNAVAILABLE_REASON]
    assert OFFLINE_UNAVAILABLE_REASON == "Unavailable — hosted API only"
    assert "no local runtime" in validate_config("mock", _cfg()).errors[0]


def test_mlx_is_apple_silicon_only():
    cfg = _cfg(runtime="mlx", port=8080)  # no host => this machine
    assert any("Apple Silicon only" in e for e in validate_config("gemma", cfg, apple_silicon=False).errors)
    assert validate_config("gemma", cfg, apple_silicon=True).errors == []
    remote = validate_config("gemma", _cfg(runtime="mlx", host="mac-mini.lan", port=8080), apple_silicon=False)
    assert remote.errors == [] and any("cannot be verified" in w for w in remote.warnings)


def test_litert_lm_serves_only_the_small_models():
    big = validate_config("gemma", _cfg(runtime="litert-lm", port=9000, model_name="gemma-4-12b-it"))
    assert any("E2B and E4B" in e and "vLLM" in e for e in big.errors)
    assert validate_config("gemma", _cfg(runtime="litert-lm", port=9000, model_name="gemma-4-26b-a4b-it")).errors
    assert validate_config("gemma", _cfg(runtime="litert-lm", port=9000, model_name="gemma-4-e4b")).errors == []
    assert validate_config("gemma", _cfg(runtime="litert-lm", port=9000, model_name="gemma-4-4b-it")).errors == []
    declared = validate_config("gemma", _cfg(runtime="litert-lm", port=9000, model_name="mystery", parameters_b=31))
    assert declared.errors
    unknown = validate_config("gemma", _cfg(enabled=True, runtime="litert-lm", port=9000, model_name="mystery"))
    assert unknown.errors == [] and any("could not be determined" in w for w in unknown.warnings)


def test_a_runtime_without_a_verified_port_needs_one_to_be_enabled():
    assert any("no verified default port" in e for e in validate_config("gemma", _cfg(enabled=True, runtime="litert-lm")).errors)
    assert not validate_config("gemma", _cfg(enabled=True, runtime="litert-lm", port=9000)).errors
    assert not validate_config("gemma", _cfg(enabled=True, runtime="litert-lm", host="mini.lan")).errors


def test_an_active_config_with_no_endpoint_warns_about_the_fallback_chain():
    check = validate_config("gemma", _cfg(enabled=True))
    assert any("http://localhost:11434/v1" in w for w in check.warnings)
    assert any("Offline mode makes Custom AI refuse" in w for w in validate_config("custom", _cfg(offline_mode=True, port=8080)).warnings)


# --------------------------------------------------------------------------
# Reference launch command (shown, never executed)
# --------------------------------------------------------------------------


def test_launch_hints():
    assert launch_hint(_cfg(runtime="llama.cpp", host="0.0.0.0x", port=8080, model_path="/m/g.gguf", context_length=8192, compute_mode="gpu")) \
        == "llama-server -m /m/g.gguf --host 0.0.0.0x --port 8080 -c 8192 -ngl 99"
    assert launch_hint(_cfg(runtime="llama.cpp", compute_mode="cpu")) == "llama-server -m <path-to-model> --host localhost --port 8080 -ngl 0"
    assert launch_hint(_cfg(runtime="llama.cpp", gpu_layers=12)).endswith("-ngl 12")
    assert launch_hint(_cfg(runtime="vllm", model_name="gemma-4-12b-it", context_length=16384)) \
        == "vllm serve gemma-4-12b-it --host localhost --port 8000 --max-model-len 16384"
    assert launch_hint(_cfg(runtime="mlx", model_path="/m/g")) == "mlx_lm.server --model /m/g --host localhost --port 8080"
    assert launch_hint(_cfg(runtime="ollama", model_name="gemma3:4b")) == "ollama serve    # then: ollama pull gemma3:4b"
    assert launch_hint(_cfg(runtime="sglang", model_name="g")).startswith("python -m sglang.launch_server --model-path g")
    for none in (_cfg(), _cfg(runtime="litert-lm", port=9000), _cfg(runtime="lm-studio"), _cfg(runtime="docker", port=1)):
        assert launch_hint(none) is None


# --------------------------------------------------------------------------
# Probing (real sockets)
# --------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_a_reachable_runtime_lists_its_models(fake_runtime):
    fake_runtime.models = ["gemma3:4b", "gemma3:1b"]
    probe = await probe_runtime(fake_runtime.base_url)
    assert probe.status == "reachable" and probe.models == ("gemma3:4b", "gemma3:1b")
    assert probe.latency_ms is not None and probe.http_status == 200 and "2 model(s) listed" in probe.detail


@pytest.mark.asyncio
async def test_any_http_answer_means_the_runtime_is_there(fake_runtime):
    fake_runtime.models = None  # no models endpoint: 404
    nolist = await probe_runtime(fake_runtime.base_url)
    assert nolist.status == "reachable" and nolist.models is None and nolist.http_status == 404
    fake_runtime.models = ["m"]
    fake_runtime.require_key = "secret"
    denied = await probe_runtime(fake_runtime.base_url)
    assert denied.status == "reachable" and denied.auth_required is True and "requires an API key" in denied.detail
    allowed = await probe_runtime(fake_runtime.base_url, api_key="secret")
    assert allowed.status == "reachable" and allowed.auth_required is False and allowed.models == ("m",)
    assert fake_runtime.models_requests()[-1]["auth"] == "Bearer secret"


@pytest.mark.asyncio
async def test_nothing_listening_is_unreachable(fake_runtime):
    url = fake_runtime.base_url
    fake_runtime.stop()
    probe = await probe_runtime(url, timeout=2.0)
    assert probe.status == "unreachable" and probe.models is None and "ConnectError" in probe.detail


@pytest.mark.asyncio
async def test_the_probe_cache_expires_and_can_be_invalidated(fake_runtime, monkeypatch):
    clock = {"t": 1000.0}
    monkeypatch.setattr(lr, "_now", lambda: clock["t"])
    first = await cached_probe(fake_runtime.base_url)
    await cached_probe(fake_runtime.base_url)
    assert len(fake_runtime.models_requests()) == 1 and first.status == "reachable"   # second call served from cache
    clock["t"] += lr.PROBE_TTL_REACHABLE + 1
    await cached_probe(fake_runtime.base_url)
    assert len(fake_runtime.models_requests()) == 2                                   # expired -> probed again
    invalidate_probe_cache(fake_runtime.base_url)
    await cached_probe(fake_runtime.base_url)
    assert len(fake_runtime.models_requests()) == 3                                   # invalidated -> probed again


@pytest.mark.asyncio
async def test_an_unreachable_runtime_is_re_probed_sooner_than_a_reachable_one(fake_runtime, monkeypatch):
    clock = {"t": 0.0}
    monkeypatch.setattr(lr, "_now", lambda: clock["t"])
    url = fake_runtime.base_url
    fake_runtime.stop()
    assert (await cached_probe(url, timeout=1.0)).status == "unreachable"
    assert lr.PROBE_TTL_UNREACHABLE < lr.PROBE_TTL_REACHABLE
    clock["t"] += lr.PROBE_TTL_UNREACHABLE + 0.1
    fake_runtime.start(port=fake_runtime.port)  # it came back on the same port
    assert (await cached_probe(url)).status == "reachable"


# --------------------------------------------------------------------------
# Availability status
# --------------------------------------------------------------------------


def _probe(models, status="reachable"):
    return lr.RuntimeProbe("http://x/v1", status, 1.0, "d", tuple(models) if models is not None else None)  # type: ignore[arg-type]


def test_model_availability_matrix():
    assert model_availability(None, "m")["status"] == "not_checked"
    assert model_availability(_probe(None, "unreachable"), "m")["status"] == "runtime_unreachable"
    assert model_availability(_probe(["a"]), None)["status"] == "unknown"
    assert model_availability(_probe(None), "m")["status"] == "unknown"                       # runtime lists nothing
    assert model_availability(_probe(["gemma3:4b"]), "gemma3:4b")["status"] == "model_available"
    assert model_availability(_probe(["gemma3:4b:latest"]), "gemma3:4b")["status"] == "model_available"  # ':latest' is implicit
    assert model_availability(_probe(["Gemma3:4B"]), "gemma3:4b")["status"] == "model_available"         # case-insensitive
    missing = model_availability(_probe(["gemma3:1b"]), "gemma3:4b", "ollama")
    assert missing["status"] == "model_not_found" and "gemma3:1b" in missing["detail"]
    assert model_availability(_probe(["gemma3:4b"]), "gemma3")["status"] == "model_not_found"             # a different tag is a different model


def test_llama_cpp_ignores_the_model_field_so_a_name_mismatch_is_not_a_verdict():
    result = model_availability(_probe(["/models/gemma.gguf"]), "gemma-4-4b-it", "llama.cpp")
    assert result["status"] == "unknown" and "ignores the request's model field" in result["detail"]
    assert model_availability(_probe(["/models/gemma.gguf"]), "gemma-4-4b-it", "vllm")["status"] == "model_not_found"


# --------------------------------------------------------------------------
# local_chat (real sockets)
# --------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_a_chat_goes_to_the_runtime_keyless_with_the_requested_model(fake_runtime):
    result = await local_chat(base_url=fake_runtime.base_url, model_name="fake-model", prompt="hello", provider_label="T", policy=FAST)
    assert result.model_used == "fake-model" and result.fallback_note is None and '"direction"' in result.content
    chat = fake_runtime.chat_requests()[0]
    assert chat["body"]["model"] == "fake-model" and chat["body"]["messages"][0]["content"] == "hello"
    assert chat["auth"] is None  # a local runtime needs no key, and none is invented


@pytest.mark.asyncio
async def test_an_api_key_is_sent_when_one_is_configured(fake_runtime):
    fake_runtime.require_key = "k-123"
    await local_chat(base_url=fake_runtime.base_url, model_name="m", prompt="p", provider_label="T", api_key="k-123", policy=FAST)
    assert fake_runtime.chat_requests()[0]["auth"] == "Bearer k-123"
    with pytest.raises(ProviderTransportError) as bad:
        await local_chat(base_url=fake_runtime.base_url, model_name="m", prompt="p", provider_label="T", api_key="wrong", policy=FAST)
    assert bad.value.status_code == 401


@pytest.mark.asyncio
async def test_a_missing_primary_model_is_retried_on_the_configured_fallback(fake_runtime):
    fake_runtime.missing = {"gemma3:4b"}
    result = await local_chat(base_url=fake_runtime.base_url, model_name="gemma3:4b", fallback_model_name="gemma3:1b",
                              prompt="p", provider_label="T", policy=FAST)
    assert result.model_used == "gemma3:1b"
    assert "'gemma3:4b' is not available" in result.fallback_note and "'gemma3:1b'" in result.fallback_note
    assert [c["body"]["model"] for c in fake_runtime.chat_requests()] == ["gemma3:4b", "gemma3:1b"]


@pytest.mark.asyncio
async def test_without_a_fallback_a_missing_model_is_an_error_not_a_retirement(fake_runtime):
    from app.providers.model_registry import get_model_registry

    fake_runtime.missing = {"gemma3:4b"}
    with pytest.raises(ProviderTransportError) as raised:
        await local_chat(base_url=fake_runtime.base_url, model_name="gemma3:4b", prompt="p", provider_label="T", policy=FAST)
    assert raised.value.status_code == 404
    # absent from a LOCAL runtime means "not installed there", not "withdrawn upstream": nothing is retired
    assert all(e.status != "retired" for e in get_model_registry().all("gemma") if e.model_id.startswith("gemma-4"))


@pytest.mark.asyncio
async def test_other_failures_never_trigger_the_fallback_model(fake_runtime):
    fake_runtime.chat_status = 500
    with pytest.raises(ProviderTransportError):
        await local_chat(base_url=fake_runtime.base_url, model_name="a", fallback_model_name="b", prompt="p", provider_label="T", policy=FAST)
    assert {c["body"]["model"] for c in fake_runtime.chat_requests()} == {"a"}


@pytest.mark.asyncio
async def test_a_failing_fallback_model_surfaces_its_own_error(fake_runtime):
    fake_runtime.missing = {"a", "b"}
    with pytest.raises(ProviderTransportError, match="not found"):
        await local_chat(base_url=fake_runtime.base_url, model_name="a", fallback_model_name="b", prompt="p", provider_label="T", policy=FAST)


@pytest.mark.asyncio
async def test_transient_runtime_errors_are_retried_by_the_shared_policy(fake_runtime):
    fake_runtime.fail_first = 1  # a runtime still loading its model answers 503 once
    result = await local_chat(base_url=fake_runtime.base_url, model_name="m", prompt="p", provider_label="T", policy=FAST)
    assert result.model_used == "m" and len(fake_runtime.chat_requests()) == 2


@pytest.mark.asyncio
async def test_an_unreachable_runtime_fails_fast_without_spending_the_retry_budget(fake_runtime):
    url = fake_runtime.base_url
    fake_runtime.stop()
    slow_policy = TransportPolicy(timeout_seconds=30.0, max_attempts=5, base_backoff_seconds=5.0, max_backoff_seconds=30.0)
    started = time.perf_counter()
    with pytest.raises(LocalRuntimeUnreachableError) as raised:
        await local_chat(base_url=url, model_name="m", prompt="p", provider_label="T", policy=slow_policy)
    assert time.perf_counter() - started < 3.0   # one cheap probe, not 5 attempts with 5-30 s backoff
    assert raised.value.base_url == url and "not reachable" in str(raised.value)


@pytest.mark.asyncio
async def test_a_runtime_that_dies_after_a_good_probe_is_still_reported_unreachable(fake_runtime):
    await cached_probe(fake_runtime.base_url)       # primes the cache: "reachable"
    url = fake_runtime.base_url
    fake_runtime.stop()
    with pytest.raises(LocalRuntimeUnreachableError):
        await local_chat(base_url=url, model_name="m", prompt="p", provider_label="T", policy=FAST)
    assert (await cached_probe(url, timeout=1.0)).status == "unreachable"  # the stale "reachable" entry was dropped


@pytest.mark.asyncio
async def test_a_slow_runtime_is_a_timeout_not_unreachable(fake_runtime):
    fake_runtime.delay_seconds = 1.5
    quick = TransportPolicy(timeout_seconds=0.3, max_attempts=1)
    with pytest.raises(ProviderTransportError) as raised:
        await local_chat(base_url=fake_runtime.base_url, model_name="m", prompt="p", provider_label="T", policy=quick)
    assert raised.value.kind == "timeout" and not isinstance(raised.value, LocalRuntimeUnreachableError)


@pytest.mark.asyncio
async def test_loopback_runtimes_bypass_http_proxies(fake_runtime, monkeypatch):
    """A local runtime must never be routed through a corporate/system proxy."""
    for name in ("HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"):
        monkeypatch.setenv(name, "http://127.0.0.1:1")  # a dead proxy
    monkeypatch.delenv("NO_PROXY", raising=False)
    monkeypatch.delenv("no_proxy", raising=False)
    result = await local_chat(base_url=fake_runtime.base_url, model_name="m", prompt="p", provider_label="T", policy=FAST)
    assert result.model_used == "m"
    assert (await probe_runtime(fake_runtime.base_url)).status == "reachable"


# --------------------------------------------------------------------------
# The SDK retry helper (Gemma 4's hosted transport)
# --------------------------------------------------------------------------


class _Transient(Exception):
    code = 503


class _Permanent(Exception):
    code = 400


def _transient(err):
    return getattr(err, "code", None) in (429, 503)


@pytest.mark.asyncio
async def test_retry_sdk_call_retries_transient_errors_then_succeeds(monkeypatch):
    sleeps: list[float] = []

    async def fake_sleep(delay):
        sleeps.append(delay)

    monkeypatch.setattr("app.providers.transport.asyncio.sleep", fake_sleep)
    calls = {"n": 0}

    async def op():
        calls["n"] += 1
        if calls["n"] < 3:
            raise _Transient()
        return "ok"

    assert await retry_sdk_call(op, provider_id="T", policy=TransportPolicy(1.0, 3, 0.5, 8.0), is_transient=_transient) == "ok"
    assert calls["n"] == 3 and len(sleeps) == 2 and sleeps[0] >= 0.5 and sleeps[1] >= 1.0   # exponential backoff


@pytest.mark.asyncio
async def test_retry_sdk_call_does_not_retry_permanent_errors_or_exceed_the_budget():
    calls = {"n": 0}

    async def permanent():
        calls["n"] += 1
        raise _Permanent()

    with pytest.raises(_Permanent):
        await retry_sdk_call(permanent, provider_id="T", policy=TransportPolicy(1.0, 5, 0.001, 0.002), is_transient=_transient)
    assert calls["n"] == 1

    calls["n"] = 0

    async def always_down():
        calls["n"] += 1
        raise _Transient()

    with pytest.raises(_Transient):  # the SDK's own exception, unchanged
        await retry_sdk_call(always_down, provider_id="T", policy=TransportPolicy(1.0, 3, 0.001, 0.002), is_transient=_transient)
    assert calls["n"] == 3


@pytest.mark.asyncio
async def test_retry_sdk_call_enforces_the_timeout_and_retries_it():
    calls = {"n": 0}

    async def hangs():
        calls["n"] += 1
        await asyncio.sleep(30)

    with pytest.raises(TimeoutError):
        await retry_sdk_call(hangs, provider_id="T", policy=TransportPolicy(0.05, 2, 0.001, 0.002), is_transient=_transient)
    assert calls["n"] == 2


@pytest.mark.asyncio
async def test_retry_sdk_call_never_swallows_cancellation():
    started = asyncio.Event()

    async def hangs():
        started.set()
        await asyncio.sleep(30)

    task = asyncio.create_task(retry_sdk_call(hangs, provider_id="T", policy=TransportPolicy(60.0, 5, 0.001, 0.002), is_transient=lambda e: True))
    await started.wait()
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task


def test_provider_transport_error_kinds_distinguish_down_from_slow():
    import httpx

    from app.providers.transport import with_retries

    async def refuse():
        raise httpx.ConnectError("refused")

    async def slow():
        raise httpx.ReadTimeout("slow")

    async def run(op):
        with pytest.raises(ProviderTransportError) as e:
            await with_retries(op, provider_id="T", policy=TransportPolicy(1.0, 1))
        return e.value.kind

    assert asyncio.run(run(refuse)) == "unreachable" and asyncio.run(run(slow)) == "timeout"
