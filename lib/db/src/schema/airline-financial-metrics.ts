import { createInsertSchema } from "drizzle-zod";
import { date, doublePrecision, index, integer, pgTable, serial, text, uniqueIndex } from "drizzle-orm/pg-core";
import { z } from "zod/v4";
import { analyticsDatasetImportsTable } from "./analytics-imports";

export const airlineFinancialMetricsTable = pgTable("airline_financial_metrics", {
  id: serial("id").primaryKey(),
  importId: integer("import_id").notNull().references(() => analyticsDatasetImportsTable.id, { onDelete: "cascade" }),
  sourceOrdinal: integer("source_ordinal").notNull(),
  sourceRecordKey: text("source_record_key").notNull(),
  metric: text("metric").notNull(),
  category: text("category").notNull(),
  airline: text("airline").notNull(),
  financialYear: text("financial_year").notNull(),
  reportingPeriod: text("reporting_period").notNull(),
  fiscalYearEnd: text("fiscal_year_end").notNull(),
  currency: text("currency").notNull(),
  status: text("status").notNull(),
  reportingScope: text("reporting_scope").notNull(),
  ifrsAdoption: text("ifrs_adoption").notNull(),
  inAdministration: text("in_administration").notNull(),
  sourceDate: date("source_date", { mode: "string" }),
  metricId: text("metric_id").notNull(),
  categoryId: text("category_id").notNull(),
  amount: doublePrecision("amount"),
  sourceExcelRow: integer("source_excel_row").notNull(),
}, (table) => [
  uniqueIndex("airline_financial_metrics_import_ordinal_uidx").on(table.importId, table.sourceOrdinal),
  index("airline_financial_metrics_statement_idx").on(table.importId, table.airline, table.financialYear, table.reportingPeriod),
  index("airline_financial_metrics_metric_idx").on(table.importId, table.metric),
]);

export const insertAirlineFinancialMetricSchema = createInsertSchema(airlineFinancialMetricsTable).omit({ id: true });
export type InsertAirlineFinancialMetric = z.infer<typeof insertAirlineFinancialMetricSchema>;
export type AirlineFinancialMetric = typeof airlineFinancialMetricsTable.$inferSelect;
