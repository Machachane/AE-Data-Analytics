import { jsonb, pgTable, serial, text, timestamp, integer } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";
import { analyticsDatasetImportsTable } from "./analytics-imports";

export type MarketRateFeedbackValues = {
  leaseRateHigh?: number | null;
  leaseRateLow?: number | null;
  marketValue?: number | null;
};

export type MarketRateFeedbackAircraft = {
  vintage: number;
  manufacturer: string;
  aircraftType: string;
  aircraftRole: string;
  marketGroup: string;
  family: string;
  icao1: string;
  icao2: string;
};

export type MarketRateFeedbackEvidence = {
  name: string;
  size: number;
  contentType: string;
  objectPath: string;
};

export const marketRateFeedbackCasesTable = pgTable("market_rate_feedback_cases", {
  id: serial("id").primaryKey(),
  recordId: integer("record_id").notNull(),
  recordKey: text("record_key"),
  sourceImportId: integer("source_import_id").references(() => analyticsDatasetImportsTable.id),
  aircraft: jsonb("aircraft").$type<MarketRateFeedbackAircraft>().notNull(),
  originalValues: jsonb("original_values").$type<MarketRateFeedbackValues>().notNull(),
  proposedValues: jsonb("proposed_values").$type<MarketRateFeedbackValues>().notNull(),
  evidence: jsonb("evidence").$type<MarketRateFeedbackEvidence[]>().notNull().default([]),
  rationale: text("rationale").notNull(),
  status: text("status").notNull().default("pending"),
  reviewNote: text("review_note"),
  submittedAt: timestamp("submitted_at", { withTimezone: true }).notNull().defaultNow(),
  reviewedAt: timestamp("reviewed_at", { withTimezone: true }),
});

export const insertMarketRateFeedbackCaseSchema = createInsertSchema(marketRateFeedbackCasesTable).omit({
  id: true,
  status: true,
  reviewNote: true,
  submittedAt: true,
  reviewedAt: true,
});
export type InsertMarketRateFeedbackCase = z.infer<typeof insertMarketRateFeedbackCaseSchema>;
export type MarketRateFeedbackCase = typeof marketRateFeedbackCasesTable.$inferSelect;
