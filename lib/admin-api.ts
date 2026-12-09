/**
 * The shared Admin Panel API client (P5).
 *
 * One typed method per admin endpoint the panel uses — no component builds a URL or parses an
 * error body itself. The client is a factory that takes the fetcher to use (in the app:
 * `apiFetch` from lib/api.ts, which attaches the bearer token and turns a 401 on a token-bearing
 * request into `SessionExpiredError`), so this module has no runtime imports of other local
 * modules. That keeps it loadable by Node's type-stripping test runner exactly like lib/api.ts is
 * (see lib/admin-api.test.mjs) and lets the tests drive it with a stub.
 *
 * Errors: every non-2xx response is the API's single error body
 * `{ error, code, detail, details?, errorId? }` (apps/api/app/errors.py) and becomes an
 * `AdminApiError` carrying all of it. A network failure becomes an `AdminApiError` with status 0.
 * `SessionExpiredError` is deliberately NOT wrapped: callers must see it to end the session.
 */

import type {
  AdminModel,
  AvailabilityCheckResult,
  BreakerView,
  HealthResponse,
  LocalRuntimeCatalog,
  LocalRuntimePatch,
  LocalRuntimeView,
  ModelCreateInput,
  ModelUpdateInput,
  ProviderFlags,
  ProviderPatch,
  ProviderSettingsPatch,
  ProviderSettingsView,
  ProviderSummary,
  RouteResponse,
  SyncCatalogueResult,
  TransportName,
} from "@/lib/admin-types";

export type Fetcher = (path: string, init?: RequestInit) => Promise<Response>;

export interface AdminApiErrorInit {
  status: number;
  code?: string | null;
  details?: unknown;
  errorId?: string | null;
  retryAfterSeconds?: number | null;
}

export class AdminApiError extends Error {
  status: number;
  code: string;
  details: unknown;
  errorId: string | null;
  retryAfterSeconds: number | null;

  constructor(message: string, init: AdminApiErrorInit) {
    super(message);
    this.name = "AdminApiError";
    this.status = init.status;
    this.code = init.code || "error";
    this.details = init.details ?? null;
    this.errorId = init.errorId ?? null;
    this.retryAfterSeconds = init.retryAfterSeconds ?? null;
  }

  /** 403: signed in, but the role is not enough. */
  get forbidden(): boolean {
    return this.status === 403;
  }

  /** Every validation error the API listed (local-runtime PATCH returns `details.errors`). */
  get validationErrors(): string[] {
    return stringList(isRecord(this.details) ? this.details.errors : undefined);
  }

  get validationWarnings(): string[] {
    return stringList(isRecord(this.details) ? this.details.warnings : undefined);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

/** `apiFetch` throws this (lib/api.ts) when a token-bearing request comes back 401. */
export function isSessionExpired(err: unknown): err is Error {
  return err instanceof Error && err.name === "SessionExpiredError";
}

/** The sentence to show for any failure. Never throws, never returns an empty string. */
export function describeApiError(err: unknown): string {
  if (err instanceof AdminApiError) {
    if (err.status === 403) return `${err.message} (your role does not allow this)`;
    if (err.status === 429 && err.retryAfterSeconds)
      return `${err.message} (retry in about ${err.retryAfterSeconds}s)`;
    if (err.status >= 500 && err.errorId) return `${err.message} (error id ${err.errorId})`;
    return err.message;
  }
  if (err instanceof Error && err.message) return err.message;
  return "Unexpected error";
}

const enc = encodeURIComponent;

function transportQuery(transport?: TransportName | null): string {
  return transport ? `?transport=${enc(transport)}` : "";
}

export function createAdminApi(fetcher: Fetcher) {
  async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const init: RequestInit = { method };
    if (body !== undefined) init.body = JSON.stringify(body);

    let res: Response;
    try {
      res = await fetcher(path, init);
    } catch (err) {
      if (isSessionExpired(err)) throw err;
      throw new AdminApiError("Cannot reach the API — check that it is running and reachable.", {
        status: 0,
        code: "network_error",
      });
    }

    let text = "";
    try {
      text = await res.text();
    } catch {
      text = "";
    }
    let data: unknown = undefined;
    let parsed = true;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        parsed = false;
      }
    }

    if (!res.ok) {
      const body = isRecord(data) ? data : {};
      const message =
        (typeof body.error === "string" && body.error) ||
        (typeof body.detail === "string" && body.detail) ||
        `Request failed (${res.status})`;
      const retry = Number(res.headers.get("Retry-After"));
      throw new AdminApiError(message, {
        status: res.status,
        code: typeof body.code === "string" ? body.code : null,
        details: body.details,
        errorId: typeof body.errorId === "string" ? body.errorId : null,
        retryAfterSeconds: Number.isFinite(retry) && retry > 0 ? retry : null,
      });
    }
    if (!parsed) {
      throw new AdminApiError("The API returned a response that is not valid JSON.", {
        status: res.status,
        code: "invalid_response",
      });
    }
    return data as T;
  }

  return {
    // ---- providers ------------------------------------------------------------------------
    /** GET /api/ai/providers — public: configuration booleans and catalogue data, never a credential. */
    listProviders: () => request<ProviderSummary[]>("GET", "/api/ai/providers"),
    /** PATCH /api/ai/providers/{id} — enable/disable, priority. */
    patchProvider: (providerId: string, patch: ProviderPatch) =>
      request<ProviderFlags>("PATCH", `/api/ai/providers/${enc(providerId)}`, patch),
    /** GET /api/ai/providers/{id}/settings — effective values and where each comes from; never the key. */
    getProviderSettings: (providerId: string) =>
      request<ProviderSettingsView>("GET", `/api/ai/providers/${enc(providerId)}/settings`),
    /** PATCH …/settings — absent key = untouched, `null` = clear the override. */
    patchProviderSettings: (providerId: string, patch: ProviderSettingsPatch) =>
      request<ProviderSettingsView>("PATCH", `/api/ai/providers/${enc(providerId)}/settings`, patch),

    // ---- test / health / routing ----------------------------------------------------------
    /** POST /api/ai/{id}/test — verifies the stored credentials. `transport` is Gemma 4 only. */
    testProvider: (providerId: string, transport?: TransportName | null) =>
      request<HealthResponse>("POST", `/api/ai/${enc(providerId)}/test${transportQuery(transport)}`),
    /** GET /api/ai/{id}/health — the same probe; Gemma 4 reports hosted and local separately. */
    providerHealth: (providerId: string, transport?: TransportName | null) =>
      request<HealthResponse>("GET", `/api/ai/${enc(providerId)}/health${transportQuery(transport)}`),
    /** POST /api/ai/route — what the router would resolve for this provider right now. */
    routePreview: (providerId: string) =>
      request<RouteResponse>("POST", "/api/ai/route", { provider: providerId }),

    // ---- circuit breaker (state + manual reset) -------------------------------------------
    getBreaker: () => request<BreakerView>("GET", "/api/ai/circuit-breaker"),
    resetBreaker: (providerId: string) =>
      request<{ providerId: string; state: string }>(
        "POST",
        `/api/ai/circuit-breaker/${enc(providerId)}/reset`
      ),

    // ---- model registry -------------------------------------------------------------------
    listModels: (providerId?: string | null) =>
      request<AdminModel[]>("GET", `/api/ai/models${providerId ? `?provider=${enc(providerId)}` : ""}`),
    createModel: (input: ModelCreateInput) => request<AdminModel>("POST", "/api/ai/models", input),
    updateModel: (id: string, patch: ModelUpdateInput) =>
      request<AdminModel>("PATCH", `/api/ai/models/${enc(id)}`, patch),
    deleteModel: (id: string) => request<{ ok: boolean; id: string }>("DELETE", `/api/ai/models/${enc(id)}`),
    syncCatalogue: (force = false) =>
      request<SyncCatalogueResult>("POST", `/api/ai/models/sync-catalogue${force ? "?force=true" : ""}`),
    availabilityCheck: () => request<AvailabilityCheckResult>("POST", "/api/ai/models/availability-check"),

    // ---- local / offline runtimes ---------------------------------------------------------
    listLocalRuntimes: () => request<LocalRuntimeCatalog>("GET", "/api/ai/local-runtimes"),
    /** `probe=false` skips the network; the default probes the runtime (3 s timeout on the API side). */
    getLocalRuntime: (providerId: string, probe = true) =>
      request<LocalRuntimeView>(
        "GET",
        `/api/ai/providers/${enc(providerId)}/local-runtime?probe=${probe ? "true" : "false"}`
      ),
    patchLocalRuntime: (providerId: string, patch: LocalRuntimePatch) =>
      request<LocalRuntimeView>("PATCH", `/api/ai/providers/${enc(providerId)}/local-runtime`, patch),
  };
}

export type AdminApi = ReturnType<typeof createAdminApi>;
