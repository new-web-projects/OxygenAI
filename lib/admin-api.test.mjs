// Unit tests for the Admin Panel API client. Same runner and constraints as lib/api.test.mjs:
//   node --experimental-strip-types --test lib/admin-api.test.mjs
// (Node >= 22.6). admin-api.ts has no runtime imports of other local modules, so it loads as-is and
// is driven here with a stub fetcher — no network, no React.

import { test } from "node:test";
import assert from "node:assert/strict";

import { AdminApiError, createAdminApi, describeApiError, isSessionExpired } from "./admin-api.ts";

/** A fetcher that records every call and answers from a queue (the last answer repeats). */
function fakeFetcher(...queue) {
  const calls = [];
  const fetcher = async (path, init) => {
    calls.push({ path, method: init?.method, body: init?.body });
    const next = queue.length > 1 ? queue.shift() : queue[0];
    if (next instanceof Error) throw next;
    const { status = 200, body, headers } = next ?? {};
    const text = body === undefined ? null : typeof body === "string" ? body : JSON.stringify(body);
    return new Response(text, { status, headers });
  };
  return { fetcher, calls };
}

const create = { providerId: "grok", modelId: "grok-5", displayName: "Grok 5" };

// [method name, args, HTTP method, path (with query), JSON body or undefined]
const REQUESTS = [
  ["listProviders", [], "GET", "/api/ai/providers", undefined],
  ["patchProvider", ["grok", { enabled: false }], "PATCH", "/api/ai/providers/grok", { enabled: false }],
  ["getProviderSettings", ["gemma"], "GET", "/api/ai/providers/gemma/settings", undefined],
  ["patchProviderSettings", ["grok", { apiKey: null }], "PATCH", "/api/ai/providers/grok/settings", { apiKey: null }],
  ["testProvider", ["grok"], "POST", "/api/ai/grok/test", undefined],
  ["testProvider", ["gemma", "local_model"], "POST", "/api/ai/gemma/test?transport=local_model", undefined],
  ["providerHealth", ["custom"], "GET", "/api/ai/custom/health", undefined],
  ["providerHealth", ["gemma", "hosted_api"], "GET", "/api/ai/gemma/health?transport=hosted_api", undefined],
  ["routePreview", ["grok"], "POST", "/api/ai/route", { provider: "grok" }],
  ["getBreaker", [], "GET", "/api/ai/circuit-breaker", undefined],
  ["resetBreaker", ["grok"], "POST", "/api/ai/circuit-breaker/grok/reset", undefined],
  ["listModels", [], "GET", "/api/ai/models", undefined],
  ["listModels", ["grok"], "GET", "/api/ai/models?provider=grok", undefined],
  ["createModel", [create], "POST", "/api/ai/models", create],
  ["updateModel", ["abc-123", { status: "retired" }], "PATCH", "/api/ai/models/abc-123", { status: "retired" }],
  ["deleteModel", ["abc-123"], "DELETE", "/api/ai/models/abc-123", undefined],
  ["syncCatalogue", [], "POST", "/api/ai/models/sync-catalogue", undefined],
  ["syncCatalogue", [true], "POST", "/api/ai/models/sync-catalogue?force=true", undefined],
  ["availabilityCheck", [], "POST", "/api/ai/models/availability-check", undefined],
  ["listLocalRuntimes", [], "GET", "/api/ai/local-runtimes", undefined],
  ["getLocalRuntime", ["gemma"], "GET", "/api/ai/providers/gemma/local-runtime?probe=true", undefined],
  ["getLocalRuntime", ["gemma", false], "GET", "/api/ai/providers/gemma/local-runtime?probe=false", undefined],
  ["patchLocalRuntime", ["gemma", { host: null }], "PATCH", "/api/ai/providers/gemma/local-runtime", { host: null }],
];

for (const [name, args, method, path, body] of REQUESTS) {
  test(`${name}(${args.map((a) => JSON.stringify(a)).join(", ")}) → ${method} ${path}`, async () => {
    const { fetcher, calls } = fakeFetcher({ body: { ok: true } });
    const api = createAdminApi(fetcher);
    const result = await api[name](...args);
    assert.deepEqual(result, { ok: true });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, method);
    assert.equal(calls[0].path, path);
    if (body === undefined) assert.equal(calls[0].body, undefined, "a bodiless request must not send a body");
    else assert.deepEqual(JSON.parse(calls[0].body), body);
  });
}

test("every client method is covered by the request table", () => {
  const api = createAdminApi(async () => new Response("{}"));
  const covered = new Set(REQUESTS.map((r) => r[0]));
  assert.deepEqual(Object.keys(api).filter((k) => !covered.has(k)), []);
});

test("path parameters are percent-encoded", async () => {
  const { fetcher, calls } = fakeFetcher({ body: {} });
  const api = createAdminApi(fetcher);
  await api.updateModel("a/b c", {});
  await api.getProviderSettings("x?y");
  assert.equal(calls[0].path, "/api/ai/models/a%2Fb%20c");
  assert.equal(calls[1].path, "/api/ai/providers/x%3Fy/settings");
});

test("an empty 2xx body resolves to undefined rather than throwing", async () => {
  const { fetcher } = fakeFetcher({ status: 204 });
  assert.equal(await createAdminApi(fetcher).resetBreaker("grok"), undefined);
});

test("the API's error body becomes an AdminApiError carrying all of it", async () => {
  const { fetcher } = fakeFetcher({
    status: 400,
    body: {
      error: "Local runtime configuration is invalid",
      code: "validation_error",
      detail: "Local runtime configuration is invalid",
      details: { errors: ["port out of range", "host looks like a URL"], warnings: ["no model path"] },
      errorId: "err_123",
    },
  });
  await assert.rejects(createAdminApi(fetcher).patchLocalRuntime("gemma", {}), (err) => {
    assert.ok(err instanceof AdminApiError);
    assert.equal(err.status, 400);
    assert.equal(err.code, "validation_error");
    assert.equal(err.message, "Local runtime configuration is invalid");
    assert.equal(err.errorId, "err_123");
    assert.deepEqual(err.validationErrors, ["port out of range", "host looks like a URL"]);
    assert.deepEqual(err.validationWarnings, ["no model path"]);
    assert.equal(err.forbidden, false);
    return true;
  });
});

test("403 is flagged as forbidden and described as a role problem", async () => {
  const { fetcher } = fakeFetcher({ status: 403, body: { error: "Admin role required", code: "forbidden" } });
  await assert.rejects(createAdminApi(fetcher).getBreaker(), (err) => {
    assert.ok(err instanceof AdminApiError);
    assert.equal(err.forbidden, true);
    assert.match(describeApiError(err), /Admin role required.*your role does not allow this/);
    return true;
  });
});

test("`detail` alone is used when there is no `error`; a non-JSON body gets a generic message", async () => {
  const a = fakeFetcher({ status: 409, body: { detail: "already exists" } });
  await assert.rejects(createAdminApi(a.fetcher).createModel(create), (e) => e.message === "already exists" && e.status === 409);
  const b = fakeFetcher({ status: 502, body: "<html>Bad Gateway</html>" });
  await assert.rejects(createAdminApi(b.fetcher).listProviders(), (e) => e.message === "Request failed (502)" && e.code === "error");
});

test("429 carries Retry-After and the description says when to retry", async () => {
  const { fetcher } = fakeFetcher({
    status: 429,
    body: { error: "Too many requests", code: "rate_limited" },
    headers: { "Retry-After": "12" },
  });
  await assert.rejects(createAdminApi(fetcher).listModels(), (err) => {
    assert.equal(err.retryAfterSeconds, 12);
    assert.equal(describeApiError(err), "Too many requests (retry in about 12s)");
    return true;
  });
});

test("a 5xx with an error id surfaces the id so it can be quoted", () => {
  const err = new AdminApiError("Internal error", { status: 500, errorId: "err_9" });
  assert.equal(describeApiError(err), "Internal error (error id err_9)");
});

test("a network failure becomes a status-0 AdminApiError", async () => {
  const { fetcher } = fakeFetcher(new TypeError("fetch failed"));
  await assert.rejects(createAdminApi(fetcher).listProviders(), (err) => {
    assert.ok(err instanceof AdminApiError);
    assert.equal(err.status, 0);
    assert.equal(err.code, "network_error");
    assert.match(err.message, /Cannot reach the API/);
    return true;
  });
});

test("SessionExpiredError passes through UNWRAPPED so the caller can end the session", async () => {
  const expired = new Error("Your session has expired");
  expired.name = "SessionExpiredError";
  const { fetcher } = fakeFetcher(expired);
  await assert.rejects(createAdminApi(fetcher).getBreaker(), (err) => {
    assert.equal(err, expired);
    assert.equal(isSessionExpired(err), true);
    assert.ok(!(err instanceof AdminApiError));
    return true;
  });
  assert.equal(isSessionExpired(new Error("x")), false);
  assert.equal(isSessionExpired("nope"), false);
});

test("a 2xx response that is not JSON is reported, not returned as garbage", async () => {
  const { fetcher } = fakeFetcher({ status: 200, body: "<html>proxy login page</html>" });
  await assert.rejects(createAdminApi(fetcher).listProviders(), (err) => {
    assert.equal(err.code, "invalid_response");
    assert.equal(err.status, 200);
    return true;
  });
});

test("describeApiError never throws and never returns an empty string", () => {
  assert.equal(describeApiError(new Error("plain")), "plain");
  assert.equal(describeApiError(new Error("")), "Unexpected error");
  assert.equal(describeApiError(undefined), "Unexpected error");
  assert.equal(describeApiError({ weird: true }), "Unexpected error");
});
