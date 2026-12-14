import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { access, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pipeline } from "node:stream/promises";
import { Transform } from "node:stream";
import { gunzipSync } from "node:zlib";
import { eq, isNull } from "drizzle-orm";
import {
  activeAnalyticsDatasetReleasesTable, airlineFinancialMetricsTable,
  analyticsDatasetImportIssuesTable, analyticsDatasetImportsTable,
  aviationFinanceAnalysisValuesTable, aviationFinanceDealsTable,
  deliveryRecordsTable, emissionsObservationsTable, engineProfilesTable,
  jurisdictionRiskScoresTable, marketRateFeedbackCasesTable, marketValuationsTable,
  orderRecordsTable, registryCorrectionCasesTable, registryObservationsTable,
  summaryCountryBindingsTable, utilisationObservationsTable,
} from "@workspace/db";
import { db, pool } from "@workspace/db";
import { ObjectStorageService, objectStorageClient } from "../lib/objectStorage";
import { logger } from "../lib/logger";

type JsonObject = Record<string, any>;
type InsertRow = Record<string, unknown>;
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../");
const output = (...parts: string[]) => path.join(root, ...parts);
const asOf = process.argv.find((arg) => arg.startsWith("--as-of="))?.slice("--as-of=".length) ?? null;
if (asOf && !/^\d{4}-\d{2}-\d{2}$/.test(asOf)) throw new Error("--as-of must use YYYY-MM-DD");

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

async function archiveFile(localPath: string, archiveRun: string): Promise<{ objectPath: string; fileName: string; sha256: string }> {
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
  await pipeline(createReadStream(localPath), tap, location.bucket.file(objectName).createWriteStream({
    resumable: true,
    metadata: { contentType: fileName.endsWith(".csv") ? "text/csv" : "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", cacheControl: "private, max-age=0" },
  }));
  return { objectPath: `/objects/analytics/source-archive/${archiveRun}/${fileName}`, fileName, sha256: hash.digest("hex") };
}

const sourcePaths = {
  master: output("attached_assets", "MASTER_DATABASE_1795046063303.xlsx"),
  fleet: output("attached_assets", "AIRCRAFT_REGISTRY_FLEET_DATA_FINAL_1794422133761.csv"),
  mla: output("attached_assets", "MLA_CM_CO_MERGED_1794903647939.xlsx"),
  borrower: output("attached_assets", "BORROWER_transposed_1794903280927.xlsx"),
  analyses: output("attached_assets", "Aviation_Analyses_1794423357544.xlsx"),
};

const archiveRun = `${new Date().toISOString().slice(0, 10)}-${randomUUID()}`;
const archive = new Map<string, Awaited<ReturnType<typeof archiveFile>>>();
for (const [key, file] of Object.entries(sourcePaths)) archive.set(key, await archiveFile(file, archiveRun));
logger.info({ archiveRun, files: archive.size }, "Archived source files for monthly analytics import");

async function startImport(config: {
  module: string;
  sourceName: string;
  sourceSheet?: string;
  archiveKey: keyof typeof sourcePaths;
  expectedRows: number;
  metadata: JsonObject;
  minSourceDate?: string | null;
  maxSourceDate?: string | null;
}) {
  const archived = archive.get(config.archiveKey)!;
  const [created] = await db.insert(analyticsDatasetImportsTable).values({
    module: config.module,
    sourceName: config.sourceName,
    sourceSheet: config.sourceSheet ?? null,
    dataAsOf: asOf,
    loadMode: "full",
    status: "staging",
    archiveObjectPath: archived.objectPath,
    archiveFileName: archived.fileName,
    fileSha256: archived.sha256,
    expectedRows: config.expectedRows,
    metadata: { ...config.metadata, archiveRun, sourceArchive: Object.fromEntries(archive) },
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
    importId, severity: "error", message: message.slice(0, 4000),
  });
  await db.update(analyticsDatasetImportsTable).set({
    status: "failed", completedAt: new Date(),
    metadata: { ...(current?.metadata ?? {}), failure: message.slice(0, 4000) },
  }).where(eq(analyticsDatasetImportsTable.id, importId));
}

async function writeRows<T>(importId: number, rows: T[], makeRows: (importId: number, batch: T[]) => Promise<unknown>) {
  const batchSize = 500;
  for (let offset = 0; offset < rows.length; offset += batchSize) {
    await makeRows(importId, rows.slice(offset, offset + batchSize));
  }
}

async function activateImport(module: string, importId: number, deleteOldRows: (oldImportId: number) => Promise<unknown>) {
  const [old] = await db.select({ importId: activeAnalyticsDatasetReleasesTable.importId })
    .from(activeAnalyticsDatasetReleasesTable)
    .where(eq(activeAnalyticsDatasetReleasesTable.module, module)).limit(1);
  await db.update(analyticsDatasetImportsTable).set({ status: "validated" }).where(eq(analyticsDatasetImportsTable.id, importId));
  await db.transaction(async (tx) => {
    await tx.insert(activeAnalyticsDatasetReleasesTable).values({ module, importId })
      .onConflictDoUpdate({
        target: activeAnalyticsDatasetReleasesTable.module,
        set: { importId, activatedAt: new Date() },
      });
    await tx.update(analyticsDatasetImportsTable).set({ status: "published", completedAt: new Date() })
      .where(eq(analyticsDatasetImportsTable.id, importId));
    if (old && old.importId !== importId) {
      await tx.update(analyticsDatasetImportsTable).set({ status: "superseded" })
        .where(eq(analyticsDatasetImportsTable.id, old.importId));
    }
  });
  if (old && old.importId !== importId) await deleteOldRows(old.importId);
}

async function publishModule<T>(config: {
  module: string;
  sourceName: string;
  sourceSheet?: string;
  archiveKey: keyof typeof sourcePaths;
  rows: T[];
  metadata: JsonObject;
  minSourceDate?: string | null;
  maxSourceDate?: string | null;
  insert: (importId: number, batch: T[]) => Promise<unknown>;
  cleanup: (oldImportId: number) => Promise<unknown>;
}) {
  const importId = await startImport({
    module: config.module, sourceName: config.sourceName, sourceSheet: config.sourceSheet,
    archiveKey: config.archiveKey, expectedRows: config.rows.length, metadata: config.metadata,
    minSourceDate: config.minSourceDate, maxSourceDate: config.maxSourceDate,
  });
  try {
    await writeRows(importId, config.rows, config.insert);
    if (!config.rows.length) {
      throw new Error(`Import ${config.module} produced no rows`);
    }
    await db.update(analyticsDatasetImportsTable).set({ loadedRows: config.rows.length })
      .where(eq(analyticsDatasetImportsTable.id, importId));
    await activateImport(config.module, importId, config.cleanup);
    logger.info({ module: config.module, importId, rows: config.rows.length }, "Published current analytics dataset");
    return importId;
  } catch (error) {
    await config.cleanup(importId);
    await markImportFailed(importId, error);
    throw error;
  }
}

async function importDeliveriesAndOrders() {
  const dataRoot = output("artifacts", "api-server", "data");
  for (const [module, file, table] of [
    ["deliveries", "deliveries.json", deliveryRecordsTable],
    ["orders", "orders.json", orderRecordsTable],
  ] as const) {
    const dataset = await readJson(path.join(dataRoot, file));
    if (!Array.isArray(dataset.rows) || !dataset.rows.length) throw new Error(`Missing ${module} rows`);
    const rows = dataset.rows as JsonObject[];
    const keys = normalizedDuplicateKeys(rows.map((row) => [
      row.customer, row.country, row.region, row.model, row.engine, row.date, row.quantity, row.manufacturer,
    ]));
    const moduleRows = rows.map((row, index) => ({
      sourceOrdinal: index,
      sourceRecordKey: keys[index],
      customer: String(row.customer), country: String(row.country), region: String(row.region),
      model: String(row.model), engine: String(row.engine), eventDate: String(row.date),
      quantity: Number(row.quantity), manufacturer: String(row.manufacturer),
    }));
    const sourceSheet = module === "deliveries" ? "OD_DELIVERIES" : "OD_ORDERS";
    await publishModule({
      module, sourceName: "MASTER_DATABASE.xlsx", sourceSheet, archiveKey: "master",
      rows: moduleRows,
      metadata: { source: dataset.source, sheet: dataset.sheet, minDate: dataset.minDate, maxDate: dataset.maxDate },
      minSourceDate: dataset.minDate, maxSourceDate: dataset.maxDate,
      insert: (importId, batch) => db.insert(table).values(batch.map((row) => ({ ...row, importId }))),
      cleanup: (oldImportId) => db.delete(table).where(eq(table.importId, oldImportId)),
    });
  }
}

async function importUtilisation() {
  const source = await readJson(output("generated-artifacts", "fleet-utilisation.json.gz"), true);
  const dimensions = source.dimensions as string[][];
  const rows = source.rows as number[][];
  if (!Array.isArray(dimensions) || dimensions.length !== 6 || !rows.length) throw new Error("Invalid utilisation extract");
  const keys = normalizedDuplicateKeys(rows.map((r) => r.map((v, i) => i < 6 ? textAt(dimensions, i, v) : v)));
  const records = rows.map((row, sourceOrdinal) => ({
    sourceOrdinal, sourceRecordKey: keys[sourceOrdinal],
    operator: textAt(dimensions, 0, row[0]), aircraftModel: textAt(dimensions, 1, row[1]),
    msn: textAt(dimensions, 2, row[2]), aircraftManufacturer: textAt(dimensions, 3, row[3]),
    engineMasterSeries: textAt(dimensions, 4, row[4]), sourceMonth: textAt(dimensions, 5, row[5]),
    monthlyHoursTtl: row[6], avgFcLtt: row[7], hoursPerCycle: row[8], avgFhLtm: row[9], avgFcLtm: row[10],
  }));
  const months = dimensions[5].slice().sort();
  await publishModule({
    module: "aircraft-utilisation", sourceName: "AIRCRAFT_REGISTRY_FLEET_DATA_FINAL.csv",
    archiveKey: "fleet", rows: records, metadata: { version: source.version, source: source.source, dimensions, rowCount: rows.length },
    minSourceDate: months[0], maxSourceDate: months.at(-1),
    insert: (importId, batch) => db.insert(utilisationObservationsTable).values(batch.map((row) => ({ ...row, importId }))),
    cleanup: (oldImportId) => db.delete(utilisationObservationsTable).where(eq(utilisationObservationsTable.importId, oldImportId)),
  });
}

async function importRegistry() {
  const source = await readJson(output("generated-artifacts", "aircraft-registry.json.gz"), true);
  const dimensions = source.dimensions as string[][];
  const rows = source.rows as number[][];
  if (source.version !== 2 || !Array.isArray(dimensions) || dimensions.length !== 14 || !rows.length) throw new Error("Invalid registry extract");
  const keys = normalizedDuplicateKeys(rows.map((row) => row.map((value, i) => i < 13 ? textAt(dimensions, i, value) : value)));
  const entryKeys = rows.map((row) => stableKey([
    ...row.slice(0, 11).map((value, i) => textAt(dimensions, i, value)),
    row[13],
  ]));
  const records = rows.map((row, sourceOrdinal) => ({
    sourceOrdinal, sourceRecordKey: keys[sourceOrdinal], registryEntryKey: entryKeys[sourceOrdinal],
    registryEntryOrdinal: row[17],
    manufacturer: textAt(dimensions, 0, row[0]), model: textAt(dimensions, 1, row[1]),
    aircraftType: textAt(dimensions, 2, row[2]), registration: textAt(dimensions, 3, row[3]),
    msn: textAt(dimensions, 4, row[4]), operator: textAt(dimensions, 5, row[5]),
    owner: textAt(dimensions, 6, row[6]), firstFlight: textAt(dimensions, 7, row[7]) || null,
    engineManufacturer: textAt(dimensions, 8, row[8]), engineFamily: textAt(dimensions, 9, row[9]),
    engineModel: textAt(dimensions, 10, row[10]), lastUpdate: textAt(dimensions, 11, row[11]),
    uniqueId: textAt(dimensions, 12, row[12]), manufacturedYear: row[13], hoursLtm: row[14],
    cyclesLtm: row[15], ratio: row[16], operatorIcao: textAt(dimensions, 13, row[18]),
  }));
  const months = dimensions[11].slice().sort();
  const releaseId = await publishModule({
    module: "aircraft-registry", sourceName: "AIRCRAFT_REGISTRY_FLEET_DATA_FINAL.csv",
    archiveKey: "fleet", rows: records, metadata: { version: source.version, source: source.source, dimensions, rowCount: rows.length },
    minSourceDate: months[0], maxSourceDate: months.at(-1),
    insert: (importId, batch) => db.insert(registryObservationsTable).values(batch.map((row) => ({ ...row, importId }))),
    cleanup: (oldImportId) => db.delete(registryObservationsTable).where(eq(registryObservationsTable.importId, oldImportId)),
  });
  const ids = new Map<number, string>();
  for (const row of records) ids.set(row.registryEntryOrdinal, row.registryEntryKey);
  const cases = await db.select({ id: registryCorrectionCasesTable.id, recordId: registryCorrectionCasesTable.recordId })
    .from(registryCorrectionCasesTable).where(isNull(registryCorrectionCasesTable.recordKey));
  for (const item of cases) {
    const recordKey = ids.get(item.recordId);
    if (recordKey) await db.update(registryCorrectionCasesTable)
      .set({ recordKey, sourceImportId: releaseId }).where(eq(registryCorrectionCasesTable.id, item.id));
  }
  return releaseId;
}

async function importSummaryCountryMap(registryImportId: number) {
  const source = await readJson(output("generated-artifacts", "summary-countries.json.gz"), true);
  const registry = await readJson(output("generated-artifacts", "aircraft-registry.json.gz"), true);
  const signature = stableKey([registry.dimensions, (registry.rows as number[][]).map((row) => row.slice(0, 13))]);
  if (source.registryRows !== registry.rows.length || source.registrySignature !== signature ||
      source.rows.length !== registry.rows.length || source.labels.length !== source.codes.length) {
    throw new Error("Summary country map does not match the imported registry extract");
  }
  const records = (source.rows as number[]).map((countryIndex, sourceOrdinal) => {
    if (!Number.isInteger(countryIndex) || countryIndex < 0 || countryIndex >= source.labels.length) {
      throw new Error(`Invalid Summary country index at fleet row ${sourceOrdinal}`);
    }
    return {
      sourceOrdinal, countryIndex, countryLabel: source.labels[countryIndex],
      countryCode: source.codes[countryIndex],
    };
  });
  const importId = await startImport({
    module: "summary-country-map", sourceName: source.aliasSource, sourceSheet: "registry country enrichment",
    archiveKey: "fleet", expectedRows: records.length,
    metadata: {
      version: source.version, registryRows: source.registryRows, registrySignature: source.registrySignature,
      aliasSource: source.aliasSource, labels: source.labels, codes: source.codes,
      aliases: source.aliases, countries: source.countries,
    },
  });
  try {
    await writeRows(importId, records, (id, batch) => db.insert(summaryCountryBindingsTable)
      .values(batch.map((row) => ({ ...row, importId: id, registryImportId }))));
    await db.update(analyticsDatasetImportsTable).set({ loadedRows: records.length })
      .where(eq(analyticsDatasetImportsTable.id, importId));
    await activateImport("summary-country-map", importId, (old) =>
      db.delete(summaryCountryBindingsTable).where(eq(summaryCountryBindingsTable.importId, old)));
    return importId;
  } catch (error) {
    await db.delete(summaryCountryBindingsTable).where(eq(summaryCountryBindingsTable.importId, importId));
    await markImportFailed(importId, error);
    throw error;
  }
}

async function importEmissions() {
  const source = await readJson(output("generated-artifacts", "emissions.json.gz"), true);
  const dimensions = source.dimensions as string[][];
  const rows = source.rows as Array<Array<number | null>>;
  if (source.version !== 1 || dimensions.length !== 6 || !rows.length) throw new Error("Invalid emissions extract");
  const keys = normalizedDuplicateKeys(rows.map((row) => row.map((value, i) => i < 6 ? textAt(dimensions, i, value as number) : value)));
  const records = rows.map((row, sourceOrdinal) => ({
    sourceOrdinal, sourceRecordKey: keys[sourceOrdinal],
    sourceMonth: textAt(dimensions, 0, row[0] as number), msn: textAt(dimensions, 1, row[1] as number),
    icao: textAt(dimensions, 2, row[2] as number), engine: textAt(dimensions, 3, row[3] as number),
    operatorGroup: textAt(dimensions, 4, row[4] as number), airline: textAt(dimensions, 5, row[5] as number),
    flightHours: row[6], flightCycles: row[7], co2Kg: row[8], perAsk: row[9], perRpk: row[10], perRtk: row[11],
  }));
  const months = dimensions[0].slice().sort();
  await publishModule({
    module: "emissions", sourceName: source.source, sourceSheet: source.sheet, archiveKey: "master",
    rows: records, metadata: { version: source.version, source: source.source, sheet: source.sheet, dimensions, rowCount: rows.length },
    minSourceDate: months[0], maxSourceDate: months.at(-1),
    insert: (importId, batch) => db.insert(emissionsObservationsTable).values(batch.map((row) => ({ ...row, importId }))),
    cleanup: (oldImportId) => db.delete(emissionsObservationsTable).where(eq(emissionsObservationsTable.importId, oldImportId)),
  });
}

async function importAirlineFinancials() {
  const source = await readJson(output("generated-artifacts", "airline-financials.json.gz"), true);
  const dimensions = source.dimensions as string[][];
  const rows = source.rows as Array<Array<number | null>>;
  if (source.version !== 1 || dimensions.length !== 14 || !rows.length) throw new Error("Invalid Airline Financials extract");
  const keys = normalizedDuplicateKeys(rows.map((row) => row.map((value, i) => i < 14 ? textAt(dimensions, i, value as number) : value)));
  const records = rows.map((row, sourceOrdinal) => ({
    sourceOrdinal, sourceRecordKey: keys[sourceOrdinal],
    metric: textAt(dimensions, 0, row[0] as number), category: textAt(dimensions, 1, row[1] as number),
    airline: textAt(dimensions, 2, row[2] as number), financialYear: textAt(dimensions, 3, row[3] as number),
    reportingPeriod: textAt(dimensions, 4, row[4] as number), fiscalYearEnd: textAt(dimensions, 5, row[5] as number),
    currency: textAt(dimensions, 6, row[6] as number), status: textAt(dimensions, 7, row[7] as number),
    reportingScope: textAt(dimensions, 8, row[8] as number), ifrsAdoption: textAt(dimensions, 9, row[9] as number),
    inAdministration: textAt(dimensions, 10, row[10] as number),
    sourceDate: textAt(dimensions, 11, row[11] as number) || null,
    metricId: textAt(dimensions, 12, row[12] as number), categoryId: textAt(dimensions, 13, row[13] as number),
    amount: row[14], sourceExcelRow: row[15] as number,
  }));
  const dates = dimensions[11].filter(Boolean).slice().sort();
  await publishModule({
    module: "airline-financials", sourceName: source.source, sourceSheet: source.sheet, archiveKey: "master",
    rows: records, metadata: { version: source.version, source: source.source, sheet: source.sheet, dimensions, notes: source.notes, rowCount: rows.length },
    minSourceDate: dates[0] ?? null, maxSourceDate: dates.at(-1) ?? null,
    insert: (importId, batch) => db.insert(airlineFinancialMetricsTable).values(batch.map((row) => ({ ...row, importId }))),
    cleanup: (oldImportId) => db.delete(airlineFinancialMetricsTable).where(eq(airlineFinancialMetricsTable.importId, oldImportId)),
  });
}

async function importAviationFinance() {
  const source = await readJson(output("generated-artifacts", "aviation-finance.json.gz"), true);
  type DealSource = {
    name: string; total: number; deals: number; capitalMarkets?: number | null;
    commercial?: number | null; period: string; year: number;
  };
  type DealInput = DealSource & { sourceKind: string; sourceOrdinal: number };
  const deals = [
    ...(source.mla as DealSource[]).map((row, i): DealInput => ({ ...row, sourceKind: "mla", sourceOrdinal: i })),
    ...(source.borrowers as DealSource[]).map((row, i): DealInput => ({ ...row, sourceKind: "borrower", sourceOrdinal: i + source.mla.length })),
  ] satisfies DealInput[];
  const dealKeys = normalizedDuplicateKeys(deals.map((row) => [
    row.sourceKind, row.name, row.year, row.period, row.total, row.deals, row.capitalMarkets, row.commercial,
  ]));
  const dealRows = deals.map((row, i) => ({
    sourceOrdinal: i, sourceRecordKey: dealKeys[i], sourceKind: row.sourceKind, name: String(row.name),
    total: Number(row.total), dealCount: Number(row.deals),
    capitalMarkets: row.capitalMarkets == null ? null : Number(row.capitalMarkets),
    commercial: row.commercial == null ? null : Number(row.commercial),
    reportingPeriod: String(row.period), year: Number(row.year),
  }));
  type AnalysisInput = {
    analysisTitle: string; rowLabel: string; columnLabel: string; analysisRowOrder: number;
    columnOrder: number; value: number; unit: string;
  };
  const analyses: AnalysisInput[] = [];
  for (const analysis of source.analyses as JsonObject[]) {
    for (const [rowOrder, row] of (analysis.rows as JsonObject[]).entries()) {
      for (const [columnOrder, columnLabel] of (analysis.columns as string[]).entries()) {
        analyses.push({
          analysisTitle: String(analysis.title), rowLabel: String(row.label), columnLabel,
          analysisRowOrder: rowOrder, columnOrder, value: Number(row.values[columnOrder]), unit: String(row.unit),
        });
      }
    }
  }
  const analysisKeys = normalizedDuplicateKeys(analyses.map((row) => [
    row.analysisTitle, row.rowLabel, row.columnLabel, row.value, row.unit,
  ]));
  const analysisRows = analyses.map((row, sourceOrdinal) => ({ ...row, sourceOrdinal, sourceRecordKey: analysisKeys[sourceOrdinal] }));
  const archiveKey = "mla";
  const importId = await startImport({
    module: "aviation-finance", sourceName: "MLA_CM_CO_MERGED + BORROWER_transposed + Aviation_Analyses",
    sourceSheet: "MLA / borrower / analysis sheets", archiveKey, expectedRows: dealRows.length + analysisRows.length,
    metadata: {
      sources: source.sources,
      analysisDefinitions: (source.analyses as JsonObject[]).map((analysis) => ({
        title: analysis.title, columns: analysis.columns,
      })),
      rowCounts: { mla: source.mla.length, borrowers: source.borrowers.length, analyses: source.analyses.length },
    },
  });
  try {
    await writeRows(importId, dealRows, (id, batch) => db.insert(aviationFinanceDealsTable).values(batch.map((row) => ({ ...row, importId: id }))));
    await writeRows(importId, analysisRows, (id, batch) => db.insert(aviationFinanceAnalysisValuesTable).values(batch.map((row) => ({ ...row, importId: id }))));
    await db.update(analyticsDatasetImportsTable).set({ loadedRows: dealRows.length + analysisRows.length }).where(eq(analyticsDatasetImportsTable.id, importId));
    await activateImport("aviation-finance", importId, async (old) => {
      await db.delete(aviationFinanceDealsTable).where(eq(aviationFinanceDealsTable.importId, old));
      await db.delete(aviationFinanceAnalysisValuesTable).where(eq(aviationFinanceAnalysisValuesTable.importId, old));
    });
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
    sourceOrdinal, sourceRecordKey: keys[sourceOrdinal], sourceRowId: Number(row.id), vintage: Number(row.vintage),
    manufacturer: String(row.manufacturer), aircraftType: String(row.aircraftType), aircraftRole: String(row.aircraftRole),
    marketGroup: String(row.marketGroup), family: String(row.family), technology: String(row.technology),
    icao1: String(row.icao1), icao2: String(row.icao2),
    marketValue: row.marketValue == null ? null : Number(row.marketValue),
    leaseRateLow: row.leaseRateLow == null ? null : Number(row.leaseRateLow),
    leaseRateHigh: row.leaseRateHigh == null ? null : Number(row.leaseRateHigh),
  }));
  const importId = await publishModule({
    module: "market-value-lease-rates", sourceName: source.source, sourceSheet: source.sheet, archiveKey: "master",
    rows: records, metadata: { source: source.source, sheet: source.sheet, notes: source.notes, rowCount: rows.length },
    insert: (id, batch) => db.insert(marketValuationsTable).values(batch.map((row) => ({ ...row, importId: id }))),
    cleanup: (old) => db.delete(marketValuationsTable).where(eq(marketValuationsTable.importId, old)),
  });
  const bySourceRow = new Map(records.map((row) => [row.sourceRowId, row.sourceRecordKey]));
  const cases = await db.select({ id: marketRateFeedbackCasesTable.id, recordId: marketRateFeedbackCasesTable.recordId })
    .from(marketRateFeedbackCasesTable);
  for (const item of cases) {
    const recordKey = bySourceRow.get(item.recordId);
    if (recordKey) await db.update(marketRateFeedbackCasesTable)
      .set({ recordKey, sourceImportId: importId }).where(eq(marketRateFeedbackCasesTable.id, item.id));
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
    sourceOrdinal, sourceRecordKey: keys[sourceOrdinal], sourceRowId: Number(row.id),
    aircraftManufacturer: String(row.aircraftManufacturer), aircraftType: String(row.aircraftType),
    aircraftModel: String(row.aircraftModel), engineManufacturer: String(row.engineManufacturer),
    engineFamily: String(row.engineFamily), engineVariant: String(row.engineVariant),
    comment: String(row.comment), certificationDate: String(row.certificationDate),
    faaTcdsHolder: String(row.faaTcdsHolder), thrust: String(row.thrust), thrustNotes: String(row.thrustNotes),
    soleSupplier: String(row.soleSupplier), competingEngineType: String(row.competingEngineType),
  }));
  await publishModule({
    module: "engine-profile", sourceName: source.source, sourceSheet: source.sheet, archiveKey: "master",
    rows: records, metadata: { source: source.source, sheet: source.sheet, notes: source.notes, rowCount: rows.length },
    insert: (id, batch) => db.insert(engineProfilesTable).values(batch.map((row) => ({ ...row, importId: id }))),
    cleanup: (old) => db.delete(engineProfilesTable).where(eq(engineProfilesTable.importId, old)),
  });
}

async function importJurisdictionRisk() {
  const source = await readJson(output("generated-artifacts", "jurisdiction-risk.json.gz"), true);
  const rows = source.rows as JsonObject[];
  if (source.sheet !== "JURISDICTION_RISK_ANALYSIS" || !rows.length) throw new Error("Invalid jurisdiction-risk extract");
  const keys = rows.map((row) => stableKey(row.id));
  const records = rows.map((row, sourceOrdinal) => ({
    sourceOrdinal, sourceRecordKey: keys[sourceOrdinal], sourceId: String(row.id),
    country: String(row.country), jurisdictionType: String(row.jurisdictionType),
    deregistrationScore: row.deregistrationScore == null ? null : Number(row.deregistrationScore),
    repossessionScore: row.repossessionScore == null ? null : Number(row.repossessionScore),
    repossessionOverallScore: row.repossessionOverallScore == null ? null : Number(row.repossessionOverallScore),
    repossessionCategory: String(row.repossessionCategory), lawCompliance: String(row.lawCompliance),
    region: String(row.region), alpha3: String(row.alpha3), latitude: Number(row.latitude), longitude: Number(row.longitude),
    contributorIds: Array.isArray(row.contributorIds) ? row.contributorIds.map(String) : [],
  }));
  await publishModule({
    module: "jurisdiction-risk", sourceName: source.source, sourceSheet: source.sheet, archiveKey: "master",
    rows: records, metadata: {
      source: source.source, sheet: source.sheet, notes: source.notes,
      coordinateSource: source.coordinateSource, mapGeography: source.mapGeography,
    },
    insert: (id, batch) => db.insert(jurisdictionRiskScoresTable).values(batch.map((row) => ({ ...row, importId: id }))),
    cleanup: (old) => db.delete(jurisdictionRiskScoresTable).where(eq(jurisdictionRiskScoresTable.importId, old)),
  });
}

async function main() {
  await importDeliveriesAndOrders();
  await importUtilisation();
  const registryImportId = await importRegistry();
  await importSummaryCountryMap(registryImportId);
  await importEmissions();
  await importAirlineFinancials();
  await importAviationFinance();
  await importMarketValuations();
  await importEngineProfiles();
  await importJurisdictionRisk();
  logger.info({ archiveRun }, "All analytics datasets imported");
}

try {
  await main();
} catch (error) {
  logger.error({ error }, "Monthly analytics data import failed");
  process.exitCode = 1;
} finally {
  await pool.end();
}
