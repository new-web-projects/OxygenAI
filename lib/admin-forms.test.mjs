// Unit tests for the Admin Panel's pure form logic.
//   node --experimental-strip-types --test lib/admin-forms.test.mjs
// The contract under test: a builder emits ONLY changed fields (absent = untouched), a blanked
// field becomes `null` (= back to the default), and validation mirrors the API's own rules.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  applyModelEdit,
  baseUrlProblem,
  buildModelCreate,
  buildModelUpdate,
  buildProviderPatch,
  buildRuntimePatch,
  buildSettingsPatch,
  describeSource,
  emptyModelForm,
  formatDateTime,
  formatGb,
  formatLatency,
  hasChanges,
  isAdmin,
  jsonEqual,
  modelFormFromModel,
  modelStateProblem,
  normalizeBaseUrl,
  parseConfigJson,
  parseDecimal,
  parseInteger,
  parseModalities,
  runtimeFormFromConfig,
  runtimeResetPatch,
  settingsFormFromView,
  sortModels,
} from "./admin-forms.ts";

// ---------------------------------------------------------------------------- fixtures

const settingsView = (over = {}) => ({
  providerId: "grok",
  enabled: true,
  priority: 10,
  apiKey: { stored: false, source: "environment", error: null },
  baseUrl: { override: null, effective: "https://api.x.ai/v1", source: "default" },
  timeoutMs: { override: null, effective: 30000 },
  retryCount: { override: null, effective: 2 },
  region: null,
  secretStoreConfigured: true,
  updatedAt: null,
  updatedBy: null,
  ...over,
});

const runtimeConfig = {
  enabled: true,
  offlineMode: false,
  runtime: "ollama",
  host: "localhost",
  port: 11434,
  useTls: false,
  basePath: "/v1",
  modelName: "gemma4:4b",
  computeMode: "auto",
};

const model = (over = {}) => ({
  id: "m1",
  providerId: "grok",
  modelId: "grok-4.6",
  displayName: "Grok 4.6",
  status: "active",
  contextWindow: 500000,
  inputModalities: ["text"],
  outputModalities: ["text"],
  isDefault: true,
  isFallback: false,
  onlineCapable: true,
  offlineCapable: false,
  config: { a: 1 },
  createdAt: null,
  updatedAt: null,
  ...over,
});

const form = (over = {}) => ({ ...settingsFormFromView(settingsView()), ...over });

// ---------------------------------------------------------------------------- basics

test("isAdmin is true only for the admin role", () => {
  assert.equal(isAdmin({ id: "1", email: "a@b.c", role: "admin", status: "active" }), true);
  assert.equal(isAdmin({ id: "1", email: "a@b.c", role: "user", status: "active" }), false);
  assert.equal(isAdmin(null), false);
  assert.equal(isAdmin(undefined), false);
});

test("parseInteger: empty is null, 0 is a real value, junk and out-of-range are errors", () => {
  assert.deepEqual(parseInteger("N", "", 0, 10), { value: null, error: null });
  assert.deepEqual(parseInteger("N", "  ", 0, 10), { value: null, error: null });
  assert.deepEqual(parseInteger("N", "0", 0, 10), { value: 0, error: null });
  assert.deepEqual(parseInteger("N", " 7 ", 0, 10), { value: 7, error: null });
  assert.match(parseInteger("N", "1.5", 0, 10).error, /whole number/);
  assert.match(parseInteger("N", "abc", 0, 10).error, /whole number/);
  assert.match(parseInteger("N", "11", 0, 10).error, /between 0 and 10/);
  assert.match(parseInteger("N", "-1", 0, 10).error, /between 0 and 10/);
});

test("parseDecimal accepts decimals and rejects exponents, signs and junk", () => {
  assert.deepEqual(parseDecimal("P", "4.5", 0.05, 5000), { value: 4.5, error: null });
  assert.deepEqual(parseDecimal("P", "", 0.05, 5000), { value: null, error: null });
  assert.match(parseDecimal("P", "0.01", 0.05, 5000).error, /between/);
  assert.match(parseDecimal("P", "4.5.1", 0.05, 5000).error, /number/);
  assert.match(parseDecimal("P", "1e3", 0.05, 5000).error, /number/);
  assert.match(parseDecimal("P", "-2", 0.05, 5000).error, /number/);
});

// ---------------------------------------------------------------------------- provider flags

test("buildProviderPatch emits only what changed and requires a priority", () => {
  const cur = { enabled: true, priority: 10 };
  assert.deepEqual(buildProviderPatch(true, "10", cur), { patch: {}, errors: [] });
  assert.deepEqual(buildProviderPatch(false, "10", cur).patch, { enabled: false });
  assert.deepEqual(buildProviderPatch(true, "5", cur).patch, { priority: 5 });
  assert.deepEqual(buildProviderPatch(false, "0", cur).patch, { enabled: false, priority: 0 });
  assert.deepEqual(buildProviderPatch(true, "", cur).errors, ["Priority is required"]);
  assert.match(buildProviderPatch(true, "1001", cur).errors[0], /between 0 and 1000/);
});

// ---------------------------------------------------------------------------- provider settings

test("settingsFormFromView never pre-fills the API key and shows only overrides", () => {
  const empty = settingsFormFromView(settingsView({ apiKey: { stored: true, source: "admin_override", error: null } }));
  assert.equal(empty.apiKey, "");
  assert.equal(empty.clearApiKey, false);
  assert.deepEqual(
    [empty.baseUrl, empty.timeoutMs, empty.retryCount, empty.region],
    ["", "", "", ""]
  );
  const set = settingsFormFromView(
    settingsView({
      baseUrl: { override: "https://proxy.example/v1", effective: "https://proxy.example/v1", source: "admin_override" },
      timeoutMs: { override: 5000, effective: 5000 },
      retryCount: { override: 0, effective: 0 },
      region: "eu",
    })
  );
  assert.deepEqual([set.baseUrl, set.timeoutMs, set.retryCount, set.region], ["https://proxy.example/v1", "5000", "0", "eu"]);
});

test("an untouched settings form produces no patch", () => {
  const v = settingsView({ timeoutMs: { override: 5000, effective: 5000 }, region: "eu" });
  const result = buildSettingsPatch(settingsFormFromView(v), v);
  assert.deepEqual(result, { patch: {}, errors: [] });
  assert.equal(hasChanges(result), false);
});

test("API key: set, clear, and the not-both rule", () => {
  const v = settingsView({ apiKey: { stored: true, source: "admin_override", error: null } });
  assert.deepEqual(buildSettingsPatch(form({ apiKey: "  sk-live-123456  " }), v).patch, { apiKey: "sk-live-123456" });
  assert.deepEqual(buildSettingsPatch(form({ clearApiKey: true }), v).patch, { apiKey: null });
  // Nothing stored → "clear" has nothing to do.
  assert.deepEqual(buildSettingsPatch(form({ clearApiKey: true }), settingsView()).patch, {});
  assert.match(buildSettingsPatch(form({ apiKey: "sk-live-123456", clearApiKey: true }), v).errors[0], /not both/);
  assert.match(buildSettingsPatch(form({ apiKey: "short" }), v).errors[0], /at least 8/);
  assert.match(buildSettingsPatch(form({ apiKey: "x".repeat(4097) }), v).errors[0], /at most 4096/);
});

test("base URL: normalised for comparison, cleared with null, validated like the API", () => {
  const stored = settingsView({
    baseUrl: { override: "https://proxy.example/v1", effective: "https://proxy.example/v1", source: "admin_override" },
  });
  assert.equal(normalizeBaseUrl("  https://proxy.example/v1///  "), "https://proxy.example/v1");
  // A trailing slash is the stored value; it must not register as a change.
  assert.deepEqual(buildSettingsPatch(form({ baseUrl: "https://proxy.example/v1/" }), stored).patch, {});
  assert.deepEqual(buildSettingsPatch(form({ baseUrl: "" }), stored).patch, { baseUrl: null });
  assert.deepEqual(buildSettingsPatch(form({ baseUrl: "" }), settingsView()).patch, {});
  assert.deepEqual(buildSettingsPatch(form({ baseUrl: "https://other.example/v1/" }), stored).patch, {
    baseUrl: "https://other.example/v1",
  });
  for (const bad of ["ftp://x.example/v1", "not a url", "https://u:p@x.example/v1", "https://x.example/v1?a=1", "https://x.example/v1#f"]) {
    assert.equal(buildSettingsPatch(form({ baseUrl: bad }), settingsView()).errors.length, 1, bad);
  }
});

test("Grok's base URL must be https; Custom AI and Gemma 4 may use http (a local runtime)", () => {
  assert.equal(baseUrlProblem("grok", "http://x.example/v1"), "Grok's base URL must use https");
  assert.equal(baseUrlProblem("grok", "https://x.example/v1"), null);
  assert.equal(baseUrlProblem("custom", "http://localhost:8000/v1"), null);
  assert.equal(baseUrlProblem("gemma", "http://localhost:11434/v1"), null);
});

test("timeout and retries: 0 is a value, empty clears the override, bad input is an error", () => {
  assert.deepEqual(buildSettingsPatch(form({ timeoutMs: "5000", retryCount: "0" }), settingsView()).patch, {
    timeoutMs: 5000,
    retryCount: 0,
  });
  const withOverrides = settingsView({ timeoutMs: { override: 5000, effective: 5000 }, retryCount: { override: 3, effective: 3 } });
  assert.deepEqual(buildSettingsPatch(form({ timeoutMs: "", retryCount: "" }), withOverrides).patch, {
    timeoutMs: null,
    retryCount: null,
  });
  assert.deepEqual(buildSettingsPatch(form({ timeoutMs: "", retryCount: "" }), settingsView()).patch, {});
  assert.match(buildSettingsPatch(form({ timeoutMs: "50" }), settingsView()).errors[0], /between 100 and 300000/);
  assert.match(buildSettingsPatch(form({ timeoutMs: "1.5" }), settingsView()).errors[0], /whole number/);
  assert.match(buildSettingsPatch(form({ retryCount: "11" }), settingsView()).errors[0], /between 0 and 10/);
});

test("region: set, clear, and length limit", () => {
  assert.deepEqual(buildSettingsPatch(form({ region: " eu-west " }), settingsView()).patch, { region: "eu-west" });
  assert.deepEqual(buildSettingsPatch(form({ region: "" }), settingsView({ region: "eu" })).patch, { region: null });
  assert.match(buildSettingsPatch(form({ region: "x".repeat(65) }), settingsView()).errors[0], /at most 64/);
});

test("several settings changes are collected into one patch, and every error is reported", () => {
  const ok = buildSettingsPatch(form({ apiKey: "sk-live-123456", timeoutMs: "8000", region: "us" }), settingsView());
  assert.deepEqual(ok, { patch: { apiKey: "sk-live-123456", timeoutMs: 8000, region: "us" }, errors: [] });
  const bad = buildSettingsPatch(form({ apiKey: "x", timeoutMs: "abc", retryCount: "99" }), settingsView());
  assert.equal(bad.errors.length, 3);
});

// ---------------------------------------------------------------------------- local runtime

test("runtimeFormFromConfig: defaults for an unset config, round-trip for a stored one", () => {
  const f = runtimeFormFromConfig(null);
  assert.equal(f.enabled, false);
  assert.equal(f.offlineMode, false);
  assert.equal(f.basePath, "/v1");
  assert.equal(f.computeMode, "auto");
  assert.deepEqual([f.runtime, f.host, f.port, f.modelName, f.modelPath, f.quantization], ["", "", "", "", "", ""]);
  const g = runtimeFormFromConfig({ ...runtimeConfig, gpuLayers: 0, parametersB: 4.5, contextLength: 8192 });
  assert.deepEqual([g.port, g.gpuLayers, g.parametersB, g.contextLength], ["11434", "0", "4.5", "8192"]);
});

test("an untouched runtime form produces no patch (stored config, and no config at all)", () => {
  assert.deepEqual(buildRuntimePatch(runtimeFormFromConfig(runtimeConfig), runtimeConfig), { patch: {}, errors: [] });
  assert.deepEqual(buildRuntimePatch(runtimeFormFromConfig(null), null), { patch: {}, errors: [] });
  assert.deepEqual(buildRuntimePatch(runtimeFormFromConfig(undefined), undefined), { patch: {}, errors: [] });
});

test("runtime toggles, text, numbers and compute mode become a minimal patch", () => {
  const f = { ...runtimeFormFromConfig(null), enabled: true, offlineMode: true, host: " 10.0.0.5 ", port: "8080", computeMode: "gpu", gpuLayers: "0" };
  assert.deepEqual(buildRuntimePatch(f, null).patch, {
    enabled: true,
    offlineMode: true,
    host: "10.0.0.5",
    port: 8080,
    computeMode: "gpu",
    gpuLayers: 0,
  });
});

test("blanking a stored runtime field clears it (null); blanking an unset one does nothing", () => {
  const f = { ...runtimeFormFromConfig(runtimeConfig), host: "", port: "", modelName: "" };
  assert.deepEqual(buildRuntimePatch(f, runtimeConfig).patch, { host: null, port: null, modelName: null });
  const g = { ...runtimeFormFromConfig(null), quantization: "" };
  assert.deepEqual(buildRuntimePatch(g, null).patch, {});
});

test("base path: empty resets to the default, must start with /, no spaces", () => {
  const cfg = { ...runtimeConfig, basePath: "/openai/v1" };
  assert.deepEqual(buildRuntimePatch({ ...runtimeFormFromConfig(cfg), basePath: "" }, cfg).patch, { basePath: null });
  assert.deepEqual(buildRuntimePatch({ ...runtimeFormFromConfig(null), basePath: "" }, null).patch, {});
  assert.deepEqual(buildRuntimePatch({ ...runtimeFormFromConfig(null), basePath: "/openai/v1" }, null).patch, { basePath: "/openai/v1" });
  // "/v1" equals the default, so it is not a change when nothing is stored.
  assert.deepEqual(buildRuntimePatch({ ...runtimeFormFromConfig(null), basePath: "/v1" }, null).patch, {});
  assert.match(buildRuntimePatch({ ...runtimeFormFromConfig(null), basePath: "openai" }, null).errors[0], /start with/);
  assert.match(buildRuntimePatch({ ...runtimeFormFromConfig(null), basePath: "/a b" }, null).errors[0], /spaces/);
});

test("runtime numbers are range-checked like the API", () => {
  const f = runtimeFormFromConfig(null);
  const run = (over) => buildRuntimePatch({ ...f, ...over }, null);
  assert.match(run({ port: "0" }).errors[0], /Port must be between 1 and 65535/);
  assert.match(run({ port: "99999" }).errors[0], /Port/);
  assert.match(run({ port: "abc" }).errors[0], /whole number/);
  assert.match(run({ contextLength: "255" }).errors[0], /Context length/);
  assert.deepEqual(run({ contextLength: "256" }).patch, { contextLength: 256 });
  assert.match(run({ gpuLayers: "1001" }).errors[0], /GPU layers/);
  assert.deepEqual(run({ parametersB: "4.5" }).patch, { parametersB: 4.5 });
  assert.match(run({ parametersB: "0.01" }).errors[0], /Parameters/);
  assert.match(run({ parametersB: "4.5.1" }).errors[0], /must be a number/);
});

test("text fields enforce the API's length limits", () => {
  const f = runtimeFormFromConfig(null);
  assert.match(buildRuntimePatch({ ...f, host: "h".repeat(254) }, null).errors[0], /Host must be at most 253/);
  assert.match(buildRuntimePatch({ ...f, modelPath: "p".repeat(501) }, null).errors[0], /Model path must be at most 500/);
  assert.match(buildRuntimePatch({ ...f, quantization: "q".repeat(41) }, null).errors[0], /Quantization must be at most 40/);
});

test("the fallback model must differ from the model identifier", () => {
  const f = { ...runtimeFormFromConfig(null), modelName: "gemma4:4b", fallbackModelName: "gemma4:4b" };
  assert.match(buildRuntimePatch(f, null).errors.join("|"), /fallback model must differ/);
  assert.deepEqual(buildRuntimePatch({ ...f, fallbackModelName: "gemma4:e2b" }, null).errors, []);
});

test("host: a bare hostname or IP — not a URL, not host:port, no path characters", () => {
  const run = (host) => buildRuntimePatch({ ...runtimeFormFromConfig(null), host }, null);
  for (const good of ["localhost", "10.0.0.5", "my-host.local", "[::1]", "gpu-box"]) assert.deepEqual(run(good).errors, [], good);
  assert.match(run("http://localhost").errors[0], /not a URL/);
  assert.match(run("localhost:8080").errors[0], /Port field/);
  assert.match(run("a b").errors[0], /must not contain/);
  assert.match(run("host/path").errors[0], /must not contain/);
});

test("runtimeResetPatch nulls everything stored, and nothing when nothing is stored", () => {
  assert.deepEqual(runtimeResetPatch(runtimeConfig), {
    enabled: null,
    offlineMode: null,
    runtime: null,
    host: null,
    port: null,
    useTls: null,
    basePath: null,
    modelName: null,
    computeMode: null,
  });
  assert.deepEqual(runtimeResetPatch(null), {});
});

// ---------------------------------------------------------------------------- model registry

test("the model form round-trips: an unedited form is not a change", () => {
  for (const m of [model(), model({ contextWindow: null, inputModalities: [], outputModalities: [], config: {} })]) {
    assert.deepEqual(buildModelUpdate(modelFormFromModel(m), m), { patch: {}, errors: [] });
  }
});

test("modelStateProblem mirrors the database's invariants", () => {
  assert.equal(modelStateProblem("active", true, false), null);
  assert.equal(modelStateProblem("local", true, false), null);
  assert.equal(modelStateProblem("fallback", false, true), null);
  assert.equal(modelStateProblem("hosted", false, true), null);
  assert.match(modelStateProblem("active", true, true), /both a provider's default and its fallback/);
  for (const status of ["disabled", "deprecated", "retired", "fallback"]) {
    assert.match(modelStateProblem(status, true, false), /cannot be the default/, status);
  }
  for (const status of ["disabled", "deprecated", "retired"]) {
    assert.match(modelStateProblem(status, false, true), /cannot be the fallback/, status);
  }
});

test("applyModelEdit applies the same conveniences as the API", () => {
  const f = modelFormFromModel(model({ isDefault: false, isFallback: true, status: "fallback" }));
  const promoted = applyModelEdit(f, { isDefault: true });
  assert.equal(promoted.isDefault, true);
  assert.equal(promoted.isFallback, false, "making it the default takes it out of the fallback slot");
  assert.equal(promoted.status, "active", "a 'fallback' model that becomes the default is 'active'");
  // …unless the admin set the status in the same edit.
  assert.equal(applyModelEdit(f, { isDefault: true, status: "local" }).status, "local");
  const demoted = applyModelEdit(modelFormFromModel(model()), { isFallback: true });
  assert.equal(demoted.isDefault, false, "making it the fallback takes it out of the default slot");
  // Unchecking leaves the other flag alone.
  assert.equal(applyModelEdit(f, { isFallback: false }).isDefault, false);
  assert.equal(applyModelEdit(f, { displayName: "X" }).displayName, "X");
});

test("buildModelUpdate sends only changed fields", () => {
  const m = model();
  const f = modelFormFromModel(m);
  assert.deepEqual(buildModelUpdate({ ...f, displayName: " Grok 4.7 " }, m).patch, { displayName: "Grok 4.7" });
  assert.deepEqual(buildModelUpdate({ ...f, onlineCapable: false, offlineCapable: true }, m).patch, {
    onlineCapable: false,
    offlineCapable: true,
  });
  assert.deepEqual(buildModelUpdate({ ...f, contextWindow: "" }, m).patch, { contextWindow: null });
  assert.deepEqual(buildModelUpdate({ ...f, contextWindow: "256000" }, m).patch, { contextWindow: 256000 });
  assert.deepEqual(buildModelUpdate({ ...f, inputModalities: "text image" }, m).patch, { inputModalities: ["text", "image"] });
  assert.deepEqual(buildModelUpdate({ ...f, status: "hosted" }, m).patch, { status: "hosted" });
});

test("buildModelUpdate rejects an impossible final state before any request is made", () => {
  const m = model();
  const f = modelFormFromModel(m);
  assert.match(buildModelUpdate({ ...f, status: "retired" }, m).errors[0], /cannot be the default/);
  assert.match(buildModelUpdate({ ...f, displayName: "  " }, m).errors[0], /Display name is required/);
  assert.match(buildModelUpdate({ ...f, contextWindow: "-5" }, m).errors[0], /Context window/);
});

test("model config: formatting-only edits are not changes; real edits send the whole object; junk is rejected", () => {
  const m = model({ config: { a: 1, nested: { b: [1, 2] } } });
  const f = modelFormFromModel(m);
  assert.deepEqual(buildModelUpdate({ ...f, config: '{"nested":{"b":[1,2]},   "a":1}' }, m).patch, {});
  assert.deepEqual(buildModelUpdate({ ...f, config: '{"a":1,"nested":{"b":[1,2]},"c":true}' }, m).patch, {
    config: { a: 1, nested: { b: [1, 2] }, c: true },
  });
  assert.match(buildModelUpdate({ ...f, config: "{not json" }, m).errors[0], /not valid JSON/);
  assert.match(buildModelUpdate({ ...f, config: "[1,2]" }, m).errors[0], /must be a JSON object/);
  assert.match(buildModelUpdate({ ...f, config: "42" }, m).errors[0], /must be a JSON object/);
});

test("parseConfigJson / jsonEqual / parseModalities", () => {
  assert.deepEqual(parseConfigJson(""), { value: {}, error: null });
  assert.deepEqual(parseConfigJson(' {"x": 1} '), { value: { x: 1 }, error: null });
  assert.equal(jsonEqual({ a: [1, { b: 2 }] }, { a: [1, { b: 2 }] }), true);
  assert.equal(jsonEqual({ a: 1 }, { a: 1, b: 2 }), false);
  assert.equal(jsonEqual([1], { 0: 1 }), false);
  assert.equal(jsonEqual(null, {}), false);
  assert.deepEqual(parseModalities("text, image  audio,,text"), ["text", "image", "audio"]);
  assert.deepEqual(parseModalities("  "), []);
});

test("buildModelCreate: a complete valid form becomes the POST body", () => {
  const f = {
    ...emptyModelForm("gemma"),
    modelId: " gemma-4-4b-it ",
    displayName: " Gemma 4 4B ",
    status: "hosted",
    contextWindow: "131072",
    inputModalities: "text, image",
    offlineCapable: true,
    config: '{"family":"gemma4"}',
  };
  assert.deepEqual(buildModelCreate(f), {
    patch: {
      providerId: "gemma",
      modelId: "gemma-4-4b-it",
      displayName: "Gemma 4 4B",
      status: "hosted",
      isDefault: false,
      isFallback: false,
      onlineCapable: true,
      offlineCapable: true,
      config: { family: "gemma4" },
      contextWindow: 131072,
      inputModalities: ["text", "image"],
      outputModalities: ["text"],
    },
    errors: [],
  });
});

test("buildModelCreate reports every problem at once", () => {
  const f = { ...emptyModelForm(""), modelId: "", displayName: "", config: "{x", isDefault: true, isFallback: true, contextWindow: "abc" };
  const { errors } = buildModelCreate(f);
  for (const expected of [/Choose a provider/, /Model id is required/, /Display name is required/, /whole number/, /not valid JSON/, /both a provider's default and its fallback/]) {
    assert.ok(errors.some((e) => expected.test(e)), `missing: ${expected}`);
  }
  assert.match(buildModelCreate({ ...emptyModelForm("grok"), modelId: "m".repeat(121), displayName: "x" }).errors[0], /at most 120/);
  assert.match(buildModelCreate({ ...emptyModelForm("grok"), modelId: "m", displayName: "d", isDefault: true, status: "disabled" }).errors[0], /cannot be the default/);
});

test("buildModelCreate leaves contextWindow and modalities out when they were left blank", () => {
  const { patch } = buildModelCreate({ ...emptyModelForm("grok"), modelId: "m", displayName: "d", contextWindow: "", inputModalities: "", outputModalities: "" });
  assert.equal("contextWindow" in patch, false);
  assert.equal("inputModalities" in patch, false);
  assert.equal("outputModalities" in patch, false);
});

test("sortModels: provider order, then default, then fallback, then name", () => {
  const list = [
    model({ id: "1", providerId: "gemma", displayName: "B", isDefault: false }),
    model({ id: "2", providerId: "grok", displayName: "Z", isDefault: false }),
    model({ id: "3", providerId: "grok", displayName: "A", isDefault: false, isFallback: true }),
    model({ id: "4", providerId: "grok", displayName: "M", isDefault: true }),
    model({ id: "5", providerId: "custom", displayName: "C", isDefault: false }),
    model({ id: "6", providerId: "zzz-unknown", displayName: "Q", isDefault: false }),
  ];
  assert.deepEqual(sortModels(list).map((m) => m.id), ["5", "4", "3", "2", "1", "6"]);
  assert.equal(list[0].id, "1", "sorting must not mutate its input");
});

// ---------------------------------------------------------------------------- display helpers

test("display helpers handle missing and odd values", () => {
  assert.equal(formatLatency(null), "—");
  assert.equal(formatLatency(4.26), "4.3 ms");
  assert.equal(formatLatency(123.4), "123 ms");
  assert.equal(formatGb(undefined), "—");
  assert.equal(formatGb(3.04), "3.0 GB");
  assert.equal(formatGb(24.2), "24 GB");
  assert.equal(describeSource("admin_override"), "admin override");
  assert.equal(describeSource("environment"), "environment variable");
  assert.equal(describeSource("admin_enabled"), "local inference enabled in the Admin Panel");
  assert.equal(describeSource("admin_offline_mode"), "offline mode set in the Admin Panel");
  assert.equal(describeSource("admin_runtime"), "the runtime settings in the Admin Panel");
  assert.equal(describeSource(null), "not set");
  assert.equal(describeSource("something_new"), "something new");
  assert.equal(formatDateTime(null), "—");
  assert.equal(formatDateTime("2026-12-03T10:20:30.456Z"), "2026-12-03 10:20:30Z");
  assert.equal(formatDateTime("not a date"), "not a date");
});
