# Endpoint reconciliation — Passage 1 §10 + Passage 4 §6.1–§6.3

Built from the **live route table** of the application (`app.routes`), then compared with
the endpoints Passage 1/4 name. Updated at the end of every phase.

Required contract shape (P4 §6.3): Method · Path · Authentication · Request schema ·
Response schema · Error schema · Rate limits · Permissions. Errors everywhere use the single
body `{ "error", "code", "detail", "details"?, "errorId"? }` (`app/errors.py`).

Rate-limit buckets (`app/rate_limit.py`, per user when authenticated, else per validated
client IP): `auth` 10/min · `analyze` 30/min · `admin` 60/min (models, route, provider
test/health) · `default` 120/min.

## A. Implemented (18 routes in P1/H1/P2, +15 in P3 — see A2, +3 in P4 — see A3; P5 added none — its consumers are in A4)

| Method · Path | Request → Response | Authn / Authz | Validation & errors | Persistence · deps | Status · Tests |
|---|---|---|---|---|---|
| GET `/health` | — → `{status, service, databaseConfigured, authConfigured, authRequired, nativeLayerAvailable}` | none | — | — | Done · smoke-run against real uvicorn; automated test added in P2 (`test_p2_foundations.py`) |
| POST `/api/auth/register` | `RegisterRequest{email, password 12–256}` → `TokenResponse{accessToken, tokenType, expiresIn, user}` | none · `auth` bucket | 400 invalid **or email already registered** · 503 auth not configured | `users`, `sessions` (IP validated) | Done · integration ✔ |
| POST `/api/auth/login` | `LoginRequest` → `TokenResponse` | none · `auth` bucket | 401 identical for unknown/wrong/inactive; constant-time | `sessions` | Done · integration ✔, timing-decoy ✔ |
| POST `/api/auth/logout` | — → `{ok}` | JWT (scheme case-insensitive) | idempotent | deletes `sessions` row | Done · integration ✔ (3 scheme casings) |
| GET `/api/auth/me` | — → `UserResponse` | JWT | 401 · 503 store down | reads `users` | Done · integration ✔ |
| POST `/api/ai/analyze` | `AnalyzeRequest{symbol≤20, mode?, provider?, providers[2–3]?, timeframe:"1d", accountEquity?…}` → `TradeAnalysis` (single) \| `ComparisonResponse` (multi) | **JWT required** (`AUTH_REQUIRED=false` = dev only) · `analyze` bucket | 400 invalid · 401 · **409 market data unavailable/invalid** · 503 provider unavailable (only if the fallback also fails) · a verification failure is a 200 `NO_VALID_SETUP` | `market_data`, `technical_indicators`, `trading_signals`, `usage_logs`, `conversations`+`ai_comparisons`+`ai_comparison_results` (multi) · engine, RAG, router | Done* · HTTP auth ✔; engine/router unit ✔. *Array-shape question D4 → P3/P12 |
| PATCH `/api/ai/comparisons/{id}` | `RateComparisonRequest{rating 1–5?, preferredProviderId?}` → `ComparisonFeedback` | JWT required · **owner or admin only** (non-owner gets 404) | 400 malformed id · 404 | `ai_comparisons` | Done · integration ✔ |
| GET `/api/ai/providers` | — → provider list | **none (public)** — reveals which providers are configured; tighten decision → P12 | — | registry | Done · no HTTP test (P12) |
| POST `/api/ai/route` | `RouteRequest{mode?, provider?, providers?, allowFallback}` → `RouteResponse{mode, decisions[]}` | JWT (any role) · `admin` bucket | 400 | registry + breaker (no execution) | Done · integration ✔ |
| GET `/api/ai/tools` | — → tool list | JWT + **admin** | 401/403 | `tool_registry` | Done · registry-level tests (HTTP test → P6) |
| POST `/api/ai/tools/{name}/invoke` | tool input → tool output | JWT + **admin** | 404 unknown tool. Tool failures are **HTTP 200** with the outcome in the body: `{tool, status: ok\|error\|timeout, output, error, latencyMs, available}`; runs as `provider_id="custom"` for permission checks | `tool_calls`; `audit_logs` row `tool.invoke` (P2 ✔) | Done · registry-level ✔, audit ✔ (HTTP test → P6) |
| POST `/api/ai/{provider_id}/test[?transport=]` | — → `HealthResponse{ok, latencyMs, modelChecked, latency_ms, model_checked, detail, transport, transports[]}` (both spellings, always equal; `transports` lists each transport probed — Gemma 4 has two) | JWT + **admin** · `admin` bucket | 404 unknown provider · 400 bad/unsupported `transport` | provider call; one `ai_health_checks` row **per transport probed** (P2/P4 ✔, `transport` column) | Done · admin gating ✔; P4 §6.2's `{ok, latency_ms, model_checked}` ✔ (P3); a probe also feeds the router's per-model health (P3) |
| GET `/api/ai/{provider_id}/health` | — → `HealthResponse` | JWT + **admin** · `admin` bucket | as above | provider call; one `ai_health_checks` row per transport probed (P2/P4 ✔, `ok`/`down`) | Done · Gemma 4 reports BOTH transports (P4); `?transport=hosted_api\|local_model` probes one |
| POST `/api/knowledge/upload` | `KnowledgeUploadRequest{title, content, sourceType}` → `{documentId, chunkCount, embeddingModel, skippedChunks}` | JWT + **admin** | 400 invalid **or nothing indexable** (e.g. only punctuation/emoji; the document is stored as `failed`) · 403 | `knowledge_documents/chunks`, `embeddings` (never a zero vector); `audit_logs` row `knowledge.upload` (P2 ✔) | Done · authz ✔, H1 regression ✔, audit ✔ |
| POST `/api/knowledge/upload/file` | multipart PDF/TXT/CSV | JWT + **admin** | 400 unsupported · size limit (**reads whole file before checking** → P9) | same; `audit_logs` row `knowledge.upload` (P2 ✔) | Done · authz ✔, audit ✔ |
| POST `/api/knowledge/search` | `KnowledgeSearchRequest{query, topK}` → `KnowledgeChunkResponse[]` (`score` is a finite number, enforced by the schema) | JWT (any role) | 400 · a query with no letters/digits returns `[]` (200) | pgvector; rows with undefined similarity are never returned | Done · authz ✔, H1 regression ✔ |
| GET `/api/knowledge/documents` | → documents | JWT (any role) | — | — | Done · authz ✔ |
| DELETE `/api/knowledge/documents/{id}` | — | JWT + **admin** | 404 | cascades chunks/embeddings; `audit_logs` row `knowledge.delete` (P2 ✔) | Done · authz ✔, audit ✔ |

**Spec ambiguity recorded (not silently resolved):** P4 §6.2 lists "409 market data unavailable →
engine returns NO_VALID_SETUP, not an HTTP error". Those two halves conflict. The baseline raises
HTTP 409 when the engine cannot run at all (too few / invalid bars) and returns a 200
`NO_VALID_SETUP` when the engine ran but verification failed. Kept as-is; to be revisited in P7,
when real market-data adapters make "stale vs unavailable" a first-class distinction.

## A2. Implemented in P3 (admin-only unless stated; every write → `audit_logs`)

| Method · Path | Request → response | Auth · bucket | Errors | Persistence | Status |
|---|---|---|---|---|---|
| GET `/api/ai/models[?provider=]` | → `ModelResponse[]` | admin · `admin` | 400 unknown provider | `ai_models` | Done · authz matrix ✔ |
| POST `/api/ai/models` | `ModelCreateRequest` → **201** `ModelResponse` | admin | 400 validation / unknown provider · 409 duplicate | `ai_models`; audit `model.create`; registry reloaded | Done · tests ✔ |
| GET `/api/ai/models/{id}` | → `ModelResponse` | admin | 404 (incl. non-uuid) | — | Done |
| PATCH `/api/ai/models/{id}` | partial `ModelUpdateRequest` (`config` is **merged**) → `ModelResponse` | admin | 400 empty / null / contradiction · 404 · 409 concurrent default change | audit `model.update` (before + after) | Done · tests ✔ |
| DELETE `/api/ai/models/{id}` | → `{ok, id}` | admin | 404 · **409 if the model has history** (lists the referencing tables; retire it instead) | audit `model.delete` | Done · tests ✔ |
| POST `/api/ai/models/sync-catalogue[?force=true]` | → `{offered[], force}` | admin | — | `ai_models`, `system_settings.model_catalogue_seeded`; audit | Done |
| POST `/api/ai/models/availability-check` | → per-provider `{checked, modelsOffered, retired[], skippedReason}` | admin | — | retirements → `ai_models` + `error_logs` alert + `audit_logs` | Done · **mock-tested only** (no vendor list endpoint reachable) |
| PATCH `/api/ai/providers/{id}` | `{enabled?, priority?}` | admin | 400 · 404 | `ai_providers`; audit `provider.update` | Done · tests ✔ |
| GET `/api/ai/providers/{id}/settings` | → effective values **and where each comes from**; never the key | admin | 404 · 400 (`mock`) | — | Done · tests ✔ |
| PATCH `/api/ai/providers/{id}/settings` | `{apiKey?, baseUrl?, timeoutMs?, retryCount?, region?}` — absent = untouched, `null` = clear | admin | 400/422 · 404 · **503 `not_configured` without `SETTINGS_ENCRYPTION_KEY`** | `ai_provider_settings` (key encrypted); audit **without** the secret | Done · tests ✔ |
| GET `/api/ai/circuit-breaker` | → thresholds + live per-provider state | admin | — | `system_settings` | Done |
| PUT `/api/ai/circuit-breaker/settings` | `BreakerSettingsRequest` (omitted = env default) | admin | 400/422 | `system_settings['circuit_breaker']`; applied live; audit | Done · tests ✔ |
| DELETE `/api/ai/circuit-breaker/settings` | → effective view | admin | — | removes the override; audit | Done |
| POST `/api/ai/circuit-breaker/{id}/reset` | → `{providerId, state}` | admin | 404 | audit | Done |
| POST `/api/ai/compare` | `CompareRequest{symbol, providers[2–3] (alias `provider_ids`), …}` → `ComparisonResponse` | JWT (`AUTH_REQUIRED`) · `analyze` | 400/422 · 401 | **same code path as analyze `mode:"multi"`** | Done · parity test ✔ |

## A3. Implemented in P4 — local / offline runtimes (admin-only, audited)

| Method · Path | Request → response | Auth · bucket | Errors | Persistence | Status |
|---|---|---|---|---|---|
| GET `/api/ai/local-runtimes` | → the runtime catalog (11 runtimes with classification/tier/constraints), recommended-by-scenario map, server platform | admin · `admin` | — | — | Done · authz ✔ |
| GET `/api/ai/providers/{id}/local-runtime[?probe=true]` | → stored config, **effective** values and their sources, runtime descriptor, resource estimate, reference launch command, live probe + model availability (`probe=false` skips the network) | admin | 404 unknown · 400 `mock` · **`grok` → 200 `{supported:false, offline:{available:false, reason:"Unavailable — hosted API only"}}`** | — | Done · tests ✔ |
| PATCH `/api/ai/providers/{id}/local-runtime` | `LocalRuntimePatchRequest` (absent = untouched, `null` = clear): `enabled, offlineMode, runtime, host, port, useTls, basePath, modelName, modelPath, quantization, computeMode, gpuLayers, contextLength, parametersB, fallbackModelName` → the view | admin | 400 with **every** validation error listed in `details.errors` (warnings returned, non-blocking) · 400 `grok` ("Unavailable — hosted API only") / `mock` · 404 | `ai_provider_settings.local_runtime` (jsonb; NULL when nothing is configured); audit `provider.local_runtime_update` (before + after); process reloaded | Done · tests ✔ |
| (public) GET `/api/ai/providers` | each provider gains `offline{available, enabled, offlineMode, transport, reason}`; reveals no host, path or credential | public | — | — | Done |

## A4. Consumed by the Admin Panel — P5 (no new routes)

P5 is frontend-only: it adds **no endpoint and no migration**. The Admin Panel (`/admin`) and the shared
client (`lib/admin-api.ts`) consume 18 existing endpoints; authorization is whatever the endpoint already
enforces — the panel's role gate is a usability layer and is never the boundary. "UI ✔" means the component
test (`npm run test:ui`: the real component rendered in jsdom, asserting the exact request sent and the
rendering of the response) passes; the responses those tests use were **recorded from the running API**,
and every one of their key sets was compared with `lib/admin-types.ts` (0 mismatches). No browser was
available, and no live provider was reachable.

| Method · Path | Panel control | Auth (enforced by the API) | UI verification |
|---|---|---|---|
| GET `/api/ai/providers` | Providers tab (every card); active-model badge; Models tab summary + env-pinned notice; the analysis page's model badge names | public | UI ✔ |
| PATCH `/api/ai/providers/{id}` | card: **Enabled** + **Priority** — only changed fields sent; an unchanged form sends nothing | admin | UI ✔ |
| GET `/api/ai/providers/{id}/settings` | **Settings…**: effective values + where each comes from; never the key; secret-store and undecryptable-key warnings | admin | UI ✔ |
| PATCH `/api/ai/providers/{id}/settings` | **Save settings**: key write-only (sent alone, field emptied, secret absent from the DOM), **Clear stored key** → `null`, base URL / timeout / retries / region | admin | UI ✔ |
| POST `/api/ai/{provider_id}/test[?transport=]` | **Test credentials** (Gemma 4: transport select) | admin | UI ✔ · API probes: no live provider reachable |
| GET `/api/ai/{provider_id}/health[?transport=]` | **Check health** — Gemma 4's hosted API and local runtime shown separately; "not probed" ≠ "failed" | admin | UI ✔ · API probes: no live provider reachable |
| POST `/api/ai/route` | **Preview routing** (what the router would resolve; no AI call) | JWT, any role | UI ✔ |
| GET `/api/ai/circuit-breaker` | circuit pill on each card; **Usage & health** counters | admin | UI ✔ |
| POST `/api/ai/circuit-breaker/{id}/reset` | **Reset circuit breaker** (shown only while there is something to reset) | admin | UI ✔ |
| GET `/api/ai/models[?provider=]` | Models table + provider filter | admin | UI ✔ |
| POST `/api/ai/models` | **Add model** (client-side checks mirror the API's; 409 shown verbatim) | admin | UI ✔ |
| PATCH `/api/ai/models/{id}` | **Edit** (changed fields only; `config` is merged — said in the form); **Retire instead** | admin | UI ✔ |
| DELETE `/api/ai/models/{id}` | **Delete** (inline confirm); a 409 "has history" offers **Retire instead** | admin | UI ✔ |
| POST `/api/ai/models/sync-catalogue[?force=true]` | **Sync catalogue** (+ "restore removed entries") | admin | UI ✔ |
| POST `/api/ai/models/availability-check` | **Run availability check** | admin | UI ✔ renders the recorded response and a hand-built retirement · the check itself is **mock-tested only** (P3) |
| GET `/api/ai/local-runtimes` | runtime selector, tier / platform / size constraints, recommended-by-scenario | admin | UI ✔ |
| GET `/api/ai/providers/{id}/local-runtime[?probe=true]` | form load; status panel (health, availability, effective values, resource estimate, launch hint); **Re-probe** | admin | UI ✔ · live runtime: none reachable |
| PATCH `/api/ai/providers/{id}/local-runtime` | **Save configuration**, **Reset to defaults** (explicit `null`s); the API's full `details.errors` list is shown | admin | UI ✔ |

Also used by the shell (existing, unchanged): `GET /health`, `GET /api/auth/me`, `POST /api/auth/login`,
`POST /api/auth/logout`. The shell calls **none** of the endpoints above until `/api/auth/me` reports the
admin role (a test asserts zero `/api/ai/*` requests for an anonymous visitor and for a signed-in non-admin);
a 401 mid-session returns to sign-in, a 403 is reported as a role problem.

Admin endpoints that exist but the panel does not use yet: `GET /api/ai/models/{id}` (the list carries
everything), `PUT`/`DELETE /api/ai/circuit-breaker/settings` (threshold editing — system settings, P13), and
the tools / knowledge admin endpoints (P13).

## B. Required by Passage 1/4 but not yet implemented

| Method · Path | Source | Spec detail | Phase |
|---|---|---|---|
| Market Data (quotes, history, instruments) | P4 §6.3 | via adapter abstraction | P7 |
| Indicators (list/compute; custom-indicator CRUD + test) | P4 §6.3, G01b | constrained expression tree; backtest-before-enable | P8 |
| Memory (user-scoped get/put/delete/export) | P1 §8 | explicit delete/export for long-term + session | P10 |
| WebSocket `/ws/conversations/{id}` | P1 §3 | auth, channel isolation, persistence, pub/sub | P11 |
| Users (admin CRUD) | P4 §6.3 | admin | P12 |
| Trading Signals (list/read) | P4 §6.3 | user-scoped | P12 |
| History (save/list user results) | P4 §3.6 "Save result" | per-user | P12 |
| Usage | P4 §6.3 | reads `usage_logs` | P12 |
| Monitoring (dashboards) | P4 §6.3 | reads `ai_health_checks` | P12 |
| Errors (error center) | P4 §6.3 | reads/updates `error_logs` (status workflow) | P12 |
| Admin (system settings versioned, audit log read) | P1 §8, P4 §6.3 | admin | P12 |
| Feedback | P4 §5.2 `feedback` | rating on signals | P12 |

## C. Deferred — owning subsystem/spec outside Passage 1 + 4

Backtesting (run/results), Paper Trading (positions), Voice (session), Charting data,
payments/billing, News/Sentiment. Contracts follow the same shape and are deliberately deferred
(P4 §6.3: "deferred to a Phase-1 OpenAPI-spec task rather than pre-written"). The tools that
depend on them (`backtesting`, `portfolio_analyzer`, `news`, `sentiment`, …) already return
an explicit *unavailable* result. P14 exports the OpenAPI document so the remaining
contracts can be added against a real schema.

## D. The 19 required endpoint categories (P4 §6.3)

| Category | State |
|---|---|
| Auth | ✔ |
| Users | P12 |
| AI | ✔ (analyze, compare) |
| Grok | ✔ generic test/health + snake_case (P3) |
| Custom AI | ✔ generic test/health + local runtime (P4) |
| AI Provider Routing | ✔ `/route` |
| AI Model Management | ✔ (P3) |
| Market Data | P7 |
| Indicators | P8 |
| Trading Signals | P12 |
| Backtesting | deferred (C) |
| Paper Trading | deferred (C) |
| Knowledge | ✔ |
| Memory | P10 |
| Voice | deferred (C) |
| Admin | P12 |
| Monitoring | P12 |
| Errors | P12 |
| Usage | P12 |
