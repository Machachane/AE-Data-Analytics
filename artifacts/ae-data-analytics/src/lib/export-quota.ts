import { downloadCSV, MAX_TABLE_EXPORT_ROWS } from "@/lib/deliveries";

export type ExportTable =
  | "summary-fleet"
  | "registry-entries"
  | "registry-graph"
  | "aircraft-utilisation-model"
  | "valuation-records"
  | "emissions-records"
  | "orders-records"
  | "deliveries-records";

type QuotaResponse = { allowedRows: number; error?: string };

export async function downloadQuotaCSV(
  table: ExportTable,
  filename: string,
  rows: Record<string, unknown>[],
  maxRows = MAX_TABLE_EXPORT_ROWS,
) {
  const requestedRows = Math.min(rows.length, maxRows);
  if (requestedRows <= 0) return 0;
  try {
    const response = await fetch("/api/exports/consume", {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ table, rows: requestedRows }),
    });
    const result = await response.json().catch(() => ({})) as QuotaResponse;
    if (response.status === 429) {
      window.alert(result.error || "You have reached your monthly export limit for this table.");
      return 0;
    }
    if (!response.ok) {
      window.alert(result.error || "Export authorization failed. No file was downloaded.");
      return 0;
    }
    if (result.allowedRows > 0) downloadCSV(filename, rows, result.allowedRows);
    return result.allowedRows;
  } catch {
    window.alert("Could not check your export limit. No file was downloaded.");
    return 0;
  }
}

export function alertExportLimit(error: unknown) {
  const value = error as { status?: number; data?: { error?: unknown }; message?: unknown };
  if (value?.status === 429) {
    const message = value.data?.error;
    window.alert(typeof message === "string" ? message : "You have reached your monthly export limit for this table.");
    return true;
  }
  return false;
}
