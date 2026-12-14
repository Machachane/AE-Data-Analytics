import { createInsertSchema } from "drizzle-zod";
import { date, doublePrecision, index, integer, pgTable, serial, text, uniqueIndex } from "drizzle-orm/pg-core";
import { z } from "zod/v4";
import { analyticsDatasetImportsTable } from "./analytics-imports";

export const emissionsObservationsTable = pgTable("emissions_observations", {
  id: serial("id").primaryKey(),
  importId: integer("import_id").notNull().references(() => analyticsDatasetImportsTable.id, { onDelete: "cascade" }),
  sourceOrdinal: integer("source_ordinal").notNull(),
  sourceRecordKey: text("source_record_key").notNull(),
  sourceMonth: date("source_month", { mode: "string" }).notNull(),
  msn: text("msn").notNull(),
  icao: text("icao").notNull(),
  engine: text("engine").notNull(),
  operatorGroup: text("operator_group").notNull(),
  airline: text("airline").notNull(),
  flightHours: doublePrecision("flight_hours"),
  flightCycles: doublePrecision("flight_cycles"),
  co2Kg: doublePrecision("co2_kg"),
  perAsk: doublePrecision("per_ask"),
  perRpk: doublePrecision("per_rpk"),
  perRtk: doublePrecision("per_rtk"),
}, (table) => [
  uniqueIndex("emissions_observations_import_ordinal_uidx").on(table.importId, table.sourceOrdinal),
  index("emissions_observations_import_month_idx").on(table.importId, table.sourceMonth),
  index("emissions_observations_import_msn_idx").on(table.importId, table.msn),
  index("emissions_observations_import_airline_idx").on(table.importId, table.airline),
  index("emissions_observations_import_engine_idx").on(table.importId, table.engine),
]);

export const insertEmissionsObservationSchema = createInsertSchema(emissionsObservationsTable).omit({ id: true });
export type InsertEmissionsObservation = z.infer<typeof insertEmissionsObservationSchema>;
export type EmissionsObservation = typeof emissionsObservationsTable.$inferSelect;
