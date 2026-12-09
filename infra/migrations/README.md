# Database

PostgreSQL 16 with the `pgvector` extension — one database for everything (Passage 1 §9;
the reasoning is Passage 4 §5.1). The schema is eight hand-written SQL migrations, applied in
order. The API (`apps/api`) is wired to it: it reads and writes every table family below.

| Migration | What it does |
|---|---|
| `0001_init.sql` | The full schema — Passage 1 §9.1's corrected `ai_comparisons` + `ai_comparison_results` + `ai_health_checks`, plus the ~34 tables Passage 4 §5.2 restored — with the CHECK constraints, `ON DELETE` policies and indexes of §5.3. **38 tables.** |
| `0002_ai_models_unique.sql` | `UNIQUE (provider_id, model_id)` on `ai_models` — without it the per-request upsert was a duplicate row every time. |
| `0003_add_comparison_rating.sql` | `ai_comparisons.user_rating` (the comparison UI's "User rating" action). |
| `0004_seed_roles.sql` | Seeds the `user` and `admin` roles and their permissions (registration needs a default role; RBAC needs a privileged one). |
| `0005_auth_hardening.sql` | Index-only: `sessions(token_hash)` and friends — authentication runs on every request. Idempotent. |
| `0006_persistence_hygiene.sql` | De-duplicates and adds a UNIQUE key to `technical_indicators`; repairs `ai_models` display names that were overwritten. Idempotent. |
| `0007_provider_registry.sql` | The database becomes the model registry's system of record: at most one default and one fallback model per provider, one settings row per provider. Idempotent. |
| `0008_local_runtime.sql` | `ai_provider_settings.local_runtime` (jsonb) and `ai_health_checks.transport` — local/offline runtime configuration and per-transport health history. Idempotent. |

## Applying them

```bash
createdb oxygen_ai
for f in infra/migrations/000*.sql; do
  psql -v ON_ERROR_STOP=1 -f "$f" oxygen_ai
done
export DATABASE_URL=postgresql://localhost/oxygen_ai   # in apps/api/.env.local
```

`CREATE EXTENSION vector` is in `0001`, so the server needs pgvector available: most managed
Postgres hosts (Supabase, Neon, RDS with the right parameter group) ship it; a local install needs
`postgresql-16-pgvector` (Debian/Ubuntu) or the equivalent.

**Verified** (re-run for the P5 delivery): all eight applied in order to a fresh PostgreSQL 16 +
pgvector 0.6.0 database with `ON_ERROR_STOP=1` — every migration succeeded, 38 tables — and the
backend test suite then ran against it (818 passed, 1 skipped).

Two things you will see and can ignore:

* `0001` ends with pgvector's notice that an `ivfflat` index was created on an empty table
  ("low recall"). It is a known defect (PLAN.md defect 17, fixed in P9 by building the index after
  data is loaded); retrieval is correct without it at this scale.
* Re-running `0005`–`0008` is safe (idempotent); `0001`–`0004` are for a fresh database.

## What this is not

* **No migration tool.** These are plain SQL files applied with `psql`; there is no history table
  recording which have run. Fine while the schema is young; adopt Alembic (or similar) before you
  need to evolve a database that holds data you cannot recreate.
* **No automated rollback.** The migrations are forward-only. Take a backup before applying one to
  a database you care about.
* **Retention is a job, not a trigger.** Expired sessions and short-lived memories are removed by
  `python -m app.cli purge-expired` (run it on a schedule); `audit_logs` and `trade_results` are
  kept indefinitely by design. `ai_health_checks` and `error_logs` have no purge yet (PLAN.md
  defect 27, P12).
