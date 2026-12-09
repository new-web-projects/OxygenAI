"use client";

import { useState } from "react";
import { adminApi } from "@/lib/admin";
import {
  MODEL_STATUSES,
  PROVIDER_IDS,
  applyModelEdit,
  buildModelCreate,
  buildModelUpdate,
  hasChanges,
  type ModelForm as ModelFormState,
} from "@/lib/admin-forms";
import type { AdminModel, ModelStatus } from "@/lib/admin-types";
import { useAction } from "./session";
import { Button, Checkbox, ErrorList, Field, Notice, inputClass } from "./ui";

/**
 * Create or edit one model-registry entry (POST / PATCH /api/ai/models).
 *
 * Edit mode sends only the fields that changed. `providerId` and `modelId` are immutable (the API's
 * PATCH has no such field), `config` is MERGED into the stored object by the API — so keys can be
 * added or changed here but not removed — and making a model the default takes it out of the
 * fallback slot and demotes the previous default, exactly as the API does (applyModelEdit mirrors
 * the former, the database enforces the latter).
 */
export default function ModelForm({
  mode,
  initial,
  model,
  onSaved,
  onCancel,
}: {
  mode: "create" | "edit";
  initial: ModelFormState;
  model?: AdminModel; // required in edit mode: the diff is against it
  onSaved: (saved: AdminModel) => void;
  onCancel: () => void;
}) {
  const act = useAction();
  const [form, setForm] = useState<ModelFormState>(initial);
  const [errors, setErrors] = useState<string[]>([]);
  const [serverError, setServerError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const edit = (change: Partial<ModelFormState>) => {
    setForm((f) => applyModelEdit(f, change));
    setMessage(null);
  };
  const id = (name: string) => `model-${mode}-${name}`;

  async function submit() {
    if (busy) return;
    setServerError(null);
    setMessage(null);

    if (mode === "create") {
      const built = buildModelCreate(form);
      setErrors(built.errors);
      if (built.errors.length > 0) return;
      setBusy(true);
      const result = await act(() => adminApi.createModel(built.patch));
      setBusy(false);
      if (result.ok) onSaved(result.value);
      else setServerError(result.message);
      return;
    }

    if (!model) return;
    const built = buildModelUpdate(form, model);
    setErrors(built.errors);
    if (built.errors.length > 0) return;
    if (!hasChanges(built)) {
      setMessage("Nothing to save — no field has changed.");
      return;
    }
    setBusy(true);
    const result = await act(() => adminApi.updateModel(model.id, built.patch));
    setBusy(false);
    if (result.ok) onSaved(result.value);
    else setServerError(result.message);
  }

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
      className="space-y-3 rounded-lg border border-[#4FD1C5]/30 bg-[#12151B] p-4"
      aria-label={mode === "create" ? "Add model" : `Edit model ${form.modelId}`}
    >
      <h3 className="text-sm font-semibold text-[#E8EAED]">
        {mode === "create" ? "Add a model" : `Edit ${form.modelId}`}
      </h3>

      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Provider" htmlFor={id("providerId")}>
          <select
            id={id("providerId")}
            value={form.providerId}
            onChange={(e) => edit({ providerId: e.target.value })}
            disabled={mode === "edit"}
            className={inputClass}
          >
            {PROVIDER_IDS.map((p) => (
              <option key={p} value={p}>
                {p}
              </option>
            ))}
          </select>
        </Field>
        <Field
          label="Model id"
          htmlFor={id("modelId")}
          hint={mode === "edit" ? "Fixed once created." : "Exactly the string the provider's API expects."}
        >
          <input
            id={id("modelId")}
            value={form.modelId}
            onChange={(e) => edit({ modelId: e.target.value })}
            disabled={mode === "edit"}
            spellCheck={false}
            className={inputClass}
          />
        </Field>
        <Field label="Display name" htmlFor={id("displayName")} hint="Shown on the model badge next to every answer.">
          <input
            id={id("displayName")}
            value={form.displayName}
            onChange={(e) => edit({ displayName: e.target.value })}
            className={inputClass}
          />
        </Field>
        <Field label="Status" htmlFor={id("status")}>
          <select
            id={id("status")}
            value={form.status}
            onChange={(e) => edit({ status: e.target.value as ModelStatus })}
            className={inputClass}
          >
            {MODEL_STATUSES.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Context window (tokens)" htmlFor={id("contextWindow")} hint="Leave empty if unknown.">
          <input
            id={id("contextWindow")}
            inputMode="numeric"
            value={form.contextWindow}
            onChange={(e) => edit({ contextWindow: e.target.value })}
            className={inputClass}
          />
        </Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Input modalities" htmlFor={id("inputModalities")} hint="e.g. text, image">
            <input
              id={id("inputModalities")}
              value={form.inputModalities}
              onChange={(e) => edit({ inputModalities: e.target.value })}
              className={inputClass}
            />
          </Field>
          <Field label="Output modalities" htmlFor={id("outputModalities")}>
            <input
              id={id("outputModalities")}
              value={form.outputModalities}
              onChange={(e) => edit({ outputModalities: e.target.value })}
              className={inputClass}
            />
          </Field>
        </div>
      </div>

      <div className="grid gap-2 sm:grid-cols-2">
        <Checkbox
          id={id("isDefault")}
          checked={form.isDefault}
          onChange={(isDefault) => edit({ isDefault })}
          label="Default model for its provider"
          hint="The previous default is demoted automatically."
        />
        <Checkbox
          id={id("isFallback")}
          checked={form.isFallback}
          onChange={(isFallback) => edit({ isFallback })}
          label="Fallback model for its provider"
          hint="Used when the default is unavailable."
        />
        <Checkbox id={id("onlineCapable")} checked={form.onlineCapable} onChange={(onlineCapable) => edit({ onlineCapable })} label="Online capable" />
        <Checkbox id={id("offlineCapable")} checked={form.offlineCapable} onChange={(offlineCapable) => edit({ offlineCapable })} label="Offline capable" />
      </div>

      <Field
        label="Config (JSON object)"
        htmlFor={id("config")}
        hint={mode === "edit" ? "Merged into the stored config: keys can be added or changed here, not removed." : undefined}
      >
        <textarea
          id={id("config")}
          rows={4}
          value={form.config}
          onChange={(e) => edit({ config: e.target.value })}
          spellCheck={false}
          className={inputClass}
        />
      </Field>

      <ErrorList errors={errors} title="Fix these before saving:" />
      {serverError && <Notice tone="error">{serverError}</Notice>}
      {message && <Notice tone="ok">{message}</Notice>}

      <div className="flex gap-2">
        <Button type="submit" variant="primary" busy={busy}>
          {busy ? "Saving…" : mode === "create" ? "Add model" : "Save changes"}
        </Button>
        <Button onClick={onCancel} disabled={busy}>
          Cancel
        </Button>
      </div>
    </form>
  );
}
