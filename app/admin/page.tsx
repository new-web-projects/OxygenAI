"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import AuthPanel from "@/app/components/AuthPanel";
import { fetchHealth, fetchMe, logout } from "@/lib/api";
import { isAdmin } from "@/lib/admin-forms";
import type { ApiHealth, AuthUser } from "@/lib/types";
import LocalRuntimePanel from "./components/LocalRuntimePanel";
import ModelsPanel from "./components/ModelsPanel";
import ProvidersPanel from "./components/ProvidersPanel";
import { SessionProvider } from "./components/session";
import UsagePanel from "./components/UsagePanel";
import { Button } from "./components/ui";

/**
 * The Admin Panel shell (P5).
 *
 * Role gating is a usability layer, not the security boundary: every admin endpoint the panel calls
 * requires a valid token AND the admin role, and the API enforces that on every request — even with
 * AUTH_REQUIRED=false, which only relaxes the *analysis* endpoints. So the panel always asks for a
 * sign-in; a signed-in non-admin sees a clear "admin role required" screen and the panel's data
 * calls are never made. A session that expires mid-use (any panel's call coming back 401) returns
 * here, to the sign-in screen, with the reason.
 */

type Gate = "checking" | "login" | "forbidden" | "ready";
type TabId = "providers" | "models" | "runtime" | "usage";

const TABS: ReadonlyArray<{ id: TabId; label: string }> = [
  { id: "providers", label: "Providers" },
  { id: "models", label: "Models" },
  { id: "runtime", label: "Local runtimes" },
  { id: "usage", label: "Usage & health" },
];

export default function AdminPage() {
  const [gate, setGate] = useState<Gate>("checking");
  const [user, setUser] = useState<AuthUser | null>(null);
  const [health, setHealth] = useState<ApiHealth | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [tab, setTab] = useState<TabId>("providers");
  const [runtimeProvider, setRuntimeProvider] = useState("gemma");

  const route = useCallback((me: AuthUser | null) => {
    setUser(me);
    setGate(me === null ? "login" : isAdmin(me) ? "ready" : "forbidden");
  }, []);

  const expire = useCallback((message?: string) => {
    setUser(null);
    setNotice(message || "Your session has expired — please sign in again.");
    setGate("login");
  }, []);
  const session = useMemo(() => ({ expire }), [expire]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      let apiHealth: ApiHealth | null = null;
      try {
        apiHealth = await fetchHealth();
      } catch {
        // Unreachable API: the sign-in screen below says so when the attempt is made.
      }
      if (cancelled) return;
      setHealth(apiHealth);
      try {
        const me = await fetchMe();
        if (!cancelled) route(me);
      } catch (err) {
        if (cancelled) return;
        setNotice(err instanceof Error ? err.message : "Could not reach the API.");
        setGate("login");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [route]);

  async function signOut() {
    await logout();
    setNotice(null);
    setUser(null);
    setGate("login");
  }

  if (gate === "checking") {
    return (
      <main className="min-h-screen bg-[#0A0C10] px-4 py-10 text-[#E8EAED]">
        <p role="status" className="mx-auto max-w-xl font-mono text-xs text-[#7C8591]">
          Connecting to the API…
        </p>
      </main>
    );
  }

  if (gate === "login") {
    return (
      <main className="min-h-screen bg-[#0A0C10] px-4 py-10 text-[#E8EAED]">
        <div className="mx-auto max-w-xl space-y-4">
          <header>
            <p className="font-mono text-xs uppercase tracking-widest text-[#4FD1C5]">Oxygen AI · Admin</p>
            <h1 className="mt-1 text-2xl font-semibold">Admin Panel</h1>
            <p className="mt-2 text-sm text-[#7C8591]">Sign in with an administrator account to manage providers, models and local runtimes.</p>
          </header>
          <AuthPanel health={health} notice={notice} onAuthenticated={route} />
          <a href="/" className="inline-block text-xs text-[#7C8591] underline hover:text-[#E8EAED]">
            ← Back to the analysis page
          </a>
        </div>
      </main>
    );
  }

  if (gate === "forbidden") {
    return (
      <main className="min-h-screen bg-[#0A0C10] px-4 py-10 text-[#E8EAED]">
        <div className="mx-auto max-w-xl space-y-4">
          <header>
            <p className="font-mono text-xs uppercase tracking-widest text-[#F87171]">Oxygen AI · Admin</p>
            <h1 className="mt-1 text-2xl font-semibold">Admin role required</h1>
          </header>
          <div role="alert" className="space-y-2 rounded-lg border border-[#F87171]/40 bg-[#F87171]/10 p-4 text-sm text-[#C7CCD3]">
            <p>
              You are signed in as <strong className="text-[#E8EAED]">{user?.email}</strong> with the{" "}
              <strong className="text-[#E8EAED]">{user?.role}</strong> role, which cannot open the Admin Panel.
            </p>
            <p className="text-xs text-[#7C8591]">
              An administrator can grant the role from the server:{" "}
              <code className="rounded bg-[#0A0C10] px-1 py-0.5">python -m app.cli set-role --email &lt;your email&gt; --role admin</code>
            </p>
          </div>
          <div className="flex items-center gap-3">
            <a href="/" className="text-xs text-[#7C8591] underline hover:text-[#E8EAED]">
              ← Back to the analysis page
            </a>
            <Button onClick={() => void signOut()}>Sign out</Button>
          </div>
        </div>
      </main>
    );
  }

  return (
    <SessionProvider value={session}>
      <main className="min-h-screen bg-[#0A0C10] px-4 py-10 text-[#E8EAED]">
        <div className="mx-auto max-w-5xl space-y-6">
          <header className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <p className="font-mono text-xs uppercase tracking-widest text-[#4FD1C5]">Oxygen AI · Admin</p>
              <h1 className="mt-1 text-2xl font-semibold">Admin Panel</h1>
            </div>
            <div className="flex flex-wrap items-center gap-3 text-xs">
              <span className="font-mono text-[#7C8591]">
                {user?.email} · {user?.role}
              </span>
              <a href="/" className="text-[#7C8591] underline hover:text-[#E8EAED]">
                ← Analysis page
              </a>
              <Button onClick={() => void signOut()}>Sign out</Button>
            </div>
          </header>

          <nav role="tablist" aria-label="Admin sections" className="flex flex-wrap gap-2 border-b border-[#232830] pb-3">
            {TABS.map((t) => (
              <button
                key={t.id}
                type="button"
                role="tab"
                id={`admin-tab-${t.id}`}
                aria-selected={tab === t.id}
                aria-controls={`admin-panel-${t.id}`}
                onClick={() => setTab(t.id)}
                className={`rounded-md px-3 py-1.5 text-xs font-medium transition ${
                  tab === t.id ? "bg-[#4FD1C5] text-[#0A0C10]" : "border border-[#232830] text-[#7C8591] hover:text-[#E8EAED]"
                }`}
              >
                {t.label}
              </button>
            ))}
          </nav>

          <section role="tabpanel" id={`admin-panel-${tab}`} aria-labelledby={`admin-tab-${tab}`}>
            {tab === "providers" && (
              <ProvidersPanel
                onOpenRuntime={(providerId) => {
                  setRuntimeProvider(providerId);
                  setTab("runtime");
                }}
              />
            )}
            {tab === "models" && <ModelsPanel />}
            {tab === "runtime" && <LocalRuntimePanel providerId={runtimeProvider} onProviderChange={setRuntimeProvider} />}
            {tab === "usage" && <UsagePanel />}
          </section>
        </div>
      </main>
    </SessionProvider>
  );
}
