import assert from "node:assert/strict";
import { AssistantController, MODULE_KEYS, moduleFromPath, sanitizeFilters, type ModuleSlug, type FilterMap } from "./assistant-controller";
import { filterMarketRows, marketRanges, type MarketFilters } from "./market-rates";
import { applyFilters as filterDeliveries, rank as rankDeliveries, type Filters as DeliveryFilters } from "./deliveries";
import type { MarketRateRecord } from "@workspace/api-client-react";

let current: ModuleSlug | null = "market-value-lease-rates";
const navigations: string[] = [], urls: (FilterMap | null)[] = [];
const controller = new AssistantController({
  navigate: path => { navigations.push(path); current = moduleFromPath(path); },
  currentModule: () => current,
  writeUrl: filters => urls.push(filters),
  pendingTimeoutMs: 30, settleMs: 0,
});
let state: MarketFilters = { manufacturer: [], aircraftType: [], vintage: [] };
const base: MarketFilters = { manufacturer: [], aircraftType: [], vintage: [] };
let calls = 0;
const registerMarket = (ready = true) => controller.register("market-value-lease-rates", {
  ready, json: JSON.stringify(state), apply: s => { calls++; state = { ...base, ...s } as MarketFilters; },
});
registerMarket(false);
const queued = controller.applyAction("market-value-lease-rates", { manufacturer: "Airbus" });
assert.equal(calls, 0);
registerMarket();
assert.equal((await queued).ok, true);
assert.deepEqual(state.manufacturer, ["Airbus"]);
assert.equal(calls, 1);
assert.equal(navigations.length, 0, "Same module must not navigate or reload");
registerMarket();
assert.equal(calls, 1, "Re-registering must not replay actions");
assert.deepEqual(controller.getLive()?.filters.manufacturer, ["Airbus"]);

// The real chart filtering/range helpers respond to the same changed native state.
const rows: MarketRateRecord[] = [
  { id: 1, manufacturer: "Airbus", aircraftType: "A320neo", vintage: 2020, marketValue: 45, leaseRateLow: 0.2, leaseRateHigh: 0.3,
    aircraftRole: "Passenger", marketGroup: "", family: "", technology: "", icao1: "", icao2: "" },
  { id: 2, manufacturer: "Boeing", aircraftType: "737 MAX", vintage: 2020, marketValue: 50, leaseRateLow: 0.25, leaseRateHigh: 0.35,
    aircraftRole: "Passenger", marketGroup: "", family: "", technology: "", icao1: "", icao2: "" },
];
assert.deepEqual(marketRanges(filterMarketRows(rows, state), "market").map(r => r.name), ["A320neo"]);
await controller.applyAction("market-value-lease-rates", { manufacturer: ["Airbus", "Boeing"] });
assert.equal(marketRanges(filterMarketRows(rows, state), "market").length, 2);
await controller.applyAction("market-value-lease-rates", {});
assert.deepEqual(state, base, "Full reset must clear all omitted dimensions");
registerMarket();
await new Promise(r => setTimeout(r, 2));
state = { ...base, vintage: ["2020"] }; registerMarket();
assert.equal(urls.at(-1), null, "Manual changes clear stale assistant URLs");

let engineCalls = 0, engine: FilterMap = {};
const cross = controller.applyAction("engine-profile", JSON.stringify({ engineManufacturer: "General Electric" }));
assert.equal(navigations.at(-1), "/engine-profile");
controller.register("engine-profile", { ready: false, json: "{}", apply: s => { engineCalls++; engine = s; } });
assert.equal(engineCalls, 0);
controller.register("engine-profile", { ready: true, json: "{}", apply: s => { engineCalls++; engine = s; } });
assert.equal((await cross).ok, true);
assert.deepEqual(engine.engineManufacturer, ["General Electric"]);
assert.equal(engineCalls, 1);
controller.flush("engine-profile"); assert.equal(engineCalls, 1);

controller.register("engine-profile", { ready: true, json: "{}", apply: () => false });
assert.equal((await controller.applyAction("engine-profile", {})).ok, false);
assert.equal((await controller.applyAction("unknown-module", {})).ok, false);
assert.equal((await controller.applyAction("engine-profile", "invalid JSON")).ok, false);
const old = controller.applyAction("orders", {});
const newer = controller.applyAction("deliveries", {});
assert.equal((await old).ok, false);
controller.register("deliveries", { ready: true, json: "{}", apply: () => undefined });
assert.equal((await newer).ok, true);
const timeout = await controller.applyAction("jurisdiction-risk", {});
assert.equal(timeout.ok, false);
assert.equal(controller.getPending(), null);
for (const module of Object.keys(MODULE_KEYS) as ModuleSlug[]) {
  assert.deepEqual(sanitizeFilters(module, { arbitrary: "ignored" }), {});
}
// All charts consume the same selected rows, not merely an adjusted date range.
const selectedCustomers = ["Customer A", "Customer B", "Customer C", "Customer D", "Customer E"];
let deliveryFilters: DeliveryFilters = { from: "2026-01-01", to: "2026-12-31", customer: [], manufacturer: [], model: [], region: [] };
current = "deliveries";
controller.register("deliveries", { ready: true, json: JSON.stringify(deliveryFilters), apply: (s) => {
  deliveryFilters = { ...deliveryFilters, ...s, customer: s.customer ?? [] } as DeliveryFilters;
} });
assert.equal((await controller.applyAction("deliveries", { from: "2026-01-01", to: "2026-12-31", customer: selectedCustomers })).ok, true);
const deliveryRows = [...selectedCustomers, "Customer F"].map((customer, id) => ({
  id, customer, date: "2026-06-01", quantity: 10 - id, model: "A320", manufacturer: "Airbus", region: "Europe", country: "", engine: "",
}));
const chartRows = filterDeliveries(deliveryRows, deliveryFilters);
assert.equal(chartRows.length, 5);
assert.deepEqual(rankDeliveries(chartRows, "customer").map(item => item.name), selectedCustomers);
assert.ok(!chartRows.some(row => row.customer === "Customer F"));
assert.deepEqual(sanitizeFilters("airline-financials", { metricIds: [0, 22], period: "" }), { metricIds: "0,22", period: "" });

// Workspace snapshots retain selections from modules after their tabs are left, then restore all saved tabs.
let workspaceCurrent: ModuleSlug | null = "summary";
let workspaceController!: AssistantController;
const workspaceStates = new Map<ModuleSlug, FilterMap>([
  ["summary", { country: "United Kingdom", airline: "Air Example" }],
  ["deliveries", { from: "2026-01-01", to: "2026-12-31", customer: ["Customer A"], region: [], model: [], manufacturer: [] }],
  ["orders", { from: "2026-02-01", to: "2026-11-30", customer: [], region: ["Europe"], model: [], manufacturer: [] }],
  ["emissions", { date: "2026-06-01", msn: "12345", icao: "", airline: "", engine: "" }],
]);
const workspaceNavigations: string[] = [];
const registerWorkspaceModule = (module: ModuleSlug) => {
  const register = () => workspaceController.register(module, {
    ready: true,
    json: JSON.stringify(workspaceStates.get(module) ?? {}),
    apply: (selection) => {
      workspaceStates.set(module, { ...(workspaceStates.get(module) ?? {}), ...selection });
      queueMicrotask(register);
      return true;
    },
  });
  register();
};
workspaceController = new AssistantController({
  navigate: path => {
    workspaceNavigations.push(path);
    const next = moduleFromPath(path);
    if (next) { workspaceCurrent = next; registerWorkspaceModule(next); }
  },
  currentModule: () => workspaceCurrent,
  pendingTimeoutMs: 100,
  settleMs: 0,
});
registerWorkspaceModule("summary");
registerWorkspaceModule("deliveries");
registerWorkspaceModule("orders");
registerWorkspaceModule("emissions");
const workspaceSnapshot = workspaceController.getWorkspaceFilters();
assert.deepEqual(Object.keys(workspaceSnapshot), ["summary", "deliveries", "orders", "emissions"]);
workspaceStates.set("summary", { country: "", airline: "" });
workspaceStates.set("deliveries", { from: "", to: "", customer: [], region: [], model: [], manufacturer: [] });
workspaceStates.set("orders", { from: "", to: "", customer: [], region: [], model: [], manufacturer: [] });
workspaceStates.set("emissions", { date: "", msn: "", icao: "", airline: "", engine: "" });
workspaceCurrent = "orders";
registerWorkspaceModule("orders");
const workspaceRestore = await workspaceController.applyWorkspaceAction(workspaceSnapshot);
assert.equal(workspaceRestore.ok, true);
assert.equal(workspaceRestore.modules.length, 4);
assert.deepEqual(workspaceStates.get("summary")?.country, "United Kingdom");
assert.deepEqual(workspaceStates.get("deliveries")?.customer, ["Customer A"]);
assert.deepEqual(workspaceStates.get("orders")?.region, ["Europe"]);
assert.deepEqual(workspaceStates.get("emissions")?.msn, "12345");
assert.equal(workspaceCurrent, "orders", "Restoring workspace returns to the active tab");
assert.ok(workspaceNavigations.length >= 3, "Restoring tabs navigates through saved modules");
workspaceController.unregister("deliveries");
workspaceCurrent = "deliveries";
workspaceStates.set("deliveries", { from: "", to: "", customer: [], region: [], model: [], manufacturer: [] });
registerWorkspaceModule("deliveries");
await new Promise(resolve => setTimeout(resolve, 0));
assert.deepEqual(workspaceStates.get("deliveries")?.customer, ["Customer A"], "Selections remain restored when revisiting a dashboard tab");
process.stdout.write("PASS: cross-tab snapshots, restore navigation, persistent tab state, controller validation and all-module allowlists\n");
