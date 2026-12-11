import { gunzip } from "node:zlib";
import { promisify } from "node:util";
import { asc, eq } from "drizzle-orm";
import { GetMarketRatesResponse, type MarketRatesDataset } from "@workspace/api-zod";
import { db, marketRateFeedbackCasesTable } from "@workspace/db";
import { ObjectStorageService } from "./objectStorage";

const unzip = promisify(gunzip);
let loading: Promise<MarketRatesDataset> | undefined;

/** Small, immutable imported snapshot; all 702 records are available for linked client filters. */
export async function marketRates(): Promise<MarketRatesDataset> {
  if (!loading) {
    loading = (async () => {
      const file = await new ObjectStorageService().getObjectEntityFile("/objects/analytics/market-value-lease-rates.json.gz");
      const [compressed] = await file.download();
      const data = GetMarketRatesResponse.parse(JSON.parse((await unzip(compressed)).toString("utf8")));
      if (data.sheet !== "MARKET_VALUE_LEASE_RATES" || !data.rows.length || new Set(data.rows.map(r => r.id)).size !== data.rows.length) {
        throw new Error("Invalid or empty market value / lease rates snapshot");
      }
      return data;
    })().catch(error => { loading = undefined; throw error; });
  }
  const snapshot = await loading;
  const approved = await db.select({
    recordId: marketRateFeedbackCasesTable.recordId,
    proposedValues: marketRateFeedbackCasesTable.proposedValues,
  }).from(marketRateFeedbackCasesTable)
    .where(eq(marketRateFeedbackCasesTable.status, "approved"))
    .orderBy(asc(marketRateFeedbackCasesTable.reviewedAt), asc(marketRateFeedbackCasesTable.id));
  if (!approved.length) return snapshot;
  const updates = new Map<number, Partial<MarketRatesDataset["rows"][number]>>();
  for (const item of approved) {
    const current = updates.get(item.recordId) ?? {};
    if (Object.hasOwn(item.proposedValues, "leaseRateHigh")) current.leaseRateHigh = item.proposedValues.leaseRateHigh ?? null;
    if (Object.hasOwn(item.proposedValues, "leaseRateLow")) current.leaseRateLow = item.proposedValues.leaseRateLow ?? null;
    if (Object.hasOwn(item.proposedValues, "marketValue")) current.marketValue = item.proposedValues.marketValue ?? null;
    updates.set(item.recordId, current);
  }
  return {
    ...snapshot,
    rows: snapshot.rows.map(row => {
      const values = updates.get(row.id);
      return values ? { ...row, ...values } : row;
    }),
  };
}
