"""
Phase P4 — local / offline runtimes over HTTP, against a real Postgres and an in-process
OpenAI-compatible runtime on real sockets. Skipped without DATABASE_URL.
State changed here is restored by `p3_admin_state` (which now also covers `local_runtime`).
"""

from __future__ import annotations

import json
import os
import uuid
from pathlib import Path

import asyncpg
import pytest

pytestmark = pytest.mark.skipif(
    not os.environ.get("DATABASE_URL"),
    reason="DATABASE_URL is not set — P4 API tests require a live Postgres instance",
)

MIGRATION_0008 = Path(__file__).resolve().parents[3] / "infra" / "migrations" / "0008_local_runtime.sql"
ENV = ("XAI_API_KEY", "GOOGLE_AI_API_KEY", "GEMMA_TRANSPORT", "GEMMA_LOCAL_BASE_URL", "GROK_MODEL_ID", "GEMMA_MODEL_ID",
       "CUSTOM_AI_BASE_URL", "CUSTOM_AI_MODEL_ID", "CUSTOM_AI_API_KEY", "CUSTOM_AI_SOURCE_TAG", "SETTINGS_ENCRYPTION_KEY")


@pytest.fixture(autouse=True)
def _clean_env(monkeypatch):
    for name in ENV:
        monkeypatch.delenv(name, raising=False)


async def _drop_instrument(pool, symbol: str) -> None:
    for table in ("trading_signals", "technical_indicators", "market_data"):
        await pool.execute(
            f"DELETE FROM {table} WHERE instrument_id IN (SELECT id FROM market_instruments WHERE symbol = $1)", symbol)
    await pool.execute("DELETE FROM market_instruments WHERE symbol = $1", symbol)


async def _audit(pool, actor_id, action):
    return await pool.fetch("SELECT before, after FROM audit_logs WHERE actor_id = $1 AND action = $2 ORDER BY ts", actor_id, action)


def _local_body(fake, **extra):
    return {"enabled": True, "host": "127.0.0.1", "port": fake.port, "modelName": "gemma3:4b", **extra}


# --------------------------------------------------------------------------
# Migration 0008
# --------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_migration_0008_adds_the_columns_with_their_constraints_and_is_idempotent(p3_pool):
    from app.db.signals import get_or_seed_provider

    sql = MIGRATION_0008.read_text()
    provider = await get_or_seed_provider("custom")
    async with p3_pool.acquire() as conn:
        tx = conn.transaction()
        await tx.start()
        try:
            await conn.execute(sql)
            await conn.execute(sql)  # idempotent
            cols = {r["column_name"]: r["data_type"] for r in await conn.fetch(
                "SELECT column_name, data_type FROM information_schema.columns WHERE (table_name, column_name) IN "
                "(('ai_provider_settings', 'local_runtime'), ('ai_health_checks', 'transport'))")}
            assert cols == {"local_runtime": "jsonb", "transport": "text"}

            await conn.execute("DELETE FROM ai_provider_settings WHERE provider_id = $1", provider)
            await conn.execute("INSERT INTO ai_provider_settings (provider_id, local_runtime) VALUES ($1, '{\"enabled\": true}'::jsonb)", provider)
            for sql_bad in (
                "UPDATE ai_provider_settings SET local_runtime = '[1,2]'::jsonb WHERE provider_id = $1",
                "UPDATE ai_provider_settings SET local_runtime = '\"text\"'::jsonb WHERE provider_id = $1",
            ):
                with pytest.raises(asyncpg.CheckViolationError):
                    async with conn.transaction():
                        await conn.execute(sql_bad, provider)
            await conn.execute("UPDATE ai_provider_settings SET local_runtime = NULL WHERE provider_id = $1", provider)  # NULL = nothing configured

            ins = "INSERT INTO ai_health_checks (provider_id, status, transport) VALUES ($1, 'ok', $2)"
            for ok in ("hosted_api", "local_model", None):
                await conn.execute(ins, provider, ok)
            with pytest.raises(asyncpg.CheckViolationError):
                async with conn.transaction():
                    await conn.execute(ins, provider, "gemini")  # not a transport — and never a provider
            await conn.execute("INSERT INTO ai_health_checks (provider_id, status) VALUES ($1, 'ok')", provider)  # pre-0008 writers still work
        finally:
            await tx.rollback()


# --------------------------------------------------------------------------
# Authorization and the catalog
# --------------------------------------------------------------------------

ADMIN_ONLY = [
    ("GET", "/api/ai/local-runtimes", None),
    ("GET", "/api/ai/providers/gemma/local-runtime", None),
    ("PATCH", "/api/ai/providers/gemma/local-runtime", {"enabled": True}),
]


@pytest.mark.asyncio
@pytest.mark.parametrize("method,path,body", ADMIN_ONLY, ids=[f"{m} {p}" for m, p, _ in ADMIN_ONLY])
async def test_the_local_runtime_endpoints_are_admin_only(p3_client, p3_accounts, p3_admin_state, method, path, body):
    _, user = await p3_accounts(p3_client, role="user")
    assert (await p3_client.request(method, path, json=body)).status_code == 401
    assert (await p3_client.request(method, path, json=body, headers=user)).status_code == 403


@pytest.mark.asyncio
async def test_the_catalog_endpoint_serves_the_blueprints_runtime_table(p3_client, p3_accounts):
    _, admin = await p3_accounts(p3_client, role="admin")
    body = (await p3_client.get("/api/ai/local-runtimes", headers=admin)).json()
    assert len(body["runtimes"]) == 11 and body["capableProviders"] == ["gemma", "custom"]
    assert body["offlineUnavailableReason"] == "Unavailable — hosted API only"
    assert body["recommended"] == {"serverCpu": "llama.cpp", "appleSilicon": "mlx", "gpuServer": "vllm",
                                   "desktopDevelopment": "ollama", "edge": "litert-lm"}
    by_id = {r["id"]: r for r in body["runtimes"]}
    assert by_id["mlx"]["platforms"] == ["apple_silicon"] and by_id["litert-lm"]["maxModelParametersB"] == 4.0
    assert by_id["unsloth"]["selectable"] is False and isinstance(body["serverPlatform"]["appleSilicon"], bool)


@pytest.mark.asyncio
async def test_grok_has_no_offline_path_and_mock_and_unknown_providers_are_rejected(p3_client, p3_accounts):
    _, admin = await p3_accounts(p3_client, role="admin")
    got = (await p3_client.get("/api/ai/providers/grok/local-runtime", headers=admin)).json()
    assert got == {"providerId": "grok", "supported": False, "offline": {"available": False, "reason": "Unavailable — hosted API only"}}
    patched = await p3_client.patch("/api/ai/providers/grok/local-runtime", headers=admin, json={"enabled": True})
    assert patched.status_code == 400 and patched.json()["error"] == "Unavailable — hosted API only"
    assert (await p3_client.patch("/api/ai/providers/mock/local-runtime", headers=admin, json={"enabled": True})).status_code == 400
    assert (await p3_client.get("/api/ai/providers/mock/local-runtime", headers=admin)).status_code == 400
    assert (await p3_client.get("/api/ai/providers/nope/local-runtime", headers=admin)).status_code == 404
    assert (await p3_client.patch("/api/ai/providers/nope/local-runtime", headers=admin, json={"enabled": True})).status_code == 404


# --------------------------------------------------------------------------
# Configuring a local runtime
# --------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_the_default_view_shows_where_every_value_comes_from(p3_client, p3_accounts, p3_admin_state):
    _, admin = await p3_accounts(p3_client, role="admin")
    view = (await p3_client.get("/api/ai/providers/gemma/local-runtime", params={"probe": "false"}, headers=admin)).json()
    assert view["config"] is None and view["supported"] is True and view["runtime"] is None and view["launchHint"] is None
    eff = view["effective"]
    assert (eff["transport"], eff["transportSource"], eff["baseUrl"], eff["baseUrlSource"]) == (
        "hosted_api", "default", "http://localhost:11434/v1", "default")
    assert eff["localInferenceEnabled"] is False and eff["hostedCallsPermitted"] is True
    assert view["availability"]["status"] == "not_checked" and view["probe"] is None
    assert view["resources"]["parametersB"] == 4.0  # from the registry's default model, gemma-4-4b-it


@pytest.mark.asyncio
async def test_patching_the_config_persists_audits_and_takes_effect(p3_client, p3_accounts, p3_admin_state, p3_pool, fake_runtime):
    from app.providers.gemma_provider import GemmaProvider

    admin_id, admin = await p3_accounts(p3_client, role="admin")
    saved = await p3_client.patch("/api/ai/providers/gemma/local-runtime", headers=admin, json={
        "enabled": True, "runtime": "ollama", "host": "127.0.0.1", "port": fake_runtime.port, "modelName": "gemma3:4b",
        "modelPath": "/models/gemma3-4b.gguf", "quantization": "Q4_K_M", "computeMode": "gpu", "gpuLayers": 33,
        "contextLength": 8192, "parametersB": 4, "fallbackModelName": "gemma3:1b"})
    assert saved.status_code == 200, saved.text
    view = saved.json()
    assert view["config"]["runtime"] == "ollama" and view["config"]["quantization"] == "Q4_K_M" and view["config"]["contextLength"] == 8192
    eff = view["effective"]
    assert (eff["transport"], eff["transportSource"], eff["baseUrl"], eff["baseUrlSource"], eff["modelName"]) == (
        "local_model", "admin_enabled", f"http://127.0.0.1:{fake_runtime.port}/v1", "admin_runtime", "gemma3:4b")
    assert view["runtime"]["id"] == "ollama" and view["runtime"]["classification"].startswith("Official day-one")
    assert view["resources"]["weightsGb"] == 2.4 and view["resources"]["memoryKind"] == "gpu_vram"  # 4B * 4.85 bits / 8, rounded
    assert view["launchHint"] == "ollama serve    # then: ollama pull gemma3:4b"

    stored = json.loads(await p3_pool.fetchval(
        "SELECT local_runtime FROM ai_provider_settings s JOIN ai_providers p ON p.id = s.provider_id WHERE p.name = 'gemma'"))
    assert stored["port"] == fake_runtime.port and stored["fallbackModelName"] == "gemma3:1b" and stored["offlineMode"] is False
    audit = (await _audit(p3_pool, admin_id, "provider.local_runtime_update"))[0]
    assert json.loads(audit["before"]) == {} and json.loads(audit["after"])["modelName"] == "gemma3:4b"
    assert GemmaProvider().transport() == "local_model"  # the process was reloaded, not just the row written


@pytest.mark.asyncio
async def test_patch_merges_absent_fields_and_clears_on_explicit_null(p3_client, p3_accounts, p3_admin_state, p3_pool):
    admin_id, admin = await p3_accounts(p3_client, role="admin")
    url = "/api/ai/providers/gemma/local-runtime"
    await p3_client.patch(url, headers=admin, json={"host": "gpu.lan", "port": 8000, "runtime": "vllm", "modelName": "gemma-4-12b-it"})
    again = (await p3_client.patch(url, headers=admin, json={"contextLength": 16384})).json()   # port/host/model untouched
    assert (again["config"]["host"], again["config"]["port"], again["config"]["contextLength"]) == ("gpu.lan", 8000, 16384)
    cleared = (await p3_client.patch(url, headers=admin, json={"modelName": None, "contextLength": None})).json()
    assert "modelName" not in cleared["config"] and "contextLength" not in cleared["config"] and cleared["config"]["host"] == "gpu.lan"
    blank = (await p3_client.patch(url, headers=admin, json={"host": None, "port": None, "runtime": None})).json()
    assert blank["config"] is None  # everything cleared: nothing stored at all, not an empty-looking object
    assert await p3_pool.fetchval("SELECT local_runtime FROM ai_provider_settings s JOIN ai_providers p ON p.id = s.provider_id WHERE p.name='gemma'") is None
    trail = await _audit(p3_pool, admin_id, "provider.local_runtime_update")
    assert len(trail) == 4 and json.loads(trail[-1]["after"]) == {}
    assert (await p3_client.patch(url, headers=admin, json={})).status_code == 400


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "payload,fragment",
    [
        ({"runtime": "nope"}, "Unknown runtime"),
        ({"runtime": "transformers"}, "cannot be selected"),
        ({"host": "169.254.169.254"}, "metadata"),
        ({"host": "http://x"}, "host:"),
        ({"runtime": "mlx", "port": 8080}, "Apple Silicon only"),       # this (Linux) server is not Apple Silicon
        ({"runtime": "litert-lm", "port": 9000, "modelName": "gemma-4-12b-it"}, "E2B and E4B"),
        ({"enabled": True, "runtime": "litert-lm"}, "no verified default port"),
        ({"modelName": "m", "fallbackModelName": "m"}, "must differ"),
        ({"quantization": "q4 k"}, "quantization may contain"),
    ],
)
async def test_invalid_configurations_are_refused_with_every_reason_listed(p3_client, p3_accounts, p3_admin_state, p3_pool, payload, fragment):
    _, admin = await p3_accounts(p3_client, role="admin")
    refused = await p3_client.patch("/api/ai/providers/gemma/local-runtime", headers=admin, json=payload)
    assert refused.status_code == 400, refused.text
    assert fragment in refused.json()["error"] and refused.json()["details"]["errors"]
    assert await p3_pool.fetchval("SELECT count(*) FROM ai_provider_settings s JOIN ai_providers p ON p.id = s.provider_id WHERE p.name = 'gemma' AND s.local_runtime IS NOT NULL") == 0


@pytest.mark.asyncio
async def test_schema_level_bounds_and_unknown_fields_are_rejected(p3_client, p3_accounts, p3_admin_state):
    _, admin = await p3_accounts(p3_client, role="admin")
    for payload in ({"port": 0}, {"port": 70000}, {"contextLength": 10}, {"computeMode": "quantum"}, {"gpuLayers": -1},
                    {"parametersB": 0}, {"unknownField": 1}, {"enabled": "yes please"}):
        assert (await p3_client.patch("/api/ai/providers/gemma/local-runtime", headers=admin, json=payload)).status_code in (400, 422), payload


@pytest.mark.asyncio
async def test_warnings_are_returned_without_blocking_the_save(p3_client, p3_accounts, p3_admin_state):
    _, admin = await p3_accounts(p3_client, role="admin")
    saved = await p3_client.patch("/api/ai/providers/gemma/local-runtime", headers=admin, json={"enabled": True})
    assert saved.status_code == 200 and any("11434" in w for w in saved.json()["warnings"])
    remote_mlx = await p3_client.patch("/api/ai/providers/gemma/local-runtime", headers=admin, json={"runtime": "mlx", "host": "mac-mini.lan", "port": 8080})
    assert remote_mlx.status_code == 200 and any("cannot be verified" in w for w in remote_mlx.json()["warnings"])


# --------------------------------------------------------------------------
# The live view: reachability, availability, model path
# --------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_the_view_probes_the_runtime_and_reports_model_availability(p3_client, p3_accounts, p3_admin_state, fake_runtime):
    _, admin = await p3_accounts(p3_client, role="admin")
    fake_runtime.models = ["gemma3:4b"]
    await p3_client.patch("/api/ai/providers/gemma/local-runtime", headers=admin, json=_local_body(fake_runtime, runtime="ollama"))
    view = (await p3_client.get("/api/ai/providers/gemma/local-runtime", headers=admin)).json()
    assert view["probe"]["status"] == "reachable" and view["probe"]["modelsListed"] == ["gemma3:4b"] and view["probe"]["httpStatus"] == 200
    assert view["availability"]["status"] == "model_available"

    fake_runtime.models = ["something-else"]
    assert (await p3_client.get("/api/ai/providers/gemma/local-runtime", headers=admin)).json()["availability"]["status"] == "model_not_found"

    fake_runtime.stop()
    down = (await p3_client.get("/api/ai/providers/gemma/local-runtime", headers=admin)).json()
    assert down["probe"]["status"] == "unreachable" and down["availability"]["status"] == "runtime_unreachable"
    skipped = (await p3_client.get("/api/ai/providers/gemma/local-runtime", params={"probe": "false"}, headers=admin)).json()
    assert skipped["probe"] is None and skipped["availability"]["status"] == "not_checked"


@pytest.mark.asyncio
async def test_the_model_path_is_checked_only_for_a_runtime_on_this_machine(p3_client, p3_accounts, p3_admin_state, fake_runtime, tmp_path):
    _, admin = await p3_accounts(p3_client, role="admin")
    weights = tmp_path / "gemma.gguf"
    weights.write_bytes(b"x")
    url = "/api/ai/providers/gemma/local-runtime"
    await p3_client.patch(url, headers=admin, json=_local_body(fake_runtime, modelPath=str(weights)))
    assert (await p3_client.get(url, params={"probe": "false"}, headers=admin)).json()["availability"]["modelPathExists"] is True
    await p3_client.patch(url, headers=admin, json={"modelPath": str(tmp_path / "missing.gguf")})
    assert (await p3_client.get(url, params={"probe": "false"}, headers=admin)).json()["availability"]["modelPathExists"] is False
    await p3_client.patch(url, headers=admin, json={"host": "gpu-box.lan", "modelPath": "/etc/passwd"})
    # a remote runtime's filesystem cannot be seen from here — and this server's is not probed on its behalf
    assert (await p3_client.get(url, params={"probe": "false"}, headers=admin)).json()["availability"]["modelPathExists"] is None


# --------------------------------------------------------------------------
# Inference through the API
# --------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_a_single_provider_request_is_answered_by_the_local_runtime_and_tagged_local_model(
    p3_client, p3_accounts, p3_admin_state, p3_pool, fake_runtime
):
    _, admin = await p3_accounts(p3_client, role="admin")
    symbol = "ZZP4LOC"
    await p3_client.patch("/api/ai/providers/gemma/local-runtime", headers=admin, json=_local_body(fake_runtime))
    try:
        body = (await p3_client.post("/api/ai/analyze", headers=admin, json={"symbol": symbol, "provider": "gemma"})).json()
        assert (body["provider"], body["source"], body["transport"], body["model"], body["requestedProvider"]) == (
            "gemma", "local_model", "local_model", "gemma3:4b", None)
        assert body["status"] in ("SETUP_FOUND", "NO_VALID_SETUP") and fake_runtime.chat_requests()[0]["body"]["model"] == "gemma3:4b"
        row = await p3_pool.fetchrow(
            "SELECT m.model_id FROM trading_signals s JOIN ai_models m ON m.id = s.generated_by "
            "JOIN market_instruments i ON i.id = s.instrument_id WHERE i.symbol = $1", symbol)
        assert row is None or row["model_id"] == "gemma3:4b"
    finally:
        await _drop_instrument(p3_pool, symbol)


@pytest.mark.asyncio
async def test_a_stopped_runtime_degrades_to_mock_and_the_response_says_so(p3_client, p3_accounts, p3_admin_state, p3_pool, fake_runtime):
    _, admin = await p3_accounts(p3_client, role="admin")
    symbol = "ZZP4DOWN"
    await p3_client.patch("/api/ai/providers/gemma/local-runtime", headers=admin, json=_local_body(fake_runtime))
    fake_runtime.stop()
    try:
        body = (await p3_client.post("/api/ai/analyze", headers=admin, json={"symbol": symbol, "provider": "gemma"})).json()
        assert (body["provider"], body["source"], body["requestedProvider"]) == ("mock", "fallback", "gemma")  # never "local_model"
        assert any("not reachable" in w and "Requested provider 'gemma' was not used" in w for w in body["validationWarnings"])
        compared = (await p3_client.post("/api/ai/compare", headers=admin, json={"symbol": symbol, "providers": ["mock", "gemma"]})).json()
        slots = {r["providerId"]: r for r in compared["results"]}
        assert slots["mock"]["outcome"] == "ok"
        assert (slots["gemma"]["outcome"], slots["gemma"]["reasonCode"]) == ("unavailable", "runtime_unreachable")
        assert "not reachable" in slots["gemma"]["reason"]
    finally:
        await _drop_instrument(p3_pool, symbol)


@pytest.mark.asyncio
async def test_custom_ai_local_runtime_is_configured_the_same_way(p3_client, p3_accounts, p3_admin_state, p3_pool, fake_runtime):
    _, admin = await p3_accounts(p3_client, role="admin")
    symbol = "ZZP4CUS"
    saved = await p3_client.patch("/api/ai/providers/custom/local-runtime", headers=admin,
                                  json={"enabled": True, "host": "127.0.0.1", "port": fake_runtime.port, "modelName": "my-llama", "fallbackModelName": "my-small"})
    assert saved.status_code == 200 and saved.json()["effective"]["transport"] == "local_model"
    fake_runtime.missing = {"my-llama"}
    try:
        body = (await p3_client.post("/api/ai/analyze", headers=admin, json={"symbol": symbol, "provider": "custom"})).json()
        assert (body["provider"], body["source"], body["model"], body["requestedProvider"]) == ("custom", "local_model", "my-small", None)
        assert any("fallback model 'my-small'" in w for w in body["validationWarnings"])  # the substitution is never hidden
    finally:
        await _drop_instrument(p3_pool, symbol)
        await p3_pool.execute("DELETE FROM ai_models WHERE model_id IN ('my-llama', 'my-small')")


# --------------------------------------------------------------------------
# Offline mode
# --------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_offline_mode_keeps_gemma_local_whatever_the_environment_says(
    p3_client, p3_accounts, p3_admin_state, p3_pool, health_history_cleanup, fake_runtime, monkeypatch
):
    from app.providers.gemma_provider import GemmaProvider

    def boom(self, api_key):  # noqa: ANN001
        raise AssertionError("a hosted (Google) client was constructed in offline mode")

    monkeypatch.setattr(GemmaProvider, "_new_client", boom)
    monkeypatch.setenv("GOOGLE_AI_API_KEY", "g" * 20)
    monkeypatch.setenv("GEMMA_TRANSPORT", "hosted")
    _, admin = await p3_accounts(p3_client, role="admin")
    symbol = "ZZP4OFF"
    patched = await p3_client.patch("/api/ai/providers/gemma/local-runtime", headers=admin, json=_local_body(fake_runtime, offlineMode=True))
    assert patched.status_code == 200
    eff = patched.json()["effective"]
    assert (eff["transport"], eff["transportSource"], eff["offlineMode"], eff["hostedCallsPermitted"]) == ("local_model", "admin_offline_mode", True, False)
    try:
        body = (await p3_client.post("/api/ai/analyze", headers=admin, json={"symbol": symbol, "provider": "gemma"})).json()
        assert body["source"] == "local_model" and body["provider"] == "gemma"
        health = (await p3_client.get("/api/ai/gemma/health", headers=admin)).json()
        hosted = next(t for t in health["transports"] if t["transport"] == "hosted_api")
        assert hosted["probed"] is False and "offline mode" in hosted["detail"]
        listed = next(p for p in (await p3_client.get("/api/ai/providers")).json() if p["id"] == "gemma")
        assert listed["offline"]["offlineMode"] is True and listed["offline"]["transport"] == "local_model"
        assert listed["offline"]["reason"] is None
    finally:
        await _drop_instrument(p3_pool, symbol)


@pytest.mark.asyncio
async def test_offline_mode_makes_a_remote_custom_endpoint_unavailable(p3_client, p3_accounts, p3_admin_state, p3_pool, monkeypatch):
    monkeypatch.setenv("CUSTOM_AI_BASE_URL", "https://api.example.com/v1")
    monkeypatch.setenv("CUSTOM_AI_MODEL_ID", "m")
    monkeypatch.setenv("CUSTOM_AI_API_KEY", "k" * 12)
    _, admin = await p3_accounts(p3_client, role="admin")
    await p3_client.patch("/api/ai/providers/custom/local-runtime", headers=admin, json={"offlineMode": True})
    try:
        compared = (await p3_client.post("/api/ai/compare", headers=admin, json={"symbol": "ZZP4OFC", "providers": ["mock", "custom"]})).json()
        slot = next(r for r in compared["results"] if r["providerId"] == "custom")
        assert (slot["outcome"], slot["reasonCode"]) == ("unavailable", "not_configured") and "offline mode is on" in slot["reason"]
    finally:
        await _drop_instrument(p3_pool, "ZZP4OFC")


# --------------------------------------------------------------------------
# Health: both transports, persisted per transport
# --------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_gemma_health_reports_both_transports_and_persists_one_row_each(p3_client, p3_accounts, p3_admin_state, p3_pool, fake_runtime, monkeypatch):
    from app.providers.gemma_provider import GemmaProvider
    from tests.test_p4_providers_local import FakeGenaiClient

    monkeypatch.setenv("GOOGLE_AI_API_KEY", "g" * 20)
    monkeypatch.setattr(GemmaProvider, "_new_client", lambda self, key: FakeGenaiClient(["pong"]))
    _, admin = await p3_accounts(p3_client, role="admin")
    await p3_client.patch("/api/ai/providers/gemma/local-runtime", headers=admin, json=_local_body(fake_runtime))
    started = await p3_pool.fetchval("SELECT now()")
    try:
        body = (await p3_client.get("/api/ai/gemma/health", headers=admin)).json()
        assert body["transport"] == "local_model" and body["ok"] is True
        assert {t["transport"]: t["ok"] for t in body["transports"]} == {"hosted_api": True, "local_model": True}
        assert body["latency_ms"] == body["latencyMs"] and body["model_checked"] == body["modelChecked"] == "gemma3:4b"
        rows = await p3_pool.fetch(
            "SELECT h.transport, h.status FROM ai_health_checks h JOIN ai_providers p ON p.id = h.provider_id "
            "WHERE p.name = 'gemma' AND h.checked_at >= $1 ORDER BY h.transport", started)
        assert [(r["transport"], r["status"]) for r in rows] == [("hosted_api", "ok"), ("local_model", "ok")]

        single = (await p3_client.post("/api/ai/gemma/test", params={"transport": "local_model"}, headers=admin)).json()
        assert [t["transport"] for t in single["transports"]] == ["local_model"] and single["ok"] is True
        assert await p3_pool.fetchval(
            "SELECT count(*) FROM ai_health_checks h JOIN ai_providers p ON p.id = h.provider_id WHERE p.name = 'gemma' AND h.checked_at >= $1", started) == 3

        fake_runtime.stop()
        down = (await p3_client.get("/api/ai/gemma/health", headers=admin)).json()
        assert down["ok"] is False and down["transport"] == "local_model"
        assert {t["transport"]: t["ok"] for t in down["transports"]} == {"hosted_api": True, "local_model": False}
        last = await p3_pool.fetchrow(
            "SELECT h.status, h.error_detail FROM ai_health_checks h JOIN ai_providers p ON p.id = h.provider_id "
            "WHERE p.name = 'gemma' AND h.transport = 'local_model' ORDER BY h.checked_at DESC LIMIT 1")
        assert last["status"] == "down" and "not reachable" in last["error_detail"]
    finally:
        await p3_pool.execute("DELETE FROM ai_health_checks WHERE checked_at >= $1", started)


@pytest.mark.asyncio
async def test_a_transport_that_was_not_probed_leaves_no_health_history(p3_client, p3_accounts, p3_admin_state, p3_pool, fake_runtime):
    _, admin = await p3_accounts(p3_client, role="admin")
    await p3_client.patch("/api/ai/providers/gemma/local-runtime", headers=admin, json=_local_body(fake_runtime))
    started = await p3_pool.fetchval("SELECT now()")
    try:
        body = (await p3_client.get("/api/ai/gemma/health", headers=admin)).json()
        by_transport = {t["transport"]: t for t in body["transports"]}
        assert by_transport["hosted_api"]["probed"] is False and by_transport["local_model"]["probed"] is True
        rows = await p3_pool.fetch(
            "SELECT h.transport FROM ai_health_checks h JOIN ai_providers p ON p.id = h.provider_id WHERE p.name = 'gemma' AND h.checked_at >= $1", started)
        assert [r["transport"] for r in rows] == ["local_model"]  # no misleading "hosted is down" row for a transport nobody uses
    finally:
        await p3_pool.execute("DELETE FROM ai_health_checks WHERE checked_at >= $1", started)


@pytest.mark.asyncio
async def test_the_transport_parameter_is_validated(p3_client, p3_accounts, p3_admin_state, p3_pool):
    _, admin = await p3_accounts(p3_client, role="admin")
    started = await p3_pool.fetchval("SELECT now()")
    try:
        bad = await p3_client.post("/api/ai/gemma/test", params={"transport": "gemini"}, headers=admin)
        assert bad.status_code == 400 and "hosted_api" in bad.json()["error"]
        single = await p3_client.get("/api/ai/custom/health", params={"transport": "local_model"}, headers=admin)
        assert single.status_code == 400 and "single transport" in single.json()["error"]
        assert (await p3_client.get("/api/ai/mock/health", params={"transport": "local_model"}, headers=admin)).status_code == 400
        assert await p3_pool.fetchval("SELECT count(*) FROM ai_health_checks WHERE checked_at >= $1", started) == 0  # nothing probed, nothing written
    finally:
        await p3_pool.execute("DELETE FROM ai_health_checks WHERE checked_at >= $1", started)


@pytest.mark.asyncio
async def test_other_providers_health_rows_record_their_single_transport(p3_client, p3_accounts, p3_admin_state, p3_pool, fake_runtime):
    _, admin = await p3_accounts(p3_client, role="admin")
    await p3_client.patch("/api/ai/providers/custom/local-runtime", headers=admin,
                          json={"enabled": True, "host": "127.0.0.1", "port": fake_runtime.port, "modelName": "m"})
    started = await p3_pool.fetchval("SELECT now()")
    try:
        body = (await p3_client.get("/api/ai/custom/health", headers=admin)).json()
        assert body["ok"] is True and [t["transport"] for t in body["transports"]] == ["local_model"]
        assert (await p3_client.get("/api/ai/mock/health", headers=admin)).json()["ok"] is True
        rows = await p3_pool.fetch(
            "SELECT p.name, h.transport FROM ai_health_checks h JOIN ai_providers p ON p.id = h.provider_id WHERE h.checked_at >= $1 ORDER BY p.name", started)
        # (the in-process mock provider reports its execution as local_model too: no network, no vendor)
        assert [(r["name"], r["transport"]) for r in rows] == [("custom", "local_model"), ("mock", "local_model")]
    finally:
        await p3_pool.execute("DELETE FROM ai_health_checks WHERE checked_at >= $1", started)


# --------------------------------------------------------------------------
# What the admin's config means for the rest of the system
# --------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_a_config_changed_elsewhere_is_picked_up_by_the_refresh(p3_client, p3_accounts, p3_admin_state, p3_pool):
    from app.providers import provider_settings as ps
    from app.providers.runtime_config import reload_provider_settings

    await p3_pool.execute("INSERT INTO ai_providers (name, type) VALUES ('gemma', 'gemma') ON CONFLICT (name) DO NOTHING")
    provider_id = await p3_pool.fetchval("SELECT id FROM ai_providers WHERE name = 'gemma'")
    await p3_pool.execute(
        "INSERT INTO ai_provider_settings (provider_id, local_runtime) VALUES ($1, $2::jsonb) "
        "ON CONFLICT (provider_id) DO UPDATE SET local_runtime = EXCLUDED.local_runtime",
        provider_id, json.dumps({"enabled": True, "host": "runtime.lan", "port": 9999, "corrupt": [1]}))
    await reload_provider_settings()
    cfg = ps.get_local_runtime("gemma")
    assert cfg is not None and cfg.endpoint_url() == "http://runtime.lan:9999/v1" and cfg.enabled is True


@pytest.mark.asyncio
async def test_a_corrupted_stored_config_degrades_to_defaults_instead_of_breaking_the_provider(p3_client, p3_accounts, p3_admin_state, p3_pool):
    from app.providers import provider_settings as ps
    from app.providers.gemma_provider import GemmaProvider
    from app.providers.runtime_config import reload_provider_settings

    provider_id = await p3_pool.fetchval("INSERT INTO ai_providers (name, type) VALUES ('gemma', 'gemma') ON CONFLICT (name) DO UPDATE SET name = 'gemma' RETURNING id")
    await p3_pool.execute(
        "INSERT INTO ai_provider_settings (provider_id, local_runtime) VALUES ($1, $2::jsonb) "
        "ON CONFLICT (provider_id) DO UPDATE SET local_runtime = EXCLUDED.local_runtime",
        provider_id, json.dumps({"enabled": "yes", "port": "not-a-number", "host": 5}))
    await reload_provider_settings()
    assert ps.get_local_runtime("gemma") == ps.get_local_runtime("gemma").__class__()  # all-defaults config
    assert GemmaProvider().transport() == "hosted_api"
