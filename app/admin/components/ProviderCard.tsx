"use client";

import { useEffect, useState } from "react";
import { adminApi } from "@/lib/admin";
import { LOCAL_CAPABLE_PROVIDERS, buildProviderPatch, describeSource, hasChanges } from "@/lib/admin-forms";
import type { BreakerSnapshot, ProviderSummary } from "@/lib/admin-types";
import { buildModelDisplayNames, modelBadgeLabel } from "@/lib/analysis-view";
import HealthControls from "./HealthControls";
import ProviderSettingsForm from "./ProviderSettingsForm";
import { useAction } from "./session";
import { Badge, Button, Checkbox, ErrorList, Notice, inputClass } from "./ui";

/**
 * One provider: whether it is configured, which model is ACTIVE (the source of the comparison UI's
 * model badge — Passage 4 §3.6 / G09), how it behaves offline, and every control an admin has over
 * it. The offline row for Grok is the API's own sentence — "Unavailable — hosted API only" — never
 * a toggle (Passage 1 §4.4).
 */
export default function ProviderCard({
  provider,
  breaker,
  onChanged,
  onOpenRuntime,
}: {
  provider: ProviderSummary;
  breaker?: BreakerSnapshot;
  onChanged: () => void;
  onOpenRuntime: (providerId: string) => void;
}) {
  const act = useAction();
  const administrable = provider.id !== "mock"; // the offline mock has no settings to administer
  const localCapable = (LOCAL_CAPABLE_PROVIDERS as readonly string[]).includes(provider.id);

  const [enabled, setEnabled] = useState(provider.enabled);
  const [priority, setPriority] = useState(String(provider.priority));
  const [errors, setErrors] = useState<string[]>([]);
  const [serverError, setServerError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [showSettings, setShowSettings] = useState(false);

  // A reload (after any save, here or in the settings form) brings new server values in.
  useEffect(() => {
    setEnabled(provider.enabled);
    setPriority(String(provider.priority));
  }, [provider.enabled, provider.priority]);

  // The API reports a provider with no configured model (Custom AI before CUSTOM_AI_MODEL_ID is set)
  // with the sentinel id "unset"; showing that as if it were a model name would mislead.
  const noActiveModel = provider.defaultModelId === "unset" || !provider.defaultModelId;
  const displayNames = buildModelDisplayNames([provider]);
  const activeBadge = modelBadgeLabel(
    { providerId: provider.id, model: provider.defaultModelId, transport: provider.sourceTag },
    displayNames
  );

  async function saveFlags() {
    if (busy) return;
    const built = buildProviderPatch(enabled, priority, provider);
    setServerError(null);
    setSaved(null);
    setErrors(built.errors);
    if (built.errors.length > 0) return;
    if (!hasChanges(built)) {
      setSaved("Nothing to save — no field has changed.");
      return;
    }
    setBusy(true);
    const result = await act(() => adminApi.patchProvider(provider.id, built.patch));
    setBusy(false);
    if (result.ok) {
      setSaved("Saved.");
      onChanged();
    } else setServerError(result.message);
  }

  const key = (name: string) => `provider-${provider.id}-${name}`;

  return (
    <article
      className="space-y-4 rounded-lg border border-[#232830] bg-[#12151B] p-4"
      aria-label={`${provider.displayName} provider`}
    >
      <header className="flex flex-wrap items-center gap-2">
        <h3 className="text-sm font-semibold text-[#E8EAED]">{provider.displayName}</h3>
        <Badge title="Provider id">{provider.id}</Badge>
        <Badge tone={provider.configured ? "ok" : "warn"}>{provider.configured ? "configured" : "not configured"}</Badge>
        <Badge tone={provider.enabled ? "neutral" : "error"}>{provider.enabled ? "enabled" : "disabled"}</Badge>
        <Badge title="How this provider's answers are tagged">{provider.sourceTag}</Badge>
        {breaker && <Badge tone={breaker.state === "closed" ? "ok" : "warn"}>circuit {breaker.state.replace("_", "-")}</Badge>}
      </header>

      {provider.missingConfiguration.length > 0 && (
        <Notice tone="warn">Missing configuration: {provider.missingConfiguration.join(", ")}</Notice>
      )}

      <div className="space-y-1.5 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-mono text-[#7C8591]">Active model</span>
          {noActiveModel ? (
            <span className="text-[#E8C26A]">not set — no model is configured for this provider yet</span>
          ) : (
            <>
              <Badge tone="info">{activeBadge}</Badge>
              <span className="font-mono text-[11px] text-[#5B6470]">{provider.defaultModelId}</span>
              <span className="text-[#7C8591]">· chosen by {describeSource(provider.modelSelectionSource)}</span>
            </>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-mono text-[#7C8591]">Fallback model</span>
          <span className="font-mono text-[#C7CCD3]">{provider.fallbackModelId ?? "none configured"}</span>
        </div>
        {provider.modelSelectionSource === "environment" && (
          <p className="text-[11px] text-[#E8C26A]">
            An environment variable names the model, so changing the default in the Models tab has no effect until that
            variable is unset.
          </p>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-mono text-[#7C8591]">Offline</span>
          {provider.offline.available ? (
            <>
              <Badge tone={provider.offline.enabled ? "info" : "neutral"}>
                local inference {provider.offline.enabled ? "on" : "off"}
              </Badge>
              <Badge tone={provider.offline.offlineMode ? "info" : "neutral"}>
                offline mode {provider.offline.offlineMode ? "on" : "off"}
              </Badge>
              <Badge>{provider.offline.transport}</Badge>
            </>
          ) : (
            <span className="text-[#C7CCD3]">{provider.offline.reason ?? "Unavailable"}</span>
          )}
          {localCapable && (
            <Button onClick={() => onOpenRuntime(provider.id)} className="ml-auto">
              Local runtime →
            </Button>
          )}
        </div>
      </div>

      {administrable ? (
        <div className="space-y-2 border-t border-[#232830] pt-3">
          <div className="flex flex-wrap items-end gap-4">
            <Checkbox
              id={key("enabled")}
              checked={enabled}
              onChange={(v) => {
                setEnabled(v);
                setSaved(null);
              }}
              label="Enabled"
              hint="A disabled provider is skipped by the router."
            />
            <div className="w-28">
              <label htmlFor={key("priority")} className="mb-1 block font-mono text-[11px] uppercase tracking-wider text-[#7C8591]">
                Priority
              </label>
              <input
                id={key("priority")}
                inputMode="numeric"
                value={priority}
                onChange={(e) => {
                  setPriority(e.target.value);
                  setSaved(null);
                }}
                className={inputClass}
              />
            </div>
            <Button variant="primary" onClick={() => void saveFlags()} busy={busy}>
              {busy ? "Saving…" : "Save"}
            </Button>
          </div>
          <ErrorList errors={errors} />
          {serverError && <Notice tone="error">{serverError}</Notice>}
          {saved && <Notice tone="ok">{saved}</Notice>}
        </div>
      ) : (
        <Notice tone="neutral">The offline mock is always available and has nothing to configure.</Notice>
      )}

      <div className="border-t border-[#232830] pt-3">
        <HealthControls
          providerId={provider.id}
          hasTwoTransports={provider.id === "gemma"}
          breaker={breaker}
          onBreakerChanged={onChanged}
        />
      </div>

      {administrable && (
        <div className="border-t border-[#232830] pt-3">
          <Button onClick={() => setShowSettings((s) => !s)} aria-expanded={showSettings}>
            {showSettings ? "Hide settings" : "Settings…"}
          </Button>
          {showSettings && (
            <div className="mt-3">
              <ProviderSettingsForm providerId={provider.id} onSaved={onChanged} />
            </div>
          )}
        </div>
      )}
    </article>
  );
}
