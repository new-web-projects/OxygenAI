"use client";

import { useState } from "react";
import { adminApi } from "@/lib/admin";
import {
  PROVIDER_IDS,
  describeSource,
  emptyModelForm,
  formatDateTime,
  modelFormFromModel,
  modelStateProblem,
  sortModels,
} from "@/lib/admin-forms";
import { AdminApiError } from "@/lib/admin-api";
import type { AdminModel, AvailabilityCheckResult } from "@/lib/admin-types";
import ModelForm from "./ModelForm";
import { useAction, useLoader } from "./session";
import { Badge, Button, Checkbox, LoadingLine, Notice, inputClass, type Tone } from "./ui";

const STATUS_TONES: Record<string, Tone> = {
  active: "ok",
  hosted: "ok",
  local: "info",
  fallback: "info",
  disabled: "neutral",
  deprecated: "warn",
  retired: "error",
};

type Editing = { kind: "create" } | { kind: "edit"; model: AdminModel } | null;

/**
 * The model registry (GET/POST/PATCH/DELETE /api/ai/models): add, edit, retire and delete models, run
 * the catalogue sync and the vendor availability check. Deleting a model that has history is refused
 * by the API (it would strip attribution from the evaluation dataset); the row then offers
 * "Retire instead", which is what that refusal asks for.
 */
export default function ModelsPanel() {
  const act = useAction();
  const [provider, setProvider] = useState("");
  const models = useLoader(() => adminApi.listModels(provider || null), [provider]);
  const providers = useLoader(() => adminApi.listProviders(), []);

  const [editing, setEditing] = useState<Editing>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [rowError, setRowError] = useState<{ id: string; message: string; inUse: boolean } | null>(null);
  const [notice, setNotice] = useState<{ tone: Tone; text: string } | null>(null);
  const [force, setForce] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [availability, setAvailability] = useState<AvailabilityCheckResult | null>(null);

  const list = sortModels(models.data ?? []);
  const envPinned = (providers.data ?? []).filter((p) => p.modelSelectionSource === "environment");

  function afterWrite(text: string) {
    setEditing(null);
    setNotice({ tone: "ok", text });
    models.reload();
    providers.reload();
  }

  async function runDelete(model: AdminModel) {
    setBusy(`delete:${model.id}`);
    setRowError(null);
    const result = await act(() => adminApi.deleteModel(model.id));
    setBusy(null);
    setConfirmDelete(null);
    if (result.ok) afterWrite(`Deleted ${model.providerId}:${model.modelId}.`);
    else {
      const inUse = result.error instanceof AdminApiError && result.error.status === 409;
      setRowError({ id: model.id, message: result.message, inUse });
    }
  }

  async function retire(model: AdminModel) {
    // Mirror the API's rule first, so we never send a request we know will be refused.
    const problem = modelStateProblem("retired", model.isDefault, model.isFallback);
    if (problem) {
      setRowError({
        id: model.id,
        inUse: false,
        message: `${problem}. Make another model the ${model.isDefault ? "default" : "fallback"} first, then retire this one.`,
      });
      return;
    }
    setBusy(`retire:${model.id}`);
    setRowError(null);
    const result = await act(() => adminApi.updateModel(model.id, { status: "retired" }));
    setBusy(null);
    if (result.ok) afterWrite(`Retired ${model.providerId}:${model.modelId}.`);
    else setRowError({ id: model.id, message: result.message, inUse: false });
  }

  async function sync() {
    setBusy("sync");
    setNotice(null);
    const result = await act(() => adminApi.syncCatalogue(force));
    setBusy(null);
    if (!result.ok) {
      setNotice({ tone: "error", text: result.message });
      return;
    }
    const n = result.value.offered.length;
    setNotice({
      tone: "ok",
      text:
        n === 0
          ? "Nothing new to offer — every built-in catalogue entry is already in the registry (or was removed on purpose; tick “restore removed entries” to offer those again)."
          : `Offered ${n} model${n === 1 ? "" : "s"} from the built-in catalogue: ${result.value.offered.join(", ")}.`,
    });
    models.reload();
    providers.reload();
  }

  async function checkAvailability() {
    setBusy("availability");
    setNotice(null);
    setAvailability(null);
    const result = await act(() => adminApi.availabilityCheck());
    setBusy(null);
    if (!result.ok) {
      setNotice({ tone: "error", text: result.message });
      return;
    }
    setAvailability(result.value);
    if (result.value.results.some((r) => r.retired.length > 0)) {
      models.reload();
      providers.reload();
    }
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <select
          aria-label="Filter models by provider"
          value={provider}
          onChange={(e) => {
            setProvider(e.target.value);
            setConfirmDelete(null);
            setRowError(null);
          }}
          className={`${inputClass} w-auto`}
        >
          <option value="">All providers</option>
          {PROVIDER_IDS.map((p) => (
            <option key={p} value={p}>
              {p}
            </option>
          ))}
        </select>
        <Button variant="primary" onClick={() => setEditing({ kind: "create" })}>
          Add model
        </Button>
        <Button onClick={models.reload} busy={models.loading}>
          Refresh
        </Button>
        <span className="mx-1 h-5 w-px bg-[#232830]" />
        <Button onClick={() => void sync()} busy={busy === "sync"} disabled={busy !== null}>
          Sync catalogue
        </Button>
        <Checkbox id="models-force-sync" checked={force} onChange={setForce} label="restore removed entries" />
        <Button onClick={() => void checkAvailability()} busy={busy === "availability"} disabled={busy !== null}>
          Run availability check
        </Button>
      </div>

      {envPinned.length > 0 && (
        <Notice tone="warn">
          {envPinned.map((p) => p.displayName).join(", ")}: the model is pinned by an environment variable, so the
          registry default below has no effect until it is unset.
        </Notice>
      )}
      {notice && <Notice tone={notice.tone}>{notice.text}</Notice>}
      {availability && <AvailabilityResult result={availability} />}
      {models.error && <Notice tone="error">Could not load models: {models.error}</Notice>}

      {editing && (
        <ModelForm
          key={editing.kind === "edit" ? editing.model.id : "create"}
          mode={editing.kind}
          initial={editing.kind === "edit" ? modelFormFromModel(editing.model) : emptyModelForm(provider || "grok")}
          model={editing.kind === "edit" ? editing.model : undefined}
          onSaved={(saved) => afterWrite(`Saved ${saved.providerId}:${saved.modelId}.`)}
          onCancel={() => setEditing(null)}
        />
      )}

      {models.loading && list.length === 0 && <LoadingLine label="Loading models…" />}
      {!models.loading && !models.error && list.length === 0 && (
        <Notice tone="neutral">
          No models{provider ? ` for ${provider}` : ""} yet. Add one, or use “Sync catalogue” to offer the built-in set.
        </Notice>
      )}

      {list.length > 0 && (
        <div className="overflow-x-auto rounded-lg border border-[#232830]">
          <table className="w-full min-w-[720px] text-left text-xs">
            <thead className="bg-[#12151B] font-mono text-[11px] uppercase tracking-wider text-[#7C8591]">
              <tr>
                <th className="px-3 py-2">Provider</th>
                <th className="px-3 py-2">Model</th>
                <th className="px-3 py-2">Status</th>
                <th className="px-3 py-2">Role</th>
                <th className="px-3 py-2">Context</th>
                <th className="px-3 py-2">Runs</th>
                <th className="px-3 py-2">Updated</th>
                <th className="px-3 py-2" />
              </tr>
            </thead>
            <tbody>
              {list.map((m) => (
                <tr key={m.id} className="border-t border-[#232830] align-top">
                  <td className="px-3 py-2 font-mono text-[#C7CCD3]">{m.providerId}</td>
                  <td className="px-3 py-2">
                    <div className="text-[#E8EAED]">{m.displayName}</div>
                    <div className="font-mono text-[11px] text-[#5B6470]">{m.modelId}</div>
                  </td>
                  <td className="px-3 py-2">
                    <Badge tone={STATUS_TONES[m.status] ?? "neutral"}>{m.status}</Badge>
                  </td>
                  <td className="space-x-1 px-3 py-2">
                    {m.isDefault && <Badge tone="info">default</Badge>}
                    {m.isFallback && <Badge tone="warn">fallback</Badge>}
                    {!m.isDefault && !m.isFallback && <span className="text-[#5B6470]">—</span>}
                  </td>
                  <td className="px-3 py-2 font-mono text-[#C7CCD3]">{m.contextWindow ?? "—"}</td>
                  <td className="px-3 py-2 text-[#7C8591]">
                    {[m.onlineCapable && "online", m.offlineCapable && "offline"].filter(Boolean).join(" · ") || "—"}
                  </td>
                  <td className="px-3 py-2 font-mono text-[11px] text-[#5B6470]">{formatDateTime(m.updatedAt)}</td>
                  <td className="px-3 py-2">
                    {confirmDelete === m.id ? (
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-[#F87171]">Delete?</span>
                        <Button variant="danger" onClick={() => void runDelete(m)} busy={busy === `delete:${m.id}`}>
                          Delete
                        </Button>
                        <Button onClick={() => setConfirmDelete(null)}>Cancel</Button>
                      </div>
                    ) : (
                      <div className="flex flex-wrap gap-1.5">
                        <Button
                          onClick={() => {
                            setEditing({ kind: "edit", model: m });
                            setRowError(null);
                          }}
                          aria-label={`Edit ${m.modelId}`}
                        >
                          Edit
                        </Button>
                        <Button
                          variant="danger"
                          onClick={() => {
                            setConfirmDelete(m.id);
                            setRowError(null);
                          }}
                          aria-label={`Delete ${m.modelId}`}
                        >
                          Delete
                        </Button>
                      </div>
                    )}
                    {rowError?.id === m.id && (
                      <div className="mt-2 space-y-1.5">
                        <Notice tone="error">{rowError.message}</Notice>
                        {rowError.inUse && m.status !== "retired" && (
                          <Button onClick={() => void retire(m)} busy={busy === `retire:${m.id}`}>
                            Retire instead
                          </Button>
                        )}
                      </div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {(providers.data ?? []).length > 0 && (
        <p className="text-[11px] text-[#5B6470]">
          Active model per provider:{" "}
          {(providers.data ?? [])
            .map((p) => `${p.id} → ${p.defaultModelId} (${describeSource(p.modelSelectionSource)})`)
            .join(" · ")}
        </p>
      )}
    </div>
  );
}

function AvailabilityResult({ result }: { result: AvailabilityCheckResult }) {
  return (
    <div className="space-y-1.5 rounded-md border border-[#232830] bg-[#12151B] p-3 text-xs" aria-label="availability check result">
      <p className="font-mono text-[11px] uppercase tracking-wider text-[#7C8591]">Vendor availability check</p>
      {result.results.map((r) => (
        <div key={r.providerId} className="flex flex-wrap items-baseline gap-2">
          <Badge tone={r.checked ? "ok" : "neutral"}>{r.providerId}</Badge>
          {r.checked ? (
            <span className="text-[#C7CCD3]">
              {r.modelsOffered ?? "?"} models offered by the vendor
              {r.retired.length > 0 ? ` · retired: ${r.retired.join(", ")}` : " · nothing retired"}
            </span>
          ) : (
            <span className="text-[#7C8591]">skipped — {r.skippedReason ?? "no reason given"}</span>
          )}
        </div>
      ))}
      <p className="text-[11px] text-[#5B6470]">
        Conservative by design: an unreadable or empty vendor list changes nothing, and only models the router actually
        uses can be retired.
      </p>
    </div>
  );
}
