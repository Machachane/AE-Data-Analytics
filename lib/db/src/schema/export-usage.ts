import { pgTable, text, integer, date, timestamp, primaryKey, index } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";

export const exportUsageTable = pgTable("export_usage", {
  username: text("username").notNull(),
  tableKey: text("table_key").notNull(),
  month: date("month", { mode: "string" }).notNull(),
  rowsUsed: integer("rows_used").notNull().default(0),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
}, (table) => [
  primaryKey({ columns: [table.username, table.tableKey, table.month] }),
  index("export_usage_month_idx").on(table.month),
]);

export const insertExportUsageSchema = createInsertSchema(exportUsageTable);
export type InsertExportUsage = z.infer<typeof insertExportUsageSchema>;
export type ExportUsage = typeof exportUsageTable.$inferSelect;
