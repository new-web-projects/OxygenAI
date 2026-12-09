// Unit tests for the presentation helpers behind defect 20 (the UI used to render none of the
// regime/structure/risk/transport/latency/reasonCode data the API returns).
//   node --experimental-strip-types --test lib/analysis-view.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  REASON_INFO,
  buildModelDisplayNames,
  formatLatencySummary,
  formatMs,
  formatPercent,
  formatPrice,
  formatRetryAfter,
  formatScoreAxis,
  modelBadgeLabel,
  reasonInfo,
  regimeLabel,
  sourceLabel,
  structureLabel,
} from "./analysis-view.ts";

test("sourceLabel names every source the API can send, including fallback and cache", () => {
  assert.equal(sourceLabel("mock"), "offline mock");
  assert.equal(sourceLabel("hosted_api"), "hosted API");
  assert.equal(sourceLabel("local_model"), "local model");
  assert.equal(sourceLabel("cache"), "cached");
  assert.equal(sourceLabel("fallback"), "fallback");
  assert.equal(sourceLabel("some_new_source"), "some new source");
  assert.equal(sourceLabel(null), "unknown source");
});

test("modelBadgeLabel: the registry's display name wins, and the transport is always honest", () => {
  const names = { "grok-4.6": "Grok 4.6", "gemma-4-4b-it": "Gemma 4 4B" };
  // Passage 4 §3.6's own examples.
  assert.equal(modelBadgeLabel({ providerId: "grok", model: "grok-4.6", transport: "hosted_api" }, names), "Grok 4.6");
  assert.equal(modelBadgeLabel({ providerId: "gemma", model: "gemma-4-4b-it", transport: "local_model" }, names), "Gemma 4 4B · local");
  // Two-transport providers say "hosted" too, so local and hosted can never be confused.
  assert.equal(modelBadgeLabel({ providerId: "gemma", model: "gemma-4-4b-it", transport: "hosted_api" }, names), "Gemma 4 4B · hosted");
  assert.equal(modelBadgeLabel({ providerId: "custom", model: "my-model", transport: "hosted_api" }), "my-model · hosted");
  // No registry name → the raw id; no transport → falls back to `source`.
  assert.equal(modelBadgeLabel({ providerId: "grok", model: "grok-9" }, names), "grok-9");
  assert.equal(modelBadgeLabel({ providerId: "gemma", model: "gemma-4-4b-it", source: "local_model" }, names), "Gemma 4 4B · local");
  assert.equal(modelBadgeLabel({ providerId: "mock", model: "mock-v1", transport: "mock" }), "mock-v1");
  assert.equal(modelBadgeLabel({ providerId: "grok", model: "grok-4.6", transport: "fallback" }, names), "Grok 4.6 · fallback");
  assert.equal(modelBadgeLabel({ providerId: "grok", model: "grok-4.6", transport: "cache" }, names), "Grok 4.6 · cached");
  assert.equal(modelBadgeLabel({ model: "m" }, null), "m");
});

test("buildModelDisplayNames reads the public providers list and tolerates gaps", () => {
  const providers = [
    { models: [{ modelId: "a", displayName: "Alpha" }, { modelId: "b", displayName: "Beta" }] },
    { models: [{ modelId: "a", displayName: "Alpha (dup)" }, { modelId: "", displayName: "nameless" }] },
    {},
  ];
  assert.deepEqual(buildModelDisplayNames(providers), { a: "Alpha", b: "Beta" });
  assert.deepEqual(buildModelDisplayNames(null), {});
  assert.deepEqual(buildModelDisplayNames(undefined), {});
});

test("every reasonCode the API can send has a label and a hint", () => {
  for (const code of ["not_configured", "circuit_open", "call_failed", "unknown_provider", "disabled", "no_model", "runtime_unreachable"]) {
    assert.ok(REASON_INFO[code]?.label, code);
    assert.ok(REASON_INFO[code]?.hint, code);
    assert.deepEqual(reasonInfo(code), REASON_INFO[code]);
  }
  assert.equal(reasonInfo(null), null);
  assert.equal(reasonInfo(undefined), null);
  assert.deepEqual(reasonInfo("brand_new_code"), { label: "brand new code", hint: "" });
});

test("formatRetryAfter", () => {
  assert.equal(formatRetryAfter(null), null);
  assert.equal(formatRetryAfter(0), null);
  assert.equal(formatRetryAfter(-3), null);
  assert.equal(formatRetryAfter(Number.NaN), null);
  assert.equal(formatRetryAfter(12.2), "retry in about 13 s");
  assert.equal(formatRetryAfter(89), "retry in about 89 s");
  assert.equal(formatRetryAfter(150), "retry in about 3 min");
});

test("regime and structure labels", () => {
  assert.equal(regimeLabel("trending_up"), "Trending up");
  assert.equal(regimeLabel("high_volatility"), "High volatility");
  assert.equal(regimeLabel("unknown"), "Unclassified");
  assert.equal(regimeLabel(null), "Unclassified");
  assert.equal(regimeLabel("new_regime"), "new regime");
  assert.equal(structureLabel("higher_highs"), "Higher highs");
  assert.equal(structureLabel("sideways"), "Sideways");
  assert.equal(structureLabel(undefined), "Unclassified");
});

test("number formatting never prints NaN", () => {
  assert.equal(formatPrice(397.6712), "397.67");
  assert.equal(formatPrice(null), "—");
  assert.equal(formatPrice(Number.NaN), "—");
  assert.equal(formatPrice(5, 0), "5");
  assert.equal(formatPercent(1.234), "1.2%");
  assert.equal(formatPercent(undefined), "—");
});

test("score axes: a number is shown, the placeholder is explicit, and null is a dash (G10)", () => {
  assert.equal(formatScoreAxis(87.4), "87");
  assert.equal(formatScoreAxis(0), "0");
  assert.equal(formatScoreAxis("not_enough_data"), "not enough data");
  assert.equal(formatScoreAxis(null), "—");
  assert.equal(formatScoreAxis(undefined), "—");
});

test("latency summary states total ≈ slowest, not the sum (G11), and only when there is data", () => {
  assert.equal(
    formatLatencySummary({ totalLatencyMs: 412, maxProviderLatencyMs: 398, sumProviderLatencyMs: 980 }),
    "Ran concurrently: 412 ms total (slowest provider 398 ms; sequentially it would take about 980 ms)"
  );
  // One provider: nothing to compare, so no "sequentially" clause.
  assert.equal(
    formatLatencySummary({ totalLatencyMs: 8.2, maxProviderLatencyMs: 8.2, sumProviderLatencyMs: 8.2 }),
    "Ran concurrently: 8.2 ms total (slowest provider 8.2 ms)"
  );
  assert.equal(formatLatencySummary({ totalLatencyMs: 50 }), "Ran concurrently: 50 ms total");
  assert.equal(formatLatencySummary({}), null);
  assert.equal(formatLatencySummary({ totalLatencyMs: null }), null);
  assert.equal(formatLatencySummary({ totalLatencyMs: Number.NaN }), null);
});

test("formatMs: one decimal under 10 ms, whole numbers above, a dash when unknown", () => {
  assert.equal(formatMs(4.26), "4.3 ms");
  assert.equal(formatMs(123.6), "124 ms");
  assert.equal(formatMs(0), "0.0 ms");
  assert.equal(formatMs(null), "—");
  assert.equal(formatMs(undefined), "—");
  assert.equal(formatMs(Number.NaN), "—");
});
