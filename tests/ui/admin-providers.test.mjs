// The Providers tab: cards, enable/priority, test/health/route buttons, circuit breaker, settings.
//   npm run test:ui

import { afterEach, before, describe, test } from "node:test";
import assert from "node:assert/strict";

import { button, cleanup, click, control, setupDom, submit, type } from "./harness.mjs";
import { adminRoutes, fx, has, loadAdminPage, mountAdmin, text, waitFor } from "./_support.mjs";

before(async () => {
  await setupDom();
  await loadAdminPage();
});
afterEach(cleanup);

const card = (container, name) => container.querySelector(`article[aria-label="${name} provider"]`);
const withProviders = (mutate) => {
  const list = fx("providers");
  mutate?.(list);
  return list;
};

describe("cards", () => {
  test("every provider is listed, in order, with what the API said about it", async () => {
    const { container } = await mountAdmin();
    await waitFor(() => card(container, "Grok (xAI)"));
    const names = [...container.querySelectorAll("article")].map((a) => a.getAttribute("aria-label"));
    assert.deepEqual(names, ["Oxygen AI provider", "Grok (xAI) provider", "Gemma 4 provider", "Mock Reasoner (offline) provider"]);

    const grok = card(container, "Grok (xAI)");
    assert.ok(has(grok, "not configured"));
    assert.ok(has(grok, "Missing configuration: XAI_API_KEY"));
    assert.ok(has(grok, "Grok 4.6"), "the active model shows its registry display name");
    assert.ok(has(grok, "grok-4.3"), "the fallback model is shown");
    assert.ok(has(grok, "circuit closed"));

    assert.ok(has(card(container, "Mock Reasoner (offline)"), "configured"));
  });

  test("Grok's offline row is the API's own sentence — hosted API only — never a toggle", async () => {
    const { container } = await mountAdmin();
    await waitFor(() => card(container, "Grok (xAI)"));
    const grok = card(container, "Grok (xAI)");
    assert.ok(has(grok, "Unavailable — hosted API only"));
    assert.equal(has(grok, "Local runtime →"), false, "Grok has no local runtime to configure");
    assert.ok(has(card(container, "Gemma 4"), "local inference off"));
    assert.ok(has(card(container, "Gemma 4"), "Local runtime →"));
  });

  test("a provider with no model configured says so, instead of showing the 'unset' sentinel as a model", async () => {
    const { container } = await mountAdmin();
    await waitFor(() => card(container, "Oxygen AI"));
    const custom = card(container, "Oxygen AI");
    assert.ok(has(custom, "not set — no model is configured"));
    assert.equal(has(custom, "unset"), false);
  });

  test("the offline mock has nothing to administer", async () => {
    const { container } = await mountAdmin();
    await waitFor(() => card(container, "Mock Reasoner (offline)"));
    const mock = card(container, "Mock Reasoner (offline)");
    assert.ok(has(mock, "nothing to configure"));
    assert.equal(mock.querySelector('input[type="checkbox"]'), null, "no enable toggle");
    assert.equal(has(mock, "Settings…"), false);
  });

  test("an environment-pinned model is flagged, because the registry default would be ignored", async () => {
    const providers = withProviders((l) => (l.find((p) => p.id === "grok").modelSelectionSource = "environment"));
    const { container } = await mountAdmin(adminRoutes({ "GET /api/ai/providers": () => ({ body: providers }) }));
    await waitFor(() => card(container, "Grok (xAI)"));
    assert.match(text(card(container, "Grok (xAI)")), /environment variable names the model/);
  });
});

describe("enable / priority", () => {
  function statefulProviders() {
    const providers = fx("providers");
    return {
      providers,
      routes: adminRoutes({
        "GET /api/ai/providers": () => ({ body: providers }),
        "PATCH /api/ai/providers/grok": (call) => {
          const grok = providers.find((p) => p.id === "grok");
          if ("enabled" in call.body) grok.enabled = call.body.enabled;
          if ("priority" in call.body) grok.priority = call.body.priority;
          return { body: { providerId: "grok", enabled: grok.enabled, priority: grok.priority } };
        },
      }),
    };
  }

  test("switching a provider off sends ONLY that change, then shows the new state", async () => {
    const { routes } = statefulProviders();
    const { api, container } = await mountAdmin(routes);
    await waitFor(() => card(container, "Grok (xAI)"));
    const grok = card(container, "Grok (xAI)");
    await click(control(grok, "Enabled"));
    await click(button(grok, "Save"));
    assert.deepEqual(api.where("PATCH /api/ai/providers/grok").map((c) => c.body), [{ enabled: false }]);
    await waitFor(() => has(card(container, "Grok (xAI)"), "disabled"));
  });

  test("a new priority is sent alone; an unchanged form sends nothing", async () => {
    const { routes } = statefulProviders();
    const { api, container } = await mountAdmin(routes);
    await waitFor(() => card(container, "Grok (xAI)"));
    const grok = card(container, "Grok (xAI)");
    await click(button(grok, "Save"));
    assert.ok(has(grok, "Nothing to save"));
    assert.equal(api.where("PATCH /api/ai/providers/grok").length, 0);
    await type(control(grok, "Priority"), "7");
    await click(button(grok, "Save"));
    assert.deepEqual(api.where("PATCH /api/ai/providers/grok").map((c) => c.body), [{ priority: 7 }]);
  });

  test("an invalid priority is caught before any request is made", async () => {
    const { routes } = statefulProviders();
    const { api, container } = await mountAdmin(routes);
    await waitFor(() => card(container, "Grok (xAI)"));
    const grok = card(container, "Grok (xAI)");
    await type(control(grok, "Priority"), "abc");
    await click(button(grok, "Save"));
    assert.ok(has(grok, "Priority must be a whole number"));
    await type(control(grok, "Priority"), "");
    await click(button(grok, "Save"));
    assert.ok(has(grok, "Priority is required"));
    assert.equal(api.where("PATCH /api/ai/providers/grok").length, 0);
  });

  test("a rejection from the API is shown, and the form keeps what was typed", async () => {
    const { routes } = statefulProviders();
    routes["PATCH /api/ai/providers/grok"] = () => ({ status: 409, body: { error: "Another admin changed this provider", code: "conflict" } });
    const { container } = await mountAdmin(routes);
    await waitFor(() => card(container, "Grok (xAI)"));
    const grok = card(container, "Grok (xAI)");
    await type(control(grok, "Priority"), "9");
    await click(button(grok, "Save"));
    assert.ok(has(grok, "Another admin changed this provider"));
    assert.equal(control(grok, "Priority").value, "9");
  });
});

describe("test / health / routing buttons", () => {
  test("Test credentials posts to /test and shows the API's verdict verbatim", async () => {
    const { api, container } = await mountAdmin(adminRoutes({ "POST /api/ai/grok/test": () => ({ body: fx("test-grok") }) }));
    await waitFor(() => card(container, "Grok (xAI)"));
    const grok = card(container, "Grok (xAI)");
    await click(button(grok, "Test credentials"));
    assert.equal(api.where("POST /api/ai/grok/test").length, 1);
    const result = grok.querySelector('[aria-label="health result"]');
    assert.ok(has(result, "FAILED"));
    assert.ok(has(result, "XAI_API_KEY is not set"));
    assert.ok(has(result, "grok-4.6"));
  });

  test("a healthy provider reads OK", async () => {
    const { container } = await mountAdmin(adminRoutes({ "POST /api/ai/mock/test": () => ({ body: fx("test-mock") }) }));
    await waitFor(() => card(container, "Mock Reasoner (offline)"));
    const mock = card(container, "Mock Reasoner (offline)");
    await click(button(mock, "Test credentials"));
    const result = mock.querySelector('[aria-label="health result"]');
    assert.ok(has(result, "OK"));
    assert.ok(has(result, "Offline reasoner; always available"));
  });

  test("Gemma 4 reports its hosted API and its local runtime SEPARATELY", async () => {
    const { api, container } = await mountAdmin(adminRoutes({ "GET /api/ai/gemma/health": () => ({ body: fx("health-gemma") }) }));
    await waitFor(() => card(container, "Gemma 4"));
    const gemma = card(container, "Gemma 4");
    await click(button(gemma, "Check health"));
    assert.equal(api.where("GET /api/ai/gemma/health")[0].path, "/api/ai/gemma/health", "no transport filter by default");
    const result = gemma.querySelector('[aria-label="health result"]');
    assert.ok(has(result, "Hosted API"));
    assert.ok(has(result, "not probed"), "the unconfigured hosted transport is honestly 'not probed', not 'failed'");
    assert.ok(has(result, "GOOGLE_AI_API_KEY is not set"));
    assert.ok(has(result, "Local runtime"));
    assert.ok(has(result, "not reachable"));
  });

  test("choosing one Gemma 4 transport probes only that one", async () => {
    const { api, container } = await mountAdmin(
      adminRoutes({
        "POST /api/ai/gemma/test": (call) => {
          const h = fx("health-gemma");
          const only = h.transports.filter((t) => t.transport === "local_model");
          return { body: { ...h, transports: only } };
        },
      })
    );
    await waitFor(() => card(container, "Gemma 4"));
    const gemma = card(container, "Gemma 4");
    await type(gemma.querySelector('select[aria-label="gemma transport to probe"]'), "local_model");
    await click(button(gemma, "Test credentials"));
    assert.equal(api.where("POST /api/ai/gemma/test")[0].path, "/api/ai/gemma/test?transport=local_model");
    const result = gemma.querySelector('[aria-label="health result"]');
    assert.ok(has(result, "Local runtime"));
    assert.equal(has(result, "Hosted API"), false);
  });

  test("only Gemma 4 offers a transport choice", async () => {
    const { container } = await mountAdmin();
    await waitFor(() => card(container, "Grok (xAI)"));
    assert.equal(card(container, "Grok (xAI)").querySelector("select"), null);
    assert.ok(card(container, "Gemma 4").querySelector("select"));
  });

  test("Preview routing shows what the router would resolve, without an AI call", async () => {
    const { api, container } = await mountAdmin(adminRoutes({ "POST /api/ai/route": () => ({ body: fx("route-grok") }) }));
    await waitFor(() => card(container, "Grok (xAI)"));
    const grok = card(container, "Grok (xAI)");
    await click(button(grok, "Preview routing"));
    assert.deepEqual(api.where("POST /api/ai/route")[0].body, { provider: "grok" });
    const preview = grok.querySelector('[aria-label="routing preview"]');
    assert.ok(has(preview, "no AI call was made"));
    assert.ok(has(preview, "mock · mock-v1"));
    assert.ok(has(preview, "fell back from grok"));
    assert.ok(has(preview, "Missing: XAI_API_KEY"));
  });

  test("a failing probe request shows the error and leaves the button usable", async () => {
    const { container } = await mountAdmin(
      adminRoutes({ "POST /api/ai/grok/test": () => ({ status: 429, body: { error: "Too many requests", code: "rate_limited" }, headers: { "Retry-After": "30" } }) })
    );
    await waitFor(() => card(container, "Grok (xAI)"));
    const grok = card(container, "Grok (xAI)");
    await click(button(grok, "Test credentials"));
    assert.ok(has(grok, "Too many requests (retry in about 30s)"));
    assert.equal(button(grok, "Test credentials").disabled, false);
  });
});

describe("circuit breaker", () => {
  function openBreaker() {
    const b = fx("breaker");
    const g = b.breakers.find((x) => x.providerId === "grok");
    Object.assign(g, { state: "open", recentFailures: 5, retryAfterSeconds: 42, lastError: "HTTP 503", totalFailures: 5 });
    return b;
  }

  test("an open circuit is shown and can be reset, after which it reads closed", async () => {
    let breaker = openBreaker();
    const { api, container } = await mountAdmin(
      adminRoutes({
        "GET /api/ai/circuit-breaker": () => ({ body: breaker }),
        "POST /api/ai/circuit-breaker/grok/reset": () => {
          breaker = fx("breaker");
          return { body: { providerId: "grok", state: "closed" } };
        },
      })
    );
    await waitFor(() => has(card(container, "Grok (xAI)") ?? container, "circuit open"));
    const grok = card(container, "Grok (xAI)");
    await click(button(grok, "Reset circuit breaker"));
    assert.equal(api.where("POST /api/ai/circuit-breaker/grok/reset").length, 1);
    await waitFor(() => has(card(container, "Grok (xAI)"), "circuit closed"));
    assert.equal(has(card(container, "Grok (xAI)"), "Reset circuit breaker"), false, "nothing left to reset");
  });

  test("when the breaker state cannot be read the cards still work, with a warning", async () => {
    const { container } = await mountAdmin(
      adminRoutes({ "GET /api/ai/circuit-breaker": () => ({ status: 500, body: { error: "Internal error", code: "internal_error", errorId: "err_1" } }) })
    );
    await waitFor(() => card(container, "Grok (xAI)"));
    assert.match(text(container), /Circuit-breaker state is unavailable: Internal error \(error id err_1\)/);
    assert.ok(button(card(container, "Grok (xAI)"), "Test credentials"));
  });
});

describe("provider settings form", () => {
  const SECRET = "xai-new-key-1234567890";

  async function openSettings(routes) {
    const view = await mountAdmin(routes);
    await waitFor(() => card(view.container, "Grok (xAI)"));
    const grok = card(view.container, "Grok (xAI)");
    await click(button(grok, "Settings…"));
    await waitFor(() => grok.querySelector('form[aria-label="grok settings"]'), { label: "the settings form" });
    return { ...view, grok, form: grok.querySelector('form[aria-label="grok settings"]') };
  }

  test("loads the effective values and where each one comes from — never the key", async () => {
    const { api, form } = await openSettings(adminRoutes());
    assert.equal(api.where("GET /api/ai/providers/grok/settings").length, 1);
    assert.equal(control(form, "API key").type, "password");
    assert.equal(control(form, "API key").value, "");
    assert.match(form.textContent, /In use: not set/);
    assert.match(form.textContent, /https:\/\/api\.x\.ai\/v1/);
    assert.match(form.textContent, /Effective: 30000 \(default\)/);
    assert.equal(has(form, "Clear stored key"), false, "nothing stored, nothing to clear");
  });

  test("saving a key sends ONLY the key, clears the field, and the key appears nowhere on the page", async () => {
    const { api, container, form } = await openSettings(
      adminRoutes({ "PATCH /api/ai/providers/grok/settings": () => ({ body: fx("settings-grok-saved") }) })
    );
    await type(control(form, "API key"), SECRET);
    await submit(form);
    assert.deepEqual(api.where("PATCH /api/ai/providers/grok/settings").map((c) => c.body), [{ apiKey: SECRET }]);
    await waitFor(() => has(form, "Settings saved."));
    assert.equal(control(form, "API key").value, "", "the write-only field is emptied after saving");
    assert.equal(container.innerHTML.includes(SECRET), false, "the secret must not remain anywhere in the DOM");
    assert.ok([...container.querySelectorAll("input,textarea")].every((el) => el.value !== SECRET));
    assert.match(form.textContent, /a key is stored here/);
    assert.ok(has(form, "Clear stored key"));
    assert.match(form.textContent, /Last changed \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}Z/);
  });

  test("an unchanged form sends nothing", async () => {
    const { api, form } = await openSettings(adminRoutes());
    await submit(form);
    assert.ok(has(form, "Nothing to save"));
    assert.equal(api.where("PATCH /api/ai/providers/grok/settings").length, 0);
  });

  test("timeout and retries: only what changed is sent, and 0 is a value", async () => {
    const { api, form } = await openSettings(
      adminRoutes({ "PATCH /api/ai/providers/grok/settings": () => ({ body: fx("settings-grok-saved") }) })
    );
    await type(control(form, "Timeout (ms)"), "15000");
    await type(control(form, "Retries"), "0");
    await submit(form);
    assert.deepEqual(api.where("PATCH /api/ai/providers/grok/settings").map((c) => c.body), [{ timeoutMs: 15000, retryCount: 0 }]);
  });

  test("invalid input is reported all at once, with no request", async () => {
    const { api, form } = await openSettings(adminRoutes());
    await type(control(form, "API key"), "short");
    await type(control(form, "Timeout (ms)"), "50");
    await type(control(form, "Base URL"), "http://insecure.example/v1");
    await submit(form);
    const alert = form.querySelector('[role="alert"]');
    assert.match(alert.textContent, /at least 8 characters/);
    assert.match(alert.textContent, /between 100 and 300000/);
    assert.match(alert.textContent, /Grok's base URL must use https/);
    assert.equal(api.where("PATCH /api/ai/providers/grok/settings").length, 0);
  });

  test("clearing a stored key sends an explicit null", async () => {
    const stored = fx("settings-grok-saved");
    const { api, form } = await openSettings(
      adminRoutes({
        "GET /api/ai/providers/grok/settings": () => ({ body: stored }),
        "PATCH /api/ai/providers/grok/settings": () => ({ body: fx("settings-grok-cleared") }),
      })
    );
    await click(control(form, "Clear stored key"));
    assert.equal(control(form, "API key").disabled, true, "the key field is disabled while clearing");
    await submit(form);
    assert.deepEqual(api.where("PATCH /api/ai/providers/grok/settings").map((c) => c.body), [{ apiKey: null }]);
  });

  test("ticking 'Clear stored key' discards a typed key, so the two can never conflict", async () => {
    const stored = fx("settings-grok-saved");
    const { api, form } = await openSettings(adminRoutes({ "GET /api/ai/providers/grok/settings": () => ({ body: stored }) }));
    await type(control(form, "API key"), SECRET);
    await click(control(form, "Clear stored key"));
    assert.equal(control(form, "API key").value, "", "the typed key is dropped when clear is ticked");
    assert.equal(control(form, "API key").disabled, true);
    await submit(form);
    assert.deepEqual(api.where("PATCH /api/ai/providers/grok/settings").length, 1);
    assert.deepEqual(api.where("PATCH /api/ai/providers/grok/settings")[0].body, { apiKey: null }, "only the clear is sent, never the typed key");
  });

  test("without an encryption key the form says why a key cannot be stored", async () => {
    const view = fx("settings-grok");
    view.secretStoreConfigured = false;
    const { form } = await openSettings(adminRoutes({ "GET /api/ai/providers/grok/settings": () => ({ body: view }) }));
    assert.match(form.textContent, /SETTINGS_ENCRYPTION_KEY/);
    assert.match(form.textContent, /generate-settings-key/);
  });

  test("an API refusal (secret store missing) is shown as the API worded it", async () => {
    const { form } = await openSettings(
      adminRoutes({
        "PATCH /api/ai/providers/grok/settings": () => ({
          status: 503,
          body: { error: "Cannot store an API key: SETTINGS_ENCRYPTION_KEY is not configured", code: "service_unavailable" },
        }),
      })
    );
    await type(control(form, "API key"), SECRET);
    await submit(form);
    assert.match(form.textContent, /Cannot store an API key: SETTINGS_ENCRYPTION_KEY is not configured/);
    assert.equal(control(form, "API key").value, SECRET, "the typed key is kept so it can be retried");
  });

  test("an undecryptable stored key is called out", async () => {
    const view = fx("settings-grok-saved");
    view.apiKey.error = "InvalidToken";
    const { form } = await openSettings(adminRoutes({ "GET /api/ai/providers/grok/settings": () => ({ body: view }) }));
    assert.match(form.textContent, /could not be decrypted \(InvalidToken\)/);
  });
});

test("'Local runtime →' opens the Local runtimes tab on that provider", async () => {
  const { api, container } = await mountAdmin();
  await waitFor(() => card(container, "Gemma 4"));
  await click(button(card(container, "Gemma 4"), "Local runtime →"));
  await waitFor(() => api.where("GET /api/ai/providers/gemma/local-runtime").length === 1);
  const selected = [...container.querySelectorAll('[role="tab"]')].filter((t) => t.getAttribute("aria-selected") === "true").map((t) => t.textContent);
  assert.ok(selected.includes("Local runtimes") && selected.includes("Gemma 4"), JSON.stringify(selected));
});
