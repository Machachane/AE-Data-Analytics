import {
  activeAnalyticsDatasetReleasesTable, analyticsDatasetImportsTable,
  deliveryRecordsTable, db, orderRecordsTable,
} from "@workspace/db";
import { asc, eq } from "drizzle-orm";

export type ActiveAnalyticsRelease = {
  id: number;
  module: string;
  sourceName: string;
  sourceSheet: string | null;
  dataAsOf: string | null;
  metadata: Record<string, unknown>;
};

const activeCache = new Map<string, { expiresAt: number; release: ActiveAnalyticsRelease | null }>();

/** The active pointer is checked briefly cached so a monthly switch becomes visible without an API restart. */
export async function activeAnalyticsRelease(module: string): Promise<ActiveAnalyticsRelease | null> {
  const cached = activeCache.get(module);
  if (cached && cached.expiresAt > Date.now()) return cached.release;
  const [row] = await db.select({
    id: analyticsDatasetImportsTable.id,
    module: analyticsDatasetImportsTable.module,
    sourceName: analyticsDatasetImportsTable.sourceName,
    sourceSheet: analyticsDatasetImportsTable.sourceSheet,
    dataAsOf: analyticsDatasetImportsTable.dataAsOf,
    metadata: analyticsDatasetImportsTable.metadata,
  }).from(activeAnalyticsDatasetReleasesTable)
    .innerJoin(analyticsDatasetImportsTable, eq(activeAnalyticsDatasetReleasesTable.importId, analyticsDatasetImportsTable.id))
    .where(eq(activeAnalyticsDatasetReleasesTable.module, module)).limit(1);
  const release = row ?? null;
  activeCache.set(module, { expiresAt: Date.now() + 2000, release });
  return release;
}

export function releaseMetadata<T extends Record<string, unknown>>(release: ActiveAnalyticsRelease): T {
  return release.metadata as T;
}

export function metadataDimensions(metadata: Record<string, unknown>, expected: number): string[][] {
  const dimensions = metadata.dimensions;
  if (!Array.isArray(dimensions) || dimensions.length !== expected ||
      dimensions.some((column) => !Array.isArray(column) || column.some((value) => typeof value !== "string"))) {
    throw new Error("Active analytics release has invalid dimension metadata");
  }
  return dimensions as string[][];
}

export function dimensionIndexMaps(dimensions: string[][]) {
  return dimensions.map((column) => {
    const indexes = new Map<string, number>();
    column.forEach((value, index) => {
      if (!indexes.has(value)) indexes.set(value, index);
    });
    return indexes;
  });
}

export function dimensionId(indexes: Map<string, number>[], column: number, value: string): number {
  const id = indexes[column].get(value);
  if (id === undefined) throw new Error(`Active release row value is missing from dimension ${column}`);
  return id;
}

type OrdersOrDeliveriesRelease = {
  importId: number;
  source: string;
  sheet: string;
  minDate: string | null;
  maxDate: string | null;
  rows: Array<{
    id: number;
    customer: string;
    country: string;
    region: string;
    model: string;
    engine: string;
    date: string;
    quantity: number;
    manufacturer: string;
  }>;
};
const ordersDeliveriesCache = new Map<"orders" | "deliveries", { id: number; promise: Promise<OrdersOrDeliveriesRelease> }>();

async function activeOrdersOrDeliveries(module: "orders" | "deliveries"): Promise<OrdersOrDeliveriesRelease | null> {
  const release = await activeAnalyticsRelease(module);
  if (!release) return null;
  const cached = ordersDeliveriesCache.get(module);
  if (cached?.id === release.id) return cached.promise;
  const promise = (async (): Promise<OrdersOrDeliveriesRelease> => {
    const rows = module === "orders"
      ? await db.select().from(orderRecordsTable).where(eq(orderRecordsTable.importId, release.id)).orderBy(asc(orderRecordsTable.sourceOrdinal))
      : await db.select().from(deliveryRecordsTable).where(eq(deliveryRecordsTable.importId, release.id)).orderBy(asc(deliveryRecordsTable.sourceOrdinal));
    const metadata = releaseMetadata<{ source?: string; sheet?: string; minDate?: string; maxDate?: string }>(release);
    return {
      importId: release.id,
      source: metadata.source ?? release.sourceName,
      sheet: metadata.sheet ?? release.sourceSheet ?? "",
      minDate: metadata.minDate ?? null,
      maxDate: metadata.maxDate ?? null,
      rows: rows.map((row) => ({
        id: row.sourceOrdinal + 1, customer: row.customer, country: row.country,
        region: row.region, model: row.model, engine: row.engine, date: row.eventDate,
        quantity: row.quantity, manufacturer: row.manufacturer,
      })),
    };
  })().catch((error) => {
    if (ordersDeliveriesCache.get(module)?.id === release.id) ordersDeliveriesCache.delete(module);
    throw error;
  });
  ordersDeliveriesCache.set(module, { id: release.id, promise });
  return promise;
}

export const activeDeliveries = () => activeOrdersOrDeliveries("deliveries");
export const activeOrders = () => activeOrdersOrDeliveries("orders");
