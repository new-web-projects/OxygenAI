"use client";

import { useEffect, useState } from "react";
import { adminApi } from "@/lib/admin";
import { buildSettingsPatch, describeSource, formatDateTime, hasChanges, settingsFormFromView, type SettingsForm } from "@/lib/admin-forms";
import type { ProviderSettingsView } from "@/lib/admin-types";
import { useAction, useLoader } from "./session";
import { Button, ErrorList, Field, Checkbox, LoadingLine, Notice, inputClass } from "./ui";

/**
 * Provider settings: API key (write-only), base URL, timeout, retries, region.
 *
 * Nothing secret ever reaches this component: the API reports only whether a key is stored and
 * where the key in use comes from. The key field is therefore never pre-filled; typing a value
 * replaces the stored key, and "Clear stored key" removes it. Only fields that actually changed are
 * sent (an unchanged form sends nothing), and a blanked-out override is sent as `null` so the
 * environment/default value applies again.
 */
export default function ProviderSettingsForm({ providerId, onSaved }: { providerId: string; onSaved?: () => void }) {
  const loaded = useLoader(() => adminApi.getProviderSettings(providerId), [providerId]);
  const act = useAction();

  const [current, setCurrent] = useState<ProviderSettingsView | null>(null);
  const [form, setForm] = useState<SettingsForm | null>(null);
  const [errors, setErrors] = useState<string[]>([]);
  const [serverError, setServerError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (loaded.data) {
      setCurrent(loaded.data);
      setForm(settingsFormFromView(loaded.data));
    }
  }, [loaded.data]);

  if (!current || !form) {
    if (loaded.error)
      return (
        <div className="space-y-2">
          <Notice tone="error">{loaded.error}</Notice>
          <Button onClick={loaded.reload}>Retry</Button>
        </div>
      );
    return <LoadingLine label="Loading settings…" />;
  }

  const id = (name: string) => `settings-${providerId}-${name}`;
  const set = (change: Partial<SettingsForm>) => {
    setForm({ ...form, ...change });
    setMessage(null);
  };

  async function save() {
    if (!current || !form || busy) return;
    const built = buildSettingsPatch(form, current);
    setServerError(null);
    setMessage(null);
    setErrors(built.errors);
    if (built.errors.length > 0) return;
    if (!hasChanges(built)) {
      setMessage("Nothing to save — no field has changed.");
      return;
    }
    setBusy(true);
    const result = await act(() => adminApi.patchProviderSettings(providerId, built.patch));
    setBusy(false);
    if (result.ok) {
      setCurrent(result.value);
      setForm(settingsFormFromView(result.value));
      setMessage("Settings saved.");
      onSaved?.();
    } else {
      setServerError(result.message);
    }
  }

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
      className="space-y-3"
      aria-label={`${providerId} settings`}
    >
      {!current.secretStoreConfigured && (
        <Notice tone="warn">
          <code>SETTINGS_ENCRYPTION_KEY</code> is not set on the API, so an API key cannot be stored here (saving one is
          refused). Every other setting still works. Generate a key with{" "}
          <code>python -m app.cli generate-settings-key</code>.
        </Notice>
      )}
      {current.apiKey.error && (
        <Notice tone="warn">
          The stored API key could not be decrypted ({current.apiKey.error}); the provider is using its environment key
          instead. Save a new key to replace it.
        </Notice>
      )}

      <Field
        label="API key"
        htmlFor={id("apiKey")}
        hint={
          <>
            Write-only — the key is never shown again. In use: <strong>{describeSource(current.apiKey.source)}</strong>
            {current.apiKey.stored ? " (a key is stored here)" : ""}.
          </>
        }
      >
        <input
          id={id("apiKey")}
          type="password"
          autoComplete="new-password"
          value={form.apiKey}
          onChange={(e) => set({ apiKey: e.target.value })}
          disabled={form.clearApiKey}
          placeholder={current.apiKey.stored ? "Type a new key to replace the stored one" : "Paste an API key to store it"}
          className={inputClass}
        />
      </Field>
      {current.apiKey.stored && (
        <Checkbox
          id={id("clearApiKey")}
          checked={form.clearApiKey}
          onChange={(clearApiKey) => set({ clearApiKey, apiKey: clearApiKey ? "" : form.apiKey })}
          label="Clear stored key"
          hint="The provider falls back to its environment variable, if one is set."
        />
      )}

      <Field
        label="Base URL"
        htmlFor={id("baseUrl")}
        hint={
          <>
            Effective: <code>{current.baseUrl.effective}</code> ({describeSource(current.baseUrl.source)}). Leave empty to
            use the default.
          </>
        }
      >
        <input
          id={id("baseUrl")}
          value={form.baseUrl}
          onChange={(e) => set({ baseUrl: e.target.value })}
          placeholder={current.baseUrl.effective}
          className={inputClass}
          spellCheck={false}
        />
      </Field>

      <div className="grid gap-3 sm:grid-cols-3">
        <Field
          label="Timeout (ms)"
          htmlFor={id("timeoutMs")}
          hint={`Effective: ${current.timeoutMs.effective}${current.timeoutMs.override === null ? " (default)" : ""}`}
        >
          <input
            id={id("timeoutMs")}
            inputMode="numeric"
            value={form.timeoutMs}
            onChange={(e) => set({ timeoutMs: e.target.value })}
            placeholder={String(current.timeoutMs.effective)}
            className={inputClass}
          />
        </Field>
        <Field
          label="Retries"
          htmlFor={id("retryCount")}
          hint={`Effective: ${current.retryCount.effective}${current.retryCount.override === null ? " (default)" : ""}`}
        >
          <input
            id={id("retryCount")}
            inputMode="numeric"
            value={form.retryCount}
            onChange={(e) => set({ retryCount: e.target.value })}
            placeholder={String(current.retryCount.effective)}
            className={inputClass}
          />
        </Field>
        <Field label="Region" htmlFor={id("region")} hint="Stored for later use; no provider reads it yet.">
          <input
            id={id("region")}
            value={form.region}
            onChange={(e) => set({ region: e.target.value })}
            className={inputClass}
          />
        </Field>
      </div>

      <ErrorList errors={errors} title="Fix these before saving:" />
      {serverError && <Notice tone="error">{serverError}</Notice>}
      {message && <Notice tone="ok">{message}</Notice>}

      <div className="flex flex-wrap items-center gap-3">
        <Button type="submit" variant="primary" busy={busy}>
          {busy ? "Saving…" : "Save settings"}
        </Button>
        <Button
          onClick={() => {
            setForm(settingsFormFromView(current));
            setErrors([]);
            setServerError(null);
            setMessage(null);
          }}
          disabled={busy}
        >
          Revert
        </Button>
        {current.updatedAt && (
          <span className="font-mono text-[11px] text-[#5B6470]">
            Last changed {formatDateTime(current.updatedAt)}
            {current.updatedBy ? ` by ${current.updatedBy}` : ""}
          </span>
        )}
      </div>
    </form>
  );
}
