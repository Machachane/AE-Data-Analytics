import { createInsertSchema } from "drizzle-zod";
import { doublePrecision, index, integer, pgTable, serial, text, uniqueIndex } from "drizzle-orm/pg-core";
import { z } from "zod/v4";
import { analyticsDatasetImportsTable } from "./analytics-imports";

export const jurisdictionRiskScoresTable = pgTable("jurisdiction_risk_scores", {
  id: serial("id").primaryKey(),
  importId: integer("import_id").notNull().references(() => analyticsDatasetImportsTable.id, { onDelete: "cascade" }),
  sourceOrdinal: integer("source_ordinal").notNull(),
  sourceRecordKey: text("source_record_key").notNull(),
  sourceId: text("source_id").notNull(),
  country: text("country").notNull(),
  jurisdictionType: text("jurisdiction_type").notNull(),
  deregistrationScore: doublePrecision("deregistration_score"),
  repossessionScore: doublePrecision("repossession_score"),
  repossessionOverallScore: doublePrecision("repossession_overall_score"),
  repossessionCategory: text("repossession_category").notNull(),
  lawCompliance: text("law_compliance").notNull(),
  region: text("region").notNull(),
  alpha3: text("alpha3").notNull(),
  latitude: doublePrecision("latitude").notNull(),
  longitude: doublePrecision("longitude").notNull(),
  contributorIds: text("contributor_ids").array().notNull().default([]),
}, (table) => [
  uniqueIndex("jurisdiction_risk_scores_import_ordinal_uidx").on(table.importId, table.sourceOrdinal),
  uniqueIndex("jurisdiction_risk_scores_import_source_id_uidx").on(table.importId, table.sourceId),
  index("jurisdiction_risk_scores_import_country_idx").on(table.importId, table.country),
]);

export const insertJurisdictionRiskScoreSchema = createInsertSchema(jurisdictionRiskScoresTable).omit({ id: true });
export type InsertJurisdictionRiskScore = z.infer<typeof insertJurisdictionRiskScoreSchema>;
export type JurisdictionRiskScore = typeof jurisdictionRiskScoresTable.$inferSelect;
