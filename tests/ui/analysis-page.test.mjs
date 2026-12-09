// Defect 20 on the user-facing page: the regime / structure / risk / evidence-against / warnings /
// knowledge-source / transport / latency / reasonCode data the API returns is now rendered — and the
// admin entry point appears only for admins.
//   npm run test:ui

import { afterEach, before, describe, test } from "node:test";
import assert from "node:assert/strict";

import { bundle, button, cleanup, click, control, installApi, mount, setupDom, settle, signInAs, submit, type } from "./harness.mjs";
import { ADMIN, PLAIN_USER, fx, has, text, waitFor } from "./_support.mjs";

let Home;
before(async () => {
  await setupDom();
  Home = (await bundle("app/page.tsx", "home-page")).default;
});
afterEach(cleanup);

function routes(user, analyze, over = {}) {
  return {
    "GET /health": () => ({ body: fx("health") }),
    "GET /api/auth/me": () => ({ body: user }),
    "GET /api/ai/providers": () => ({ body: fx("providers") }),
    "POST /api/auth/logout": () => ({ status: 204 }),
    "POST /api/ai/analyze": analyze,
    ...over,
  };
}

async function openHome(user, analyze, over) {
  const api = installApi(routes(user, analyze, over));
  await signInAs(user);
  const view = await mount(Home);
  await settle();
  await waitFor(() => view.container.querySelector('input[placeholder="e.g. RELIANCE"]'), { label: "the analysis form" });
  return { api, ...view };
}

async function runSingle(container, symbol, provider) {
  await type(container.querySelector('input[placeholder="e.g. RELIANCE"]'), symbol);
  if (provider) await type(container.querySelector("select"), provider);
  await submit(container.querySelector("form"));
}

describe("admin entry point", () => {
  test("an admin sees the Admin link, pointing at /admin", async () => {
    const { container } = await openHome(ADMIN, () => ({ body: fx("analyze-mock") }));
    const link = [...container.querySelectorAll("a")].find((a) => a.textContent === "Admin");
    assert.ok(link, "the Admin link is shown to an administrator");
    assert.equal(link.getAttribute("href"), "/admin");
  });

  test("a plain user does not see it", async () => {
    const { container } = await openHome(PLAIN_USER, () => ({ body: fx("analyze-mock") }));
    assert.equal([...container.querySelectorAll("a")].some((a) => a.textContent === "Admin"), false);
  });
});

describe("single analysis", () => {
  // The recorded analysis supplies the SHAPE; the values these assertions read are pinned here so the
  // tests survive a re-recording (an engine change that moves them should not fail a rendering test).
  function pinned() {
    const a = fx("analyze-mock");
    Object.assign(a.regime, { regime: "trending_up", adx: 34.9, atrPercentile: 0.3478, rationale: "ADX 34.9 is above 25 with +DI leading" });
    Object.assign(a.structure, { structureBias: "sideways", nearestSupport: 382.96, nearestResistance: 399.26, breakout: null });
    Object.assign(a.risk, { riskReward: 2.56, minRiskReward: 1.5, passesMinRiskReward: true, passesMaxRisk: true, maxRiskPerTradePct: 1.0, rejectedReason: null });
    a.risk.position = { quantity: 1739, notional: 691000, riskAmount: 9995.27, riskPctOfEquity: 0.9995, method: "atr_based", rejectedReason: null };
    a.contradictingEvidence = ["support below at 382.96 is close to the entry"];
    return a;
  }

  test("renders the engine's regime, structure and risk, and the evidence against the setup", async () => {
    const { container } = await openHome(ADMIN, () => ({ body: pinned() }));
    await runSingle(container, "RELIANCE", "mock");
    await waitFor(() => has(container, "Engine details"));
    const t = text(container);
    assert.match(t, /regimeTrending up · ADX 34\.9 · ATR percentile 35%/, "the ATR percentile is a fraction in the API and is scaled to a percent");
    assert.match(t, /ADX 34\.9 is above 25 with \+DI leading/, "the engine's rationale is shown");
    assert.match(t, /structureSideways · support 382\.96 · resistance 399\.26/);
    assert.match(t, /riskR:R 2\.56 \(minimum 1\.50\) · meets minimum · within max risk \(1\.0%\/trade\)/);
    assert.match(t, /Size 1739 units · risking 9995\.27 \(1\.00% of equity, atr_based\)/);
    assert.match(t, /Evidence against/);
    assert.match(t, /support below at 382\.96/);
    assert.equal(container.querySelector("details").open, true, "engine details are open by default on a single result");
  });

  test("a different provider answering is explained, with the API's own warning", async () => {
    const { api, container } = await openHome(ADMIN, () => ({ body: fx("analyze-grok-fallback") }));
    await runSingle(container, "RELIANCE", "grok");
    await waitFor(() => has(container, "You asked for grok; mock answered instead."));
    assert.match(text(container), /Requested provider 'grok' was not used: 'grok' is not configured\. Missing: XAI_API_KEY/);
    assert.deepEqual(api.where("POST /api/ai/analyze")[0].body, { symbol: "RELIANCE", provider: "grok" });
  });

  test("a confirmed breakout, a rejected position size and the knowledge sources are all shown", async () => {
    const a = pinned();
    a.structure.breakout = { direction: "up", level: 399.26, close: 401.1, volumeRatio: 1.8, confirmed: true, reason: "close above resistance on 1.8× average volume" };
    a.risk.position = { quantity: 0, notional: 0, riskAmount: 0, riskPctOfEquity: 0, method: "atr_based", rejectedReason: "stop distance below the minimum tick" };
    a.risk.passesMaxRisk = false;
    a.risk.rejectedReason = "risk exceeds the configured maximum";
    a.knowledgeSources = ["knowledge: Q3 results note", "live_market_data: RELIANCE 1d"];
    const { container } = await openHome(ADMIN, () => ({ body: a }));
    await runSingle(container, "RELIANCE", "mock");
    await waitFor(() => has(container, "Engine details"));
    const t = text(container);
    assert.match(t, /Breakout up through 399\.26 — volume-confirmed\. close above resistance on 1\.8× average volume/);
    assert.match(t, /stop distance below the minimum tick/);
    assert.match(t, /exceeds max risk/);
    assert.match(t, /risk exceeds the configured maximum/);
    assert.match(t, /Knowledge sources/);
    assert.match(t, /knowledge: Q3 results note/);
    assert.match(t, /live_market_data: RELIANCE 1d/);
  });

  test("an older API response without any of the new fields still renders, with no empty sections", async () => {
    const a = fx("analyze-mock");
    for (const k of ["contradictingEvidence", "regime", "structure", "risk", "knowledgeSources", "transport", "requestedProvider", "validationWarnings"]) delete a[k];
    const { container } = await openHome(ADMIN, () => ({ body: a }));
    await runSingle(container, "RELIANCE", "mock");
    await waitFor(() => has(container, "SHORT"));
    assert.equal(has(container, "Engine details"), false);
    assert.equal(has(container, "Evidence against"), false);
    assert.equal(has(container, "Knowledge sources"), false);
  });

  test("the model badge uses the registry's display name and says which transport answered", async () => {
    const a = fx("analyze-mock");
    Object.assign(a, { provider: "gemma", model: "gemma-4-4b-it", source: "local_model", transport: "local_model" });
    const { container } = await openHome(ADMIN, () => ({ body: a }));
    await runSingle(container, "TCS", "gemma");
    await waitFor(() => has(container, "Gemma 4 4B (instruction-tuned) · local"), { label: "the registry display name with a local transport" });
    assert.equal(has(container, "hosted"), false, "a local answer is never labelled hosted");
  });

  test("with the providers list unavailable the badge falls back to the raw model id", async () => {
    const { container } = await openHome(ADMIN, () => ({ body: fx("analyze-mock") }), {
      "GET /api/ai/providers": () => ({ status: 500, body: { error: "Internal error" } }),
    });
    await runSingle(container, "RELIANCE", "mock");
    await waitFor(() => has(container, "mock-v1"));
    assert.ok(has(container, "SHORT"), "the analysis itself is unaffected");
  });
});

describe("comparison", () => {
  async function runCompare(container, ids) {
    await click(button(container, "Compare"));
    for (const id of ids) {
      const labelText = { mock: "Mock", grok: "Grok", gemma: "Gemma 4", custom: "Oxygen AI" }[id];
      const box = [...container.querySelectorAll("label")].find((l) => l.textContent.includes(labelText) && l.querySelector('input[type="checkbox"]'));
      if (!box.querySelector("input").checked) await click(box.querySelector("input"));
    }
    await type(container.querySelector('input[placeholder="e.g. RELIANCE"]'), "TCS");
    await submit(container.querySelector("form"));
  }

  test("shows the concurrent-latency summary, each slot's latency and the active-model badge", async () => {
    const c = fx("compare");
    Object.assign(c, { totalLatencyMs: 18, maxProviderLatencyMs: 18, sumProviderLatencyMs: 18 });
    c.results.find((r) => r.outcome === "ok").latencyMs = 18;
    const { api, container } = await openHome(ADMIN, () => ({ body: c }));
    await runCompare(container, ["mock", "grok", "gemma"]);
    await waitFor(() => has(container, "Ran concurrently"));
    assert.ok(has(container, "Ran concurrently: 18 ms total (slowest provider 18 ms)"));
    assert.deepEqual(api.where("POST /api/ai/analyze")[0].body.providers.sort(), ["gemma", "grok", "mock"]);
    assert.ok(has(container, "latency"));
    assert.ok(has(container, "18 ms"));
    assert.ok(has(container, "Mock Reasoner (offline)"), "the registry display name is on the badge");
  });

  test("an unavailable slot says WHY — by reason code — with a hint, instead of a generic label", async () => {
    const { container } = await openHome(ADMIN, () => ({ body: fx("compare") }));
    await runCompare(container, ["mock", "grok", "gemma"]);
    await waitFor(() => has(container, "Not configured"));
    const t = text(container);
    assert.match(t, /Not configured/);
    assert.match(t, /'grok' is not configured\. Missing: XAI_API_KEY/);
    assert.match(t, /An administrator can configure it in the Admin Panel/);
    assert.match(t, /Local runtime unreachable/);
    assert.match(t, /Check that it is running and that the host and port are right/);
  });

  test("a paused (circuit-open) provider shows when to retry", async () => {
    const c = fx("compare");
    Object.assign(c.results[1], { reasonCode: "circuit_open", reason: "circuit open after 5 failures", retryAfterSeconds: 42 });
    const { container } = await openHome(ADMIN, () => ({ body: c }));
    await runCompare(container, ["mock", "grok", "gemma"]);
    await waitFor(() => has(container, "Temporarily paused"));
    assert.ok(has(container, "retry in about 42 s"));
  });

  test("the data-dependent axes read 'not enough data' until the API sends a number, then show it", async () => {
    const c = fx("compare");
    const { container } = await openHome(ADMIN, () => ({ body: c }));
    await runCompare(container, ["mock", "grok", "gemma"]);
    await waitFor(() => has(container, "historical validation"));
    assert.equal((text(container).match(/not enough data/g) ?? []).length, 3);
    await cleanup();

    c.results[0].scores.historicalValidation = 72.4;
    const again = await openHome(ADMIN, () => ({ body: c }));
    await runCompare(again.container, ["mock", "grok", "gemma"]);
    await waitFor(() => has(again.container, "historical validation"));
    assert.match(text(again.container), /historical validation72/);
    assert.equal((text(again.container).match(/not enough data/g) ?? []).length, 2, "only the two axes without data keep the placeholder");
  });

  test("a result's details are collapsed in a comparison column (to save space) but still available", async () => {
    const { container } = await openHome(ADMIN, () => ({ body: fx("compare") }));
    await runCompare(container, ["mock", "grok", "gemma"]);
    await waitFor(() => container.querySelector("details"));
    assert.equal(container.querySelector("details").open, false);
    assert.ok(has(container, "Engine details"));
  });
});
