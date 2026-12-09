/**
 * Types for the Admin Panel's API surface (P5). They mirror, field for field,
 * what apps/api returns — see apps/api/app/routers/{providers,models}.py,
 * apps/api/app/schemas.py and apps/api/app/providers/local_runtime.py. Like
 * lib/types.ts these describe the contract; they do not re-validate it (the
 * API validates every request, and every admin write is authoritative there).
 */

// The four provider ids the API knows (providers/registry.py VALID_PROVIDER_IDS).
// "mock" is the offline stand-in: it has no settings and no local runtime.
export type ProviderId = "mock" | "custom" | "grok" | "gemma";

// Passage 1 §4.5 — the expanded ai_models.status enum.
export type ModelStatus = "active" | "disabled" | "deprecated" | "retired" | "local" | "hosted" | "fallback";

// This module is types only (no runtime values) so that anything importing it with `import type`
// stays loadable by Node's type-stripping test runner. The matching runtime constants —
// PROVIDER_IDS, LOCAL_CAPABLE_PROVIDERS, MODEL_STATUSES and the default/fallback eligibility
// lists — live in lib/admin-forms.ts.

// ---------------------------------------------------------------------------
// GET /api/ai/providers  (public)
// ---------------------------------------------------------------------------

export interface ProviderModelSummary {
  id: string | null; // ai_models.id (null for an entry that never reached the database)
  modelId: string;
  displayName: string;
  status: ModelStatus;
  contextWindow: number | null;
  isDefault: boolean;
  isFallback: boolean;
  onlineCapable: boolean;
  offlineCapable: boolean;
  routableForAnalysis: boolean;
  redirectsTo: string | null;
  notes: string;
}

export interface ProviderOfflineBlock {
  available: boolean;
  enabled: boolean;
  offlineMode: boolean;
  transport: string;
  reason: string | null;
}

export interface ProviderSummary {
  id: string;
  displayName: string;
  configured: boolean;
  missingConfiguration: string[];
  isBlueprintProvider: boolean;
  supportsTools: boolean;
  supportsLocalRuntime: boolean;
  sourceTag: string;
  defaultModelId: string;
  fallbackModelId: string | null;
  // "environment" wins whenever its variable is set; otherwise the registry decides.
  modelSelectionSource: "environment" | "registry" | string;
  enabled: boolean;
  priority: number;
  models: ProviderModelSummary[];
  offlineStatus: string;
  offline: ProviderOfflineBlock;
}

// ---------------------------------------------------------------------------
// Provider administration (admin-only)
// ---------------------------------------------------------------------------

export interface ProviderPatch {
  enabled?: boolean;
  priority?: number;
}

export interface ProviderFlags {
  providerId: string;
  enabled: boolean;
  priority: number;
}

export type SettingSource = "admin_override" | "environment" | "default" | "none";

export interface ProviderSettingsView {
  providerId: string;
  enabled: boolean;
  priority: number;
  apiKey: {
    stored: boolean;
    source: SettingSource | string;
    // Set when a stored key cannot be decrypted; the provider then uses its environment key.
    error: string | null;
  };
  baseUrl: { override: string | null; effective: string; source: SettingSource | string };
  timeoutMs: { override: number | null; effective: number };
  retryCount: { override: number | null; effective: number };
  region: string | null;
  secretStoreConfigured: boolean;
  updatedAt: string | null;
  updatedBy: string | null;
}

// PATCH body: an ABSENT key is left alone, an explicit `null` clears the override.
export interface ProviderSettingsPatch {
  apiKey?: string | null;
  baseUrl?: string | null;
  timeoutMs?: number | null;
  retryCount?: number | null;
  region?: string | null;
}

// ---------------------------------------------------------------------------
// Health / test / routing
// ---------------------------------------------------------------------------

export type TransportName = "hosted_api" | "local_model";

export interface TransportHealthItem {
  transport: TransportName;
  ok: boolean;
  latencyMs: number | null;
  modelChecked: string | null;
  detail: string;
  probed: boolean;
}

export interface HealthResponse {
  ok: boolean;
  latencyMs: number | null;
  modelChecked: string | null;
  // Passage 4 §6.2 writes the contract in snake_case; the API sends both, equal.
  latency_ms: number | null;
  model_checked: string | null;
  detail: string;
  transport: string;
  transports: TransportHealthItem[];
}

export interface RouteDecision {
  requestedProviderId: string;
  resolvedProviderId: string;
  modelId: string;
  sourceTag: string;
  available: boolean;
  reason: string;
  circuitState: string;
  fellBack: boolean;
  missingConfiguration: string[];
  modelRedirectNote: string | null;
}

export interface RouteResponse {
  mode: string;
  decisions: RouteDecision[];
}

// ---------------------------------------------------------------------------
// Circuit breaker (read + manual reset; the thresholds are system settings)
// ---------------------------------------------------------------------------

export type BreakerState = "closed" | "open" | "half_open";

export interface BreakerSnapshot {
  providerId: string;
  state: BreakerState;
  recentFailures: number;
  failureThreshold: number;
  windowSeconds: number;
  cooldownSeconds: number;
  retryAfterSeconds: number | null;
  lastError: string | null;
  totalFailures: number;
  totalSuccesses: number;
  totalShortCircuits: number;
}

export interface BreakerLimitsView {
  failureThreshold: number;
  windowSeconds: number;
  cooldownSeconds: number;
}

export interface BreakerView {
  source: "database" | "environment";
  defaults: BreakerLimitsView;
  providers: Record<string, Partial<BreakerLimitsView>>;
  breakers: BreakerSnapshot[];
}

// ---------------------------------------------------------------------------
// Model registry (GET/POST/PATCH/DELETE /api/ai/models)
// ---------------------------------------------------------------------------

export interface AdminModel {
  id: string;
  providerId: string;
  modelId: string;
  displayName: string;
  status: ModelStatus;
  contextWindow: number | null;
  inputModalities: string[];
  outputModalities: string[];
  isDefault: boolean;
  isFallback: boolean;
  onlineCapable: boolean;
  offlineCapable: boolean;
  config: Record<string, unknown>;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface ModelCreateInput {
  providerId: string;
  modelId: string;
  displayName: string;
  status?: ModelStatus;
  contextWindow?: number | null;
  inputModalities?: string[] | null;
  outputModalities?: string[] | null;
  isDefault?: boolean;
  isFallback?: boolean;
  onlineCapable?: boolean;
  offlineCapable?: boolean;
  config?: Record<string, unknown>;
}

// PATCH: `modelId` and `providerId` are immutable; `config` is MERGED into the stored object.
export interface ModelUpdateInput {
  displayName?: string;
  status?: ModelStatus;
  contextWindow?: number | null;
  inputModalities?: string[] | null;
  outputModalities?: string[] | null;
  isDefault?: boolean;
  isFallback?: boolean;
  onlineCapable?: boolean;
  offlineCapable?: boolean;
  config?: Record<string, unknown> | null;
}

export interface SyncCatalogueResult {
  offered: string[]; // newly offered "provider:model" keys
  force: boolean;
}

export interface AvailabilityProviderResult {
  providerId: string;
  checked: boolean;
  modelsOffered: number | null;
  retired: string[];
  skippedReason: string | null;
}

export interface AvailabilityCheckResult {
  results: AvailabilityProviderResult[];
}

// ---------------------------------------------------------------------------
// Local / offline runtimes (Passage 1 §4.4, §4.4.1)
// ---------------------------------------------------------------------------

export interface RuntimeDescriptor {
  id: string;
  displayName: string;
  tier: string; // recommended | supported | alternate | reference | community
  classification: string;
  selectable: boolean;
  defaultPort: number | null;
  modelFormat: string;
  recommendedFor: string;
  notes: string;
  platforms: string[]; // [] = any; ["apple_silicon"] = Apple Silicon only
  maxModelParametersB: number | null;
}

export interface LocalRuntimeCatalog {
  runtimes: RuntimeDescriptor[];
  recommended: Record<string, string>;
  capableProviders: string[];
  serverPlatform: { appleSilicon: boolean };
  offlineUnavailableReason: string;
}

export type ComputeMode = "auto" | "cpu" | "gpu";

// The stored config (LocalRuntimeConfig.to_json — null fields are omitted).
export interface LocalRuntimeConfig {
  enabled?: boolean;
  offlineMode?: boolean;
  runtime?: string;
  host?: string;
  port?: number;
  useTls?: boolean;
  basePath?: string;
  modelName?: string;
  modelPath?: string;
  quantization?: string;
  computeMode?: ComputeMode;
  gpuLayers?: number;
  contextLength?: number;
  parametersB?: number;
  fallbackModelName?: string;
}

// PATCH body: absent = untouched, `null` = back to the default.
export type LocalRuntimePatch = {
  [K in keyof LocalRuntimeConfig]?: LocalRuntimeConfig[K] | null;
};

export interface ResourceEstimate {
  parametersB: number | null;
  parametersSource: string;
  bitsPerWeight: number | null;
  weightsGb: number | null;
  recommendedMemoryGb: number | null;
  memoryKind: string | null;
  notes: string[];
}

export type AvailabilityStatus =
  | "not_checked"
  | "runtime_unreachable"
  | "unknown"
  | "model_available"
  | "model_not_found";

export interface LocalRuntimeProbe {
  status: "reachable" | "unreachable";
  latencyMs: number | null;
  detail: string;
  httpStatus: number | null;
  authRequired: boolean;
  modelsListed: string[] | null;
}

export interface LocalRuntimeSupported {
  providerId: string;
  supported: true;
  offline: { available: true; reason: null };
  config: LocalRuntimeConfig | null;
  effective: {
    transport: string;
    transportSource: string;
    baseUrl: string;
    baseUrlSource: string;
    modelName: string;
    localInferenceEnabled: boolean;
    offlineMode: boolean;
    hostedCallsPermitted: boolean;
    fallbackModelName: string | null;
  };
  runtime: RuntimeDescriptor | null;
  resources: ResourceEstimate;
  launchHint: string | null;
  availability: { status: AvailabilityStatus; detail: string; modelPathExists: boolean | null };
  probe: LocalRuntimeProbe | null;
  warnings: string[];
  errors: string[];
  notes: string[];
}

// Grok answers 200 with this: its offline row is "Unavailable — hosted API only", not a toggle.
export interface LocalRuntimeUnsupported {
  providerId: string;
  supported: false;
  offline: { available: false; reason: string };
}

export type LocalRuntimeView = LocalRuntimeSupported | LocalRuntimeUnsupported;
