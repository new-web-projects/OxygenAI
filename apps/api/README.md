# Oxygen AI API — FastAPI backend

The API Gateway Layer, Passage 1 §3. Everything backend belongs here now:
deterministic indicators, verification, the four AI providers, comparison
scoring and isolation, and database access. The Next.js app in the repo
root has none of this anymore — it calls this service over HTTP.

## Structure

```
app/
  main.py              FastAPI app: CORS, unified error handlers, rate-limit + observability
                       middleware, startup/shutdown jobs
  config.py            settings read from the environment (see .env.example)
  schemas.py           Pydantic models — the request/response contract
  errors.py            the single error body { error, code, detail, details?, errorId? }
  observability.py     structured logging, request ids, request timing
  rate_limit.py        per-user / per-IP limits (auth, analyze, admin, default buckets)
  cli.py               create-admin, set-role, purge-expired, generate-settings-key
  indicators.py        SMA/RSI/ATR + the synthetic OHLCV generator (the only bar source until P7)
  verify.py            entry/stop/target maths + the consistency check (unverifiable → null)
  scoring.py           the eight-axis comparison scoring
  comparison.py        multi-provider isolation (asyncio.gather, return_exceptions)
  utils.py             data-freshness and small helpers
  security/            passwords, JWT, auth + role dependencies, Fernet secret store, client network identity
  engine/              the deterministic engine: indicator library, regime classifier, market
                       structure, risk engine, pipeline, and the bridge to the optional C++ layer
  providers/           the AIProvider interface and the four providers (mock, Custom AI, Grok, Gemma 4);
                       router pieces: registry, model registry, circuit breaker, retry/timeout transport,
                       output normalisation, provider settings, model health + availability + lifecycle,
                       and local_runtime.py (the OpenAI-compatible local transport + runtime catalogue)
  rag/                 chunking, embeddings, pgvector retrieval, lexical rerank, maintenance
  tools/               the governed tool registry — 15 tools (8 live, 7 documented-unavailable)
  db/                  asyncpg access, one module per table family (users, models, signals, comparisons,
                       market_data, knowledge, audit, usage, health, ...)
  routers/             auth, analyze, comparisons, providers, models, tools, knowledge
tests/                 pytest; DB-backed modules skip themselves unless DATABASE_URL is set
```

## Setup

```bash
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
cp .env.example .env.local   # optional
.venv/bin/uvicorn app.main:app --reload --port 8000
```

`GET /health` for a quick check; interactive docs at `/docs` (FastAPI's
built-in Swagger UI, free from Pydantic's schemas).

## Testing

```bash
.venv/bin/mypy app --ignore-missing-imports
.venv/bin/pytest tests/ -q                                   # no database: DB-backed tests are skipped
DATABASE_URL=postgresql://localhost/oxygen_ai_test .venv/bin/pytest tests/ -q   # everything
```

The suite covers the indicator maths, scoring, the provider-set validator, the isolation guarantee,
auth and rate limiting, the model registry and runtime configuration, the OpenAI-compatible local
transport (against an in-process server over real sockets), RAG, the tool registry, and the HTTP
surface. The DB-backed modules need a database with every migration applied; use a throwaway
database — they create and remove their own `ZZ*` rows but assume no leftover provider settings.
One test (`test_native_bridge`) skips unless the C++ extension is built.

## What's real vs. not, specific to this service

- Real: everything listed in the repo-root README's status table under
  §3/§4/§6/§9/§10.
- Not real: no live call to Grok, Gemma, or a custom endpoint has been
  made from this sandbox — outbound network here is locked to package
  registries. Code compiles, type-checks, and correctly falls back to
  "unavailable" when unconfigured; the actual round-trip needs your keys
  and a run outside this sandbox.
- No migration tool — `../infra/migrations/*.sql` are hand-written,
  applied directly with `psql`. Fine for now; matters once the schema
  needs to evolve with a tracked history.

## Authentication (JWT is required)

`POST /api/ai/analyze` and the comparison-feedback endpoint require a
bearer token (Passage 4 §6.2). Setup, once per environment:

```bash
# 1. In apps/api/.env.local: a signing secret (never commit it) and a database
python -c "import secrets; print(secrets.token_urlsafe(48))"   # -> JWT_SECRET=
# DATABASE_URL=postgresql://...   (sessions live in Postgres)

# 2. Apply every migration in order (0005 adds the session indexes; 0006 de-duplicates and
#    constrains technical_indicators and repairs ai_models display names; 0007 makes the model
#    registry database-backed — one default/fallback per provider, one settings row per provider;
#    0008 adds the local-runtime config column and the per-transport health history.
#    All idempotent.)
for f in ../../infra/migrations/000*.sql; do psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f "$f"; done

# 3. Create the first admin — registration only ever yields the `user` role
python -m app.cli create-admin --email you@example.com      # prompts for the password
python -m app.cli set-role --email someone@example.com --role admin
```

Operational behaviour added in P2 (Passage 1 §9, Passage 4 §5.2–§5.3):

- **Retention.** Expired `sessions` rows and expired short-lived `memories` rows are
  deleted by `app/db/retention.py` — every `RETENTION_INTERVAL_SECONDS` (default
  3600, `0` disables) inside the API process, or on demand with
  `python -m app.cli purge-expired`. `audit_logs` and `trade_results` are never
  purged; long-term memory (`expires_at IS NULL`) is never purged.
- **Audit trail.** Knowledge upload/delete, manual tool invocations and CLI role
  changes write `audit_logs` rows (`db/audit.py`). Writes are best-effort and
  never fail the action they describe. Note `audit_logs.actor_id` is
  `ON DELETE RESTRICT` by specification, so an account that has an audit trail
  cannot be hard-deleted.
- **Error Center feed.** An unhandled exception returns `errorId`; the same id is
  the `error_id` of a durable `error_logs` row (type, message, stack, route, user).
- **Provider health history.** `POST /api/ai/{id}/test` and `GET /api/ai/{id}/health`
  each append an `ai_health_checks` row (`ok` / `down`).
- **Circuit breaker.** A provider that is simply *not configured* is no longer
  counted as a failure, so it reports `not_configured` instead of drifting to
  `circuit_open`.

Administration added in P3 (all admin-only, all audited — see `docs/implementation/ENDPOINT_CHECKLIST.md` §A2):

- **Model registry is the database's.** `ai_models` is the system of record: loaded at startup
  (the built-in catalogue is offered to an empty/older database once), re-read every
  `RUNTIME_CONFIG_REFRESH_SECONDS` (default 30; a change made on this instance applies at once) and on
  every admin write. `GET/POST/PATCH/DELETE /api/ai/models` manage it. A model with history cannot be
  deleted (retire it); retiring or deleting a provider's default promotes its fallback.
  **Model selection precedence:** an environment variable (`GROK_MODEL_ID`, `GEMMA_MODEL_ID`,
  `CUSTOM_AI_MODEL_ID`) wins whenever it is set, otherwise the registry's default —
  `GET /api/ai/providers` reports which (`modelSelectionSource`).
- **Provider settings.** `PATCH /api/ai/providers/{id}/settings` stores an API-key override (encrypted at
  rest with `SETTINGS_ENCRYPTION_KEY`), base URL, timeout, retries, region. Effective value = admin
  override > environment variable > default. The key is write-only: no response, log or audit row ever
  contains it. Without `SETTINGS_ENCRYPTION_KEY` the API refuses (503) rather than store plaintext, and the
  providers keep using their environment variables. Generate a key once with
  `python -m app.cli generate-settings-key` (it is not stored anywhere; comma-separate keys to rotate).
- **Provider enable/disable.** `PATCH /api/ai/providers/{id}` — a disabled provider reports
  `disabled` (never counted by the breaker) and single-provider requests are answered by mock *with the
  substitution stated* (`requestedProvider` + a warning).
- **Circuit-breaker thresholds** (`PUT/DELETE /api/ai/circuit-breaker/settings`, global and per provider,
  applied live) and a manual reset (`POST /api/ai/circuit-breaker/{id}/reset`).
- **Router health stage.** After two consecutive failures of a provider's default model (or a failed admin
  probe) its fallback model answers for 2 minutes; the answer says so in `validationWarnings`.
- **Retired-model automation (G02g).** A vendor "model not found" retires the model in memory *and* in
  `ai_models` and raises an `error_logs` alert; a periodic poll of the vendors' model lists
  (`MODEL_AVAILABILITY_INTERVAL_SECONDS`, default 6 h, `0` disables; `POST /api/ai/models/availability-check`
  runs it now) retires models the router uses that are no longer offered. The poll is mock-tested only.
- **`POST /api/ai/compare`** — Passage 1's named endpoint, the same code path as `POST /api/ai/analyze`
  with `mode: "multi"`.

Local / offline inference added in P4 (Passage 1 §4.4, §4.4.1; admin-only, audited):

- **Two providers can run offline: Gemma 4 and Custom AI.** Grok cannot ("Unavailable — hosted API
  only"). A local runtime is any OpenAI-compatible server — llama.cpp, MLX (Apple Silicon only),
  LiteRT-LM (E2B/E4B only), vLLM, Ollama, plus the alternates Passage 1 lists; `GET /api/ai/local-runtimes`
  returns the catalog with its classifications and recommendations.
- **Configure it:** `PATCH /api/ai/providers/{gemma|custom}/local-runtime` with runtime, host, port,
  model identifier, model path, quantization, GPU/CPU mode, context length, `enabled`, `offlineMode` and a
  fallback model. `GET` shows what is *effective* and where each value comes from, a resource-requirement
  estimate, a reference launch command, and a live reachability + model-availability check. The API
  **reads** runtimes; it never starts them (quantization/GPU/context are declarations that feed the
  estimate and the launch command).
- **Which transport answers Gemma 4:** offline mode (hard — no hosted call is ever made) →
  `GEMMA_TRANSPORT` → the admin's `enabled` → hosted. The source tag follows: a local answer is
  always `local_model`, never `hosted_api`. The Google key is never sent to a local runtime.
- **A runtime that is down** gives a controlled failure — a mock fallback tagged `fallback` in single
  mode, a `runtime_unreachable` slot in a comparison — never a pretence that offline inference worked.
  A model missing from the runtime falls back to the configured fallback model (stated in the result) and
  is **not** retired (it is not installed there; nothing was withdrawn upstream).
- **Health:** `GET /api/ai/gemma/health` reports both transports; `?transport=hosted_api|local_model`
  probes one. Each transport probed writes its own `ai_health_checks` row.
- **Custom AI needs no API key for a local runtime.** Locality is decided by parsing the URL's host (it
  used to be a substring match, so `https://localhost.evil.example` counted as local); a LAN runtime is
  local when you say so (`enabled`/host in the local-runtime config, or `CUSTOM_AI_SOURCE_TAG=local_model`).
- **Gemma 4's hosted transport now has timeouts and retries** like every other provider (the admin
  timeout/retry overrides apply to it too).

Roles: `admin` can upload/delete knowledge documents, call provider
`/test` and `/health`, and use the tool endpoints; any signed-in user can
analyse, search/list knowledge, and rate their own comparisons.

`AUTH_REQUIRED=false` re-enables anonymous analysis for local development
only (the API logs a warning at startup). Behind a reverse proxy set
`TRUSTED_PROXY_COUNT` (and start uvicorn with `--no-proxy-headers`) so rate
limits key off the real client address — see `app/security/network.py`.

## Knowledge base maintenance

Earlier versions stored an all-zero embedding for any chunk with no ASCII
letters or digits (for example a Bengali or Hindi document). Cosine
similarity against a zero vector is NaN, which made `POST
/api/knowledge/search` fail with `Out of range float values are not JSON
compliant: nan`. New code cannot write such rows and search skips any that
remain, but a skipped row is also unsearchable. To repair rows already in your
database:

```bash
cd apps/api
python -m app.rag.maintenance reembed-unusable --dry-run   # report only
python -m app.rag.maintenance reembed-unusable             # re-embed (or drop, if nothing embeddable)
python -m app.rag.maintenance reembed-unusable --document-id <uuid>   # one document
```

It is safe to re-run. It uses whichever embedder is configured now and does
not touch healthy rows.
