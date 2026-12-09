"use client";

import { useEffect, useState } from "react";
import { adminApi } from "@/lib/admin";
import { AdminApiError } from "@/lib/admin-api";
import {
  COMPUTE_MODES,
  buildRuntimePatch,
  describeSource,
  formatGb,
  formatLatency,
  hasChanges,
  runtimeFormFromConfig,
  runtimeResetPatch,
  type RuntimeForm,
} from "@/lib/admin-forms";
import type {
  AvailabilityStatus,
  ComputeMode,
  LocalRuntimeCatalog,
  LocalRuntimeSupported,
  LocalRuntimeView,
  RuntimeDescriptor,
} from "@/lib/admin-types";
import { useAction, useLoader } from "./session";
import { Badge, Button, Checkbox, ErrorList, Facts, Field, LoadingLine, Notice, inputClass, type Tone } from "./ui";

// Passage 1 §4.4.1 — the Admin Panel's local-runtime controls, one-for-one:
//   local model path ............ modelPath            runtime selection ........ runtime
//   host / port ................. host, port (+ TLS, base path)
//   model identifier ............ modelName            quantization level ....... quantization
//   GPU / CPU mode .............. computeMode (+ gpuLayers)
//   context configuration ....... contextLength (+ parametersB, for the memory estimate)
//   local inference on/off ...... enabled              offline-mode toggle ...... offlineMode
//   fallback model .............. fallbackModelName
//   health check / availability / resource-requirement display ... the read-only status panel
// Grok has no local runtime: its row is the API's own "Unavailable — hosted API only" sentence.

const PROVIDER_TABS: ReadonlyArray<{ id: string; label: string }> = [
  { id: "gemma", label: "Gemma 4" },
  { id: "custom", label: "Custom AI" },
  { id: "grok", label: "Grok" },
];

const RECOMMENDED_LABELS: Record<string, string> = {
  serverCpu: "Server / CPU",
  appleSilicon: "Apple Silicon",
  gpuServer: "GPU server",
  desktopDevelopment: "Desktop development",
  edge: "Edge / on-device",
};

const AVAILABILITY: Record<AvailabilityStatus, { label: string; tone: Tone }> = {
  model_available: { label: "Model available", tone: "ok" },
  model_not_found: { label: "Model not found on the runtime", tone: "error" },
  runtime_unreachable: { label: "Runtime unreachable", tone: "error" },
  unknown: { label: "Unknown", tone: "warn" },
  not_checked: { label: "Not checked", tone: "neutral" },
};

export default function LocalRuntimePanel({
  providerId,
  onProviderChange,
}: {
  providerId: string;
  onProviderChange: (providerId: string) => void;
}) {
  const catalog = useLoader(() => adminApi.listLocalRuntimes(), []);
  return (
    <div className="space-y-4">
      <div role="tablist" aria-label="Provider" className="flex gap-2">
        {PROVIDER_TABS.map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={providerId === t.id}
            onClick={() => onProviderChange(t.id)}
            className={`rounded-md border px-3 py-1.5 text-xs font-medium ${
              providerId === t.id
                ? "border-[#4FD1C5] bg-[#4FD1C5]/10 text-[#4FD1C5]"
                : "border-[#232830] text-[#7C8591] hover:text-[#E8EAED]"
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>
      {catalog.error && <Notice tone="warn">The runtime catalogue could not be loaded: {catalog.error}</Notice>}
      <RuntimeEditor key={providerId} providerId={providerId} catalog={catalog.data} />
    </div>
  );
}

function RuntimeEditor({ providerId, catalog }: { providerId: string; catalog: LocalRuntimeCatalog | null }) {
  const view = useLoader(() => adminApi.getLocalRuntime(providerId, true), [providerId]);
  const act = useAction();

  const [current, setCurrent] = useState<LocalRuntimeView | null>(null);
  const [form, setForm] = useState<RuntimeForm | null>(null);
  const [errors, setErrors] = useState<string[]>([]);
  const [serverError, setServerError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState<"save" | "probe" | "reset" | null>(null);
  const [confirmReset, setConfirmReset] = useState(false);

  useEffect(() => {
    if (view.data) {
      setCurrent(view.data);
      if (view.data.supported) setForm(runtimeFormFromConfig(view.data.config));
    }
  }, [view.data]);

  if (!current) {
    if (view.error)
      return (
        <div className="space-y-2">
          <Notice tone="error">{view.error}</Notice>
          <Button onClick={view.reload}>Retry</Button>
        </div>
      );
    return <LoadingLine label="Loading the local-runtime configuration and probing the runtime…" />;
  }

  if (!current.supported) {
    return (
      <Notice tone="neutral">
        <strong className="text-[#E8EAED]">{providerId}</strong> — {current.offline.reason}
      </Notice>
    );
  }
  if (!form) return <LoadingLine />;

  const live: LocalRuntimeSupported = current;
  const runtimes = catalog?.runtimes ?? [];
  const selected: RuntimeDescriptor | undefined = runtimes.find((r) => r.id === form.runtime);
  const id = (name: string) => `runtime-${providerId}-${name}`;
  const set = (change: Partial<RuntimeForm>) => {
    setForm({ ...form, ...change });
    setMessage(null);
  };

  function showFailure(error: unknown, fallback: string) {
    const list = error instanceof AdminApiError ? error.validationErrors : [];
    setErrors(list);
    setServerError(fallback);
  }

  async function save() {
    if (busy) return;
    const built = buildRuntimePatch(form as RuntimeForm, live.config);
    setServerError(null);
    setMessage(null);
    setErrors(built.errors);
    if (built.errors.length > 0) return;
    if (!hasChanges(built)) {
      setMessage("Nothing to save — no field has changed.");
      return;
    }
    setBusy("save");
    const result = await act(() => adminApi.patchLocalRuntime(providerId, built.patch));
    setBusy(null);
    if (result.ok) {
      setCurrent(result.value);
      if (result.value.supported) setForm(runtimeFormFromConfig(result.value.config));
      setMessage("Configuration saved.");
    } else showFailure(result.error, result.message);
  }

  async function reprobe() {
    if (busy) return;
    setBusy("probe");
    setServerError(null);
    const result = await act(() => adminApi.getLocalRuntime(providerId, true));
    setBusy(null);
    // Refresh the status only — an unsaved edit in the form is left exactly as it is.
    if (result.ok) setCurrent(result.value);
    else setServerError(result.message);
  }

  async function reset() {
    if (busy) return;
    const patch = runtimeResetPatch(live.config);
    setConfirmReset(false);
    setServerError(null);
    if (Object.keys(patch).length === 0) {
      setMessage("Nothing is stored — the runtime is already at its defaults.");
      return;
    }
    setBusy("reset");
    const result = await act(() => adminApi.patchLocalRuntime(providerId, patch));
    setBusy(null);
    if (result.ok) {
      setCurrent(result.value);
      if (result.value.supported) setForm(runtimeFormFromConfig(result.value.config));
      setErrors([]);
      setMessage("Reset to defaults.");
    } else showFailure(result.error, result.message);
  }

  const availability = AVAILABILITY[live.availability.status] ?? AVAILABILITY.unknown;

  return (
    <div className="grid gap-4 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
        className="space-y-5 rounded-lg border border-[#232830] bg-[#12151B] p-4"
        aria-label={`${providerId} local runtime`}
      >
        <fieldset className="space-y-2">
          <legend className="mb-1 font-mono text-[11px] uppercase tracking-wider text-[#4FD1C5]">Inference</legend>
          <Checkbox
            id={id("enabled")}
            checked={form.enabled}
            onChange={(enabled) => set({ enabled })}
            label="Enable local inference"
            hint="Allow this provider to answer from the local runtime below."
          />
          <Checkbox
            id={id("offlineMode")}
            checked={form.offlineMode}
            onChange={(offlineMode) => set({ offlineMode })}
            label="Offline mode"
            hint="A hard constraint: never call a hosted API for this provider. Implies local inference."
          />
        </fieldset>

        <fieldset className="space-y-3">
          <legend className="mb-1 font-mono text-[11px] uppercase tracking-wider text-[#4FD1C5]">Runtime</legend>
          <Field label="Runtime" htmlFor={id("runtime")}>
            <select id={id("runtime")} value={form.runtime} onChange={(e) => set({ runtime: e.target.value })} className={inputClass}>
              <option value="">— not chosen —</option>
              {runtimes.map((r) => (
                <option key={r.id} value={r.id} disabled={!r.selectable}>
                  {r.displayName}
                  {r.selectable ? "" : " — reference only"}
                </option>
              ))}
              {form.runtime && !selected && <option value={form.runtime}>{form.runtime} (unrecognised)</option>}
            </select>
          </Field>
          {selected && <RuntimeDetails runtime={selected} />}
          {catalog && (
            <p className="text-[11px] text-[#5B6470]">
              Recommended:{" "}
              {Object.entries(catalog.recommended)
                .map(([scenario, runtimeId]) => {
                  const r = runtimes.find((x) => x.id === runtimeId);
                  return `${RECOMMENDED_LABELS[scenario] ?? scenario}: ${r?.displayName ?? runtimeId}`;
                })
                .join(" · ")}
            </p>
          )}
        </fieldset>

        <fieldset className="space-y-3">
          <legend className="mb-1 font-mono text-[11px] uppercase tracking-wider text-[#4FD1C5]">Endpoint</legend>
          <div className="grid gap-3 sm:grid-cols-[2fr_1fr]">
            <Field label="Host" htmlFor={id("host")} hint="A bare hostname or IP address — the port has its own field.">
              <input id={id("host")} value={form.host} onChange={(e) => set({ host: e.target.value })} placeholder="localhost" spellCheck={false} className={inputClass} />
            </Field>
            <Field label="Port" htmlFor={id("port")}>
              <input
                id={id("port")}
                inputMode="numeric"
                value={form.port}
                onChange={(e) => set({ port: e.target.value })}
                placeholder={selected?.defaultPort ? String(selected.defaultPort) : ""}
                className={inputClass}
              />
            </Field>
          </div>
          <div className="grid gap-3 sm:grid-cols-[2fr_1fr] sm:items-end">
            <Field label="Base path" htmlFor={id("basePath")} hint="Leave empty for the default, /v1.">
              <input id={id("basePath")} value={form.basePath} onChange={(e) => set({ basePath: e.target.value })} spellCheck={false} className={inputClass} />
            </Field>
            <Checkbox id={id("useTls")} checked={form.useTls} onChange={(useTls) => set({ useTls })} label="Use TLS (https)" />
          </div>
        </fieldset>

        <fieldset className="space-y-3">
          <legend className="mb-1 font-mono text-[11px] uppercase tracking-wider text-[#4FD1C5]">Model</legend>
          <Field label="Model identifier" htmlFor={id("modelName")} hint="The name the runtime knows the model by, e.g. an Ollama tag.">
            <input id={id("modelName")} value={form.modelName} onChange={(e) => set({ modelName: e.target.value })} spellCheck={false} className={inputClass} />
          </Field>
          <Field label="Local model path" htmlFor={id("modelPath")} hint="Where the weights are on the runtime's machine (checked only if this API runs there).">
            <input id={id("modelPath")} value={form.modelPath} onChange={(e) => set({ modelPath: e.target.value })} spellCheck={false} className={inputClass} />
          </Field>
          <Field label="Fallback model" htmlFor={id("fallbackModelName")} hint="Used when the model above is not available on the runtime. Must differ from it.">
            <input id={id("fallbackModelName")} value={form.fallbackModelName} onChange={(e) => set({ fallbackModelName: e.target.value })} spellCheck={false} className={inputClass} />
          </Field>
        </fieldset>

        <fieldset className="space-y-3">
          <legend className="mb-1 font-mono text-[11px] uppercase tracking-wider text-[#4FD1C5]">Resources</legend>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Quantization" htmlFor={id("quantization")} hint="e.g. q4_k_m, q8_0, fp16">
              <input id={id("quantization")} value={form.quantization} onChange={(e) => set({ quantization: e.target.value })} spellCheck={false} className={inputClass} />
            </Field>
            <Field label="Compute mode" htmlFor={id("computeMode")} hint="GPU or CPU.">
              <select id={id("computeMode")} value={form.computeMode} onChange={(e) => set({ computeMode: e.target.value as ComputeMode })} className={inputClass}>
                {COMPUTE_MODES.map((m) => (
                  <option key={m} value={m}>
                    {m === "auto" ? "auto (runtime decides)" : m.toUpperCase()}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="GPU layers" htmlFor={id("gpuLayers")} hint="Layers offloaded to the GPU (llama.cpp-style runtimes).">
              <input id={id("gpuLayers")} inputMode="numeric" value={form.gpuLayers} onChange={(e) => set({ gpuLayers: e.target.value })} className={inputClass} />
            </Field>
            <Field label="Context length" htmlFor={id("contextLength")} hint="Tokens; 256 – 2,097,152.">
              <input id={id("contextLength")} inputMode="numeric" value={form.contextLength} onChange={(e) => set({ contextLength: e.target.value })} className={inputClass} />
            </Field>
            <Field label="Parameters (billions)" htmlFor={id("parametersB")} hint="Only for the memory estimate; guessed from the model name when empty.">
              <input id={id("parametersB")} inputMode="decimal" value={form.parametersB} onChange={(e) => set({ parametersB: e.target.value })} className={inputClass} />
            </Field>
          </div>
        </fieldset>

        <ErrorList errors={errors} title="Fix these before saving:" />
        {serverError && <Notice tone="error">{serverError}</Notice>}
        {message && <Notice tone="ok">{message}</Notice>}

        <div className="flex flex-wrap items-center gap-2">
          <Button type="submit" variant="primary" busy={busy === "save"} disabled={busy !== null}>
            {busy === "save" ? "Saving…" : "Save configuration"}
          </Button>
          <Button
            onClick={() => {
              setForm(runtimeFormFromConfig(live.config));
              setErrors([]);
              setServerError(null);
              setMessage(null);
            }}
            disabled={busy !== null}
          >
            Revert
          </Button>
          {confirmReset ? (
            <span className="ml-auto flex items-center gap-2 text-xs text-[#F87171]">
              Reset everything to defaults?
              <Button variant="danger" onClick={() => void reset()} busy={busy === "reset"}>
                Yes, reset
              </Button>
              <Button onClick={() => setConfirmReset(false)}>Cancel</Button>
            </span>
          ) : (
            <Button variant="danger" className="ml-auto" onClick={() => setConfirmReset(true)} disabled={busy !== null}>
              Reset to defaults
            </Button>
          )}
        </div>
      </form>

      <aside className="space-y-4" aria-label="Runtime status">
        <div className="space-y-3 rounded-lg border border-[#232830] bg-[#12151B] p-4">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-sm font-semibold text-[#E8EAED]">Status</h3>
            <Button onClick={() => void reprobe()} busy={busy === "probe"} disabled={busy !== null}>
              {busy === "probe" ? "Probing…" : "Re-probe"}
            </Button>
          </div>
          <p className="text-[11px] text-[#5B6470]">Reflects the saved configuration, not unsaved edits.</p>

          <section aria-label="Health check" className="space-y-1.5">
            <h4 className="font-mono text-[11px] uppercase tracking-wider text-[#7C8591]">Health check</h4>
            {live.probe ? (
              <div className="space-y-1 text-xs">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge tone={live.probe.status === "reachable" ? "ok" : "error"}>{live.probe.status}</Badge>
                  <span className="font-mono text-[#7C8591]">
                    {formatLatency(live.probe.latencyMs)}
                    {live.probe.httpStatus ? ` · HTTP ${live.probe.httpStatus}` : ""}
                  </span>
                  {live.probe.authRequired && <Badge tone="warn">auth required</Badge>}
                </div>
                <p className="text-[#C7CCD3]">{live.probe.detail}</p>
                {live.probe.modelsListed && live.probe.modelsListed.length > 0 && (
                  <p className="font-mono text-[11px] text-[#7C8591]">
                    Models listed: {live.probe.modelsListed.slice(0, 12).join(", ")}
                    {live.probe.modelsListed.length > 12 ? ` … +${live.probe.modelsListed.length - 12} more` : ""}
                  </p>
                )}
              </div>
            ) : (
              <p className="text-xs text-[#7C8591]">Not probed — nothing is configured to probe yet.</p>
            )}
          </section>

          <section aria-label="Model availability" className="space-y-1.5">
            <h4 className="font-mono text-[11px] uppercase tracking-wider text-[#7C8591]">Model availability</h4>
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <Badge tone={availability.tone}>{availability.label}</Badge>
              {live.availability.modelPathExists !== null && (
                <Badge tone={live.availability.modelPathExists ? "ok" : "warn"}>
                  model path {live.availability.modelPathExists ? "exists" : "not found here"}
                </Badge>
              )}
            </div>
            <p className="text-xs text-[#C7CCD3]">{live.availability.detail}</p>
          </section>

          <section aria-label="Effective configuration" className="space-y-1.5">
            <h4 className="font-mono text-[11px] uppercase tracking-wider text-[#7C8591]">In effect</h4>
            <Facts
              rows={[
                ["Transport", `${live.effective.transport} (${describeSource(live.effective.transportSource)})`],
                ["Base URL", `${live.effective.baseUrl} (${describeSource(live.effective.baseUrlSource)})`],
                ["Model", live.effective.modelName || "—"],
                ["Local inference", live.effective.localInferenceEnabled ? "enabled" : "disabled"],
                ["Offline mode", live.effective.offlineMode ? "on" : "off"],
                ["Hosted calls", live.effective.hostedCallsPermitted ? "permitted" : "not permitted"],
                ["Fallback model", live.effective.fallbackModelName ?? "none"],
              ]}
            />
          </section>
        </div>

        <div className="space-y-2 rounded-lg border border-[#232830] bg-[#12151B] p-4" aria-label="Resource requirements">
          <h3 className="text-sm font-semibold text-[#E8EAED]">Resource requirement</h3>
          <Facts
            rows={[
              [
                "Parameters",
                live.resources.parametersB === null
                  ? "unknown — set “Parameters (billions)”"
                  : `${live.resources.parametersB} B (${describeSource(live.resources.parametersSource)})`,
              ],
              ["Bits per weight", live.resources.bitsPerWeight === null ? "—" : String(live.resources.bitsPerWeight)],
              ["Weights", formatGb(live.resources.weightsGb)],
              [
                "Recommended memory",
                live.resources.recommendedMemoryGb === null
                  ? "—"
                  : `${formatGb(live.resources.recommendedMemoryGb)}${live.resources.memoryKind ? ` of ${live.resources.memoryKind}` : ""}`,
              ],
            ]}
          />
          {live.resources.notes.map((n) => (
            <p key={n} className="text-[11px] text-[#7C8591]">
              {n}
            </p>
          ))}
        </div>

        {(live.warnings.length > 0 || live.errors.length > 0 || live.notes.length > 0) && (
          <div className="space-y-2">
            <ErrorList errors={live.errors} title="Configuration problems" />
            {live.warnings.length > 0 && (
              <Notice tone="warn">
                <ul className="list-disc space-y-0.5 pl-4">
                  {live.warnings.map((w) => (
                    <li key={w}>{w}</li>
                  ))}
                </ul>
              </Notice>
            )}
            {live.notes.map((n) => (
              <p key={n} className="text-[11px] text-[#7C8591]">
                {n}
              </p>
            ))}
          </div>
        )}

        {live.launchHint && (
          <div className="space-y-1.5 rounded-lg border border-[#232830] bg-[#12151B] p-4" aria-label="Launch hint">
            <h3 className="text-sm font-semibold text-[#E8EAED]">Launch hint</h3>
            <pre className="overflow-x-auto whitespace-pre-wrap break-all rounded bg-[#0A0C10] p-2 font-mono text-[11px] text-[#C7CCD3]">
              {live.launchHint}
            </pre>
            <p className="text-[11px] text-[#5B6470]">
              A starting point for launching this runtime yourself. Oxygen AI never starts processes.
            </p>
          </div>
        )}
      </aside>
    </div>
  );
}

function RuntimeDetails({ runtime }: { runtime: RuntimeDescriptor }) {
  return (
    <div className="space-y-1 rounded-md border border-[#232830] bg-[#0A0C10] p-3 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <Badge tone={runtime.tier === "recommended" ? "ok" : "neutral"}>{runtime.tier}</Badge>
        <span className="text-[#C7CCD3]">{runtime.classification}</span>
        {runtime.platforms.length > 0 && <Badge tone="warn">{runtime.platforms.join(", ").replace(/_/g, " ")} only</Badge>}
        {runtime.maxModelParametersB !== null && <Badge tone="warn">up to {runtime.maxModelParametersB} B parameters</Badge>}
      </div>
      <p className="text-[#7C8591]">
        {runtime.modelFormat} · {runtime.recommendedFor}
      </p>
      {runtime.notes && <p className="text-[#7C8591]">{runtime.notes}</p>}
    </div>
  );
}
