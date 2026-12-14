import { gunzip } from "node:zlib";
import { promisify } from "node:util";
import { GetJurisdictionRiskResponse, type JurisdictionRiskDataset } from "@workspace/api-zod";
import { asc, eq } from "drizzle-orm";
import { db, jurisdictionRiskScoresTable } from "@workspace/db";
import { activeAnalyticsRelease, releaseMetadata } from "./analytics-data";
import { ObjectStorageService } from "./objectStorage";

const unzip = promisify(gunzip);
let loading: Promise<JurisdictionRiskDataset> | undefined;
let activeLoading: { id: number; promise: Promise<JurisdictionRiskDataset> } | undefined;
export async function jurisdictionRisk(): Promise<JurisdictionRiskDataset> {
  const release = await activeAnalyticsRelease("jurisdiction-risk");
  if (release) {
    if (activeLoading?.id !== release.id) {
      activeLoading = { id: release.id, promise: (async () => {
        const metadata = releaseMetadata<{ notes?: string[]; mapGeography: string; coordinateSource?: string }>(release);
        const rows = await db.select().from(jurisdictionRiskScoresTable)
          .where(eq(jurisdictionRiskScoresTable.importId, release.id)).orderBy(asc(jurisdictionRiskScoresTable.sourceOrdinal));
        const data = GetJurisdictionRiskResponse.parse({
          source: release.sourceName, sheet: release.sourceSheet, notes: metadata.notes ?? [],
          coordinateSource: metadata.coordinateSource ?? "", mapGeography: metadata.mapGeography,
          rows: rows.map((row) => ({
            id: row.sourceId, country: row.country, jurisdictionType: row.jurisdictionType,
            deregistrationScore: row.deregistrationScore, repossessionScore: row.repossessionScore,
            repossessionOverallScore: row.repossessionOverallScore, repossessionCategory: row.repossessionCategory,
            lawCompliance: row.lawCompliance, region: row.region, alpha3: row.alpha3,
            latitude: row.latitude, longitude: row.longitude, contributorIds: row.contributorIds,
          })),
        });
        const geography = JSON.parse(data.mapGeography);
        if (geography.type !== "FeatureCollection" || !Array.isArray(geography.features) || !geography.features.length) {
          throw new Error("Invalid jurisdiction map geography");
        }
        return data;
      })().catch((error) => { if (activeLoading?.id === release.id) activeLoading = undefined; throw error; }) };
    }
    return activeLoading.promise;
  }
  if (!loading) {
    loading = (async () => {
      const file = await new ObjectStorageService().getObjectEntityFile("/objects/analytics/jurisdiction-risk.json.gz");
      const [compressed] = await file.download();
      const data = GetJurisdictionRiskResponse.parse(JSON.parse((await unzip(compressed)).toString("utf8")));
      if (data.sheet !== "JURISDICTION_RISK_ANALYSIS" || !data.rows.length ||
          new Set(data.rows.map(r => r.id)).size !== data.rows.length) {
        throw new Error("Invalid or empty jurisdiction risk snapshot");
      }
      const geography = JSON.parse(data.mapGeography);
      if (geography.type !== "FeatureCollection" || !Array.isArray(geography.features) || !geography.features.length) {
        throw new Error("Invalid jurisdiction map geography");
      }
      return data;
    })().catch(error => { loading = undefined; throw error; });
  }
  return loading;
}
