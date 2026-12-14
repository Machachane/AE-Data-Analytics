import { createInsertSchema } from "drizzle-zod";
import { date, doublePrecision, index, integer, pgTable, serial, text, uniqueIndex } from "drizzle-orm/pg-core";
import { z } from "zod/v4";
import { analyticsDatasetImportsTable } from "./analytics-imports";

export const utilisationObservationsTable = pgTable("utilisation_observations", {
  id: serial("id").primaryKey(),
  importId: integer("import_id").notNull().references(() => analyticsDatasetImportsTable.id, { onDelete: "cascade" }),
  sourceOrdinal: integer("source_ordinal").notNull(),
  sourceRecordKey: text("source_record_key").notNull(),
  operator: text("operator").notNull(),
  aircraftModel: text("aircraft_model").notNull(),
  msn: text("msn").notNull(),
  aircraftManufacturer: text("aircraft_manufacturer").notNull(),
  engineMasterSeries: text("engine_master_series").notNull(),
  sourceMonth: date("source_month", { mode: "string" }).notNull(),
  monthlyHoursTtl: doublePrecision("monthly_hours_ttl"),
  avgFcLtt: doublePrecision("avg_fc_ltt"),
  hoursPerCycle: doublePrecision("hours_per_cycle"),
  avgFhLtm: doublePrecision("avg_fh_ltm"),
  avgFcLtm: doublePrecision("avg_fc_ltm"),
}, (table) => [
  uniqueIndex("utilisation_observations_import_ordinal_uidx").on(table.importId, table.sourceOrdinal),
  index("utilisation_observations_import_month_idx").on(table.importId, table.sourceMonth),
  index("utilisation_observations_import_msn_idx").on(table.importId, table.msn),
  index("utilisation_observations_import_model_idx").on(table.importId, table.aircraftModel),
]);

export const registryObservationsTable = pgTable("registry_observations", {
  id: serial("id").primaryKey(),
  importId: integer("import_id").notNull().references(() => analyticsDatasetImportsTable.id, { onDelete: "cascade" }),
  sourceOrdinal: integer("source_ordinal").notNull(),
  sourceRecordKey: text("source_record_key").notNull(),
  registryEntryKey: text("registry_entry_key").notNull(),
  registryEntryOrdinal: integer("registry_entry_ordinal").notNull(),
  manufacturer: text("manufacturer").notNull(),
  model: text("model").notNull(),
  aircraftType: text("aircraft_type").notNull(),
  registration: text("registration").notNull(),
  msn: text("msn").notNull(),
  operator: text("operator").notNull(),
  owner: text("owner").notNull(),
  firstFlight: date("first_flight", { mode: "string" }),
  engineManufacturer: text("engine_manufacturer").notNull(),
  engineFamily: text("engine_family").notNull(),
  engineModel: text("engine_model").notNull(),
  lastUpdate: date("last_update", { mode: "string" }).notNull(),
  uniqueId: text("unique_id").notNull(),
  manufacturedYear: doublePrecision("manufactured_year"),
  hoursLtm: doublePrecision("hours_ltm"),
  cyclesLtm: doublePrecision("cycles_ltm"),
  ratio: doublePrecision("ratio"),
  operatorIcao: text("operator_icao").notNull(),
}, (table) => [
  uniqueIndex("registry_observations_import_ordinal_uidx").on(table.importId, table.sourceOrdinal),
  index("registry_observations_import_month_idx").on(table.importId, table.lastUpdate),
  index("registry_observations_import_msn_idx").on(table.importId, table.msn),
  index("registry_observations_import_entry_key_idx").on(table.importId, table.registryEntryKey),
]);

export const summaryCountryBindingsTable = pgTable("summary_country_bindings", {
  id: serial("id").primaryKey(),
  importId: integer("import_id").notNull().references(() => analyticsDatasetImportsTable.id, { onDelete: "cascade" }),
  registryImportId: integer("registry_import_id").notNull().references(() => analyticsDatasetImportsTable.id, { onDelete: "cascade" }),
  sourceOrdinal: integer("source_ordinal").notNull(),
  countryIndex: integer("country_index").notNull(),
  countryLabel: text("country_label").notNull(),
  countryCode: text("country_code").notNull(),
}, (table) => [
  uniqueIndex("summary_country_bindings_import_ordinal_uidx").on(table.importId, table.sourceOrdinal),
  index("summary_country_bindings_registry_idx").on(table.registryImportId),
]);

export const insertUtilisationObservationSchema = createInsertSchema(utilisationObservationsTable).omit({ id: true });
export const insertRegistryObservationSchema = createInsertSchema(registryObservationsTable).omit({ id: true });
export const insertSummaryCountryBindingSchema = createInsertSchema(summaryCountryBindingsTable).omit({ id: true });
export type InsertUtilisationObservation = z.infer<typeof insertUtilisationObservationSchema>;
export type InsertRegistryObservation = z.infer<typeof insertRegistryObservationSchema>;
export type InsertSummaryCountryBinding = z.infer<typeof insertSummaryCountryBindingSchema>;
export type UtilisationObservation = typeof utilisationObservationsTable.$inferSelect;
export type RegistryObservation = typeof registryObservationsTable.$inferSelect;
export type SummaryCountryBinding = typeof summaryCountryBindingsTable.$inferSelect;
