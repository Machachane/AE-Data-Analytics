import { gunzip } from "node:zlib";
import { promisify } from "node:util";
import { GetEngineProfileResponse, type EngineProfileDataset } from "@workspace/api-zod";
import { db, engineProfilesTable } from "@workspace/db";
import { asc, eq } from "drizzle-orm";
import { activeAnalyticsRelease, releaseMetadata } from "./analytics-data";
import { ObjectStorageService } from "./objectStorage";

const unzip = promisify(gunzip);
let loading: Promise<EngineProfileDataset> | undefined;
let activeLoading: { id: number; promise: Promise<EngineProfileDataset> } | undefined;

export async function engineProfile(): Promise<EngineProfileDataset> {
  const release = await activeAnalyticsRelease("engine-profile");
  if (release) {
    if (activeLoading?.id !== release.id) {
      activeLoading = { id: release.id, promise: (async () => {
        const metadata = releaseMetadata<{ notes?: string[] }>(release);
        const rows = await db.select().from(engineProfilesTable)
          .where(eq(engineProfilesTable.importId, release.id)).orderBy(asc(engineProfilesTable.sourceOrdinal));
        const data = GetEngineProfileResponse.parse({
          source: release.sourceName, sheet: release.sourceSheet, notes: metadata.notes ?? [],
          rows: rows.map((row) => ({
            id: row.sourceRowId, aircraftManufacturer: row.aircraftManufacturer, aircraftType: row.aircraftType,
            aircraftModel: row.aircraftModel, engineManufacturer: row.engineManufacturer, engineFamily: row.engineFamily,
            engineVariant: row.engineVariant, comment: row.comment, certificationDate: row.certificationDate,
            faaTcdsHolder: row.faaTcdsHolder, thrust: row.thrust, thrustNotes: row.thrustNotes,
            soleSupplier: row.soleSupplier, competingEngineType: row.competingEngineType,
          })),
        });
        return data;
      })().catch((error) => { if (activeLoading?.id === release.id) activeLoading = undefined; throw error; }) };
    }
    return activeLoading.promise;
  }
  if (!loading) {
    loading = (async () => {
      const file = await new ObjectStorageService().getObjectEntityFile("/objects/analytics/engine-profile.json.gz");
      const [compressed] = await file.download();
      const data = GetEngineProfileResponse.parse(JSON.parse((await unzip(compressed)).toString("utf8")));
      if (data.sheet !== "ENGINE_PROFILE" || !data.rows.length ||
          new Set(data.rows.map(r => r.id)).size !== data.rows.length) {
        throw new Error("Invalid or empty engine profile snapshot");
      }
      return data;
    })().catch(error => { loading = undefined; throw error; });
  }
  return loading;
}
