// Shared by the UI test files: recorded-from-the-real-API fixtures, a realistic route table, and the
// "mount the admin page, signed in as an admin" step.

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { bundle, installApi, mount, settle, signInAs, waitFor, has, text } from "./harness.mjs";

const here = dirname(fileURLToPath(import.meta.url));

// One file of responses recorded from the real API (re-record with tests/ui/record_fixtures.py).
const RECORDED = JSON.parse(readFileSync(resolve(here, "fixtures.json"), "utf8"));

/** A fresh deep copy of a response recorded from the live API (tests may freely mutate it). */
export const fx = (name) => {
  if (!(name in RECORDED)) throw new Error(`No recorded fixture "${name}". Have: ${Object.keys(RECORDED).join(", ")}`);
  return JSON.parse(JSON.stringify(RECORDED[name]));
};

export const ADMIN = { ...fx("auth-me"), role: "admin" };
export const PLAIN_USER = { ...ADMIN, id: "u-2", email: "user@example.com", role: "user" };

const ok = (name) => () => ({ body: fx(name) });

/** The routes an admin session touches, answering with the recorded real responses. */
export function adminRoutes(over = {}) {
  return {
    "GET /health": ok("health"),
    "GET /api/auth/me": () => ({ body: ADMIN }),
    "POST /api/auth/logout": () => ({ status: 204 }),
    "GET /api/ai/providers": ok("providers"),
    "GET /api/ai/circuit-breaker": ok("breaker"),
    "GET /api/ai/models": ok("models"),
    "GET /api/ai/local-runtimes": ok("local-runtimes"),
    "GET /api/ai/providers/gemma/local-runtime": ok("runtime-gemma-empty"),
    "GET /api/ai/providers/custom/local-runtime": () => ({ body: { ...fx("runtime-gemma-empty"), providerId: "custom" } }),
    "GET /api/ai/providers/grok/local-runtime": ok("runtime-grok"),
    "GET /api/ai/providers/grok/settings": ok("settings-grok"),
    ...over,
  };
}

let adminPage = null;

/** Bundle the admin page once per test file. */
export async function loadAdminPage() {
  adminPage ??= (await bundle("app/admin/page.tsx", "admin-page")).default;
  return adminPage;
}

/** Install the API, sign in with a token, mount the page and wait for it to leave the gate. */
export async function mountAdmin(routes = adminRoutes(), { signedIn = true, waitForText = "Admin Panel" } = {}) {
  const Page = await loadAdminPage();
  const api = installApi(routes);
  if (signedIn) await signInAs(ADMIN);
  const view = await mount(Page);
  await settle();
  await waitFor(() => has(view.container, waitForText), { label: `"${waitForText}"` });
  return { api, ...view };
}

export { has, text, waitFor, settle };
