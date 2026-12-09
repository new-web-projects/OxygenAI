"use client";

import { adminApi } from "@/lib/admin";
import { providerOrder } from "@/lib/admin-forms";
import ProviderCard from "./ProviderCard";
import { useLoader } from "./session";
import { Button, LoadingLine, Notice } from "./ui";

/** Every provider the API knows (GET /api/ai/providers) with its live circuit-breaker state. */
export default function ProvidersPanel({ onOpenRuntime }: { onOpenRuntime: (providerId: string) => void }) {
  const providers = useLoader(() => adminApi.listProviders(), []);
  // The breaker state decorates each card; if it cannot be read the cards still work.
  const breakers = useLoader(() => adminApi.getBreaker(), []);

  const reload = () => {
    providers.reload();
    breakers.reload();
  };

  const byProvider = new Map((breakers.data?.breakers ?? []).map((b) => [b.providerId, b]));
  const list = [...(providers.data ?? [])].sort((a, b) => providerOrder(a.id) - providerOrder(b.id));

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-[#7C8591]">
          Providers are independent: one failing never affects another. Credentials are write-only and never shown.
        </p>
        <Button onClick={reload} busy={providers.loading || breakers.loading}>
          Refresh
        </Button>
      </div>

      {providers.error && (
        <Notice tone="error">
          Could not load providers: {providers.error}
        </Notice>
      )}
      {breakers.error && <Notice tone="warn">Circuit-breaker state is unavailable: {breakers.error}</Notice>}
      {providers.loading && list.length === 0 && <LoadingLine label="Loading providers…" />}

      <div className="space-y-4">
        {list.map((p) => (
          <ProviderCard
            key={p.id}
            provider={p}
            breaker={byProvider.get(p.id)}
            onChanged={reload}
            onOpenRuntime={onOpenRuntime}
          />
        ))}
      </div>
    </div>
  );
}
