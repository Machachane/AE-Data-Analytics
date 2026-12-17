import { useEffect, useRef, useState } from "react";

const NAV_STATE_KEY = "__aeNavigationEntry";
const FILTER_STATE_KEY = "__aeDashboardFilterSnapshot";
const SESSION_HISTORY_KEY = "ae-browser-history-v1";
const FILTER_SESSION_KEY = "ae-filter-history-session-v1";
const HISTORY_PUSH_EVENT = "ae-browser-history-push";
const HISTORY_RESET_EVENT = "ae-browser-history-reset";
const MAX_TRACKED_ENTRIES = 500;
let fallbackId = 0;
let fallbackFilterSessionId: string | null = null;

type NavigationEntry = { id: string; path: string };
type NavigationTracker = {
  entries: NavigationEntry[];
  index: number;
  currentPath: string;
  suppressBrowserBack?: boolean;
};
type NavigationMeta = NavigationEntry;
export type FilterHistorySnapshot = { module: string; filters: unknown; scopes?: Record<string, unknown> };
type ScopedFilterSnapshot = FilterHistorySnapshot;

function createId() {
  try {
    return crypto.randomUUID();
  } catch {
    fallbackId += 1;
    return `${Date.now().toString(36)}-${fallbackId.toString(36)}`;
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

export function getFilterHistorySessionId() {
  try {
    const stored = sessionStorage.getItem(FILTER_SESSION_KEY);
    if (stored) return stored;
    const id = createId();
    sessionStorage.setItem(FILTER_SESSION_KEY, id);
    fallbackFilterSessionId = id;
    return id;
  } catch {
    fallbackFilterSessionId ??= createId();
    return fallbackFilterSessionId;
  }
}

/** Invalidate history snapshots and filter URLs at a sign-in/sign-out boundary. */
export function resetFilterHistoryForAuthBoundary() {
  const sessionId = createId();
  fallbackFilterSessionId = sessionId;
  try { sessionStorage.setItem(FILTER_SESSION_KEY, sessionId); } catch { /* In-memory state still resets. */ }

  try {
    const state = asRecord(window.history.state);
    delete state[FILTER_STATE_KEY];
    const url = new URL(window.location.href);
    url.searchParams.delete("assistantFilters");
    window.history.replaceState(state, "", url.pathname + url.search + url.hash);
  } catch {
    // The next authenticated page mount also starts with a fresh controller.
  }
}

export function resetBrowserNavigationHistory() {
  try { sessionStorage.removeItem(SESSION_HISTORY_KEY); } catch { /* The in-memory tracker still resets. */ }
  window.dispatchEvent(new Event(HISTORY_RESET_EVENT));
}

function readNavigationMeta(state: unknown): NavigationMeta | null {
  const value = asRecord(asRecord(state)[NAV_STATE_KEY]);
  return typeof value.id === "string" && typeof value.path === "string"
    ? { id: value.id, path: value.path }
    : null;
}

export function readFilterHistorySnapshot(state: unknown = window.history.state): FilterHistorySnapshot | null {
  const value = asRecord(asRecord(state)[FILTER_STATE_KEY]);
  return value.sessionId === getFilterHistorySessionId()
    && typeof value.module === "string" && value.filters && typeof value.filters === "object"
    ? { module: value.module, filters: value.filters, scopes: asRecord(value.scopes) }
    : null;
}

function currentAppPath() {
  const base = import.meta.env?.BASE_URL?.replace(/\/$/, "") ?? "";
  const pathname = window.location.pathname;
  const route = base && pathname.startsWith(base)
    ? pathname.slice(base.length)
    : pathname;
  return route || "/";
}

function writeHistoryEntry(module: string, snapshot: ScopedFilterSnapshot, push: boolean) {
  const path = currentAppPath();
  const oldState = asRecord(window.history.state);
  const oldMeta = readNavigationMeta(oldState);
  const meta = push || !oldMeta || oldMeta.path !== path
    ? { id: createId(), path }
    : oldMeta;
  const nextState = {
    ...oldState,
    [NAV_STATE_KEY]: meta,
    [FILTER_STATE_KEY]: { ...snapshot, sessionId: getFilterHistorySessionId() },
  };
  const currentUrl = `${window.location.pathname}${window.location.search}${window.location.hash}`;

  if (push) {
    window.history.pushState(nextState, "", currentUrl);
    window.dispatchEvent(new CustomEvent(HISTORY_PUSH_EVENT, { detail: meta }));
  } else {
    window.history.replaceState(nextState, "", currentUrl);
  }
}

export function pushFilterHistorySnapshot(module: string, filters: unknown) {
  const previous = readFilterHistorySnapshot();
  writeHistoryEntry(module, {
    module,
    filters,
    ...(previous?.module === module && previous.scopes ? { scopes: previous.scopes } : {}),
  }, true);
}

export function replaceFilterHistorySnapshot(module: string, filters: unknown) {
  const previous = readFilterHistorySnapshot();
  writeHistoryEntry(module, {
    module,
    filters,
    ...(previous?.module === module && previous.scopes ? { scopes: previous.scopes } : {}),
  }, false);
}

function readScopedSnapshot(state: unknown, module: string, scope: string) {
  const snapshot = readFilterHistorySnapshot(state);
  if (!snapshot || snapshot.module !== module || !snapshot.scopes || !Object.prototype.hasOwnProperty.call(snapshot.scopes, scope)) {
    return { found: false as const, value: undefined };
  }
  return { found: true as const, value: snapshot.scopes[scope] };
}

function writeScopedSnapshot(module: string, scope: string, value: unknown, push: boolean) {
  const previous = readFilterHistorySnapshot();
  const sameModule = previous?.module === module;
  const scopes = sameModule ? { ...(previous.scopes ?? {}), [scope]: value } : { [scope]: value };
  writeHistoryEntry(module, {
    module,
    filters: sameModule ? previous.filters : {},
    scopes,
  }, push);
}

export function useFilterHistoryScope<T>(
  module: string,
  scope: string,
  value: T,
  apply: (value: T) => boolean | void,
  ready = true,
) {
  const valueRef = useRef(value);
  valueRef.current = value;
  const applyRef = useRef(apply);
  applyRef.current = apply;
  const json = JSON.stringify(value);
  const initialized = useRef(false);
  const lastJson = useRef<string | null>(null);
  const restoringJson = useRef<string | null>(null);

  useEffect(() => {
    const onPopState = (event: PopStateEvent) => {
      const snapshot = readScopedSnapshot(event.state, module, scope);
      if (!snapshot.found) return;
      const restored = snapshot.value as T;
      const restoredJson = JSON.stringify(restored);
      lastJson.current = restoredJson;
      if (restoredJson === JSON.stringify(valueRef.current)) {
        restoringJson.current = null;
        return;
      }
      restoringJson.current = restoredJson;
      if (applyRef.current(restored) === false) {
        restoringJson.current = null;
        lastJson.current = JSON.stringify(valueRef.current);
      }
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, [module, scope]);

  useEffect(() => {
    if (!ready) return;
    const snapshot = readScopedSnapshot(window.history.state, module, scope);
    if (!initialized.current) {
      initialized.current = true;
      if (snapshot.found) {
        const restored = snapshot.value as T;
        const restoredJson = JSON.stringify(restored);
        lastJson.current = restoredJson;
        if (restoredJson !== json) {
          restoringJson.current = restoredJson;
          if (applyRef.current(restored) === false) {
            restoringJson.current = null;
            lastJson.current = json;
          }
          return;
        }
      }
      lastJson.current = json;
      writeScopedSnapshot(module, scope, value, false);
      return;
    }

    if (restoringJson.current !== null) {
      restoringJson.current = null;
      lastJson.current = json;
      return;
    }
    if (lastJson.current === json) return;
    lastJson.current = json;
    writeScopedSnapshot(module, scope, value, true);
  }, [module, scope, ready, json]);
}

function loadTracker(current: NavigationMeta): NavigationTracker {
  let stored: { entries?: NavigationEntry[]; index?: number; suppressBrowserBack?: boolean } | null = null;
  try {
    const raw = sessionStorage.getItem(SESSION_HISTORY_KEY);
    stored = raw ? JSON.parse(raw) as { entries?: NavigationEntry[]; index?: number; suppressBrowserBack?: boolean } : null;
  } catch {
    stored = null;
  }

  const savedEntries = Array.isArray(stored?.entries)
    ? stored.entries.filter((entry): entry is NavigationEntry =>
        !!entry && typeof entry.id === "string" && typeof entry.path === "string",
      ).slice(-MAX_TRACKED_ENTRIES)
    : [];
  const savedIndex = Number.isInteger(stored?.index)
    ? Math.min(Math.max(stored!.index as number, 0), Math.max(savedEntries.length - 1, 0))
    : savedEntries.length - 1;
  const currentIndex = savedEntries.findIndex((entry) => entry.id === current.id);

  if (currentIndex >= 0) {
    savedEntries[currentIndex] = current;
    return { entries: savedEntries, index: currentIndex, currentPath: current.path, suppressBrowserBack: stored?.suppressBrowserBack };
  }

  const priorEntries = savedEntries.length
    ? savedEntries.slice(0, savedIndex + 1)
    : [];
  const entries = [...priorEntries, current].slice(-MAX_TRACKED_ENTRIES);
  return { entries, index: entries.length - 1, currentPath: current.path, suppressBrowserBack: stored?.suppressBrowserBack };
}

function saveTracker(tracker: NavigationTracker) {
  try {
    sessionStorage.setItem(SESSION_HISTORY_KEY, JSON.stringify({
      entries: tracker.entries,
      index: tracker.index,
      suppressBrowserBack: tracker.suppressBrowserBack ?? false,
    }));
  } catch {
    // Session history remains functional for the current page if storage is unavailable.
  }
}

function getAvailability(tracker: NavigationTracker) {
  return {
    canGoBack: tracker.index > 0 || (!tracker.suppressBrowserBack && window.history.length > 1),
    canGoForward: tracker.index >= 0 && tracker.index < tracker.entries.length - 1,
  };
}

export function useBrowserNavigation(location: string) {
  const [availability, setAvailability] = useState(() => ({
    canGoBack: window.history.length > 1,
    canGoForward: false,
  }));
  const trackerRef = useRef<NavigationTracker | null>(null);
  const locationRef = useRef(location);
  locationRef.current = location;

  useEffect(() => {
    const currentState = asRecord(window.history.state);
    const currentMeta = readNavigationMeta(currentState) ?? {
      id: createId(),
      path: locationRef.current,
    };
    if (!readNavigationMeta(currentState)) {
      window.history.replaceState(
        { ...currentState, [NAV_STATE_KEY]: currentMeta },
        "",
        `${window.location.pathname}${window.location.search}${window.location.hash}`,
      );
    }

    const tracker = loadTracker(currentMeta);
    tracker.currentPath = locationRef.current;
    trackerRef.current = tracker;
    saveTracker(tracker);
    setAvailability(getAvailability(tracker));

    const addEntry = (entry: NavigationMeta) => {
      const current = trackerRef.current;
      if (!current) return;
      const foundIndex = current.entries.findIndex((item) => item.id === entry.id);
      if (foundIndex >= 0) {
        current.index = foundIndex;
        current.entries[foundIndex] = entry;
      } else {
        current.entries = current.entries.slice(0, current.index + 1);
        current.entries.push(entry);
        if (current.entries.length > MAX_TRACKED_ENTRIES) current.entries.shift();
        current.index = current.entries.length - 1;
      }
      current.currentPath = entry.path;
      saveTracker(current);
      setAvailability(getAvailability(current));
    };

    const onHistoryPush = (event: Event) => {
      const detail = (event as CustomEvent<NavigationMeta>).detail;
      if (detail && typeof detail.id === "string" && typeof detail.path === "string") {
        addEntry(detail);
      }
    };
    const onHistoryReset = () => {
      const path = currentAppPath();
      const meta = { id: createId(), path };
      const state = asRecord(window.history.state);
      window.history.replaceState(
        { ...state, [NAV_STATE_KEY]: meta },
        "",
        `${window.location.pathname}${window.location.search}${window.location.hash}`,
      );
      const resetTracker: NavigationTracker = { entries: [meta], index: 0, currentPath: path, suppressBrowserBack: true };
      trackerRef.current = resetTracker;
      saveTracker(resetTracker);
      setAvailability(getAvailability(resetTracker));
    };
    const onPopState = (event: PopStateEvent) => {
      const meta = readNavigationMeta(event.state);
      if (meta) {
        addEntry(meta);
        return;
      }

      const fallbackMeta = { id: createId(), path: currentAppPath() };
      const state = asRecord(window.history.state);
      window.history.replaceState(
        { ...state, [NAV_STATE_KEY]: fallbackMeta },
        "",
        `${window.location.pathname}${window.location.search}${window.location.hash}`,
      );
      const current = trackerRef.current;
      if (current) {
        current.entries = [fallbackMeta];
        current.index = 0;
        current.currentPath = fallbackMeta.path;
        saveTracker(current);
        setAvailability(getAvailability(current));
      }
    };

    window.addEventListener(HISTORY_PUSH_EVENT, onHistoryPush);
    window.addEventListener(HISTORY_RESET_EVENT, onHistoryReset);
    window.addEventListener("popstate", onPopState);
    return () => {
      window.removeEventListener(HISTORY_PUSH_EVENT, onHistoryPush);
      window.removeEventListener(HISTORY_RESET_EVENT, onHistoryReset);
      window.removeEventListener("popstate", onPopState);
    };
  }, []);

  useEffect(() => {
    const tracker = trackerRef.current;
    if (!tracker || tracker.currentPath === location) return;

    const state = asRecord(window.history.state);
    const existingMeta = readNavigationMeta(state);
    const meta = existingMeta?.path === location
      ? existingMeta
      : { id: createId(), path: location };
    if (!existingMeta || existingMeta.path !== location) {
      window.history.replaceState(
        { ...state, [NAV_STATE_KEY]: meta },
        "",
        `${window.location.pathname}${window.location.search}${window.location.hash}`,
      );
    }
    tracker.entries = tracker.entries.slice(0, tracker.index + 1);
    tracker.entries.push(meta);
    if (tracker.entries.length > MAX_TRACKED_ENTRIES) tracker.entries.shift();
    tracker.index = tracker.entries.length - 1;
    tracker.currentPath = location;
    saveTracker(tracker);
    setAvailability(getAvailability(tracker));
  }, [location]);

  return availability;
}
