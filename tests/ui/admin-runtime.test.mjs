// The Local runtimes tab — Passage 1 §4.4.1's fourteen controls — and the usage widget.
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

const GEMMA_PATH = "/api/ai/providers/gemma/local-runtime";

async function openRuntimes(routes) {
  const view = await mountAdmin(routes);
  await click(button(view.container, "Local runtimes"));
  await waitFor(() => view.container.querySelector('form[aria-label="gemma local runtime"]'), { label: "the Gemma 4 runtime form" });
  return { ...view, form: view.container.querySelector('form[aria-label="gemma local runtime"]') };
}

const patches = (api) => api.where(`PATCH ${GEMMA_PATH}`);

describe("Passage 1 §4.4.1 — the fourteen controls", () => {
  test("every one of the fourteen items is present on the Gemma 4 runtime screen", async () => {
    const { container, form } = await openRuntimes(adminRoutes());
    // Editable (and each reachable by its label):
    const editable = [
      ["local model path", "Local model path"],
      ["runtime selection", "Runtime"],
      ["host", "Host"],
      ["port", "Port"],
      ["model identifier", "Model identifier"],
      ["quantization level", "Quantization"],
      ["GPU/CPU mode", "Compute mode"],
      ["context configuration", "Context length"],
      ["local-inference enable/disable", "Enable local inference"],
      ["offline-mode toggle", "Offline mode"],
      ["fallback model", "Fallback model"],
    ];
    for (const [item, label] of editable) assert.ok(control(form, label), `missing control for: ${item}`);
    // Read-only displays:
    const status = container.querySelector('aside[aria-label="Runtime status"]');
    for (const [item, region] of [
      ["health check", '[aria-label="Health check"]'],
      ["local-model-availability status", '[aria-label="Model availability"]'],
      ["resource-requirement display", '[aria-label="Resource requirements"]'],
    ]) {
      assert.ok(status.querySelector(region) ?? container.querySelector(region), `missing display for: ${item}`);
    }
    assert.equal(editable.length + 3, 14, "11 editable + 3 read-only = the blueprint's 14");
  });

  test("Grok's runtime screen is the API's 'Unavailable — hosted API only' — no form, no toggle", async () => {
    const { container, api } = await openRuntimes(adminRoutes());
    await click([...container.querySelectorAll('[role="tab"]')].find((t) => t.textContent === "Grok"));
    await waitFor(() => has(container, "Unavailable — hosted API only"));
    assert.equal(container.querySelector('form[aria-label="grok local runtime"]'), null);
    assert.equal(api.where("PATCH /api/ai/providers/grok/local-runtime").length, 0);
  });
});

describe("loading and the status panel", () => {
  test("an unconfigured runtime shows defaults, the catalogue's recommendations and the real probe result", async () => {
    const { api, container, form } = await openRuntimes(adminRoutes());
    assert.equal(api.where(`GET ${GEMMA_PATH}`)[0].path, `${GEMMA_PATH}?probe=true`);
    assert.equal(api.where("GET /api/ai/local-runtimes").length, 1);
    assert.equal(control(form, "Enable local inference").checked, false);
    assert.equal(control(form, "Offline mode").checked, false);
    assert.equal(control(form, "Base path").value, "/v1");
    assert.equal(control(form, "Compute mode").value, "auto");
    assert.match(form.textContent, /Recommended:.*Server \/ CPU: llama\.cpp.*Apple Silicon: MLX.*GPU server: vLLM.*Desktop development: Ollama.*Edge \/ on-device: LiteRT-LM/);

    const health = container.querySelector('[aria-label="Health check"]');
    assert.ok(has(health, "unreachable"));
    assert.ok(has(health, "ConnectError: All connection attempts failed"));
    const availability = container.querySelector('[aria-label="Model availability"]');
    assert.ok(has(availability, "Runtime unreachable"));
  });

  test("the resource-requirement display shows the API's estimate and its caveats", async () => {
    const { container } = await openRuntimes(adminRoutes());
    const resources = container.querySelector('[aria-label="Resource requirements"]');
    assert.match(resources.textContent, /Parameters4 B \(parsed from the model name\)/);
    assert.match(resources.textContent, /Bits per weight16/);
    assert.match(resources.textContent, /Weights8\.0 GB/);
    assert.match(resources.textContent, /Recommended memory9\.6 GB of gpu_vram_or_system_ram/);
    assert.match(resources.textContent, /No quantization declared; assuming 16-bit weights/);
    assert.match(resources.textContent, /Excludes the KV cache/);
  });

  test("a configured runtime fills the form from the stored config and shows the launch hint as reference only", async () => {
    const { container, form } = await openRuntimes(adminRoutes({ [`GET ${GEMMA_PATH}`]: () => ({ body: fx("runtime-gemma-probed") }) }));
    assert.equal(control(form, "Enable local inference").checked, true);
    assert.equal(control(form, "Runtime").value, "ollama");
    assert.equal(control(form, "Host").value, "localhost");
    assert.equal(control(form, "Port").value, "11434");
    assert.equal(control(form, "Model identifier").value, "gemma4:4b");
    assert.equal(control(form, "Quantization").value, "q4_k_m");
    assert.equal(control(form, "Compute mode").value, "gpu");
    assert.equal(control(form, "Context length").value, "8192");
    assert.equal(control(form, "Parameters (billions)").value, "4");
    const hint = container.querySelector('[aria-label="Launch hint"]');
    assert.match(hint.textContent, /ollama serve/);
    assert.match(hint.textContent, /Oxygen AI never starts processes/);
    assert.match(container.querySelector('[aria-label="Runtime status"]').textContent, /Transportlocal_model \(local inference enabled in the Admin Panel\)/);
    // The selected runtime's catalogue entry is described.
    assert.match(form.textContent, /supported.*Official day-one launch partner/);
  });

  test("a reachable runtime lists the models it serves, and a missing model is called out", async () => {
    const view = fx("runtime-gemma-probed");
    view.probe = { status: "reachable", latencyMs: 12.3, detail: "OK", httpStatus: 200, authRequired: false, modelsListed: ["llama3:8b", "mistral:7b"] };
    view.availability = { status: "model_not_found", detail: "gemma4:4b is not among the 2 models the runtime lists", modelPathExists: false };
    const { container } = await openRuntimes(adminRoutes({ [`GET ${GEMMA_PATH}`]: () => ({ body: view }) }));
    const health = container.querySelector('[aria-label="Health check"]');
    assert.ok(has(health, "reachable"));
    assert.ok(has(health, "12 ms · HTTP 200"));
    assert.ok(has(health, "Models listed: llama3:8b, mistral:7b"));
    const availability = container.querySelector('[aria-label="Model availability"]');
    assert.ok(has(availability, "Model not found on the runtime"));
    assert.ok(has(availability, "model path not found here"));
    assert.ok(has(availability, "gemma4:4b is not among the 2 models"));
  });

  test("server-side warnings and errors about the saved configuration are shown", async () => {
    const view = fx("runtime-gemma-probed");
    view.warnings = ["MLX only runs on Apple Silicon; this server is not one"];
    view.errors = ["context length exceeds what litert-lm supports"];
    const { container } = await openRuntimes(adminRoutes({ [`GET ${GEMMA_PATH}`]: () => ({ body: view }) }));
    assert.ok(has(container, "Configuration problems"));
    assert.ok(has(container, "context length exceeds what litert-lm supports"));
    assert.ok(has(container, "MLX only runs on Apple Silicon"));
  });

  test("a load failure is shown with a Retry that works", async () => {
    let fail = true;
    const view = await mountAdmin(
      adminRoutes({ [`GET ${GEMMA_PATH}`]: () => (fail ? { status: 500, body: { error: "Internal error", code: "internal_error" } } : { body: fx("runtime-gemma-empty") }) })
    );
    await click(button(view.container, "Local runtimes"));
    await waitFor(() => has(view.container, "Internal error"));
    fail = false;
    await click(button(view.container, "Retry"));
    await waitFor(() => view.container.querySelector('form[aria-label="gemma local runtime"]'));
  });

  test("the runtime catalogue marks reference-only runtimes as not selectable", async () => {
    const { form } = await openRuntimes(adminRoutes());
    const options = [...control(form, "Runtime").querySelectorAll("option")];
    const transformers = options.find((o) => o.value === "transformers");
    assert.equal(transformers.disabled, true);
    assert.match(transformers.textContent, /reference only/);
    assert.equal(options.find((o) => o.value === "ollama").disabled, false);
    assert.ok(options.some((o) => o.value === ""), "'not chosen' is an option");
  });
});

describe("saving", () => {
  test("only the changed fields are sent, and the status refreshes from the response", async () => {
    const { api, container, form } = await openRuntimes(
      adminRoutes({ [`PATCH ${GEMMA_PATH}`]: () => ({ body: fx("runtime-gemma-saved") }) })
    );
    await click(control(form, "Enable local inference"));
    await type(control(form, "Runtime"), "ollama");
    await type(control(form, "Host"), "localhost");
    await type(control(form, "Port"), "11434");
    await type(control(form, "Model identifier"), "gemma4:4b");
    await submit(form);
    assert.deepEqual(patches(api).map((c) => c.body), [{ enabled: true, runtime: "ollama", host: "localhost", port: 11434, modelName: "gemma4:4b" }]);
    await waitFor(() => has(container, "Configuration saved."));
    assert.equal(control(form, "Quantization").value, "q4_k_m", "the form now shows what the API stored");
    assert.match(container.querySelector('[aria-label="Runtime status"]').textContent, /local inference enabled in the Admin Panel/);
  });

  test("an unchanged form sends nothing", async () => {
    const { api, form } = await openRuntimes(adminRoutes());
    await submit(form);
    assert.ok(has(form, "Nothing to save"));
    assert.equal(patches(api).length, 0);
  });

  test("blanking a stored field clears it with an explicit null", async () => {
    const { api, form } = await openRuntimes(adminRoutes({ [`GET ${GEMMA_PATH}`]: () => ({ body: fx("runtime-gemma-probed") }), [`PATCH ${GEMMA_PATH}`]: () => ({ body: fx("runtime-gemma-empty") }) }));
    await type(control(form, "Quantization"), "");
    await type(control(form, "Context length"), "");
    await submit(form);
    assert.deepEqual(patches(api).map((c) => c.body), [{ quantization: null, contextLength: null }]);
  });

  test("mistakes are caught in the form before any request: host, port, base path, fallback", async () => {
    const { api, form } = await openRuntimes(adminRoutes());
    await type(control(form, "Host"), "http://localhost:11434");
    await type(control(form, "Port"), "99999");
    await type(control(form, "Base path"), "v1");
    await type(control(form, "Model identifier"), "gemma4:4b");
    await type(control(form, "Fallback model"), "gemma4:4b");
    await submit(form);
    const alert = form.querySelector('[role="alert"]');
    for (const expected of [/Host must be a bare hostname or IP address, not a URL/, /Port must be between 1 and 65535/, /Base path must start with/, /fallback model must differ/]) {
      assert.match(alert.textContent, expected);
    }
    assert.equal(patches(api).length, 0);
  });

  test("the API's own validation errors are listed in full", async () => {
    const { form } = await openRuntimes(
      adminRoutes({
        [`PATCH ${GEMMA_PATH}`]: () => ({
          status: 400,
          body: {
            error: "Local runtime configuration is invalid",
            code: "validation_error",
            details: { errors: ["host 169.254.169.254 is a link-local address", "runtime 'mlx' needs Apple Silicon"], warnings: [] },
          },
        }),
      })
    );
    await type(control(form, "Host"), "169.254.169.254");
    await submit(form);
    assert.match(form.textContent, /Local runtime configuration is invalid/);
    const list = form.querySelector('[role="alert"]');
    assert.match(list.textContent, /host 169\.254\.169\.254 is a link-local address/);
    assert.match(list.textContent, /runtime 'mlx' needs Apple Silicon/);
    assert.equal(control(form, "Host").value, "169.254.169.254", "what was typed is kept");
  });

  test("Revert puts the saved values back", async () => {
    const { form } = await openRuntimes(adminRoutes({ [`GET ${GEMMA_PATH}`]: () => ({ body: fx("runtime-gemma-probed") }) }));
    await type(control(form, "Host"), "somewhere-else");
    assert.equal(control(form, "Host").value, "somewhere-else");
    await click(button(form, "Revert"));
    assert.equal(control(form, "Host").value, "localhost");
  });
});

describe("re-probe and reset", () => {
  test("Re-probe refreshes the status but leaves unsaved edits alone", async () => {
    const { api, container, form } = await openRuntimes(adminRoutes({ [`GET ${GEMMA_PATH}`]: () => ({ body: fx("runtime-gemma-probed") }) }));
    await type(control(form, "Host"), "unsaved-host");
    assert.equal(api.where(`GET ${GEMMA_PATH}`).length, 1);
    await click(button(container, "Re-probe"));
    assert.equal(api.where(`GET ${GEMMA_PATH}`).length, 2);
    assert.ok(api.where(`GET ${GEMMA_PATH}`).every((c) => c.path === `${GEMMA_PATH}?probe=true`));
    assert.equal(control(form, "Host").value, "unsaved-host", "the unsaved edit survives a re-probe");
    assert.match(container.querySelector('aside[aria-label="Runtime status"]').textContent, /Reflects the saved configuration, not unsaved edits/);
  });

  test("Reset to defaults asks first, then nulls everything stored", async () => {
    const { api, form } = await openRuntimes(
      adminRoutes({ [`GET ${GEMMA_PATH}`]: () => ({ body: fx("runtime-gemma-probed") }), [`PATCH ${GEMMA_PATH}`]: () => ({ body: fx("runtime-gemma-empty") }) })
    );
    await click(button(form, "Reset to defaults"));
    assert.ok(has(form, "Reset everything to defaults?"));
    assert.equal(patches(api).length, 0, "asking sends nothing");
    await click(button(form, "Yes, reset"));
    const sent = patches(api)[0].body;
    assert.deepEqual(Object.keys(sent).sort(), ["computeMode", "contextLength", "enabled", "host", "modelName", "offlineMode", "parametersB", "port", "quantization", "runtime", "basePath", "useTls"].sort());
    assert.ok(Object.values(sent).every((v) => v === null), "every stored field is reset with an explicit null");
    await waitFor(() => has(form, "Reset to defaults."));
    assert.equal(control(form, "Host").value, "");
  });

  test("Reset when nothing is stored says so and sends nothing", async () => {
    const { api, form } = await openRuntimes(adminRoutes());
    await click(button(form, "Reset to defaults"));
    await click(button(form, "Yes, reset"));
    assert.ok(has(form, "Nothing is stored"));
    assert.equal(patches(api).length, 0);
  });

  test("switching provider tabs shows that provider's own runtime", async () => {
    const { api, container } = await openRuntimes(adminRoutes());
    await click([...container.querySelectorAll('[role="tab"]')].find((t) => t.textContent === "Custom AI"));
    await waitFor(() => container.querySelector('form[aria-label="custom local runtime"]'));
    assert.equal(api.where("GET /api/ai/providers/custom/local-runtime").length, 1);
  });
});

describe("usage & health widget", () => {
  test("shows the real breaker counters and states plainly that quota is not available", async () => {
    const breaker = fx("breaker");
    Object.assign(breaker.breakers.find((b) => b.providerId === "grok"), { totalSuccesses: 18, totalFailures: 2, totalShortCircuits: 1, recentFailures: 2, lastError: "HTTP 503 from upstream" });
    const view = await mountAdmin(adminRoutes({ "GET /api/ai/circuit-breaker": () => ({ body: breaker }) }));
    await click(button(view.container, "Usage & health"));
    await waitFor(() => has(view.container, "Provider quota is not available"));
    const notice = view.container.querySelector('[role="status"]');
    assert.ok(has(view.container, "rather than a hard-coded or estimated number"));
    const table = view.container.querySelector('table[aria-label="provider call counters"]');
    const grok = [...table.querySelectorAll("tbody tr")].find((r) => r.textContent.includes("grok"));
    assert.match(grok.textContent, /Grok \(xAI\)/);
    assert.match(grok.textContent, /18/);
    assert.match(grok.textContent, /90\.0%/, "18 successes of 20 calls");
    assert.match(grok.textContent, /2 \/ 5/, "recent failures against the breaker threshold");
    assert.match(grok.textContent, /HTTP 503 from upstream/);
    assert.match(table.textContent, /—/, "a provider with no calls has no success rate, not a made-up one");
    assert.ok(notice);
    assert.match(text(view.container), /start again from zero when it restarts/);
  });

  test("no quota figure of any kind is ever rendered — the notice contains no number at all", async () => {
    const view = await mountAdmin();
    await click(button(view.container, "Usage & health"));
    await waitFor(() => has(view.container, "Provider quota is not available"));
    const notice = view.container.querySelector('[role="status"]').textContent;
    assert.equal(/\d/.test(notice), false, "an invented or estimated quota would show up as a digit here");
  });
});
