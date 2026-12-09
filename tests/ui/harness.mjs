// Node-side UI test harness (dev only). No browser exists in the environments this runs in, so this
// renders the REAL components — bundled from the TSX with esbuild, mounted with React 18 in jsdom —
// and drives them against a recording fake API. What it proves: the components render the data the
// API returns, send exactly the requests an admin's clicks should send, and handle failures. What it
// cannot prove: layout, styling, or behaviour in a real browser engine.
//
//   npm run test:ui

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { build } from "esbuild";
import { JSDOM } from "jsdom";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const CACHE = resolve(ROOT, "node_modules/.cache/oxygen-ui-tests");
export const API_BASE = "http://localhost:8000";
export const TOKEN_KEY = "oxygen-ai.accessToken";

// ---------------------------------------------------------------------------- bundling

/** Bundle a TSX/TS entry (resolving the `@/` alias from tsconfig) into an importable ES module. */
export async function bundle(entry, name) {
  const result = await build({
    entryPoints: [resolve(ROOT, entry)],
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    target: "node20",
    jsx: "automatic",
    tsconfigRaw: {
      compilerOptions: { jsx: "react-jsx", baseUrl: ".", paths: { "@/*": ["./*"] } },
    },
    absWorkingDir: ROOT,
    external: ["react", "react-dom", "react/jsx-runtime", "react-dom/client"],
    loader: { ".css": "empty" },
    logLevel: "silent",
  });
  mkdirSync(CACHE, { recursive: true });
  const file = resolve(CACHE, `${name}.mjs`);
  writeFileSync(file, result.outputFiles[0].text);
  return import(`${pathToFileURL(file).href}?t=${Date.now()}`);
}

// ---------------------------------------------------------------------------- DOM + React

let env = null;

/** One jsdom per test file; `reset()` between tests wipes the document, storage and fetch. */
export async function setupDom() {
  if (env) return env;
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: "http://localhost/", pretendToBeVisual: true });
  const { window } = dom;
  const expose = (name, value) => Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  expose("window", window);
  expose("document", window.document);
  expose("navigator", window.navigator);
  for (const name of [
    "HTMLElement",
    "HTMLInputElement",
    "HTMLSelectElement",
    "HTMLTextAreaElement",
    "HTMLButtonElement",
    "Node",
    "Element",
    "Event",
    "MouseEvent",
    "KeyboardEvent",
    "getComputedStyle",
    "MutationObserver",
  ]) {
    expose(name, window[name]);
  }
  expose("requestAnimationFrame", (cb) => setTimeout(cb, 0));
  expose("cancelAnimationFrame", (id) => clearTimeout(id));
  expose("IS_REACT_ACT_ENVIRONMENT", true);

  // React must load AFTER the DOM globals exist.
  const React = (await import("react")).default ?? (await import("react"));
  const { createRoot } = await import("react-dom/client");
  const act = React.act ?? (await import("react")).act;

  env = { window, document: window.document, React, createRoot, act };
  return env;
}

const mounted = [];

export async function mount(Component, props = {}) {
  const { document, React, createRoot, act } = await setupDom();
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(React.createElement(Component, props));
  });
  const handle = {
    container,
    async unmount() {
      await act(async () => root.unmount());
      container.remove();
    },
  };
  mounted.push(handle);
  return handle;
}

/** Unmount everything and clear storage; call from afterEach. */
export async function cleanup() {
  while (mounted.length) await mounted.pop().unmount();
  if (env) env.window.sessionStorage.clear();
}

/** Flush pending promise chains (fetch stubs resolve immediately, but the UI chains several awaits). */
export async function settle(rounds = 6) {
  const { act } = await setupDom();
  for (let i = 0; i < rounds; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

export async function waitFor(predicate, { timeout = 3000, label = "condition" } = {}) {
  const { act } = await setupDom();
  const deadline = Date.now() + timeout;
  for (;;) {
    let value;
    try {
      value = predicate();
    } catch {
      value = false;
    }
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 5));
    });
  }
}

// ---------------------------------------------------------------------------- queries

const norm = (s) => s.replace(/\s+/g, " ").trim();
const matches = (text, matcher) => (matcher instanceof RegExp ? matcher.test(text) : norm(text) === matcher || norm(text).includes(String(matcher)));

export function text(container) {
  return norm(container.textContent ?? "");
}

export function queryAllByText(container, selector, matcher) {
  return [...container.querySelectorAll(selector)].filter((el) => matches(el.textContent ?? "", matcher));
}

export function byText(container, selector, matcher) {
  const found = queryAllByText(container, selector, matcher);
  if (found.length === 0) {
    const have = [...container.querySelectorAll(selector)].map((e) => norm(e.textContent ?? "")).filter(Boolean);
    throw new Error(`No <${selector}> matching ${matcher}. Present: ${JSON.stringify(have.slice(0, 40))}`);
  }
  // Prefer the innermost match (a wrapper's text also contains its child's).
  return found.find((el) => !found.some((other) => other !== el && el.contains(other))) ?? found[0];
}

export const button = (container, matcher) => byText(container, "button", matcher);

export function has(container, matcher) {
  return matches(container.textContent ?? "", matcher);
}

/** The form control a <label> points at, found by the label's text. */
export function control(container, labelMatcher) {
  const label = byText(container, "label", labelMatcher);
  const id = label.getAttribute("for");
  const el = id ? container.querySelector(`#${CSS.escape(id)}`) : label.querySelector("input,select,textarea");
  if (!el) throw new Error(`Label ${labelMatcher} has no control`);
  return el;
}

// CSS.escape is not in jsdom's global scope; a tiny equivalent is enough for generated ids.
globalThis.CSS ??= { escape: (s) => String(s).replace(/[^a-zA-Z0-9_-]/g, "\\$&") };

// ---------------------------------------------------------------------------- interaction

export async function click(el) {
  const { act, window } = await setupDom();
  await act(async () => {
    el.dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true }));
  });
  await settle();
}

export async function type(el, value) {
  const { act, window } = await setupDom();
  const proto =
    el.tagName === "TEXTAREA" ? window.HTMLTextAreaElement.prototype : el.tagName === "SELECT" ? window.HTMLSelectElement.prototype : window.HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, "value").set.call(el, value);
    el.dispatchEvent(new window.Event(el.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
  });
}

export async function submit(form) {
  const { act, window } = await setupDom();
  await act(async () => {
    form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
  });
  await settle();
}

// ---------------------------------------------------------------------------- fake API

/** A `*` in a route pattern matches exactly one path segment (e.g. a model id). */
export function pathMatches(pattern, pathname) {
  if (!pattern.includes("*")) return pattern === pathname;
  const escaped = pattern.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"));
  return new RegExp(`^${escaped.join("[^/]+")}$`).test(pathname);
}

/**
 * Install a recording `fetch`. `routes` maps "METHOD /path" (query string included when it matters,
 * otherwise matched on the path alone; a `*` segment matches any one segment) to a function (request) → { status?, body?, headers? }, or to
 * a plain response object. Unmatched requests are recorded in `unhandled` and answered 599 so a test
 * can assert that the UI made no call it should not have.
 */
export function installApi(routes = {}) {
  const calls = [];
  const unhandled = [];
  const table = { ...routes };

  globalThis.fetch = async (url, init = {}) => {
    const full = String(url);
    const path = full.startsWith(API_BASE) ? full.slice(API_BASE.length) : full;
    const method = (init.method || "GET").toUpperCase();
    let body;
    if (typeof init.body === "string" && init.body) {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }
    const headers = {};
    new Headers(init.headers ?? {}).forEach((v, k) => (headers[k.toLowerCase()] = v));
    const call = { method, path, pathname: path.split("?")[0], body, headers };
    calls.push(call);

    let handler = table[`${method} ${path}`] ?? table[`${method} ${call.pathname}`];
    if (handler === undefined) {
      // "PATCH /api/ai/models/*" — a `*` matches exactly one path segment (the id).
      for (const [key, candidate] of Object.entries(table)) {
        if (!key.includes("*")) continue;
        const [m, pattern] = key.split(" ");
        if (m === method && pathMatches(pattern, call.pathname)) {
          handler = candidate;
          break;
        }
      }
    }
    if (handler === undefined) {
      unhandled.push(`${method} ${path}`);
      return new Response(JSON.stringify({ error: `unhandled ${method} ${path}`, code: "test_unhandled" }), { status: 599 });
    }
    const reply = typeof handler === "function" ? await handler(call) : handler;
    if (reply instanceof Error) throw reply;
    const { status = 200, body: replyBody, headers: replyHeaders } = reply ?? {};
    return new Response(replyBody === undefined ? null : JSON.stringify(replyBody), {
      status,
      headers: { "Content-Type": "application/json", ...(replyHeaders ?? {}) },
    });
  };

  return {
    calls,
    unhandled,
    /** Replace or add a route mid-test. */
    on(key, handler) {
      table[key] = handler;
    },
    /** Every recorded call matching "METHOD /path" (the query string is ignored unless the key has one). */
    where(key) {
      const [method, path] = key.split(" ");
      return calls.filter((c) => c.method === method && (path.includes("?") ? c.path === path : pathMatches(path, c.pathname)));
    },
    clear() {
      calls.length = 0;
      unhandled.length = 0;
    },
  };
}

export async function signInAs(user) {
  const { window } = await setupDom();
  window.sessionStorage.setItem(TOKEN_KEY, "test-token");
  return user;
}

export function tokenStored() {
  return env?.window.sessionStorage.getItem(TOKEN_KEY) ?? null;
}
