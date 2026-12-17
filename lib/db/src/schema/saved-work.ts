import { pgTable, serial, text, timestamp, jsonb, index, uniqueIndex } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";

export const savedWorkTable = pgTable("saved_work", {
  id: serial("id").primaryKey(),
  username: text("username").notNull(),
  moduleKey: text("module_key").notNull(),
  name: text("name").notNull(),
  nameKey: text("name_key").notNull(),
  filters: jsonb("filters").$type<Record<string, unknown>>().notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  uniqueIndex("saved_work_owner_module_name_uidx").on(table.username, table.moduleKey, table.nameKey),
  index("saved_work_owner_module_idx").on(table.username, table.moduleKey),
]);

export const insertSavedWorkSchema = createInsertSchema(savedWorkTable).omit({ id: true, createdAt: true });
export type InsertSavedWork = z.infer<typeof insertSavedWorkSchema>;
export type SavedWork = typeof savedWorkTable.$inferSelect;
