import { Router, type IRouter } from "express";
import { Readable } from "node:stream";
import { GetRegistryOptionsResponse, GetRegistryQueryParams, GetRegistryRecordsQueryParams, GetRegistryRecordsResponse, GetRegistryResponse } from "@workspace/api-zod";
import { registryDashboard, registryExport, registryOptions, registryRecords } from "../lib/registry";
import { AuthenticatedSession } from "../lib/team-auth";
import { consumeExportRows, MONTHLY_EXPORT_ROW_LIMIT } from "../lib/export-usage";

const router: IRouter = Router();
router.get("/registry/options", async (_req, res): Promise<void> => {
  res.json(GetRegistryOptionsResponse.parse(await registryOptions()));
});
router.get("/registry", async (req, res): Promise<void> => {
  const q = GetRegistryQueryParams.safeParse(req.query);
  if (!q.success) { res.status(400).json({ error: "Invalid registry filters" }); return; }
  res.json(GetRegistryResponse.parse(await registryDashboard(q.data)));
});
router.get("/registry/records", async (req, res): Promise<void> => {
  const q = GetRegistryRecordsQueryParams.safeParse(req.query);
  if (!q.success) { res.status(400).json({ error: "Invalid registry table parameters" }); return; }
  res.json(GetRegistryRecordsResponse.parse(await registryRecords(q.data)));
});
router.get("/registry/export", async (req, res): Promise<void> => {
  const q = GetRegistryRecordsQueryParams.safeParse(req.query);
  if (!q.success) { res.status(400).json({ error: "Invalid registry export filters" }); return; }
  const table = await registryRecords({ ...q.data, offset: 0, limit: 1 });
  const requested = Math.min(table.total, MONTHLY_EXPORT_ROW_LIMIT);
  const session = res.locals.authenticatedSession as AuthenticatedSession;
  if (session.role !== "user") {
    res.status(403).json({ error: "Sign in with your individual account to download exports." }); return;
  }
  const exportTable = req.query.exportTable;
  if (exportTable !== undefined && exportTable !== "registry-graph" && exportTable !== "registry-entries") {
    res.status(400).json({ error: "Invalid registry export table." }); return;
  }
  const tableKey = exportTable === "registry-graph" ? "registry-graph" : "registry-entries";
  const quota = requested > 0 ? await consumeExportRows(session.username, tableKey, requested) : { month: "", allowedRows: 0, used: 0, remaining: MONTHLY_EXPORT_ROW_LIMIT };
  if (requested > 0 && quota.allowedRows === 0) {
    const [year, number] = quota.month.split("-").map(Number);
    const reset = new Date(year, number, 1).toLocaleDateString("en-GB", { month: "long", year: "numeric" });
    res.status(429).json({ error: `You have reached your 1,000-row monthly export limit for this table. It resets in ${reset}.` });
    return;
  }
  const rows = await registryExport(q.data, quota.allowedRows);
  res.type("text/csv").attachment("aircraft-registry-filtered.csv");
  const stream = Readable.from(rows);
  stream.on("error", error => { req.log.error({ err: error }, "Registry CSV export failed"); res.destroy(error); });
  res.on("close", () => stream.destroy());
  stream.pipe(res);
});
export default router;
