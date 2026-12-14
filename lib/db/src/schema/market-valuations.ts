import { createInsertSchema } from "drizzle-zod";
import { doublePrecision, index, integer, pgTable, serial, text, uniqueIndex } from "drizzle-orm/pg-core";
import { z } from "zod/v4";
import { analyticsDatasetImportsTable } from "./analytics-imports";

export const marketValuationsTable = pgTable("market_valuations", {
  id: serial("id").primaryKey(),
  importId: integer("import_id").notNull().references(() => analyticsDatasetImportsTable.id, { onDelete: "cascade" }),
  sourceOrdinal: integer("source_ordinal").notNull(),
  sourceRecordKey: text("source_record_key").notNull(),
  sourceRowId: integer("source_row_id").notNull(),
  vintage: integer("vintage").notNull(),
  manufacturer: text("manufacturer").notNull(),
  aircraftType: text("aircraft_type").notNull(),
  aircraftRole: text("aircraft_role").notNull(),
  marketGroup: text("market_group").notNull(),
  family: text("family").notNull(),
  technology: text("technology").notNull(),
  icao1: text("icao1").notNull(),
  icao2: text("icao2").notNull(),
  marketValue: doublePrecision("market_value"),
  leaseRateLow: doublePrecision("lease_rate_low"),
  leaseRateHigh: doublePrecision("lease_rate_high"),
}, (table) => [
  uniqueIndex("market_valuations_import_ordinal_uidx").on(table.importId, table.sourceOrdinal),
  uniqueIndex("market_valuations_import_record_key_uidx").on(table.importId, table.sourceRecordKey),
  index("market_valuations_import_type_idx").on(table.importId, table.aircraftType),
  index("market_valuations_import_vintage_idx").on(table.importId, table.vintage),
]);

export const insertMarketValuationSchema = createInsertSchema(marketValuationsTable).omit({ id: true });
export type InsertMarketValuation = z.infer<typeof insertMarketValuationSchema>;
export type MarketValuation = typeof marketValuationsTable.$inferSelect;
