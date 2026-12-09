# Oxygen AI

A **decision-support research platform for traders — not a trading system.** A user asks a market
question; the platform routes it to any combination of three independent AI providers — a Custom AI,
Grok (xAI), and Gemma 4 (hosted, or run fully offline) — and returns a structured, schema-validated
analysis that can legitimately say **"NO VALID TRADE SETUP"**. Every number a model reasons over is
computed by a deterministic engine, never by the model. It places no orders and connects to no broker.

What to build comes from the blueprint (Revision 3: Passages 1–3 plus Passage 4's correction and
recovery layer). **Where the build stands, phase by phase, is [`docs/implementation/PLAN.md`](docs/implementation/PLAN.md);
every endpoint, with its auth, errors and test status, is in
[`docs/implementation/ENDPOINT_CHECKLIST.md`](docs/implementation/ENDPOINT_CHECKLIST.md).** This README only
orients you; when they disagree, those two files are right.

## Layout

```
app/, lib/             Next.js 15 (TypeScript, Tailwind) — the web UI. It calls the API over HTTP and
                       holds no backend logic.
  app/page.tsx           the analysis page (single + multi-provider comparison)
  app/admin/             the Admin Panel (/admin): providers, models, local runtimes, usage & health
  lib/                   API client, types, and the pure form/label logic (unit-tested)
apps/api/              FastAPI (Python 3.12) — auth, rate limiting, the deterministic engine, the provider
                       router, RAG, the tool registry, database access. See apps/api/README.md.
native/                Optional C++ (pybind11) performance layer. The Python implementation is always
                       kept as the fallback, and a parity test gates every native kernel.
infra/migrations/      Eight hand-written SQL migrations — PostgreSQL 16 + pgvector.
docs/implementation/   PLAN.md (roadmap + per-phase delivery record) and ENDPOINT_CHECKLIST.md.
tests/ui/              Component tests for the UI (jsdom + recorded API responses) — see "Verification".
```

## Run it

You need Python 3.12, Node ≥ 22.6, and — for anything beyond the offline demo — PostgreSQL 16 with pgvector.

```bash
# 1. Database (see infra/migrations/README.md)
createdb oxygen_ai
for f in infra/migrations/000*.sql; do psql -v ON_ERROR_STOP=1 -f "$f" oxygen_ai; done

# 2. API
cd apps/api
python3 -m venv .venv && .venv/bin/pip install -r requirements.txt
cp .env.example .env.local     # then set at least:
#   DATABASE_URL=postgresql://localhost/oxygen_ai
#   JWT_SECRET=<a long random string — never commit it>
#   SETTINGS_ENCRYPTION_KEY=<output of: .venv/bin/python -m app.cli generate-settings-key>
#   (provider keys are optional here — an admin can store them in the Admin Panel instead)
.venv/bin/python -m app.cli create-admin --email you@example.com      # prompts for a password (≥ 12 characters)
.venv/bin/uvicorn app.main:app --reload --port 8000

# 3. Web UI (repo root)
cp .env.example .env.local     # NEXT_PUBLIC_API_BASE_URL defaults to http://localhost:8000
npm ci
npm run dev                    # http://localhost:3000   ·   Admin Panel: http://localhost:3000/admin
```

With no provider configured the **offline mock** answers, so the whole flow works without any key; a
request for an unconfigured provider is answered by the mock and says so (`requestedProvider` plus a
warning), and a comparison shows that provider's slot as unavailable with the reason.

**Authentication is required** (`AUTH_REQUIRED=true` by default). Registration only ever creates the
`user` role; promote an account with `python -m app.cli set-role --email you@example.com --role admin`.
The Admin Panel always needs an admin account — even in the dev-only `AUTH_REQUIRED=false` mode, which
relaxes only the analysis endpoints.

## What exists

Phases P1–P5 are done (see PLAN.md for what each delivered, decided and could not verify):

* **API gateway** — JWT auth with server-side sessions, roles, per-user/IP rate limits, one error
  body everywhere, request ids and structured logs.
* **Deterministic engine** — indicators, regime classifier, market structure, risk engine, and a
  verification stage that nulls anything it cannot trace to a computed value. Optional C++ kernels.
* **Providers** — Custom AI, Grok, Gemma 4 and an offline mock behind one interface; a router with
  circuit breaker, retry/timeout and a database-backed **model registry**; Gemma 4 and Custom AI can
  run against a **local runtime** (llama.cpp, MLX, LiteRT-LM, vLLM, Ollama, …); multi-provider
  comparison with failure isolation and eight-axis scoring.
* **RAG** over pgvector, and a governed **tool registry** (15 tools: 8 live, 7 that honestly report
  what they are waiting on).
* **Admin Panel (P5)** — role-gated; provider enable/priority, write-only credentials, model
  registry CRUD, the full local-runtime form with live health/availability/resource display, test /
  health / routing-preview buttons, circuit-breaker state and reset, and a usage widget.

## What does not exist yet — stated plainly

* **Prices are synthetic.** The only bar source is the labelled demo generator; vendor adapters are P7.
* **Providers do not call the tools yet** — the registry is governed and logged, but the orchestration
  loop is P6.
* **No live provider call has ever been made from the build environment** (outbound network there is
  package registries only). Grok, hosted Gemma 4 and every local runtime are tested against fakes —
  including an in-process OpenAI-compatible server over real sockets — and degrade correctly when
  unconfigured. A real key and a real runtime are the remaining proof.
* **Provider quota is not shown**, because the API does not expose it yet (usage reads are P12). The
  Admin Panel says so rather than showing a made-up number.
* **The UI has not been looked at in a browser.** Layout and styling are unverified; behaviour is
  covered by component tests (below).
* Redis, WebSocket, memory layers, custom indicators, backtesting, paper trading and voice: P8–P12
  or deferred by the blueprint itself. See PLAN.md §1 and §3.

## Verification

```bash
# Backend (from apps/api)
.venv/bin/mypy app --ignore-missing-imports
.venv/bin/pytest tests -q                  # DB-backed tests skip without DATABASE_URL
DATABASE_URL=postgresql://localhost/oxygen_ai_test .venv/bin/pytest tests -q   # all of them (throwaway DB)

# Frontend (from the repo root)
npm run typecheck
npm run test:client     # unit tests of lib/: API client, form logic, labels (Node ≥ 22.6)
npm run test:ui         # renders the real components in jsdom against recorded API responses
npm run build
npm audit

# Native layer (optional)
cmake -S native -B native/build && cmake --build native/build && ctest --test-dir native/build
```

`test:ui` drives the real Admin Panel and analysis page — bundled with esbuild, rendered with React in
jsdom — against responses **recorded from the running API** (`tests/ui/fixtures.json`), and asserts on the
exact requests each click sends. It is not a browser: it proves behaviour and data flow, not pixels.
When a later phase changes a response, re-record with `tests/ui/record_fixtures.py` (instructions inside;
it needs a throwaway database).

## Notes

* Earlier phases were delivered as one-shot `apply_*.sh` scripts and per-phase `phase*.patch` files that sat
  in the repo root. They are gone (removed in P5): their content is already in the tree, the history is in
  git, and running one of the scripts would have overwritten current files with early versions.
* The JWT is kept in `sessionStorage` (PLAN.md D3). Moving to an httpOnly cookie needs CSRF handling
  and is a separate change.
