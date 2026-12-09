// The Models tab: the registry table, add / edit / retire / delete, catalogue sync, availability check.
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

const idOf = (modelId) => fx("models").find((m) => m.modelId === modelId).id;

/** A stateful registry: GET filters by ?provider=, POST/PATCH/DELETE mutate it. */
function registry(models = fx("models"), over = {}) {
  let counter = 0;
  const find = (call) => models.find((m) => m.id === decodeURIComponent(call.pathname.split("/").pop()));
  return {
    models,
    routes: adminRoutes({
      "GET /api/ai/models": (call) => {
        const provider = new URL(`http://x${call.path}`).searchParams.get("provider");
        return { body: provider ? models.filter((m) => m.providerId === provider) : models };
      },
      "POST /api/ai/models": (call) => {
        const created = { ...call.body, id: `new-${++counter}`, createdAt: null, updatedAt: "2026-12-05T00:00:00+00:00" };
        models.push(created);
        return { status: 201, body: created };
      },
      "PATCH /api/ai/models/*": (call) => {
        const m = find(call);
        Object.assign(m, call.body);
        return { body: m };
      },
      "DELETE /api/ai/models/*": (call) => {
        const m = find(call);
        models.splice(models.indexOf(m), 1);
        return { body: { ok: true, id: m.id } };
      },
      ...over,
    }),
  };
}

async function openModels(routes) {
  const view = await mountAdmin(routes);
  await click(button(view.container, "Models"));
  await waitFor(() => has(view.container, "Grok 4.6"), { label: "the model table" });
  return view;
}

const rows = (container) => [...container.querySelectorAll("tbody tr")];
const rowFor = (container, modelId) => rows(container).find((r) => r.textContent.includes(modelId));
const form = (container, label) => container.querySelector(`form[aria-label="${label}"]`);

describe("the registry table", () => {
  test("lists every model, provider by provider with the default first and then the fallback", async () => {
    const { container } = await openModels(registry().routes);
    const r = rows(container);
    assert.equal(r.length, fx("models").length);
    assert.match(r[0].textContent, /grok-4\.6/);
    assert.ok(has(r[0], "default"), "the default model is flagged");
    assert.match(r[1].textContent, /grok-4\.3/);
    assert.ok(has(r[1], "fallback"));
    const providers = r.map((row) => row.querySelector("td").textContent);
    assert.deepEqual([...new Set(providers)], ["grok", "gemma", "mock"], "grok, then gemma, then mock");
    assert.ok(has(rowFor(container, "grok-3"), "retired"));
    assert.ok(has(rowFor(container, "gemma-4-12b-it"), "256000"), "context window is shown");
  });

  test("filtering by provider asks the API for just that provider", async () => {
    const { api, container } = await openModels(registry().routes);
    await type(container.querySelector('select[aria-label="Filter models by provider"]'), "gemma");
    await waitFor(() => rows(container).length === 4, { label: "4 gemma rows" });
    assert.ok(api.calls.some((c) => c.path === "/api/ai/models?provider=gemma"));
    assert.ok(rows(container).every((row) => row.textContent.includes("gemma")));
  });

  test("an empty result says so and points at the fixes", async () => {
    const { container } = await openModels(registry().routes);
    await type(container.querySelector('select[aria-label="Filter models by provider"]'), "custom");
    await waitFor(() => has(container, "No models for custom yet"));
    assert.ok(has(container, "Sync catalogue"));
  });

  test("a failed load is shown, not swallowed", async () => {
    const view = await mountAdmin(adminRoutes({ "GET /api/ai/models": () => ({ status: 500, body: { error: "Internal error", code: "internal_error" } }) }));
    await click(button(view.container, "Models"));
    await waitFor(() => has(view.container, "Could not load models: Internal error"));
  });

  test("a provider whose model is pinned by an environment variable is called out", async () => {
    const providers = fx("providers");
    providers.find((p) => p.id === "grok").modelSelectionSource = "environment";
    const { container } = await openModels(registry(fx("models"), { "GET /api/ai/providers": () => ({ body: providers }) }).routes);
    await waitFor(() => has(container, "pinned by an environment variable"));
    assert.match(text(container), /Grok \(xAI\): the model is pinned/);
  });

  test("the active model per provider is summarised under the table", async () => {
    const { container } = await openModels(registry().routes);
    await waitFor(() => has(container, "Active model per provider"));
    assert.match(text(container), /grok → grok-4\.6 \(model registry\)/);
  });
});

describe("add a model", () => {
  const addButton = (c) => [...c.querySelectorAll("button")].find((b) => b.textContent === "Add model");

  test("an empty form is refused with every reason, and nothing is sent", async () => {
    const { api, container } = await openModels(registry().routes);
    await click(addButton(container));
    const f = form(container, "Add model");
    assert.ok(f, "the form opens");
    await type(control(f, "Display name"), "");
    await submit(f);
    const alert = f.querySelector('[role="alert"]');
    assert.match(alert.textContent, /Model id is required/);
    assert.match(alert.textContent, /Display name is required/);
    assert.equal(api.where("POST /api/ai/models").length, 0);
  });

  test("a valid form posts exactly what was entered and the table shows the new row", async () => {
    const { api, container } = await openModels(registry().routes);
    await click(addButton(container));
    const f = form(container, "Add model");
    await type(control(f, "Model id"), " grok-5 ");
    await type(control(f, "Display name"), "Grok 5");
    await type(control(f, "Context window (tokens)"), "500000");
    await submit(f);
    assert.deepEqual(api.where("POST /api/ai/models").map((c) => c.body), [
      {
        providerId: "grok",
        modelId: "grok-5",
        displayName: "Grok 5",
        status: "active",
        isDefault: false,
        isFallback: false,
        onlineCapable: true,
        offlineCapable: false,
        config: {},
        contextWindow: 500000,
        inputModalities: ["text"],
        outputModalities: ["text"],
      },
    ]);
    await waitFor(() => has(container, "Saved grok:grok-5."));
    assert.equal(form(container, "Add model"), null, "the form closes after a successful save");
    assert.ok(rowFor(container, "grok-5"), "and the new model is in the table");
  });

  test("the new model's provider defaults to the provider currently filtered", async () => {
    const { api, container } = await openModels(registry().routes);
    await type(container.querySelector('select[aria-label="Filter models by provider"]'), "gemma");
    await waitFor(() => rows(container).length === 4);
    await click(addButton(container));
    const f = form(container, "Add model");
    assert.equal(control(f, "Provider").value, "gemma");
    await type(control(f, "Model id"), "gemma-4-e2b-it");
    await type(control(f, "Display name"), "Gemma 4 E2B");
    await submit(f);
    assert.equal(api.where("POST /api/ai/models")[0].body.providerId, "gemma");
  });

  test("a default + fallback combination is caught in the form, a duplicate by the API", async () => {
    const { api, container } = await openModels(
      registry(fx("models"), { "POST /api/ai/models": () => ({ status: 409, body: { error: "grok:grok-5 already exists", code: "conflict" } }) }).routes
    );
    await click(addButton(container));
    const f = form(container, "Add model");
    await type(control(f, "Model id"), "grok-5");
    await type(control(f, "Display name"), "Grok 5");
    await type(control(f, "Status"), "disabled");
    await click(control(f, "Default model for its provider"));
    await submit(f);
    assert.match(f.querySelector('[role="alert"]').textContent, /A 'disabled' model cannot be the default/);
    assert.equal(api.where("POST /api/ai/models").length, 0);
    await type(control(f, "Status"), "active");
    await submit(f);
    assert.equal(api.where("POST /api/ai/models").length, 1);
    assert.match(f.textContent, /grok:grok-5 already exists/);
    assert.equal(control(f, "Model id").value, "grok-5", "the form keeps the input after a refusal");
  });

  test("Cancel closes the form without a request", async () => {
    const { api, container } = await openModels(registry().routes);
    await click(addButton(container));
    await click(button(form(container, "Add model"), "Cancel"));
    assert.equal(form(container, "Add model"), null);
    assert.equal(api.where("POST /api/ai/models").length, 0);
  });
});

describe("edit a model", () => {
  const openEdit = async (container, modelId) => {
    await click(container.querySelector(`button[aria-label="Edit ${modelId}"]`));
    return form(container, `Edit model ${modelId}`);
  };

  test("provider and model id are fixed; only a changed display name is sent", async () => {
    const { api, container } = await openModels(registry().routes);
    const f = await openEdit(container, "grok-4.3");
    assert.equal(control(f, "Provider").disabled, true);
    assert.equal(control(f, "Model id").disabled, true);
    await submit(f);
    assert.ok(has(f, "Nothing to save"));
    assert.equal(api.where("PATCH /api/ai/models/*").length, 0, "an untouched form sends nothing");
    await type(control(f, "Display name"), "Grok 4.3 (fallback)");
    await submit(f);
    assert.deepEqual(api.where("PATCH /api/ai/models/*").map((c) => [c.pathname, c.body]), [
      [`/api/ai/models/${idOf("grok-4.3")}`, { displayName: "Grok 4.3 (fallback)" }],
    ]);
    await waitFor(() => has(container, "Saved grok:grok-4.3."));
    assert.ok(has(rowFor(container, "grok-4.3"), "Grok 4.3 (fallback)"));
  });

  test("making the fallback the default takes it out of the fallback slot (as the API does)", async () => {
    const { api, container } = await openModels(registry().routes);
    const f = await openEdit(container, "grok-4.3");
    assert.equal(control(f, "Fallback model for its provider").checked, true);
    await click(control(f, "Default model for its provider"));
    assert.equal(control(f, "Fallback model for its provider").checked, false, "unticked automatically");
    await submit(f);
    assert.deepEqual(api.where("PATCH /api/ai/models/*")[0].body, { isDefault: true, isFallback: false });
  });

  test("a model whose status is 'fallback' becomes 'active' when made the default", async () => {
    const models = fx("models");
    Object.assign(models.find((m) => m.modelId === "grok-4.3"), { status: "fallback" });
    const { api, container } = await openModels(registry(models).routes);
    const f = await openEdit(container, "grok-4.3");
    await click(control(f, "Default model for its provider"));
    assert.equal(control(f, "Status").value, "active");
    await submit(f);
    assert.deepEqual(api.where("PATCH /api/ai/models/*")[0].body, { status: "active", isDefault: true, isFallback: false });
  });

  test("retiring the current default is refused in the form, with no request", async () => {
    const { api, container } = await openModels(registry().routes);
    const f = await openEdit(container, "grok-4.6");
    await type(control(f, "Status"), "retired");
    await submit(f);
    assert.match(f.querySelector('[role="alert"]').textContent, /A 'retired' model cannot be the default/);
    assert.equal(api.where("PATCH /api/ai/models/*").length, 0);
  });

  test("config is validated as a JSON object, and an edit sends the whole edited object", async () => {
    const { api, container } = await openModels(registry().routes);
    const f = await openEdit(container, "grok-4.3");
    assert.match(f.textContent, /keys can be added or changed here, not removed/);
    await type(control(f, "Config (JSON object)"), "{not json");
    await submit(f);
    assert.match(f.querySelector('[role="alert"]').textContent, /not valid JSON/);
    await type(control(f, "Config (JSON object)"), "[1]");
    await submit(f);
    assert.match(f.querySelector('[role="alert"]').textContent, /must be a JSON object/);
    assert.equal(api.where("PATCH /api/ai/models/*").length, 0);
    await type(control(f, "Config (JSON object)"), '{"note":"watch the rate limits"}');
    await submit(f);
    assert.deepEqual(api.where("PATCH /api/ai/models/*")[0].body, { config: { note: "watch the rate limits" } });
  });

  test("clearing the context window sends an explicit null", async () => {
    const { api, container } = await openModels(registry().routes);
    const f = await openEdit(container, "gemma-4-12b-it");
    assert.equal(control(f, "Context window (tokens)").value, "256000");
    await type(control(f, "Context window (tokens)"), "");
    await submit(f);
    assert.deepEqual(api.where("PATCH /api/ai/models/*")[0].body, { contextWindow: null });
  });
});

describe("delete and retire", () => {
  const askDelete = async (container, modelId) => {
    await click(container.querySelector(`button[aria-label="Delete ${modelId}"]`));
    return rowFor(container, modelId);
  };

  test("delete asks first; Cancel sends nothing", async () => {
    const { api, container } = await openModels(registry().routes);
    const row = await askDelete(container, "grok-3");
    assert.ok(has(row, "Delete?"));
    await click(button(row, "Cancel"));
    assert.equal(has(rowFor(container, "grok-3"), "Delete?"), false);
    assert.equal(api.where("DELETE /api/ai/models/*").length, 0);
  });

  test("a confirmed delete removes the row", async () => {
    const { api, container } = await openModels(registry().routes);
    const row = await askDelete(container, "grok-3");
    await click([...row.querySelectorAll("button")].find((b) => b.textContent === "Delete" && !b.getAttribute("aria-label")));
    assert.deepEqual(api.where("DELETE /api/ai/models/*").map((c) => c.pathname), [`/api/ai/models/${idOf("grok-3")}`]);
    await waitFor(() => has(container, "Deleted grok:grok-3."));
    assert.equal(rowFor(container, "grok-3"), undefined, "the row is gone");
    assert.equal(rows(container).length, fx("models").length - 1);
  });

  test("a model with history cannot be deleted; the API's refusal is shown and 'Retire instead' does it properly", async () => {
    const { api, container } = await openModels(
      registry(fx("models"), {
        "DELETE /api/ai/models/*": () => ({
          status: 409,
          body: { error: "grok:grok-build-0.1 is referenced by 3 stored records; set its status to 'retired' instead", code: "conflict" },
        }),
      }).routes
    );
    const row = await askDelete(container, "grok-build-0.1");
    await click([...row.querySelectorAll("button")].find((b) => b.textContent === "Delete" && !b.getAttribute("aria-label")));
    const failed = rowFor(container, "grok-build-0.1");
    assert.match(failed.textContent, /referenced by 3 stored records/);
    await click(button(failed, "Retire instead"));
    assert.deepEqual(api.where("PATCH /api/ai/models/*").map((c) => c.body), [{ status: "retired" }]);
    await waitFor(() => has(container, "Retired grok:grok-build-0.1."));
    assert.ok(has(rowFor(container, "grok-build-0.1"), "retired"));
  });

  test("'Retire instead' on the DEFAULT model is refused up front, naming the fix", async () => {
    const { api, container } = await openModels(
      registry(fx("models"), { "DELETE /api/ai/models/*": () => ({ status: 409, body: { error: "in use; retire it instead", code: "conflict" } }) }).routes
    );
    const row = await askDelete(container, "grok-4.6");
    await click([...row.querySelectorAll("button")].find((b) => b.textContent === "Delete" && !b.getAttribute("aria-label")));
    await click(button(rowFor(container, "grok-4.6"), "Retire instead"));
    assert.match(rowFor(container, "grok-4.6").textContent, /A 'retired' model cannot be the default.*Make another model the default first/);
    assert.equal(api.where("PATCH /api/ai/models/*").length, 0, "no request is sent that is known to be refused");
  });

  test("a non-conflict failure offers no 'Retire instead'", async () => {
    const { container } = await openModels(
      registry(fx("models"), { "DELETE /api/ai/models/*": () => ({ status: 500, body: { error: "Internal error", code: "internal_error" } }) }).routes
    );
    const row = await askDelete(container, "grok-3");
    await click([...row.querySelectorAll("button")].find((b) => b.textContent === "Delete" && !b.getAttribute("aria-label")));
    assert.ok(has(rowFor(container, "grok-3"), "Internal error"));
    assert.equal(has(rowFor(container, "grok-3"), "Retire instead"), false);
  });
});

describe("catalogue sync and availability check", () => {
  test("sync says plainly when there is nothing new to offer", async () => {
    const { api, container } = await openModels(registry(fx("models"), { "POST /api/ai/models/sync-catalogue": () => ({ body: fx("sync-catalogue") }) }).routes);
    await click(button(container, "Sync catalogue"));
    assert.equal(api.where("POST /api/ai/models/sync-catalogue")[0].path, "/api/ai/models/sync-catalogue");
    await waitFor(() => has(container, "Nothing new to offer"));
  });

  test("sync lists what it offered, and 'restore removed entries' sends force=true", async () => {
    const { api, container } = await openModels(
      registry(fx("models"), {
        "POST /api/ai/models/sync-catalogue": (call) => ({ body: { offered: call.path.includes("force") ? ["grok:grok-3", "gemma:gemma-4-e2b-it"] : [], force: call.path.includes("force") } }),
      }).routes
    );
    await click(control(container, "restore removed entries"));
    await click(button(container, "Sync catalogue"));
    assert.equal(api.where("POST /api/ai/models/sync-catalogue")[0].path, "/api/ai/models/sync-catalogue?force=true");
    await waitFor(() => has(container, "Offered 2 models from the built-in catalogue: grok:grok-3, gemma:gemma-4-e2b-it."));
  });

  test("the availability check shows each provider's outcome, including why one was skipped", async () => {
    const { api, container } = await openModels(registry(fx("models"), { "POST /api/ai/models/availability-check": () => ({ body: fx("availability-check") }) }).routes);
    await click(button(container, "Run availability check"));
    assert.equal(api.where("POST /api/ai/models/availability-check").length, 1);
    const result = container.querySelector('[aria-label="availability check result"]');
    assert.match(result.textContent, /grok.*skipped — the provider is not configured/);
    assert.match(result.textContent, /gemma.*skipped — the vendor's model list could not be read \(inconclusive\)/);
    assert.match(result.textContent, /Conservative by design/);
  });

  test("models the vendor no longer offers are reported as retired, and the table refreshes", async () => {
    const models = fx("models");
    const { api, container } = await openModels(
      registry(models, {
        "POST /api/ai/models/availability-check": () => {
          Object.assign(models.find((m) => m.modelId === "grok-build-0.1"), { status: "retired" });
          return { body: { results: [{ providerId: "grok", checked: true, modelsOffered: 8, retired: ["grok-build-0.1"], skippedReason: null }] } };
        },
      }).routes
    );
    const before = api.where("GET /api/ai/models").length;
    await click(button(container, "Run availability check"));
    assert.match(container.querySelector('[aria-label="availability check result"]').textContent, /8 models offered by the vendor · retired: grok-build-0\.1/);
    await waitFor(() => api.where("GET /api/ai/models").length > before, { label: "the table reload" });
    await waitFor(() => has(rowFor(container, "grok-build-0.1"), "retired"));
  });
});
