#!/usr/bin/env python3
"""
Re-record tests/ui/fixtures.json from a RUNNING API.

The UI tests (npm run test:ui) render the real components against responses recorded from the real
API rather than hand-written ones, so a mismatch between a component and the API shows up as missing
data instead of a passing fake. When a later phase changes a response, re-record:

    # 1. a THROWAWAY database with every migration applied, and the API running against it with
    #    SETTINGS_ENCRYPTION_KEY set (needed to store a key) and NO provider keys in its environment
    #    (the fixtures describe "every hosted provider unconfigured"):
    cd apps/api && uvicorn app.main:app --port 8000
    # 2. an admin account:  python -m app.cli create-admin --email rec@example.com
    # 3. record (from the repo root):
    API_BASE_URL=http://localhost:8000 ADMIN_EMAIL=rec@example.com ADMIN_PASSWORD='...' \\
        python3 tests/ui/record_fixtures.py
    # 4. npm run test:ui     (assertions that depend on recorded VALUES are written to survive this)

It stores and then clears a fake Grok key and configures then resets a Gemma 4 local runtime — which is
why the database must be disposable — and makes no live provider call. Standard library only.
"""

import json
import os
import sys
import urllib.error
import urllib.request

BASE = os.environ.get("API_BASE_URL", "http://localhost:8000").rstrip("/")
EMAIL = os.environ.get("ADMIN_EMAIL")
PASSWORD = os.environ.get("ADMIN_PASSWORD")
OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "fixtures.json")

if not EMAIL or not PASSWORD:
    sys.exit("Set ADMIN_EMAIL and ADMIN_PASSWORD (an existing admin account).")


def call(method, path, body=None, token=None):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(BASE + path, data=data, method=method)
    if data is not None:
        req.add_header("Content-Type", "application/json")
    if token:
        req.add_header("Authorization", f"Bearer {token}")
    try:
        with urllib.request.urlopen(req, timeout=30) as res:
            raw = res.read()
    except urllib.error.HTTPError as err:
        sys.exit(f"{method} {path} -> HTTP {err.code}: {err.read().decode()[:300]}")
    return json.loads(raw) if raw else None


login = call("POST", "/api/auth/login", {"email": EMAIL, "password": PASSWORD})
token = login["accessToken"]
if login["user"]["role"] != "admin":
    sys.exit(f"{EMAIL} is not an admin (role: {login['user']['role']}).")

RUNTIME = {
    "enabled": True,
    "runtime": "ollama",
    "host": "localhost",
    "port": 11434,
    "modelName": "gemma4:4b",
    "quantization": "q4_k_m",
    "computeMode": "gpu",
    "contextLength": 8192,
    "parametersB": 4,
}
RUNTIME_RESET = {k: None for k in RUNTIME}
GEMMA = "/api/ai/providers/gemma/local-runtime"
GROK_SETTINGS = "/api/ai/providers/grok/settings"

fixtures = {}


def record(name, method, path, body=None, auth=True):
    fixtures[name] = call(method, path, body, token if auth else None)
    print(f"  recorded {name}")


record("health", "GET", "/health", auth=False)
record("auth-me", "GET", "/api/auth/me")
record("providers", "GET", "/api/ai/providers", auth=False)
record("breaker", "GET", "/api/ai/circuit-breaker")
record("models", "GET", "/api/ai/models")
record("local-runtimes", "GET", "/api/ai/local-runtimes")
record("runtime-gemma-empty", "GET", GEMMA + "?probe=true")
record("runtime-grok", "GET", "/api/ai/providers/grok/local-runtime?probe=true")
record("settings-grok", "GET", GROK_SETTINGS)
record("runtime-gemma-saved", "PATCH", GEMMA, RUNTIME)
record("runtime-gemma-probed", "GET", GEMMA + "?probe=true")
record("settings-grok-saved", "PATCH", GROK_SETTINGS, {"apiKey": "fake-key-for-recording-only-0000", "timeoutMs": 15000})
record("settings-grok-cleared", "PATCH", GROK_SETTINGS, {"apiKey": None, "timeoutMs": None})
record("test-mock", "POST", "/api/ai/mock/test")
record("test-grok", "POST", "/api/ai/grok/test")
record("health-gemma", "GET", "/api/ai/gemma/health")
record("route-grok", "POST", "/api/ai/route", {"provider": "grok"})
record("analyze-mock", "POST", "/api/ai/analyze", {"symbol": "RELIANCE", "provider": "mock"})
record("analyze-grok-fallback", "POST", "/api/ai/analyze", {"symbol": "RELIANCE", "provider": "grok"})
record("compare", "POST", "/api/ai/analyze", {"symbol": "TCS", "providers": ["mock", "grok", "gemma"]})
record("availability-check", "POST", "/api/ai/models/availability-check")
record("sync-catalogue", "POST", "/api/ai/models/sync-catalogue")
call("PATCH", GEMMA, RUNTIME_RESET, token)  # leave the runtime config as we found it

# No secret may ever be recorded: the API never returns one, and this proves it stays that way.
blob = json.dumps(fixtures)
for needle in ("fake-key-for-recording-only", login["accessToken"], PASSWORD):
    if needle in blob:
        sys.exit("A secret appeared in a recorded response — refusing to write the fixtures.")

with open(OUT, "w", encoding="utf-8") as fh:
    json.dump(fixtures, fh, indent=1, ensure_ascii=False)  # NOT sorted: the API's own key order is part of the response
    fh.write("\n")
print(f"wrote {OUT} ({len(fixtures)} responses)")
