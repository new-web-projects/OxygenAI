// The Admin Panel shell: who gets in, what a session expiring does, sign-in and sign-out.
//   npm run test:ui

import { afterEach, before, describe, test } from "node:test";
import assert from "node:assert/strict";

import { button, cleanup, click, setupDom, submit, tokenStored, type } from "./harness.mjs";
import { ADMIN, PLAIN_USER, adminRoutes, fx, has, loadAdminPage, mountAdmin, text, waitFor } from "./_support.mjs";

before(async () => {
  await setupDom();
  await loadAdminPage();
});
afterEach(cleanup);

const adminCalls = (api) => api.calls.filter((c) => c.pathname.startsWith("/api/ai"));

describe("role gate", () => {
  test("no token: the sign-in screen is shown and NO admin endpoint is called", async () => {
    const { api, container } = await mountAdmin(adminRoutes(), { signedIn: false, waitForText: "Sign in with an administrator account" });
    assert.ok(has(container, "Admin Panel"));
    assert.ok(container.querySelector('input[placeholder="Email"]'), "the sign-in form is rendered");
    assert.deepEqual(adminCalls(api), [], "an unauthenticated visitor must trigger no admin request");
    assert.deepEqual(api.unhandled, []);
  });

  test("signed in as a plain user: 'Admin role required' — and still no admin endpoint is called", async () => {
    const { api, container } = await mountAdmin(adminRoutes({ "GET /api/auth/me": () => ({ body: PLAIN_USER }) }), {
      waitForText: "Admin role required",
    });
    const alert = container.querySelector('[role="alert"]');
    assert.match(alert.textContent, /user@example\.com/);
    assert.match(alert.textContent, /user role/);
    assert.match(text(container), /set-role --email/);
    assert.equal(has(container, "Providers"), false, "none of the panel is rendered for a non-admin");
    assert.deepEqual(adminCalls(api), [], "authorization: the data calls must not even be attempted");
  });

  test("a plain user can sign out from the forbidden screen", async () => {
    const { api, container } = await mountAdmin(adminRoutes({ "GET /api/auth/me": () => ({ body: PLAIN_USER }) }), {
      waitForText: "Admin role required",
    });
    await click(button(container, "Sign out"));
    await waitFor(() => has(container, "Sign in with an administrator account"));
    assert.equal(tokenStored(), null);
    assert.equal(api.where("POST /api/auth/logout").length, 1);
  });

  test("an admin gets the shell: four tabs, the user, and authenticated data calls", async () => {
    const { api, container } = await mountAdmin();
    await waitFor(() => has(container, "Grok"), { label: "provider cards" });
    for (const label of ["Providers", "Models", "Local runtimes", "Usage & health"]) {
      assert.ok(container.querySelector(`[role="tab"]`) && [...container.querySelectorAll('[role="tab"]')].some((t) => t.textContent === label), `tab ${label}`);
    }
    assert.match(text(container), new RegExp(`${ADMIN.email} · admin`));
    const breaker = api.where("GET /api/ai/circuit-breaker")[0];
    assert.equal(breaker.headers.authorization, "Bearer test-token", "admin calls carry the bearer token");
    assert.deepEqual(api.unhandled, []);
  });
});

describe("sign-in and sign-out", () => {
  test("signing in as an admin opens the panel and stores the token", async () => {
    const routes = adminRoutes({
      "GET /api/auth/me": () => ({ body: null, status: 401 }),
      "POST /api/auth/login": (call) => {
        assert.deepEqual(call.body, { email: "captureadmin@example.com", password: "correct-horse-battery" });
        return { body: { accessToken: "fresh-token", tokenType: "bearer", expiresIn: 3600, user: ADMIN } };
      },
    });
    const { container } = await mountAdmin(routes, { signedIn: false, waitForText: "Sign in with an administrator account" });
    await type(container.querySelector('input[placeholder="Email"]'), "captureadmin@example.com");
    await type(container.querySelector('input[placeholder="Password"]'), "correct-horse-battery");
    await submit(container.querySelector("form"));
    await waitFor(() => has(container, "Providers") && has(container, "Sign out"), { label: "the admin shell" });
    assert.equal(tokenStored(), "fresh-token");
  });

  test("signing in as a NON-admin lands on 'Admin role required', not on the panel", async () => {
    const routes = adminRoutes({
      "POST /api/auth/login": () => ({ body: { accessToken: "t", tokenType: "bearer", expiresIn: 3600, user: PLAIN_USER } }),
    });
    const { api, container } = await mountAdmin(routes, { signedIn: false, waitForText: "Sign in with an administrator account" });
    await type(container.querySelector('input[placeholder="Email"]'), "user@example.com");
    await type(container.querySelector('input[placeholder="Password"]'), "whatever-password");
    await submit(container.querySelector("form"));
    await waitFor(() => has(container, "Admin role required"));
    assert.deepEqual(adminCalls(api), []);
  });

  test("Sign out revokes the session, clears the token and returns to sign-in", async () => {
    const { api, container } = await mountAdmin();
    await waitFor(() => has(container, "Grok"));
    await click(button(container, "Sign out"));
    await waitFor(() => has(container, "Sign in with an administrator account"));
    assert.equal(tokenStored(), null);
    assert.equal(api.where("POST /api/auth/logout")[0].headers.authorization, "Bearer test-token");
  });
});

describe("session and role changes while the panel is open", () => {
  test("a token that expires mid-use returns to sign-in with the reason, and the token is gone", async () => {
    const { api, container } = await mountAdmin();
    await waitFor(() => has(container, "Grok"));
    api.on("GET /api/ai/circuit-breaker", () => ({ status: 401, body: { error: "Invalid or expired token", code: "unauthorized" } }));
    await click(button(container, "Refresh"));
    await waitFor(() => has(container, "Sign in with an administrator account"), { label: "the sign-in screen" });
    assert.match(text(container), /Your session has expired/);
    assert.equal(tokenStored(), null);
    assert.equal(has(container, "Providers"), false);
  });

  test("a 403 (admin role revoked since sign-in) is reported as a role problem, not a broken page", async () => {
    const { container } = await mountAdmin(
      adminRoutes({ "GET /api/ai/providers": () => ({ status: 403, body: { error: "Admin role required", code: "forbidden" } }) }),
      { waitForText: "Could not load providers" }
    );
    assert.match(text(container), /Admin role required \(your role does not allow this\)/);
  });

  test("an unreachable API is reported plainly", async () => {
    const { container } = await mountAdmin(adminRoutes({ "GET /api/ai/providers": () => new TypeError("fetch failed") }), {
      waitForText: "Could not load providers",
    });
    assert.match(text(container), /Cannot reach the API/);
  });
});

test("tabs switch the visible section and load that section's data", async () => {
  const { api, container } = await mountAdmin();
  await waitFor(() => has(container, "Grok"));
  await click(button(container, "Models"));
  await waitFor(() => api.where("GET /api/ai/models").length === 1);
  const selected = [...container.querySelectorAll('[role="tab"]')].filter((t) => t.getAttribute("aria-selected") === "true");
  assert.deepEqual(selected.map((t) => t.textContent), ["Models"]);
  await click(button(container, "Usage & health"));
  await waitFor(() => has(container, "Provider quota is not available"));
  assert.deepEqual(api.unhandled, []);
  assert.ok(fx("models").length > 0);
});
