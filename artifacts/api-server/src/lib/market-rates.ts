import { gunzip } from "node:zlib";
import { promisify } from "node:util";
import { asc, eq } from "drizzle-orm";
import { GetMarketRatesResponse, type MarketRatesDataset } from "@workspace/api-zod";
import { createHash } from "node:crypto";
import { db, marketRateFeedbackCasesTable, marketValuationsTable } from "@workspace/db";
import { activeAnalyticsRelease, releaseMetadata } from "./analytics-data";
import { ObjectStorageService } from "./objectStorage";

const unzip = promisify(gunzip);
let loading: Promise<MarketRatesDataset> | undefined;
let activeLoading: { id: number; promise: Promise<MarketRatesDataset> } | undefined;
let identityById = new Map<number, string>();

function marketRecordKeys(rows: MarketRatesDataset["rows"]) {
  const occurrences = new Map<string, number>();
  const identities = new Map<number, string>();
  for (const row of rows) {
    const digest = createHash("sha256").update(JSON.stringify([
      row.vintage, row.manufacturer, row.aircraftType, row.aircraftRole, row.marketGroup,
      row.family, row.technology, row.icao1, row.icao2,
    ])).digest("hex");
    const occurrence = occurrences.get(digest) ?? 0;
    occurrences.set(digest, occurrence + 1);
    identities.set(row.id, `${digest}:${occurrence}`);
  }
  return identities;
}

/** Small, immutable imported snapshot; all 702 records are available for linked client filters. */
export async function marketRates(): Promise<MarketRatesDataset> {
  const release = await activeAnalyticsRelease("market-value-lease-rates");
  let snapshot: MarketRatesDataset;
  if (release) {
    if (activeLoading?.id !== release.id) {
      activeLoading = { id: release.id, promise: (async () => {
        const metadata = releaseMetadata<{ notes?: string[] }>(release);
        const records = await db.select().from(marketValuationsTable)
          .where(eq(marketValuationsTable.importId, release.id)).orderBy(asc(marketValuationsTable.sourceOrdinal));
        const result = GetMarketRatesResponse.parse({
          source: release.sourceName, sheet: release.sourceSheet, notes: metadata.notes ?? [],
          rows: records.map((row) => ({
            id: row.sourceRowId, vintage: row.vintage, manufacturer: row.manufacturer, aircraftType: row.aircraftType,
            aircraftRole: row.aircraftRole, marketGroup: row.marketGroup, family: row.family, technology: row.technology,
            icao1: row.icao1, icao2: row.icao2, marketValue: row.marketValue,
            leaseRateLow: row.leaseRateLow, leaseRateHigh: row.leaseRateHigh,
          })),
        });
        if (result.sheet !== "MARKET_VALUE_LEASE_RATES" || !result.rows.length) throw new Error("Invalid database market-rate release");
        identityById = new Map(records.map((row) => [row.sourceRowId, row.sourceRecordKey]));
        return result;
      })().catch((error) => { if (activeLoading?.id === release.id) activeLoading = undefined; throw error; }) };
    }
    snapshot = await activeLoading.promise;
  } else {
    if (!loading) {
      loading = (async () => {
        const file = await new ObjectStorageService().getObjectEntityFile("/objects/analytics/market-value-lease-rates.json.gz");
        const [compressed] = await file.download();
        const data = GetMarketRatesResponse.parse(JSON.parse((await unzip(compressed)).toString("utf8")));
        if (data.sheet !== "MARKET_VALUE_LEASE_RATES" || !data.rows.length || new Set(data.rows.map(r => r.id)).size !== data.rows.length) {
          throw new Error("Invalid or empty market value / lease rates snapshot");
        }
        identityById = marketRecordKeys(data.rows);
        return data;
      })().catch(error => { loading = undefined; throw error; });
    }
    snapshot = await loading;
  }
  const approved = await db.select({
    recordId: marketRateFeedbackCasesTable.recordId,
    recordKey: marketRateFeedbackCasesTable.recordKey,
    proposedValues: marketRateFeedbackCasesTable.proposedValues,
  }).from(marketRateFeedbackCasesTable)
    .where(eq(marketRateFeedbackCasesTable.status, "approved"))
    .orderBy(asc(marketRateFeedbackCasesTable.reviewedAt), asc(marketRateFeedbackCasesTable.id));
  if (!approved.length) return snapshot;
  const updates = new Map<string, Partial<MarketRatesDataset["rows"][number]>>();
  const legacyUpdates = new Map<number, Partial<MarketRatesDataset["rows"][number]>>();
  for (const item of approved) {
    const target = item.recordKey ? updates : legacyUpdates;
    const key = item.recordKey ?? item.recordId;
    const current = target.get(key as never) ?? {};
    if (Object.hasOwn(item.proposedValues, "leaseRateHigh")) current.leaseRateHigh = item.proposedValues.leaseRateHigh ?? null;
    if (Object.hasOwn(item.proposedValues, "leaseRateLow")) current.leaseRateLow = item.proposedValues.leaseRateLow ?? null;
    if (Object.hasOwn(item.proposedValues, "marketValue")) current.marketValue = item.proposedValues.marketValue ?? null;
    target.set(key as never, current);
  }
  return {
    ...snapshot,
    rows: snapshot.rows.map(row => {
      const values = updates.get(identityById.get(row.id) ?? "") ?? legacyUpdates.get(row.id);
      return values ? { ...row, ...values } : row;
    }),
  };
}

export async function marketRateIdentity(id: number) {
  await marketRates();
  const release = await activeAnalyticsRelease("market-value-lease-rates");
  return { recordKey: identityById.get(id) ?? null, sourceImportId: release?.id ?? null };
}
