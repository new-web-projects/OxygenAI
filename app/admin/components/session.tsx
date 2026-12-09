"use client";

// The Admin Panel's session plumbing: one context that lets any panel end the session, and two
// hooks that wrap every API call so none of them has to remember to handle an expired session.
//
// `SessionExpiredError` (lib/api.ts) means a request that carried a token came back 401: the token
// expired, was revoked, or the account was disabled — and the stored token is already cleared.
// Every call made through these hooks turns that into `expire()`, which sends the user back to the
// sign-in screen with the message, instead of leaving a half-dead panel on screen.

import { createContext, useCallback, useContext, useEffect, useState, type DependencyList } from "react";
import { describeApiError, isSessionExpired } from "@/lib/admin-api";

export interface AdminSession {
  expire: (message?: string) => void;
}

const SessionContext = createContext<AdminSession>({ expire: () => {} });

export const SessionProvider = SessionContext.Provider;

export function useAdminSession(): AdminSession {
  return useContext(SessionContext);
}

export interface LoadState<T> {
  data: T | null;
  error: string | null;
  loading: boolean;
  reload: () => void;
}

/**
 * Run `load` on mount and whenever `deps` change (or `reload()` is called). Keeps the previous data
 * on screen while reloading or after a failed reload, so a transient error never blanks a form.
 */
export function useLoader<T>(load: () => Promise<T>, deps: DependencyList): LoadState<T> {
  const { expire } = useAdminSession();
  const [state, setState] = useState<{ data: T | null; error: string | null; loading: boolean }>({
    data: null,
    error: null,
    loading: true,
  });
  const [tick, setTick] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setState((s) => ({ ...s, loading: true, error: null }));
    load().then(
      (data) => {
        if (!cancelled) setState({ data, error: null, loading: false });
      },
      (err: unknown) => {
        if (cancelled) return;
        if (isSessionExpired(err)) {
          expire(err.message);
          return;
        }
        setState((s) => ({ data: s.data, error: describeApiError(err), loading: false }));
      }
    );
    return () => {
      cancelled = true;
    };
    // `load` is a fresh closure every render; `deps` (+ tick) decide when it actually re-runs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, tick]);

  const reload = useCallback(() => setTick((t) => t + 1), []);
  return { ...state, reload };
}

export type ActionResult<T> = { ok: true; value: T } | { ok: false; message: string; error: unknown };

/** Wrap a one-shot API call (a button press): never throws, ends the session when it has expired. */
export function useAction(): <T>(fn: () => Promise<T>) => Promise<ActionResult<T>> {
  const { expire } = useAdminSession();
  return useCallback(
    async <T,>(fn: () => Promise<T>): Promise<ActionResult<T>> => {
      try {
        return { ok: true, value: await fn() };
      } catch (err) {
        if (isSessionExpired(err)) expire(err.message);
        return { ok: false, message: describeApiError(err), error: err };
      }
    },
    [expire]
  );
}
