import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { gunzipSync } from "node:zlib";
import { eq, isNull } from "drizzle-orm";
import {
  activeAnalyticsDatasetReleasesTable,
  analyticsDatasetImportIssuesTable,
  analyticsDatasetImportsTable,
  aviationFinanceAnalysisValuesTable,
  aviationFinanceDealsTable,
  db,
  engineProfilesTable,
  jurisdictionRiskScoresTable,
  marketRateFeedbackCasesTable,
  marketValuationsTable,
  pool,
  registryCorrectionCasesTable,
} from "@workspace/db";
import { logger } from "../lib/logger";
import { ObjectStorageService, objectStorageClient } from "../lib/objectStorage";

const execFileAsync = promisify(execFile);
type JsonObject = Record<string, any>;
type SourceKey = "master" | "fleet" | "mla" | "borrower" | "analyses";

const ALL_MODULES = [
  "deliveries",
  "orders",
  "aircraft-utilisation",
  "aircraft-registry",
  "summary-country-map",
  "emissions",
  "airline-financials",
  "aviation-finance",
  "market-value-lease-rates",
  "engine-profile",
  "jurisdiction-risk",
] as const;
type ModuleName = typeof ALL_MODULES[number];

const MODULE_ARCHIVE_KEY: Record<ModuleName, SourceKey> = {
  deliveries: "master",
  orders: "master",
  "aircraft-utilisation": "fleet",
  "aircraft-registry": "fleet",
  "summary-country-map": "fleet",
  emissions: "master",
  "airline-financials": "master",
  "aviation-finance": "mla",
  "market-value-lease-rates": "master",
  "engine-profile": "master",
  "jurisdiction-risk": "master",
};

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../");
const output = (...parts: string[]) => path.join(root, ...parts);

function cliFlag(name: string): string | null {
  const prefix = `--${name}=`;
  const match = process.argv.find((arg) => arg.startsWith(prefix));
  return match ? match.slice(prefix.length) : null;
}

const asOf = cliFlag("as-of");
if (asOf && !/^\d{4}-\d{2}-\d{2}$/.test(asOf)) {
  throw new Error("--as-of must use YYYY-MM-DD");
}
const shouldExtract = process.argv.includes("--extract");
const reimportIdRaw = cliFlag("reimport-id");
const reimportId = reimportIdRaw ? Number(reimportIdRaw) : null;
if (reimportIdRaw && (!Number.isInteger(reimportId) || (reimportId ?? 0) <= 0)) {
  throw new Error("--reimport-id must be a positive integer");
}

const modulesFlag = cliFlag("modules");
let selectedModules: ModuleName[] = modulesFlag
  ? modulesFlag.split(",").map((item) => item.trim()).filter(Boolean) as ModuleName[]
  : [...ALL_MODULES];
for (const mod of selectedModules) {
  if (!ALL_MODULES.includes(mod)) {
    throw new Error(`Unknown module "${mod}". Allowed: ${ALL_MODULES.join(", ")}`);
  }
}
if (selectedModules.includes("aircraft-registry") && !selectedModules.includes("summary-country-map")) {
  selectedModules.push("summary-country-map");
} else if (selectedModules.includes("summary-country-map") && !selectedModules.includes("aircraft-registry")) {
  selectedModules.push("aircraft-registry");
}

const sourcePaths: Record<SourceKey, string> = {
  master: path.resolve(root, cliFlag("master") ?? "attached_assets/MASTER_DATABASE_1795046063303.xlsx"),
  fleet: path.resolve(root, cliFlag("fleet") ?? "attached_assets/AIRCRAFT_REGISTRY_FLEET_DATA_FINAL_1794422133761.csv"),
  mla: path.resolve(root, cliFlag("mla") ?? "attached_assets/MLA_CM_CO_MERGED_1794903647939.xlsx"),
  borrower: path.resolve(root, cliFlag("borrower") ?? "attached_assets/BORROWER_transposed_1794903280927.xlsx"),
  analyses: path.resolve(root, cliFlag("analyses") ?? "attached_assets/Aviation_Analyses_1794423357544.xlsx"),
};

const stableKey = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const textAt = (dimensions: string[][], column: number, id: number) => {
  const value = dimensions[column]?.[id];
  if (typeof value !== "string") throw new Error(`Invalid encoded dimension ${column}:${id}`);
  return value;
};
const normalizedDuplicateKeys = (values: unknown[]) => {
  const occurrences = new Map<string, number>();
  return values.map((value) => {
    const base = stableKey(value);
    const occurrence = occurrences.get(base) ?? 0;
    occurrences.set(base, occurrence + 1);
    return `${base}:${occurrence}`;
  });
};

async function readJson(filePath: string, compressed = false): Promise<JsonObject> {
  const bytes = await readFile(filePath);
  return JSON.parse((compressed ? gunzipSync(bytes) : bytes).toString("utf8")) as JsonObject;
}

function storageLocation() {
  const directory = new ObjectStorageService().getPrivateObjectDir().replace(/^\/+/, "");
  const slash = directory.indexOf("/");
  if (slash < 1) throw new Error("Private object directory is not configured correctly");
  return {
    bucket: objectStorageClient.bucket(directory.slice(0, slash)),
    prefix: directory.slice(slash + 1).replace(/\/+$/, ""),
  };
}

async function archiveFile(
  localPath: string,
  archiveRun: string,
): Promise<{ objectPath: string; fileName: string; sha256: string }> {
  await access(localPath);
  const location = storageLocation();
  const fileName = path.basename(localPath);
  const objectName = `${location.prefix}/analytics/source-archive/${archiveRun}/${fileName}`;
  const hash = createHash("sha256");
  const tap = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      hash.update(chunk);
      callback(null, chunk);
    },
  });
  await pipeline(
    createReadStream(localPath),
    tap,
    location.bucket.file(objectName).createWriteStream({
      resumable: true,
      metadata: {
        contentType: fileName.endsWith(".csv")
          ? "text/csv"
          : "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        cacheControl: "private, max-age=0",
      },
    }),
  );
  return {
    objectPath: `/objects/analytics/source-archive/${archiveRun}/${fileName}`,
    fileName,
    sha256: hash.digest("hex"),
  };
}

async function downloadArchivedFile(
  objectPath: string,
  expectedSha256: string | null,
  destPath: string,
): Promise<void> {
  const file = await new ObjectStorageService().getObjectEntityFile(objectPath);
  const hash = createHash("sha256");
  const tap = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      hash.update(chunk);
      callback(null, chunk);
    },
  });
  await pipeline(file.createReadStream(), tap, createWriteStream(destPath));
  const actual = hash.digest("hex");
  if (expectedSha256 && actual !== expectedSha256) {
    throw new Error(`Archived file integrity check failed: expected ${expectedSha256}, got ${actual}`);
  }
}

async function runExtractor(script: string, args: string[], sourcePath?: string) {
  logger.info({ script, args, sourcePath }, "Running source extractor");
  await execFileAsync("python3", [output("scripts", script), ...args], {
    cwd: root,
    env: sourcePath ? { ...process.env, ANALYTICS_SOURCE_PATH: sourcePath } : process.env,
    maxBuffer: 20 * 1024 * 1024,
  });
}

async function extractSelectedModules(modules: ModuleName[]) {
  const set = new Set(modules);
  if (set.has("deliveries")) await runExtractor("extract-deliveries.py", ["--sheet", "OD_DELIVERIES"], sourcePaths.master);
  if (set.has("orders")) await runExtractor("extract-deliveries.py", ["--sheet", "OD_ORDERS"], sourcePaths.master);
  if (set.has("aircraft-utilisation")) await runExtractor("extract-utilisation.py", [], sourcePaths.fleet);
  if (set.has("aircraft-registry")) await runExtractor("extract-registry.py", [], sourcePaths.fleet);
  if (set.has("summary-country-map")) await runExtractor("extract-summary-countries.py", [], sourcePaths.fleet);
  if (set.has("emissions")) await runExtractor("extract-emissions.py", [], sourcePaths.master);
  if (set.has("airline-financials")) await runExtractor("extract-airline-financials.py", [], sourcePaths.master);
  if (set.has("aviation-finance")) {
    await runExtractor("extract-finance.py", [
      "--mla", sourcePaths.mla,
      "--borrowers", sourcePaths.borrower,
      "--analyses", sourcePaths.analyses,
    ]);
  }
  if (set.has("market-value-lease-rates")) await runExtractor("extract-market-rates.py", [], sourcePaths.master);
  if (set.has("engine-profile")) await runExtractor("extract-engine-profile.py", [], sourcePaths.master);
  if (set.has("jurisdiction-risk")) await runExtractor("extract-jurisdiction-risk.py", [], sourcePaths.master);
}

const archiveRun = `${new Date().toISOString().slice(0, 10)}-${randomUUID()}`;
const archive = new Map<SourceKey, { objectPath: string; fileName: string; sha256: string }>();

async function startImport(config: {
  module: ModuleName;
  sourceName: string;
  sourceSheet?: string;
  archiveKey: SourceKey;
  expectedRows: number;
  metadata: JsonObject;
  minSourceDate?: string | null;
  maxSourceDate?: string | null;
}) {
  const archived = archive.get(config.archiveKey);
  const [created] = await db.insert(analyticsDatasetImportsTable).values({
    module: config.module,
    sourceName: config.sourceName,
    sourceSheet: config.sourceSheet ?? null,
    dataAsOf: asOf,
    loadMode: reimportId ? "reimport" : "full",
    status: "staging",
    archiveObjectPath: archived?.objectPath ?? null,
    archiveFileName: archived?.fileName ?? null,
    fileSha256: archived?.sha256 ?? null,
    expectedRows: config.expectedRows,
    metadata: {
      ...config.metadata,
      archiveRun,
      ...(reimportId ? { reimportedFromImportId: reimportId } : {}),
      sourceArchive: Object.fromEntries(archive),
    },
    minSourceDate: config.minSourceDate ?? null,
    maxSourceDate: config.maxSourceDate ?? null,
  }).returning({ id: analyticsDatasetImportsTable.id });
  return created.id;
}

async function markImportFailed(importId: number, error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  const [current] = await db.select({ metadata: analyticsDatasetImportsTable.metadata })
    .from(analyticsDatasetImportsTable).where(eq(analyticsDatasetImportsTable.id, importId)).limit(1);
  await db.insert(analyticsDatasetImportIssuesTable).values({
    importId,
    severity: "error",
    message: message.slice(0, 4000),
  });
  await db.update(analyticsDatasetImportsTable).set({
    status: "failed",
    completedAt: new Date(),
    metadata: { ...(current?.metadata ?? {}), failure: message.slice(0, 4000) },
  }).where(eq(analyticsDatasetImportsTable.id, importId));
}

async function verifyRowCount(tableName: string, importId: number, expectedRows: number) {
  const { rows } = await pool.query<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM ${tableName} WHERE import_id = $1`,
    [importId],
  );
  const actual = Number(rows[0]?.count ?? 0);
  if (actual !== expectedRows) {
    throw new Error(`Row count mismatch for ${tableName}: expected ${expectedRows}, loaded ${actual}`);
  }
}

async function activateImport(
  module: ModuleName,
  importId: number,
  loadedRows: number,
  deleteOldRows: (oldImportId: number) => Promise<unknown>,
) {
  const [old] = await db.select({ importId: activeAnalyticsDatasetReleasesTable.importId })
    .from(activeAnalyticsDatasetReleasesTable)
    .where(eq(activeAnalyticsDatasetReleasesTable.module, module)).limit(1);
  await db.update(analyticsDatasetImportsTable)
    .set({ status: "validated", loadedRows })
    .where(eq(analyticsDatasetImportsTable.id, importId));
  await db.transaction(async (tx) => {
    await tx.insert(activeAnalyticsDatasetReleasesTable).values({ module, importId })
      .onConflictDoUpdate({
        target: activeAnalyticsDatasetReleasesTable.module,
        set: { importId, activatedAt: new Date() },
      });
    await tx.update(analyticsDatasetImportsTable)
      .set({ status: "published", completedAt: new Date() })
      .where(eq(analyticsDatasetImportsTable.id, importId));
    if (old && old.importId !== importId) {
      await tx.update(analyticsDatasetImportsTable)
        .set({ status: "superseded" })
        .where(eq(analyticsDatasetImportsTable.id, old.importId));
    }
  });
  if (old && old.importId !== importId) await deleteOldRows(old.importId);
}

async function batchUnnestInsert(
  total: number,
  batchSize: number,
  insertBatch: (start: number, end: number) => Promise<void>,
) {
  for (let start = 0; start < total; start += batchSize) {
    const end = Math.min(total, start + batchSize);
    await insertBatch(start, end);
  }
}

async function importDeliveriesOrOrders(module: "deliveries" | "orders") {
  const tableName = module === "deliveries" ? "delivery_records" : "order_records";
  const fileName = module === "deliveries" ? "deliveries.json" : "orders.json";
  const sourceSheet = module === "deliveries" ? "OD_DELIVERIES" : "OD_ORDERS";
  const dataset = await readJson(output("artifacts", "api-server", "data", fileName));
  const rows = dataset.rows as JsonObject[];
  if (!Array.isArray(rows) || !rows.length) throw new Error(`Missing ${module} rows`);
  const keys = normalizedDuplicateKeys(rows.map((row) => [
    row.customer, row.country, row.region, row.model, row.engine, row.date, row.quantity, row.manufacturer,
  ]));
  const importId = await startImport({
    module,
    sourceName: dataset.source ?? "MASTER_DATABASE.xlsx",
    sourceSheet,
    archiveKey: "master",
    expectedRows: rows.length,
    metadata: { source: dataset.source, sheet: dataset.sheet, minDate: dataset.minDate, maxDate: dataset.maxDate },
    minSourceDate: dataset.minDate ?? null,
    maxSourceDate: dataset.maxDate ?? null,
  });
  try {
    await batchUnnestInsert(rows.length, 5000, async (start, end) => {
      const ordinals: number[] = [], recordKeys: string[] = [], customers: string[] = [], countries: string[] = [];
      const regions: string[] = [], models: string[] = [], engines: string[] = [], dates: string[] = [];
      const quantities: number[] = [], manufacturers: string[] = [];
      for (let i = start; i < end; i++) {
        const r = rows[i];
        ordinals.push(i);
        recordKeys.push(keys[i]);
        customers.push(String(r.customer));
        countries.push(String(r.country));
        regions.push(String(r.region));
        models.push(String(r.model));
        engines.push(String(r.engine));
        dates.push(String(r.date));
        quantities.push(Number(r.quantity));
        manufacturers.push(String(r.manufacturer));
      }
      await pool.query(
        `INSERT INTO ${tableName} (
           import_id, source_ordinal, source_record_key, customer, country, region,
           model, engine, event_date, quantity, manufacturer
         )
         SELECT $1, * FROM unnest(
           $2::int[], $3::text[], $4::text[], $5::text[], $6::text[],
           $7::text[], $8::text[], $9::date[], $10::double precision[], $11::text[]
         )`,
        [importId, ordinals, recordKeys, customers, countries, regions, models, engines, dates, quantities, manufacturers],
      );
    });
    await verifyRowCount(tableName, importId, rows.length);
    await activateImport(module, importId, rows.length, (oldId) =>
      pool.query(`DELETE FROM ${tableName} WHERE import_id = $1`, [oldId]));
    logger.info({ module, importId, rows: rows.length }, "Published active analytics dataset");
  } catch (error) {
    await pool.query(`DELETE FROM ${tableName} WHERE import_id = $1`, [importId]);
    await markImportFailed(importId, error);
    throw error;
  }
}

async function importUtilisation() {
  const source = await readJson(output("generated-artifacts", "fleet-utilisation.json.gz"), true);
  const dimensions = source.dimensions as string[][];
  const rows = source.rows as Array<Array<number | null>>;
  if (!Array.isArray(dimensions) || dimensions.length !== 6 || !rows.length) {
    throw new Error("Invalid utilisation extract");
  }
  const months = dimensions[5].slice().sort();
  const importId = await startImport({
    module: "aircraft-utilisation",
    sourceName: source.source ?? "AIRCRAFT_REGISTRY_FLEET_DATA_FINAL.csv",
    archiveKey: "fleet",
    expectedRows: rows.length,
    metadata: { version: source.version, source: source.source, dimensions, rowCount: rows.length },
    minSourceDate: months[0] ?? null,
    maxSourceDate: months.at(-1) ?? null,
  });
  try {
    const occurrences = new Map<string, number>();
    await batchUnnestInsert(rows.length, 5000, async (start, end) => {
      const ordinals: number[] = [], recordKeys: string[] = [], operators: string[] = [], models: string[] = [];
      const msns: string[] = [], manufacturers: string[] = [], engines: string[] = [], sourceMonths: string[] = [];
      const monthlyHours: Array<number | null> = [], avgFcLtt: Array<number | null> = [];
      const hoursPerCycle: Array<number | null> = [], avgFhLtm: Array<number | null> = [], avgFcLtm: Array<number | null> = [];
      for (let i = start; i < end; i++) {
        const r = rows[i];
        const op = textAt(dimensions, 0, r[0] as number);
        const mod = textAt(dimensions, 1, r[1] as number);
        const msn = textAt(dimensions, 2, r[2] as number);
        const mfr = textAt(dimensions, 3, r[3] as number);
        const eng = textAt(dimensions, 4, r[4] as number);
        const mo = textAt(dimensions, 5, r[5] as number);
        const base = stableKey([op, mod, msn, mfr, eng, mo, r[6], r[7], r[8], r[9], r[10]]);
        const occ = occurrences.get(base) ?? 0;
        occurrences.set(base, occ + 1);
        ordinals.push(i);
        recordKeys.push(`${base}:${occ}`);
        operators.push(op);
        models.push(mod);
        msns.push(msn);
        manufacturers.push(mfr);
        engines.push(eng);
        sourceMonths.push(mo);
        monthlyHours.push(r[6]);
        avgFcLtt.push(r[7]);
        hoursPerCycle.push(r[8]);
        avgFhLtm.push(r[9]);
        avgFcLtm.push(r[10]);
      }
      await pool.query(
        `INSERT INTO utilisation_observations (
           import_id, source_ordinal, source_record_key, operator, aircraft_model, msn,
           aircraft_manufacturer, engine_master_series, source_month,
           monthly_hours_ttl, avg_fc_ltt, hours_per_cycle, avg_fh_ltm, avg_fc_ltm
         )
         SELECT $1, * FROM unnest(
           $2::int[], $3::text[], $4::text[], $5::text[], $6::text[],
           $7::text[], $8::text[], $9::date[],
           $10::double precision[], $11::double precision[], $12::double precision[],
           $13::double precision[], $14::double precision[]
         )`,
        [
          importId, ordinals, recordKeys, operators, models, msns, manufacturers, engines,
          sourceMonths, monthlyHours, avgFcLtt, hoursPerCycle, avgFhLtm, avgFcLtm,
        ],
      );
    });
    await verifyRowCount("utilisation_observations", importId, rows.length);
    await activateImport("aircraft-utilisation", importId, rows.length, (oldId) =>
      pool.query("DELETE FROM utilisation_observations WHERE import_id = $1", [oldId]));
    logger.info({ module: "aircraft-utilisation", importId, rows: rows.length }, "Published active analytics dataset");
  } catch (error) {
    await pool.query("DELETE FROM utilisation_observations WHERE import_id = $1", [importId]);
    await markImportFailed(importId, error);
    throw error;
  }
}

async function importRegistryAndCountryMap(): Promise<void> {
  const source = await readJson(output("generated-artifacts", "aircraft-registry.json.gz"), true);
  const dimensions = source.dimensions as string[][];
  const rows = source.rows as Array<Array<number | null>>;
  if (source.version !== 2 || !Array.isArray(dimensions) || dimensions.length !== 14 || !rows.length) {
    throw new Error("Invalid registry extract");
  }
  const countrySource = await readJson(output("generated-artifacts", "summary-countries.json.gz"), true);
  const signature = stableKey([source.dimensions, (source.rows as number[][]).map((row) => row.slice(0, 13))]);
  const countryIndexes = countrySource.rows as number[];
  if (
    countrySource.registryRows !== rows.length ||
    countrySource.registrySignature !== signature ||
    countryIndexes.length !== rows.length ||
    countrySource.labels.length !== countrySource.codes.length
  ) {
    throw new Error("Summary country map does not match the imported registry extract");
  }
  const months = dimensions[11].slice().sort();
  const regImportId = await startImport({
    module: "aircraft-registry",
    sourceName: source.source ?? "AIRCRAFT_REGISTRY_FLEET_DATA_FINAL.csv",
    archiveKey: "fleet",
    expectedRows: rows.length,
    metadata: { version: source.version, source: source.source, dimensions, rowCount: rows.length },
    minSourceDate: months[0] ?? null,
    maxSourceDate: months.at(-1) ?? null,
  });
  const mapImportId = await startImport({
    module: "summary-country-map",
    sourceName: countrySource.aliasSource ?? "mledoze/countries",
    sourceSheet: "registry country enrichment",
    archiveKey: "fleet",
    expectedRows: countryIndexes.length,
    metadata: {
      version: countrySource.version,
      registryRows: countrySource.registryRows,
      registrySignature: countrySource.registrySignature,
      aliasSource: countrySource.aliasSource,
      labels: countrySource.labels,
      codes: countrySource.codes,
      aliases: countrySource.aliases,
      countries: countrySource.countries,
    },
  });
  const entryIdToKey = new Map<number, string>();
  try {
    const occurrences = new Map<string, number>();
    await batchUnnestInsert(rows.length, 4000, async (start, end) => {
      const ordinals: number[] = [], recordKeys: string[] = [], entryKeys: string[] = [], entryOrdinals: number[] = [];
      const manufacturers: string[] = [], models: string[] = [], types: string[] = [], registrations: string[] = [];
      const msns: string[] = [], operators: string[] = [], owners: string[] = [], firstFlights: Array<string | null> = [];
      const engMfrs: string[] = [], engFams: string[] = [], engModels: string[] = [], lastUpdates: string[] = [];
      const uniqueIds: string[] = [], mfrYears: Array<number | null> = [], hoursLtm: Array<number | null> = [];
      const cyclesLtm: Array<number | null> = [], ratios: Array<number | null> = [], operatorIcaos: string[] = [];
      for (let i = start; i < end; i++) {
        const r = rows[i];
        const d0 = textAt(dimensions, 0, r[0] as number);
        const d1 = textAt(dimensions, 1, r[1] as number);
        const d2 = textAt(dimensions, 2, r[2] as number);
        const d3 = textAt(dimensions, 3, r[3] as number);
        const d4 = textAt(dimensions, 4, r[4] as number);
        const d5 = textAt(dimensions, 5, r[5] as number);
        const d6 = textAt(dimensions, 6, r[6] as number);
        const d7 = textAt(dimensions, 7, r[7] as number);
        const d8 = textAt(dimensions, 8, r[8] as number);
        const d9 = textAt(dimensions, 9, r[9] as number);
        const d10 = textAt(dimensions, 10, r[10] as number);
        const d11 = textAt(dimensions, 11, r[11] as number);
        const d12 = textAt(dimensions, 12, r[12] as number);
        const d13 = textAt(dimensions, 13, r[18] as number);
        const base = stableKey([d0, d1, d2, d3, d4, d5, d6, d7, d8, d9, d10, d11, d12, r[13], r[14], r[15], r[16], r[17], d13]);
        const occ = occurrences.get(base) ?? 0;
        occurrences.set(base, occ + 1);
        const eKey = stableKey([d0, d1, d2, d3, d4, d5, d6, d7, d8, d9, d10, r[13]]);
        const entryOrdinal = r[17] as number;
        entryIdToKey.set(entryOrdinal, eKey);
        ordinals.push(i);
        recordKeys.push(`${base}:${occ}`);
        entryKeys.push(eKey);
        entryOrdinals.push(entryOrdinal);
        manufacturers.push(d0);
        models.push(d1);
        types.push(d2);
        registrations.push(d3);
        msns.push(d4);
        operators.push(d5);
        owners.push(d6);
        firstFlights.push(d7 || null);
        engMfrs.push(d8);
        engFams.push(d9);
        engModels.push(d10);
        lastUpdates.push(d11);
        uniqueIds.push(d12);
        mfrYears.push(r[13]);
        hoursLtm.push(r[14]);
        cyclesLtm.push(r[15]);
        ratios.push(r[16]);
        operatorIcaos.push(d13);
      }
      await pool.query(
        `INSERT INTO registry_observations (
           import_id, source_ordinal, source_record_key, registry_entry_key, registry_entry_ordinal,
           manufacturer, model, aircraft_type, registration, msn, operator, owner,
           first_flight, engine_manufacturer, engine_family, engine_model, last_update,
           unique_id, manufactured_year, hours_ltm, cycles_ltm, ratio, operator_icao
         )
         SELECT $1, * FROM unnest(
           $2::int[], $3::text[], $4::text[], $5::int[],
           $6::text[], $7::text[], $8::text[], $9::text[], $10::text[], $11::text[], $12::text[],
           $13::date[], $14::text[], $15::text[], $16::text[], $17::date[],
           $18::text[], $19::double precision[], $20::double precision[], $21::double precision[],
           $22::double precision[], $23::text[]
         )`,
        [
          regImportId, ordinals, recordKeys, entryKeys, entryOrdinals,
          manufacturers, models, types, registrations, msns, operators, owners,
          firstFlights, engMfrs, engFams, engModels, lastUpdates,
          uniqueIds, mfrYears, hoursLtm, cyclesLtm, ratios, operatorIcaos,
        ],
      );
    });
    await verifyRowCount("registry_observations", regImportId, rows.length);

    await batchUnnestInsert(countryIndexes.length, 10000, async (start, end) => {
      const ordinals: number[] = [], indexes: number[] = [], labels: string[] = [], codes: string[] = [];
      for (let i = start; i < end; i++) {
        const idx = countryIndexes[i];
        if (!Number.isInteger(idx) || idx < 0 || idx >= countrySource.labels.length) {
          throw new Error(`Invalid Summary country index at fleet row ${i}`);
        }
        ordinals.push(i);
        indexes.push(idx);
        labels.push(countrySource.labels[idx]);
        codes.push(countrySource.codes[idx]);
      }
      await pool.query(
        `INSERT INTO summary_country_bindings (
           import_id, registry_import_id, source_ordinal, country_index, country_label, country_code
         )
         SELECT $1, $2, * FROM unnest($3::int[], $4::int[], $5::text[], $6::text[])`,
        [mapImportId, regImportId, ordinals, indexes, labels, codes],
      );
    });
    await verifyRowCount("summary_country_bindings", mapImportId, countryIndexes.length);

    const [oldReg] = await db.select({ importId: activeAnalyticsDatasetReleasesTable.importId })
      .from(activeAnalyticsDatasetReleasesTable)
      .where(eq(activeAnalyticsDatasetReleasesTable.module, "aircraft-registry")).limit(1);
    const [oldMap] = await db.select({ importId: activeAnalyticsDatasetReleasesTable.importId })
      .from(activeAnalyticsDatasetReleasesTable)
      .where(eq(activeAnalyticsDatasetReleasesTable.module, "summary-country-map")).limit(1);

    await db.transaction(async (tx) => {
      const now = new Date();
      await tx.update(analyticsDatasetImportsTable)
        .set({ status: "published", loadedRows: rows.length, completedAt: now })
        .where(eq(analyticsDatasetImportsTable.id, regImportId));
      await tx.update(analyticsDatasetImportsTable)
        .set({ status: "published", loadedRows: countryIndexes.length, completedAt: now })
        .where(eq(analyticsDatasetImportsTable.id, mapImportId));
      await tx.insert(activeAnalyticsDatasetReleasesTable)
        .values({ module: "aircraft-registry", importId: regImportId, activatedAt: now })
        .onConflictDoUpdate({
          target: activeAnalyticsDatasetReleasesTable.module,
          set: { importId: regImportId, activatedAt: now },
        });
      await tx.insert(activeAnalyticsDatasetReleasesTable)
        .values({ module: "summary-country-map", importId: mapImportId, activatedAt: now })
        .onConflictDoUpdate({
          target: activeAnalyticsDatasetReleasesTable.module,
          set: { importId: mapImportId, activatedAt: now },
        });
      if (oldReg && oldReg.importId !== regImportId) {
        await tx.update(analyticsDatasetImportsTable).set({ status: "superseded" })
          .where(eq(analyticsDatasetImportsTable.id, oldReg.importId));
      }
      if (oldMap && oldMap.importId !== mapImportId) {
        await tx.update(analyticsDatasetImportsTable).set({ status: "superseded" })
          .where(eq(analyticsDatasetImportsTable.id, oldMap.importId));
      }
    });
    if (oldMap && oldMap.importId !== mapImportId) {
      await pool.query("DELETE FROM summary_country_bindings WHERE import_id = $1", [oldMap.importId]);
    }
    if (oldReg && oldReg.importId !== regImportId) {
      await pool.query("DELETE FROM registry_observations WHERE import_id = $1", [oldReg.importId]);
    }
    const unkeyed = await db.select({ id: registryCorrectionCasesTable.id, recordId: registryCorrectionCasesTable.recordId })
      .from(registryCorrectionCasesTable).where(isNull(registryCorrectionCasesTable.recordKey));
    for (const item of unkeyed) {
      const recordKey = entryIdToKey.get(item.recordId);
      if (recordKey) {
        await db.update(registryCorrectionCasesTable)
          .set({ recordKey, sourceImportId: regImportId })
          .where(eq(registryCorrectionCasesTable.id, item.id));
      }
    }
    logger.info({ regImportId, mapImportId, rows: rows.length }, "Published active aircraft-registry and summary-country-map atomically");
  } catch (error) {
    await pool.query("DELETE FROM summary_country_bindings WHERE import_id = $1", [mapImportId]);
    await pool.query("DELETE FROM registry_observations WHERE import_id = $1", [regImportId]);
    await markImportFailed(regImportId, error);
    await markImportFailed(mapImportId, error);
    throw error;
  }
}

async function importEmissions() {
  const source = await readJson(output("generated-artifacts", "emissions.json.gz"), true);
  const dimensions = source.dimensions as string[][];
  const rows = source.rows as Array<Array<number | null>>;
  if (source.version !== 1 || dimensions.length !== 6 || !rows.length) {
    throw new Error("Invalid emissions extract");
  }
  const months = dimensions[0].slice().sort();
  const importId = await startImport({
    module: "emissions",
    sourceName: source.source,
    sourceSheet: source.sheet,
    archiveKey: "master",
    expectedRows: rows.length,
    metadata: { version: source.version, source: source.source, sheet: source.sheet, dimensions, rowCount: rows.length },
    minSourceDate: months[0] ?? null,
    maxSourceDate: months.at(-1) ?? null,
  });
  try {
    const occurrences = new Map<string, number>();
    await batchUnnestInsert(rows.length, 5000, async (start, end) => {
      const ordinals: number[] = [], recordKeys: string[] = [], sourceMonths: string[] = [], msns: string[] = [];
      const icaos: string[] = [], engines: string[] = [], opGroups: string[] = [], airlines: string[] = [];
      const hours: Array<number | null> = [], cycles: Array<number | null> = [], co2: Array<number | null> = [];
      const perAsk: Array<number | null> = [], perRpk: Array<number | null> = [], perRtk: Array<number | null> = [];
      for (let i = start; i < end; i++) {
        const r = rows[i];
        const mo = textAt(dimensions, 0, r[0] as number);
        const msn = textAt(dimensions, 1, r[1] as number);
        const icao = textAt(dimensions, 2, r[2] as number);
        const eng = textAt(dimensions, 3, r[3] as number);
        const grp = textAt(dimensions, 4, r[4] as number);
        const air = textAt(dimensions, 5, r[5] as number);
        const base = stableKey([mo, msn, icao, eng, grp, air, r[6], r[7], r[8], r[9], r[10], r[11]]);
        const occ = occurrences.get(base) ?? 0;
        occurrences.set(base, occ + 1);
        ordinals.push(i);
        recordKeys.push(`${base}:${occ}`);
        sourceMonths.push(mo);
        msns.push(msn);
        icaos.push(icao);
        engines.push(eng);
        opGroups.push(grp);
        airlines.push(air);
        hours.push(r[6]);
        cycles.push(r[7]);
        co2.push(r[8]);
        perAsk.push(r[9]);
        perRpk.push(r[10]);
        perRtk.push(r[11]);
      }
      await pool.query(
        `INSERT INTO emissions_observations (
           import_id, source_ordinal, source_record_key, source_month, msn, icao,
           engine, operator_group, airline, flight_hours, flight_cycles, co2_kg,
           per_ask, per_rpk, per_rtk
         )
         SELECT $1, * FROM unnest(
           $2::int[], $3::text[], $4::date[], $5::text[], $6::text[],
           $7::text[], $8::text[], $9::text[], $10::double precision[],
           $11::double precision[], $12::double precision[], $13::double precision[],
           $14::double precision[], $15::double precision[]
         )`,
        [
          importId, ordinals, recordKeys, sourceMonths, msns, icaos,
          engines, opGroups, airlines, hours, cycles, co2, perAsk, perRpk, perRtk,
        ],
      );
    });
    await verifyRowCount("emissions_observations", importId, rows.length);
    await activateImport("emissions", importId, rows.length, (oldId) =>
      pool.query("DELETE FROM emissions_observations WHERE import_id = $1", [oldId]));
    logger.info({ module: "emissions", importId, rows: rows.length }, "Published active analytics dataset");
  } catch (error) {
    await pool.query("DELETE FROM emissions_observations WHERE import_id = $1", [importId]);
    await markImportFailed(importId, error);
    throw error;
  }
}

async function importAirlineFinancials() {
  const source = await readJson(output("generated-artifacts", "airline-financials.json.gz"), true);
  const dimensions = source.dimensions as string[][];
  const rows = source.rows as Array<Array<number | null>>;
  if (source.version !== 1 || dimensions.length !== 14 || !rows.length) {
    throw new Error("Invalid Airline Financials extract");
  }
  const dates = dimensions[11].filter(Boolean).slice().sort();
  const importId = await startImport({
    module: "airline-financials",
    sourceName: source.source,
    sourceSheet: source.sheet,
    archiveKey: "master",
    expectedRows: rows.length,
    metadata: {
      version: source.version,
      source: source.source,
      sheet: source.sheet,
      dimensions,
      notes: source.notes,
      rowCount: rows.length,
    },
    minSourceDate: dates[0] ?? null,
    maxSourceDate: dates.at(-1) ?? null,
  });
  try {
    const occurrences = new Map<string, number>();
    await batchUnnestInsert(rows.length, 4000, async (start, end) => {
      const ordinals: number[] = [], recordKeys: string[] = [], metrics: string[] = [], categories: string[] = [];
      const airlines: string[] = [], years: string[] = [], periods: string[] = [], fiscalEnds: string[] = [];
      const currencies: string[] = [], statuses: string[] = [], scopes: string[] = [], ifrsList: string[] = [];
      const adminList: string[] = [], sourceDates: Array<string | null> = [], metricIds: string[] = [];
      const categoryIds: string[] = [], amounts: Array<number | null> = [], excelRows: number[] = [];
      for (let i = start; i < end; i++) {
        const r = rows[i];
        const d0 = textAt(dimensions, 0, r[0] as number);
        const d1 = textAt(dimensions, 1, r[1] as number);
        const d2 = textAt(dimensions, 2, r[2] as number);
        const d3 = textAt(dimensions, 3, r[3] as number);
        const d4 = textAt(dimensions, 4, r[4] as number);
        const d5 = textAt(dimensions, 5, r[5] as number);
        const d6 = textAt(dimensions, 6, r[6] as number);
        const d7 = textAt(dimensions, 7, r[7] as number);
        const d8 = textAt(dimensions, 8, r[8] as number);
        const d9 = textAt(dimensions, 9, r[9] as number);
        const d10 = textAt(dimensions, 10, r[10] as number);
        const d11 = textAt(dimensions, 11, r[11] as number);
        const d12 = textAt(dimensions, 12, r[12] as number);
        const d13 = textAt(dimensions, 13, r[13] as number);
        const base = stableKey([d0, d1, d2, d3, d4, d5, d6, d7, d8, d9, d10, d11, d12, d13, r[14], r[15]]);
        const occ = occurrences.get(base) ?? 0;
        occurrences.set(base, occ + 1);
        ordinals.push(i);
        recordKeys.push(`${base}:${occ}`);
        metrics.push(d0);
        categories.push(d1);
        airlines.push(d2);
        years.push(d3);
        periods.push(d4);
        fiscalEnds.push(d5);
        currencies.push(d6);
        statuses.push(d7);
        scopes.push(d8);
        ifrsList.push(d9);
        adminList.push(d10);
        sourceDates.push(d11 || null);
        metricIds.push(d12);
        categoryIds.push(d13);
        amounts.push(r[14]);
        excelRows.push(r[15] as number);
      }
      await pool.query(
        `INSERT INTO airline_financial_metrics (
           import_id, source_ordinal, source_record_key, metric, category, airline,
           financial_year, reporting_period, fiscal_year_end, currency, status,
           reporting_scope, ifrs_adoption, in_administration, source_date,
           metric_id, category_id, amount, source_excel_row
         )
         SELECT $1, * FROM unnest(
           $2::int[], $3::text[], $4::text[], $5::text[], $6::text[],
           $7::text[], $8::text[], $9::text[], $10::text[], $11::text[],
           $12::text[], $13::text[], $14::text[], $15::date[],
           $16::text[], $17::text[], $18::double precision[], $19::int[]
         )`,
        [
          importId, ordinals, recordKeys, metrics, categories, airlines,
          years, periods, fiscalEnds, currencies, statuses,
          scopes, ifrsList, adminList, sourceDates,
          metricIds, categoryIds, amounts, excelRows,
        ],
      );
    });
    await verifyRowCount("airline_financial_metrics", importId, rows.length);
    await activateImport("airline-financials", importId, rows.length, (oldId) =>
      pool.query("DELETE FROM airline_financial_metrics WHERE import_id = $1", [oldId]));
    logger.info({ module: "airline-financials", importId, rows: rows.length }, "Published active analytics dataset");
  } catch (error) {
    await pool.query("DELETE FROM airline_financial_metrics WHERE import_id = $1", [importId]);
    await markImportFailed(importId, error);
    throw error;
  }
}

async function importAviationFinance() {
  const source = await readJson(output("generated-artifacts", "aviation-finance.json.gz"), true);
  type DealSource = {
    name: string; total: number; deals: number; capitalMarkets?: number | null;
    commercial?: number | null; period: string; year: number;
  };
  type DealInput = DealSource & { sourceKind: string; sourceOrdinal: number };
  const deals: DealInput[] = [
    ...(source.mla as DealSource[]).map((row, i): DealInput => ({ ...row, sourceKind: "mla", sourceOrdinal: i })),
    ...(source.borrowers as DealSource[]).map((row, i): DealInput => ({ ...row, sourceKind: "borrower", sourceOrdinal: i + source.mla.length })),
  ];
  const dealKeys = normalizedDuplicateKeys(deals.map((row) => [
    row.sourceKind, row.name, row.year, row.period, row.total, row.deals, row.capitalMarkets, row.commercial,
  ]));
  const dealRows = deals.map((row, i) => ({
    sourceOrdinal: i,
    sourceRecordKey: dealKeys[i],
    sourceKind: row.sourceKind,
    name: String(row.name),
    total: Number(row.total),
    dealCount: Number(row.deals),
    capitalMarkets: row.capitalMarkets == null ? null : Number(row.capitalMarkets),
    commercial: row.commercial == null ? null : Number(row.commercial),
    reportingPeriod: String(row.period),
    year: Number(row.year),
  }));
  type AnalysisInput = {
    analysisTitle: string; rowLabel: string; columnLabel: string;
    analysisRowOrder: number; columnOrder: number; value: number; unit: string;
  };
  const analyses: AnalysisInput[] = [];
  for (const analysis of source.analyses as JsonObject[]) {
    for (const [rowOrder, row] of (analysis.rows as JsonObject[]).entries()) {
      for (const [columnOrder, columnLabel] of (analysis.columns as string[]).entries()) {
        analyses.push({
          analysisTitle: String(analysis.title),
          rowLabel: String(row.label),
          columnLabel,
          analysisRowOrder: rowOrder,
          columnOrder,
          value: Number(row.values[columnOrder]),
          unit: String(row.unit),
        });
      }
    }
  }
  const analysisKeys = normalizedDuplicateKeys(analyses.map((row) => [
    row.analysisTitle, row.rowLabel, row.columnLabel, row.value, row.unit,
  ]));
  const analysisRows = analyses.map((row, sourceOrdinal) => ({
    ...row,
    sourceOrdinal,
    sourceRecordKey: analysisKeys[sourceOrdinal],
  }));
  const importId = await startImport({
    module: "aviation-finance",
    sourceName: "MLA_CM_CO_MERGED + BORROWER_transposed + Aviation_Analyses",
    sourceSheet: "MLA / borrower / analysis sheets",
    archiveKey: "mla",
    expectedRows: dealRows.length + analysisRows.length,
    metadata: {
      sources: source.sources,
      analysisDefinitions: (source.analyses as JsonObject[]).map((analysis) => ({
        title: analysis.title,
        columns: analysis.columns,
      })),
      rowCounts: { mla: source.mla.length, borrowers: source.borrowers.length, analyses: source.analyses.length },
    },
  });
  try {
    for (let i = 0; i < dealRows.length; i += 500) {
      await db.insert(aviationFinanceDealsTable).values(dealRows.slice(i, i + 500).map((r) => ({ ...r, importId })));
    }
    for (let i = 0; i < analysisRows.length; i += 500) {
      await db.insert(aviationFinanceAnalysisValuesTable).values(analysisRows.slice(i, i + 500).map((r) => ({ ...r, importId })));
    }
    await verifyRowCount("aviation_finance_deals", importId, dealRows.length);
    await verifyRowCount("aviation_finance_analysis_values", importId, analysisRows.length);
    await activateImport("aviation-finance", importId, dealRows.length + analysisRows.length, async (oldId) => {
      await db.delete(aviationFinanceDealsTable).where(eq(aviationFinanceDealsTable.importId, oldId));
      await db.delete(aviationFinanceAnalysisValuesTable).where(eq(aviationFinanceAnalysisValuesTable.importId, oldId));
    });
    logger.info({ module: "aviation-finance", importId, rows: dealRows.length + analysisRows.length }, "Published active analytics dataset");
  } catch (error) {
    await db.delete(aviationFinanceDealsTable).where(eq(aviationFinanceDealsTable.importId, importId));
    await db.delete(aviationFinanceAnalysisValuesTable).where(eq(aviationFinanceAnalysisValuesTable.importId, importId));
    await markImportFailed(importId, error);
    throw error;
  }
}

async function importMarketValuations() {
  const source = await readJson(output("generated-artifacts", "market-value-lease-rates.json.gz"), true);
  const rows = source.rows as JsonObject[];
  if (source.sheet !== "MARKET_VALUE_LEASE_RATES" || !rows.length) throw new Error("Invalid market valuations extract");
  const keys = normalizedDuplicateKeys(rows.map((row) => [
    row.vintage, row.manufacturer, row.aircraftType, row.aircraftRole, row.marketGroup,
    row.family, row.technology, row.icao1, row.icao2,
  ]));
  const records = rows.map((row, sourceOrdinal) => ({
    sourceOrdinal,
    sourceRecordKey: keys[sourceOrdinal],
    sourceRowId: Number(row.id),
    vintage: Number(row.vintage),
    manufacturer: String(row.manufacturer),
    aircraftType: String(row.aircraftType),
    aircraftRole: String(row.aircraftRole),
    marketGroup: String(row.marketGroup),
    family: String(row.family),
    technology: String(row.technology),
    icao1: String(row.icao1),
    icao2: String(row.icao2),
    marketValue: row.marketValue == null ? null : Number(row.marketValue),
    leaseRateLow: row.leaseRateLow == null ? null : Number(row.leaseRateLow),
    leaseRateHigh: row.leaseRateHigh == null ? null : Number(row.leaseRateHigh),
  }));
  const importId = await startImport({
    module: "market-value-lease-rates",
    sourceName: source.source,
    sourceSheet: source.sheet,
    archiveKey: "master",
    expectedRows: records.length,
    metadata: { source: source.source, sheet: source.sheet, notes: source.notes, rowCount: records.length },
  });
  try {
    for (let i = 0; i < records.length; i += 500) {
      await db.insert(marketValuationsTable).values(records.slice(i, i + 500).map((r) => ({ ...r, importId })));
    }
    await verifyRowCount("market_valuations", importId, records.length);
    await activateImport("market-value-lease-rates", importId, records.length, (oldId) =>
      db.delete(marketValuationsTable).where(eq(marketValuationsTable.importId, oldId)));
    const bySourceRow = new Map(records.map((row) => [row.sourceRowId, row.sourceRecordKey]));
    const unkeyed = await db.select({ id: marketRateFeedbackCasesTable.id, recordId: marketRateFeedbackCasesTable.recordId })
      .from(marketRateFeedbackCasesTable).where(isNull(marketRateFeedbackCasesTable.recordKey));
    for (const item of unkeyed) {
      const recordKey = bySourceRow.get(item.recordId);
      if (recordKey) {
        await db.update(marketRateFeedbackCasesTable)
          .set({ recordKey, sourceImportId: importId })
          .where(eq(marketRateFeedbackCasesTable.id, item.id));
      }
    }
    logger.info({ module: "market-value-lease-rates", importId, rows: records.length }, "Published active analytics dataset");
  } catch (error) {
    await db.delete(marketValuationsTable).where(eq(marketValuationsTable.importId, importId));
    await markImportFailed(importId, error);
    throw error;
  }
}

async function importEngineProfiles() {
  const source = await readJson(output("generated-artifacts", "engine-profile.json.gz"), true);
  const rows = source.rows as JsonObject[];
  if (source.sheet !== "ENGINE_PROFILE" || !rows.length) throw new Error("Invalid engine-profile extract");
  const keys = normalizedDuplicateKeys(rows.map((row) => [
    row.aircraftManufacturer, row.aircraftType, row.aircraftModel, row.engineManufacturer,
    row.engineFamily, row.engineVariant, row.comment, row.certificationDate, row.faaTcdsHolder,
    row.thrust, row.thrustNotes, row.soleSupplier, row.competingEngineType,
  ]));
  const records = rows.map((row, sourceOrdinal) => ({
    sourceOrdinal,
    sourceRecordKey: keys[sourceOrdinal],
    sourceRowId: Number(row.id),
    aircraftManufacturer: String(row.aircraftManufacturer),
    aircraftType: String(row.aircraftType),
    aircraftModel: String(row.aircraftModel),
    engineManufacturer: String(row.engineManufacturer),
    engineFamily: String(row.engineFamily),
    engineVariant: String(row.engineVariant),
    comment: String(row.comment),
    certificationDate: String(row.certificationDate),
    faaTcdsHolder: String(row.faaTcdsHolder),
    thrust: String(row.thrust),
    thrustNotes: String(row.thrustNotes),
    soleSupplier: String(row.soleSupplier),
    competingEngineType: String(row.competingEngineType),
  }));
  const importId = await startImport({
    module: "engine-profile",
    sourceName: source.source,
    sourceSheet: source.sheet,
    archiveKey: "master",
    expectedRows: records.length,
    metadata: { source: source.source, sheet: source.sheet, notes: source.notes, rowCount: records.length },
  });
  try {
    for (let i = 0; i < records.length; i += 500) {
      await db.insert(engineProfilesTable).values(records.slice(i, i + 500).map((r) => ({ ...r, importId })));
    }
    await verifyRowCount("engine_profiles", importId, records.length);
    await activateImport("engine-profile", importId, records.length, (oldId) =>
      db.delete(engineProfilesTable).where(eq(engineProfilesTable.importId, oldId)));
    logger.info({ module: "engine-profile", importId, rows: records.length }, "Published active analytics dataset");
  } catch (error) {
    await db.delete(engineProfilesTable).where(eq(engineProfilesTable.importId, importId));
    await markImportFailed(importId, error);
    throw error;
  }
}

async function importJurisdictionRisk() {
  const source = await readJson(output("generated-artifacts", "jurisdiction-risk.json.gz"), true);
  const rows = source.rows as JsonObject[];
  if (source.sheet !== "JURISDICTION_RISK_ANALYSIS" || !rows.length) throw new Error("Invalid jurisdiction-risk extract");
  const keys = rows.map((row) => stableKey(row.id));
  const records = rows.map((row, sourceOrdinal) => ({
    sourceOrdinal,
    sourceRecordKey: keys[sourceOrdinal],
    sourceId: String(row.id),
    country: String(row.country),
    jurisdictionType: String(row.jurisdictionType),
    deregistrationScore: row.deregistrationScore == null ? null : Number(row.deregistrationScore),
    repossessionScore: row.repossessionScore == null ? null : Number(row.repossessionScore),
    repossessionOverallScore: row.repossessionOverallScore == null ? null : Number(row.repossessionOverallScore),
    repossessionCategory: String(row.repossessionCategory),
    lawCompliance: String(row.lawCompliance),
    region: String(row.region),
    alpha3: String(row.alpha3),
    latitude: Number(row.latitude),
    longitude: Number(row.longitude),
    contributorIds: Array.isArray(row.contributorIds) ? row.contributorIds.map(String) : [],
  }));
  const importId = await startImport({
    module: "jurisdiction-risk",
    sourceName: source.source,
    sourceSheet: source.sheet,
    archiveKey: "master",
    expectedRows: records.length,
    metadata: {
      source: source.source,
      sheet: source.sheet,
      notes: source.notes,
      coordinateSource: source.coordinateSource,
      mapGeography: source.mapGeography,
    },
  });
  try {
    for (let i = 0; i < records.length; i += 500) {
      await db.insert(jurisdictionRiskScoresTable).values(records.slice(i, i + 500).map((r) => ({ ...r, importId })));
    }
    await verifyRowCount("jurisdiction_risk_scores", importId, records.length);
    await activateImport("jurisdiction-risk", importId, records.length, (oldId) =>
      db.delete(jurisdictionRiskScoresTable).where(eq(jurisdictionRiskScoresTable.importId, oldId)));
    logger.info({ module: "jurisdiction-risk", importId, rows: records.length }, "Published active analytics dataset");
  } catch (error) {
    await db.delete(jurisdictionRiskScoresTable).where(eq(jurisdictionRiskScoresTable.importId, importId));
    await markImportFailed(importId, error);
    throw error;
  }
}

async function prepareReimport(targetImportId: number): Promise<string> {
  const [record] = await db.select().from(analyticsDatasetImportsTable)
    .where(eq(analyticsDatasetImportsTable.id, targetImportId)).limit(1);
  if (!record || !record.archiveObjectPath || !record.archiveFileName) {
    throw new Error(`Import #${targetImportId} does not have an archived source file`);
  }
  const mod = record.module as ModuleName;
  if (!ALL_MODULES.includes(mod)) {
    throw new Error(`Unsupported module "${record.module}" for re-import`);
  }
  selectedModules = mod === "aircraft-registry" || mod === "summary-country-map"
    ? ["aircraft-registry", "summary-country-map"]
    : [mod];
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "analytics-reimport-"));
  const keysToRestore: SourceKey[] = mod === "aviation-finance"
    ? ["mla", "borrower", "analyses"]
    : [MODULE_ARCHIVE_KEY[mod]];
  const storedArchive = (record.metadata as {
    sourceArchive?: Partial<Record<SourceKey, { objectPath: string; fileName: string; sha256: string }>>;
  })?.sourceArchive;
  for (const key of keysToRestore) {
    const entry = storedArchive?.[key] ?? (key === MODULE_ARCHIVE_KEY[mod]
      ? { objectPath: record.archiveObjectPath, fileName: record.archiveFileName, sha256: record.fileSha256 ?? "" }
      : null);
    if (!entry?.objectPath || !entry.fileName) {
      throw new Error(`Import #${targetImportId} is missing archived source "${key}" needed to re-import ${mod}`);
    }
    const restoredPath = path.join(tempDir, `${key}-${entry.fileName}`);
    await downloadArchivedFile(entry.objectPath, entry.sha256 || null, restoredPath);
    sourcePaths[key] = restoredPath;
    archive.set(key, entry);
  }
  await extractSelectedModules(selectedModules);
  return tempDir;
}

async function main() {
  let tempDir: string | null = null;
  try {
    if (reimportId) {
      tempDir = await prepareReimport(reimportId);
    } else {
      const neededKeys = new Set<SourceKey>(selectedModules.map((mod) => MODULE_ARCHIVE_KEY[mod]));
      if (selectedModules.includes("aviation-finance")) {
        neededKeys.add("mla");
        neededKeys.add("borrower");
        neededKeys.add("analyses");
      }
      for (const key of neededKeys) {
        archive.set(key, await archiveFile(sourcePaths[key], archiveRun));
      }
      logger.info({ archiveRun, files: archive.size }, "Archived source files for monthly analytics import");
      if (shouldExtract) {
        await extractSelectedModules(selectedModules);
      }
    }

    const set = new Set(selectedModules);
    if (set.has("aircraft-registry") || set.has("summary-country-map")) {
      set.add("aircraft-registry");
      set.add("summary-country-map");
    }
    if (set.has("deliveries")) await importDeliveriesOrOrders("deliveries");
    if (set.has("orders")) await importDeliveriesOrOrders("orders");
    if (set.has("aircraft-utilisation")) await importUtilisation();
    if (set.has("aircraft-registry")) await importRegistryAndCountryMap();
    if (set.has("emissions")) await importEmissions();
    if (set.has("airline-financials")) await importAirlineFinancials();
    if (set.has("aviation-finance")) await importAviationFinance();
    if (set.has("market-value-lease-rates")) await importMarketValuations();
    if (set.has("engine-profile")) await importEngineProfiles();
    if (set.has("jurisdiction-risk")) await importJurisdictionRisk();

    logger.info({ archiveRun, modules: selectedModules }, "Monthly analytics import completed");
  } finally {
    if (tempDir) await rm(tempDir, { recursive: true, force: true });
  }
}

try {
  await main();
} catch (error) {
  logger.error({ error }, "Monthly analytics data import failed");
  process.exitCode = 1;
} finally {
  await pool.end();
}
