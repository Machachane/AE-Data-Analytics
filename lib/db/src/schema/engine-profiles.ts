import { createInsertSchema } from "drizzle-zod";
import { index, integer, pgTable, serial, text, uniqueIndex } from "drizzle-orm/pg-core";
import { z } from "zod/v4";
import { analyticsDatasetImportsTable } from "./analytics-imports";

export const engineProfilesTable = pgTable("engine_profiles", {
  id: serial("id").primaryKey(),
  importId: integer("import_id").notNull().references(() => analyticsDatasetImportsTable.id, { onDelete: "cascade" }),
  sourceOrdinal: integer("source_ordinal").notNull(),
  sourceRecordKey: text("source_record_key").notNull(),
  sourceRowId: integer("source_row_id").notNull(),
  aircraftManufacturer: text("aircraft_manufacturer").notNull(),
  aircraftType: text("aircraft_type").notNull(),
  aircraftModel: text("aircraft_model").notNull(),
  engineManufacturer: text("engine_manufacturer").notNull(),
  engineFamily: text("engine_family").notNull(),
  engineVariant: text("engine_variant").notNull(),
  comment: text("comment").notNull(),
  certificationDate: text("certification_date").notNull(),
  faaTcdsHolder: text("faa_tcds_holder").notNull(),
  thrust: text("thrust").notNull(),
  thrustNotes: text("thrust_notes").notNull(),
  soleSupplier: text("sole_supplier").notNull(),
  competingEngineType: text("competing_engine_type").notNull(),
}, (table) => [
  uniqueIndex("engine_profiles_import_ordinal_uidx").on(table.importId, table.sourceOrdinal),
  uniqueIndex("engine_profiles_import_record_key_uidx").on(table.importId, table.sourceRecordKey),
  index("engine_profiles_import_variant_idx").on(table.importId, table.engineVariant),
]);

export const insertEngineProfileSchema = createInsertSchema(engineProfilesTable).omit({ id: true });
export type InsertEngineProfile = z.infer<typeof insertEngineProfileSchema>;
export type EngineProfile = typeof engineProfilesTable.$inferSelect;
