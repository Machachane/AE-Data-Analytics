import { createInsertSchema } from "drizzle-zod";
import { date, index, integer, jsonb, pgTable, serial, text, timestamp } from "drizzle-orm/pg-core";
import { z } from "zod/v4";

export const analyticsDatasetImportsTable = pgTable("analytics_dataset_imports", {
  id: serial("id").primaryKey(),
  module: text("module").notNull(),
  sourceName: text("source_name").notNull(),
  sourceSheet: text("source_sheet"),
  dataAsOf: date("data_as_of", { mode: "string" }),
  loadMode: text("load_mode").notNull().default("full"),
  status: text("status").notNull().default("staging"),
  archiveObjectPath: text("archive_object_path"),
  archiveFileName: text("archive_file_name"),
  fileSha256: text("file_sha256"),
  expectedRows: integer("expected_rows"),
  loadedRows: integer("loaded_rows").notNull().default(0),
  minSourceDate: date("min_source_date", { mode: "string" }),
  maxSourceDate: date("max_source_date", { mode: "string" }),
  metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull().default({}),
  startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
  completedAt: timestamp("completed_at", { withTimezone: true }),
}, (table) => [
  index("analytics_dataset_imports_module_created_idx").on(table.module, table.startedAt),
  index("analytics_dataset_imports_status_idx").on(table.status),
]);

export const activeAnalyticsDatasetReleasesTable = pgTable("active_analytics_dataset_releases", {
  module: text("module").primaryKey(),
  importId: integer("import_id").notNull().references(() => analyticsDatasetImportsTable.id),
  activatedAt: timestamp("activated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const analyticsDatasetImportIssuesTable = pgTable("analytics_dataset_import_issues", {
  id: serial("id").primaryKey(),
  importId: integer("import_id").notNull().references(() => analyticsDatasetImportsTable.id, { onDelete: "cascade" }),
  sourceOrdinal: integer("source_ordinal"),
  severity: text("severity").notNull(),
  field: text("field"),
  message: text("message").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [index("analytics_dataset_import_issues_import_idx").on(table.importId)]);

export const analyticsDatasetAdjustmentTable = pgTable("analytics_dataset_adjustments", {
  id: serial("id").primaryKey(),
  module: text("module").notNull(),
  recordKey: text("record_key").notNull(),
  field: text("field").notNull(),
  value: jsonb("value").$type<string | number | null>().notNull(),
  caseType: text("case_type").notNull(),
  caseId: integer("case_id").notNull(),
  baseImportId: integer("base_import_id").references(() => analyticsDatasetImportsTable.id),
  status: text("status").notNull().default("active"),
  approvedAt: timestamp("approved_at", { withTimezone: true }).notNull().defaultNow(),
  supersededAt: timestamp("superseded_at", { withTimezone: true }),
}, (table) => [
  index("analytics_dataset_adjustments_active_record_idx").on(table.module, table.recordKey, table.status),
  index("analytics_dataset_adjustments_case_idx").on(table.caseType, table.caseId),
]);

export const insertAnalyticsDatasetImportSchema = createInsertSchema(analyticsDatasetImportsTable).omit({
  id: true, startedAt: true, completedAt: true,
});
export type InsertAnalyticsDatasetImport = z.infer<typeof insertAnalyticsDatasetImportSchema>;
export type AnalyticsDatasetImport = typeof analyticsDatasetImportsTable.$inferSelect;
export type ActiveAnalyticsDatasetRelease = typeof activeAnalyticsDatasetReleasesTable.$inferSelect;
export type AnalyticsDatasetImportIssue = typeof analyticsDatasetImportIssuesTable.$inferSelect;
export type AnalyticsDatasetAdjustment = typeof analyticsDatasetAdjustmentTable.$inferSelect;
