import { createInsertSchema } from "drizzle-zod";
import { date, doublePrecision, index, integer, pgTable, serial, text, uniqueIndex } from "drizzle-orm/pg-core";
import { z } from "zod/v4";
import { analyticsDatasetImportsTable } from "./analytics-imports";

const columns = () => ({
  id: serial("id").primaryKey(),
  importId: integer("import_id").notNull().references(() => analyticsDatasetImportsTable.id, { onDelete: "cascade" }),
  sourceOrdinal: integer("source_ordinal").notNull(),
  sourceRecordKey: text("source_record_key").notNull(),
  customer: text("customer").notNull(),
  country: text("country").notNull(),
  region: text("region").notNull(),
  model: text("model").notNull(),
  engine: text("engine").notNull(),
  eventDate: date("event_date", { mode: "string" }).notNull(),
  quantity: doublePrecision("quantity").notNull(),
  manufacturer: text("manufacturer").notNull(),
});

export const deliveryRecordsTable = pgTable("delivery_records", columns(), (table) => [
  uniqueIndex("delivery_records_import_ordinal_uidx").on(table.importId, table.sourceOrdinal),
  index("delivery_records_import_date_idx").on(table.importId, table.eventDate),
  index("delivery_records_import_customer_idx").on(table.importId, table.customer),
]);
export const orderRecordsTable = pgTable("order_records", columns(), (table) => [
  uniqueIndex("order_records_import_ordinal_uidx").on(table.importId, table.sourceOrdinal),
  index("order_records_import_date_idx").on(table.importId, table.eventDate),
  index("order_records_import_customer_idx").on(table.importId, table.customer),
]);

export const insertDeliveryRecordSchema = createInsertSchema(deliveryRecordsTable).omit({ id: true });
export const insertOrderRecordSchema = createInsertSchema(orderRecordsTable).omit({ id: true });
export type InsertDeliveryRecord = z.infer<typeof insertDeliveryRecordSchema>;
export type InsertOrderRecord = z.infer<typeof insertOrderRecordSchema>;
export type DeliveryRecord = typeof deliveryRecordsTable.$inferSelect;
export type OrderRecord = typeof orderRecordsTable.$inferSelect;
