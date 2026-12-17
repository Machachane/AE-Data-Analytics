import { and, eq } from "drizzle-orm";
import { db, exportUsageTable } from "@workspace/db";

export const MONTHLY_EXPORT_ROW_LIMIT = 1000;
export const EXPORT_TABLES = [
  "summary-fleet",
  "registry-entries",
  "registry-graph",
  "aircraft-utilisation-model",
  "valuation-records",
  "emissions-records",
  "orders-records",
  "deliveries-records",
] as const;
export type ExportTableKey = typeof EXPORT_TABLES[number];

export function currentExportMonth(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/London",
    year: "numeric",
    month: "2-digit",
  }).formatToParts(date);
  const year = parts.find((part) => part.type === "year")?.value;
  const month = parts.find((part) => part.type === "month")?.value;
  if (!year || !month) throw new Error("Could not determine the current export month");
  return `${year}-${month}-01`;
}

export async function consumeExportRows(username: string, tableKey: ExportTableKey, requestedRows: number) {
  const month = currentExportMonth();
  return db.transaction(async (tx) => {
    await tx.insert(exportUsageTable).values({ username, tableKey, month, rowsUsed: 0 })
      .onConflictDoNothing({
        target: [exportUsageTable.username, exportUsageTable.tableKey, exportUsageTable.month],
      });
    const [usage] = await tx.select({ rowsUsed: exportUsageTable.rowsUsed })
      .from(exportUsageTable)
      .where(and(
        eq(exportUsageTable.username, username),
        eq(exportUsageTable.tableKey, tableKey),
        eq(exportUsageTable.month, month),
      ))
      .for("update");
    if (!usage) throw new Error("Could not lock export usage record");
    const allowedRows = Math.min(requestedRows, Math.max(0, MONTHLY_EXPORT_ROW_LIMIT - usage.rowsUsed));
    const used = usage.rowsUsed + allowedRows;
    if (allowedRows > 0) {
      await tx.update(exportUsageTable)
        .set({ rowsUsed: used, updatedAt: new Date() })
        .where(and(
          eq(exportUsageTable.username, username),
          eq(exportUsageTable.tableKey, tableKey),
          eq(exportUsageTable.month, month),
        ));
    }
    return { month, allowedRows, used, remaining: MONTHLY_EXPORT_ROW_LIMIT - used };
  });
}

export async function exportUsageFor(username: string, month = currentExportMonth()) {
  return db.select({ table: exportUsageTable.tableKey, used: exportUsageTable.rowsUsed })
    .from(exportUsageTable)
    .where(and(eq(exportUsageTable.username, username), eq(exportUsageTable.month, month)));
}
