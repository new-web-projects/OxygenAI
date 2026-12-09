/**
 * Pure form logic for the Admin Panel (P5): turning what an admin typed into the PATCH/POST
 * bodies the API expects, and the validation that gives instant feedback before a request is made.
 *
 * Everything here is deterministic and free of React and of any I/O, so it is unit-tested directly
 * (lib/admin-forms.test.mjs). The API stays the authority: it re-validates every write, and these
 * checks only mirror its rules (apps/api/app/schemas.py, routers/providers.py, db/models.py) so a
 * typo is caught without a round trip. Whatever the API still rejects is shown verbatim.
 *
 * The PATCH contract all the builders honour: an ABSENT key is left untouched, an explicit `null`
 * clears an override back to its default — so a builder emits only the fields that actually
 * changed, and turns a blanked-out field into `null`.
 */

import type {
  AdminModel,
  ComputeMode,
  LocalRuntimeConfig,
  LocalRuntimePatch,
  ModelCreateInput,
  ModelStatus,
  ModelUpdateInput,
  ProviderId,
  ProviderPatch,
  ProviderSettingsPatch,
  ProviderSettingsView,
} from "@/lib/admin-types";
import type { AuthUser } from "@/lib/types";

// ---------------------------------------------------------------------------
// Constants (runtime values live here so lib/admin-types.ts can stay types-only)
// ---------------------------------------------------------------------------

export const PROVIDER_IDS: readonly ProviderId[] = ["custom", "grok", "gemma", "mock"];

// providers/local_runtime.py LOCAL_CAPABLE_PROVIDERS. Grok is hosted-API only (Passage 1 §4.4).
export const LOCAL_CAPABLE_PROVIDERS: readonly ProviderId[] = ["gemma", "custom"];

// Passage 1 §4.5's seven-value ai_models.status enum.
export const MODEL_STATUSES: readonly ModelStatus[] = [
  "active",
  "disabled",
  "deprecated",
  "retired",
  "local",
  "hosted",
  "fallback",
];

// providers/model_registry.py: only these may be a provider's default / fallback model.
export const DEFAULT_ELIGIBLE_STATUSES: readonly ModelStatus[] = ["active", "hosted", "local"];
export const FALLBACK_ELIGIBLE_STATUSES: readonly ModelStatus[] = ["active", "hosted", "local", "fallback"];

export const COMPUTE_MODES: readonly ComputeMode[] = ["auto", "cpu", "gpu"];

// The API's request-schema limits (apps/api/app/schemas.py).
export const LIMITS = {
  apiKey: { min: 8, max: 4096 },
  baseUrlMax: 500,
  timeoutMs: { min: 100, max: 300_000 },
  retryCount: { min: 0, max: 10 },
  regionMax: 64,
  priority: { min: 0, max: 1000 },
  port: { min: 1, max: 65_535 },
  gpuLayers: { min: 0, max: 1000 },
  contextLength: { min: 256, max: 2_097_152 },
  parametersB: { min: 0.05, max: 5000 },
  modelIdMax: 120,
  displayNameMax: 200,
  modalitiesMax: 10,
} as const;

export function isAdmin(user: AuthUser | null | undefined): boolean {
  return !!user && user.role === "admin";
}

// ---------------------------------------------------------------------------
// Result type + parsers
// ---------------------------------------------------------------------------

export interface PatchResult<P> {
  patch: P;
  errors: string[];
}

export function hasChanges(result: PatchResult<object>): boolean {
  return Object.keys(result.patch).length > 0;
}

export interface Parsed {
  value: number | null; // null = the field was left empty
  error: string | null;
}

export function parseInteger(label: string, raw: string, min: number, max: number): Parsed {
  const text = raw.trim();
  if (text === "") return { value: null, error: null };
  if (!/^-?\d+$/.test(text)) return { value: null, error: `${label} must be a whole number` };
  const value = Number(text);
  if (!Number.isSafeInteger(value) || value < min || value > max)
    return { value: null, error: `${label} must be between ${min} and ${max}` };
  return { value, error: null };
}

export function parseDecimal(label: string, raw: string, min: number, max: number): Parsed {
  const text = raw.trim();
  if (text === "") return { value: null, error: null };
  if (!/^\d+(\.\d+)?$/.test(text)) return { value: null, error: `${label} must be a number` };
  const value = Number(text);
  if (!Number.isFinite(value) || value < min || value > max)
    return { value: null, error: `${label} must be between ${min} and ${max}` };
  return { value, error: null };
}

function setKey(patch: object, key: string, value: unknown): void {
  (patch as Record<string, unknown>)[key] = value;
}

// ---------------------------------------------------------------------------
// Provider flags (PATCH /api/ai/providers/{id})
// ---------------------------------------------------------------------------

export function buildProviderPatch(
  enabled: boolean,
  priorityRaw: string,
  current: { enabled: boolean; priority: number }
): PatchResult<ProviderPatch> {
  const patch: ProviderPatch = {};
  const errors: string[] = [];
  if (enabled !== current.enabled) patch.enabled = enabled;
  const parsed = parseInteger("Priority", priorityRaw, LIMITS.priority.min, LIMITS.priority.max);
  if (parsed.error) errors.push(parsed.error);
  else if (parsed.value === null) errors.push("Priority is required");
  else if (parsed.value !== current.priority) patch.priority = parsed.value;
  return { patch, errors };
}

// ---------------------------------------------------------------------------
// Provider settings (PATCH /api/ai/providers/{id}/settings)
// ---------------------------------------------------------------------------

export interface SettingsForm {
  apiKey: string; // write-only: never pre-filled, never read back
  clearApiKey: boolean;
  baseUrl: string;
  timeoutMs: string;
  retryCount: string;
  region: string;
}

export function settingsFormFromView(view: ProviderSettingsView): SettingsForm {
  return {
    apiKey: "",
    clearApiKey: false,
    baseUrl: view.baseUrl.override ?? "",
    timeoutMs: view.timeoutMs.override === null ? "" : String(view.timeoutMs.override),
    retryCount: view.retryCount.override === null ? "" : String(view.retryCount.override),
    region: view.region ?? "",
  };
}

/** The API stores a base URL trimmed and without trailing slashes; compare like with like. */
export function normalizeBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, "");
}

/** Mirrors routers/providers.py `_clean_base_url`. Returns the problem, or null when acceptable. */
export function baseUrlProblem(providerId: string, raw: string): string | null {
  const text = raw.trim();
  if (text.length > LIMITS.baseUrlMax) return `Base URL must be at most ${LIMITS.baseUrlMax} characters`;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return "Base URL must be an absolute http(s) URL";
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || !url.host)
    return "Base URL must be an absolute http(s) URL";
  if (url.username || url.password) return "Base URL must not embed credentials; use the API key setting";
  if (url.search || url.hash) return "Base URL must not contain a query string or fragment";
  if (providerId === "grok" && url.protocol !== "https:") return "Grok's base URL must use https";
  return null;
}

export function buildSettingsPatch(
  form: SettingsForm,
  view: ProviderSettingsView
): PatchResult<ProviderSettingsPatch> {
  const patch: ProviderSettingsPatch = {};
  const errors: string[] = [];

  // API key — write-only. A new key replaces the stored one; "clear" removes it; not both.
  const key = form.apiKey.trim();
  if (form.clearApiKey && key) {
    errors.push("Enter a new API key or tick “Clear stored key”, not both");
  } else if (form.clearApiKey) {
    if (view.apiKey.stored) patch.apiKey = null;
  } else if (key) {
    if (key.length < LIMITS.apiKey.min) errors.push(`API key must be at least ${LIMITS.apiKey.min} characters`);
    else if (key.length > LIMITS.apiKey.max) errors.push(`API key must be at most ${LIMITS.apiKey.max} characters`);
    else patch.apiKey = key;
  }

  // Base URL
  const url = normalizeBaseUrl(form.baseUrl);
  const currentUrl = view.baseUrl.override ?? "";
  if (url !== currentUrl) {
    if (url === "") patch.baseUrl = null;
    else {
      const problem = baseUrlProblem(view.providerId, url);
      if (problem) errors.push(problem);
      else patch.baseUrl = url;
    }
  }

  // Timeout / retries — an empty field clears the override (the default applies again).
  const timeout = parseInteger("Timeout", form.timeoutMs, LIMITS.timeoutMs.min, LIMITS.timeoutMs.max);
  if (timeout.error) errors.push(timeout.error);
  else if (timeout.value === null) {
    if (view.timeoutMs.override !== null) patch.timeoutMs = null;
  } else if (timeout.value !== view.timeoutMs.override) patch.timeoutMs = timeout.value;

  const retries = parseInteger("Retries", form.retryCount, LIMITS.retryCount.min, LIMITS.retryCount.max);
  if (retries.error) errors.push(retries.error);
  else if (retries.value === null) {
    if (view.retryCount.override !== null) patch.retryCount = null;
  } else if (retries.value !== view.retryCount.override) patch.retryCount = retries.value;

  // Region
  const region = form.region.trim();
  if (region !== (view.region ?? "")) {
    if (region.length > LIMITS.regionMax) errors.push(`Region must be at most ${LIMITS.regionMax} characters`);
    else patch.region = region === "" ? null : region;
  }

  return { patch, errors };
}

// ---------------------------------------------------------------------------
// Local / offline runtime (PATCH /api/ai/providers/{id}/local-runtime) — Passage 1 §4.4.1
// ---------------------------------------------------------------------------

export interface RuntimeForm {
  enabled: boolean;
  offlineMode: boolean;
  runtime: string;
  host: string;
  port: string;
  useTls: boolean;
  basePath: string;
  modelName: string;
  modelPath: string;
  fallbackModelName: string;
  quantization: string;
  computeMode: ComputeMode;
  gpuLayers: string;
  contextLength: string;
  parametersB: string;
}

/** What an unset config means (providers/local_runtime.py LocalRuntimeConfig defaults). */
export const RUNTIME_DEFAULTS = {
  enabled: false,
  offlineMode: false,
  useTls: false,
  basePath: "/v1",
  computeMode: "auto" as ComputeMode,
};

export function runtimeFormFromConfig(config: LocalRuntimeConfig | null | undefined): RuntimeForm {
  const c = config ?? {};
  return {
    enabled: c.enabled ?? RUNTIME_DEFAULTS.enabled,
    offlineMode: c.offlineMode ?? RUNTIME_DEFAULTS.offlineMode,
    runtime: c.runtime ?? "",
    host: c.host ?? "",
    port: c.port === undefined ? "" : String(c.port),
    useTls: c.useTls ?? RUNTIME_DEFAULTS.useTls,
    basePath: c.basePath ?? RUNTIME_DEFAULTS.basePath,
    modelName: c.modelName ?? "",
    modelPath: c.modelPath ?? "",
    fallbackModelName: c.fallbackModelName ?? "",
    quantization: c.quantization ?? "",
    computeMode: c.computeMode ?? RUNTIME_DEFAULTS.computeMode,
    gpuLayers: c.gpuLayers === undefined ? "" : String(c.gpuLayers),
    contextLength: c.contextLength === undefined ? "" : String(c.contextLength),
    parametersB: c.parametersB === undefined ? "" : String(c.parametersB),
  };
}

type TextKey = "runtime" | "host" | "modelName" | "modelPath" | "quantization" | "fallbackModelName";
type NumberKey = "port" | "gpuLayers" | "contextLength" | "parametersB";

const TEXT_FIELDS: ReadonlyArray<{ key: TextKey; label: string; max: number }> = [
  { key: "runtime", label: "Runtime", max: 40 },
  { key: "host", label: "Host", max: 253 },
  { key: "modelName", label: "Model identifier", max: 200 },
  { key: "modelPath", label: "Model path", max: 500 },
  { key: "quantization", label: "Quantization", max: 40 },
  { key: "fallbackModelName", label: "Fallback model", max: 200 },
];

const NUMBER_FIELDS: ReadonlyArray<{
  key: NumberKey;
  label: string;
  min: number;
  max: number;
  decimal: boolean;
}> = [
  { key: "port", label: "Port", ...LIMITS.port, decimal: false },
  { key: "gpuLayers", label: "GPU layers", ...LIMITS.gpuLayers, decimal: false },
  { key: "contextLength", label: "Context length", ...LIMITS.contextLength, decimal: false },
  { key: "parametersB", label: "Parameters (billions)", ...LIMITS.parametersB, decimal: true },
];

export function buildRuntimePatch(
  form: RuntimeForm,
  config: LocalRuntimeConfig | null | undefined
): PatchResult<LocalRuntimePatch> {
  const cur = config ?? {};
  const patch: LocalRuntimePatch = {};
  const errors: string[] = [];

  if (form.enabled !== (cur.enabled ?? RUNTIME_DEFAULTS.enabled)) patch.enabled = form.enabled;
  if (form.offlineMode !== (cur.offlineMode ?? RUNTIME_DEFAULTS.offlineMode)) patch.offlineMode = form.offlineMode;
  if (form.useTls !== (cur.useTls ?? RUNTIME_DEFAULTS.useTls)) patch.useTls = form.useTls;
  if (form.computeMode !== (cur.computeMode ?? RUNTIME_DEFAULTS.computeMode)) patch.computeMode = form.computeMode;

  for (const { key, label, max } of TEXT_FIELDS) {
    const next = form[key].trim();
    if (next === (cur[key] ?? "")) continue;
    if (next.length > max) errors.push(`${label} must be at most ${max} characters`);
    else setKey(patch, key, next === "" ? null : next);
  }

  // Base path: empty means "back to the default (/v1)".
  const basePath = form.basePath.trim();
  if (basePath === "") {
    if (cur.basePath !== undefined) patch.basePath = null;
  } else if (basePath !== (cur.basePath ?? RUNTIME_DEFAULTS.basePath)) {
    if (!basePath.startsWith("/")) errors.push("Base path must start with “/”");
    else if (/\s/.test(basePath)) errors.push("Base path must not contain spaces");
    else if (basePath.length > 100) errors.push("Base path must be at most 100 characters");
    else patch.basePath = basePath;
  }

  for (const { key, label, min, max, decimal } of NUMBER_FIELDS) {
    const parsed = decimal ? parseDecimal(label, form[key], min, max) : parseInteger(label, form[key], min, max);
    if (parsed.error) errors.push(parsed.error);
    else if (parsed.value === null) {
      if (cur[key] !== undefined) setKey(patch, key, null);
    } else if (parsed.value !== cur[key]) setKey(patch, key, parsed.value);
  }

  // Cross-field: the fallback must be a different model than the primary.
  const model = form.modelName.trim();
  const fallback = form.fallbackModelName.trim();
  if (model && fallback && model === fallback) errors.push("The fallback model must differ from the model identifier");

  // Host: a bare hostname or IP. The port has its own field and a URL is not a host.
  const host = form.host.trim();
  if (host) {
    if (/:\/\//.test(host)) errors.push("Host must be a bare hostname or IP address, not a URL");
    else if (/[\s/?#@]/.test(host)) errors.push("Host must not contain spaces, “/”, “?”, “#” or “@”");
    else if (/^[^:\[\]]+:\d+$/.test(host)) errors.push("Put the port in the Port field, not in the host");
  }

  return { patch, errors };
}

/** Everything currently stored → `null`, i.e. "reset the whole runtime config to its defaults". */
export function runtimeResetPatch(config: LocalRuntimeConfig | null | undefined): LocalRuntimePatch {
  const patch: LocalRuntimePatch = {};
  for (const key of Object.keys(config ?? {})) setKey(patch, key, null);
  return patch;
}

// ---------------------------------------------------------------------------
// Model registry (POST /api/ai/models, PATCH /api/ai/models/{id})
// ---------------------------------------------------------------------------

export interface ModelForm {
  providerId: string;
  modelId: string;
  displayName: string;
  status: ModelStatus;
  contextWindow: string;
  inputModalities: string; // comma- or space-separated
  outputModalities: string;
  isDefault: boolean;
  isFallback: boolean;
  onlineCapable: boolean;
  offlineCapable: boolean;
  config: string; // JSON text
}

export function emptyModelForm(providerId = "grok"): ModelForm {
  return {
    providerId,
    modelId: "",
    displayName: "",
    status: "active",
    contextWindow: "",
    inputModalities: "text",
    outputModalities: "text",
    isDefault: false,
    isFallback: false,
    onlineCapable: true,
    offlineCapable: false,
    config: "{}",
  };
}

export function modelFormFromModel(m: AdminModel): ModelForm {
  return {
    providerId: m.providerId,
    modelId: m.modelId,
    displayName: m.displayName,
    status: m.status,
    contextWindow: m.contextWindow === null ? "" : String(m.contextWindow),
    inputModalities: m.inputModalities.join(", "),
    outputModalities: m.outputModalities.join(", "),
    isDefault: m.isDefault,
    isFallback: m.isFallback,
    onlineCapable: m.onlineCapable,
    offlineCapable: m.offlineCapable,
    config: JSON.stringify(m.config ?? {}, null, 2),
  };
}

export function parseModalities(text: string): string[] {
  const seen: string[] = [];
  for (const part of text.split(/[\s,]+/)) {
    const value = part.trim();
    if (value && !seen.includes(value)) seen.push(value);
  }
  return seen;
}

/** Mirrors db/models.py `validate_state` (same wording). Null when the combination is acceptable. */
export function modelStateProblem(status: ModelStatus, isDefault: boolean, isFallback: boolean): string | null {
  if (isDefault && isFallback) return "A model cannot be both a provider's default and its fallback";
  if (isDefault && !DEFAULT_ELIGIBLE_STATUSES.includes(status))
    return `A '${status}' model cannot be the default; only ${DEFAULT_ELIGIBLE_STATUSES.join(", ")} models can`;
  if (isFallback && !FALLBACK_ELIGIBLE_STATUSES.includes(status))
    return `A '${status}' model cannot be the fallback; only ${FALLBACK_ELIGIBLE_STATUSES.join(", ")} models can`;
  return null;
}

/**
 * Apply one edit to the model form, with the same conveniences the API applies when a PATCH only
 * names some fields (db/models.py update_model_row): making a model the default takes it out of
 * the fallback slot, and a model whose status is 'fallback' becomes 'active' (the database forbids
 * a default with status 'fallback'); making it the fallback takes it out of the default slot.
 * Doing it in the form means the request that is sent says exactly what the admin sees.
 */
export function applyModelEdit(form: ModelForm, change: Partial<ModelForm>): ModelForm {
  const next: ModelForm = { ...form, ...change };
  if (change.isDefault === true) {
    next.isFallback = false;
    if (next.status === "fallback" && change.status === undefined) next.status = "active";
  }
  if (change.isFallback === true) next.isDefault = false;
  return next;
}

export function parseConfigJson(text: string): { value: Record<string, unknown> | null; error: string | null } {
  const trimmed = text.trim();
  if (trimmed === "") return { value: {}, error: null };
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    return { value: null, error: `Config is not valid JSON (${err instanceof Error ? err.message : "parse error"})` };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    return { value: null, error: "Config must be a JSON object" };
  return { value: parsed as Record<string, unknown>, error: null };
}

export function jsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ak = Object.keys(a as object);
  const bk = Object.keys(b as object);
  if (ak.length !== bk.length) return false;
  return ak.every((k) =>
    jsonEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k])
  );
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

export function buildModelCreate(form: ModelForm): PatchResult<ModelCreateInput> {
  const errors: string[] = [];
  const modelId = form.modelId.trim();
  const displayName = form.displayName.trim();

  if (!form.providerId) errors.push("Choose a provider");
  if (!modelId) errors.push("Model id is required");
  else if (modelId.length > LIMITS.modelIdMax) errors.push(`Model id must be at most ${LIMITS.modelIdMax} characters`);
  if (!displayName) errors.push("Display name is required");
  else if (displayName.length > LIMITS.displayNameMax)
    errors.push(`Display name must be at most ${LIMITS.displayNameMax} characters`);

  const contextWindow = parseInteger("Context window", form.contextWindow, 0, Number.MAX_SAFE_INTEGER);
  if (contextWindow.error) errors.push(contextWindow.error);

  const input = parseModalities(form.inputModalities);
  const output = parseModalities(form.outputModalities);
  if (input.length > LIMITS.modalitiesMax) errors.push(`At most ${LIMITS.modalitiesMax} input modalities`);
  if (output.length > LIMITS.modalitiesMax) errors.push(`At most ${LIMITS.modalitiesMax} output modalities`);

  const config = parseConfigJson(form.config);
  if (config.error) errors.push(config.error);

  const state = modelStateProblem(form.status, form.isDefault, form.isFallback);
  if (state) errors.push(state);

  const patch: ModelCreateInput = {
    providerId: form.providerId,
    modelId,
    displayName,
    status: form.status,
    isDefault: form.isDefault,
    isFallback: form.isFallback,
    onlineCapable: form.onlineCapable,
    offlineCapable: form.offlineCapable,
    config: config.value ?? {},
  };
  if (contextWindow.value !== null) patch.contextWindow = contextWindow.value;
  if (input.length > 0) patch.inputModalities = input;
  if (output.length > 0) patch.outputModalities = output;
  return { patch, errors };
}

/** Only what changed. `providerId` and `modelId` are immutable (the API's PATCH has no such field). */
export function buildModelUpdate(form: ModelForm, model: AdminModel): PatchResult<ModelUpdateInput> {
  const patch: ModelUpdateInput = {};
  const errors: string[] = [];

  const displayName = form.displayName.trim();
  if (!displayName) errors.push("Display name is required");
  else if (displayName.length > LIMITS.displayNameMax)
    errors.push(`Display name must be at most ${LIMITS.displayNameMax} characters`);
  else if (displayName !== model.displayName) patch.displayName = displayName;

  if (form.status !== model.status) patch.status = form.status;
  if (form.isDefault !== model.isDefault) patch.isDefault = form.isDefault;
  if (form.isFallback !== model.isFallback) patch.isFallback = form.isFallback;
  if (form.onlineCapable !== model.onlineCapable) patch.onlineCapable = form.onlineCapable;
  if (form.offlineCapable !== model.offlineCapable) patch.offlineCapable = form.offlineCapable;

  const contextWindow = parseInteger("Context window", form.contextWindow, 0, Number.MAX_SAFE_INTEGER);
  if (contextWindow.error) errors.push(contextWindow.error);
  else if (contextWindow.value !== model.contextWindow) patch.contextWindow = contextWindow.value;

  const input = parseModalities(form.inputModalities);
  const output = parseModalities(form.outputModalities);
  if (input.length > LIMITS.modalitiesMax) errors.push(`At most ${LIMITS.modalitiesMax} input modalities`);
  else if (!sameList(input, model.inputModalities)) patch.inputModalities = input;
  if (output.length > LIMITS.modalitiesMax) errors.push(`At most ${LIMITS.modalitiesMax} output modalities`);
  else if (!sameList(output, model.outputModalities)) patch.outputModalities = output;

  // The API MERGES `config` into the stored object, so sending the edited object cannot lose keys
  // — and equally cannot remove one (see the note in the model form).
  const config = parseConfigJson(form.config);
  if (config.error) errors.push(config.error);
  else if (config.value !== null && !jsonEqual(config.value, model.config ?? {})) patch.config = config.value;

  const state = modelStateProblem(form.status, form.isDefault, form.isFallback);
  if (state) errors.push(state);

  return { patch, errors };
}

// ---------------------------------------------------------------------------
// Display helpers (admin screens)
// ---------------------------------------------------------------------------

const SOURCE_LABELS: Record<string, string> = {
  admin_override: "admin override",
  environment: "environment variable",
  default: "built-in default",
  registry: "model registry",
  none: "not set",
  // Where the effective local-runtime transport / base URL came from (GET …/local-runtime).
  admin_enabled: "local inference enabled in the Admin Panel",
  admin_offline_mode: "offline mode set in the Admin Panel",
  admin_runtime: "the runtime settings in the Admin Panel",
};

export function describeSource(source: string | null | undefined): string {
  if (!source) return "not set";
  return SOURCE_LABELS[source] ?? source.replace(/_/g, " ");
}

export function formatLatency(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return "—";
  return ms < 10 ? `${ms.toFixed(1)} ms` : `${Math.round(ms)} ms`;
}

export function formatGb(gb: number | null | undefined): string {
  if (gb === null || gb === undefined || !Number.isFinite(gb)) return "—";
  return gb < 10 ? `${gb.toFixed(1)} GB` : `${Math.round(gb)} GB`;
}

export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toISOString().replace("T", " ").replace(/\.\d+Z$/, "Z");
}

export function providerOrder(id: string): number {
  const i = (PROVIDER_IDS as readonly string[]).indexOf(id);
  return i === -1 ? PROVIDER_IDS.length : i;
}

/** Provider, then default first, then fallback, then name — the order an admin scans a registry in. */
export function sortModels(models: readonly AdminModel[]): AdminModel[] {
  return [...models].sort(
    (a, b) =>
      providerOrder(a.providerId) - providerOrder(b.providerId) ||
      Number(b.isDefault) - Number(a.isDefault) ||
      Number(b.isFallback) - Number(a.isFallback) ||
      a.displayName.localeCompare(b.displayName)
  );
}
