import { createInsertSchema } from "drizzle-zod";
import { doublePrecision, index, integer, pgTable, serial, text, uniqueIndex } from "drizzle-orm/pg-core";
import { z } from "zod/v4";
import { analyticsDatasetImportsTable } from "./analytics-imports";

export const aviationFinanceDealsTable = pgTable("aviation_finance_deals", {
  id: serial("id").primaryKey(),
  importId: integer("import_id").notNull().references(() => analyticsDatasetImportsTable.id, { onDelete: "cascade" }),
  sourceOrdinal: integer("source_ordinal").notNull(),
  sourceRecordKey: text("source_record_key").notNull(),
  sourceKind: text("source_kind").notNull(),
  name: text("name").notNull(),
  total: doublePrecision("total").notNull(),
  dealCount: integer("deal_count").notNull(),
  capitalMarkets: doublePrecision("capital_markets"),
  commercial: doublePrecision("commercial"),
  reportingPeriod: text("reporting_period").notNull(),
  year: integer("year").notNull(),
}, (table) => [
  uniqueIndex("aviation_finance_deals_import_ordinal_uidx").on(table.importId, table.sourceOrdinal),
  index("aviation_finance_deals_period_idx").on(table.importId, table.year, table.reportingPeriod, table.sourceKind),
]);

export const aviationFinanceAnalysisValuesTable = pgTable("aviation_finance_analysis_values", {
  id: serial("id").primaryKey(),
  importId: integer("import_id").notNull().references(() => analyticsDatasetImportsTable.id, { onDelete: "cascade" }),
  sourceOrdinal: integer("source_ordinal").notNull(),
  sourceRecordKey: text("source_record_key").notNull(),
  analysisTitle: text("analysis_title").notNull(),
  rowLabel: text("row_label").notNull(),
  columnLabel: text("column_label").notNull(),
  analysisRowOrder: integer("analysis_row_order").notNull(),
  columnOrder: integer("column_order").notNull(),
  value: doublePrecision("value").notNull(),
  unit: text("unit").notNull(),
}, (table) => [
  uniqueIndex("aviation_finance_analysis_import_ordinal_uidx").on(table.importId, table.sourceOrdinal),
  index("aviation_finance_analysis_import_title_idx").on(table.importId, table.analysisTitle),
]);

export const insertAviationFinanceDealSchema = createInsertSchema(aviationFinanceDealsTable).omit({ id: true });
export const insertAviationFinanceAnalysisValueSchema = createInsertSchema(aviationFinanceAnalysisValuesTable).omit({ id: true });
export type InsertAviationFinanceDeal = z.infer<typeof insertAviationFinanceDealSchema>;
export type InsertAviationFinanceAnalysisValue = z.infer<typeof insertAviationFinanceAnalysisValueSchema>;
export type AviationFinanceDeal = typeof aviationFinanceDealsTable.$inferSelect;
export type AviationFinanceAnalysisValue = typeof aviationFinanceAnalysisValuesTable.$inferSelect;
