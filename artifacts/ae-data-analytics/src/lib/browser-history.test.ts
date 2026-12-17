import assert from "node:assert/strict";
import { getFilterHistorySessionId, readFilterHistorySnapshot, resetBrowserNavigationHistory, resetFilterHistoryForAuthBoundary } from "./browser-history";

const sessionValues = new Map<string, string>();
let lastEvent = "";
const mockSessionStorage = {
  getItem: (key: string) => sessionValues.get(key) ?? null,
  setItem: (key: string, value: string) => { sessionValues.set(key, value); },
  removeItem: (key: string) => { sessionValues.delete(key); },
  clear: () => sessionValues.clear(),
  key: (index: number) => [...sessionValues.keys()][index] ?? null,
  get length() { return sessionValues.size; },
} as Storage;

let href = "https://analytics.example/deliveries?assistantFilters=%7B%22customer%22%3A%5B%22A%22%5D%7D&keep=1";
const priorSession = "prior-session";
const priorState = {
  __aeDashboardFilterSnapshot: {
    module: "deliveries",
    filters: { customer: ["A"] },
    sessionId: priorSession,
  },
};
const mockWindow = {
  location: {
    get href() { return href; },
    get pathname() { return new URL(href).pathname; },
    get search() { return new URL(href).search; },
    get hash() { return new URL(href).hash; },
  },
  history: {
    state: priorState,
    replaceState(state: unknown, _title: string, url: string) {
      this.state = state;
      href = new URL(url, href).toString();
    },
  },
  dispatchEvent(event: Event) {
    lastEvent = event.type;
    return true;
  },
} as unknown as Window;

const originalWindow = globalThis.window;
const originalSessionStorage = globalThis.sessionStorage;
globalThis.window = mockWindow;
globalThis.sessionStorage = mockSessionStorage;
try {
  sessionValues.set("ae-filter-history-session-v1", priorSession);
  assert.deepEqual(readFilterHistorySnapshot()?.filters, { customer: ["A"] });

  resetFilterHistoryForAuthBoundary();

  assert.equal(readFilterHistorySnapshot(), null);
  assert.equal(readFilterHistorySnapshot(priorState), null, "Older browser history entries must not restore filters after sign-in.");
  assert.equal(new URL(href).searchParams.has("assistantFilters"), false);
  assert.equal(new URL(href).searchParams.get("keep"), "1");
  resetBrowserNavigationHistory();
  assert.equal(lastEvent, "ae-browser-history-reset");

  const currentSession = getFilterHistorySessionId();
  assert.notEqual(currentSession, priorSession);
  assert.equal(readFilterHistorySnapshot({
    __aeDashboardFilterSnapshot: {
      module: "deliveries",
      filters: { customer: ["B"] },
      sessionId: currentSession,
    },
  })?.module, "deliveries");
} finally {
  globalThis.window = originalWindow;
  globalThis.sessionStorage = originalSessionStorage;
}

process.stdout.write("PASS: auth boundaries invalidate filter snapshots and reset current-session navigation without removing saved work.\n");
