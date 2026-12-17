import { Router, type IRouter } from "express";
import { ConsumeExportQuotaBody, ConsumeExportQuotaResponse } from "@workspace/api-zod";
import { AuthenticatedSession } from "../lib/team-auth";
import { consumeExportRows, MONTHLY_EXPORT_ROW_LIMIT } from "../lib/export-usage";

const router: IRouter = Router();

function resetLabel(month: string) {
  const [year, number] = month.split("-").map(Number);
  return new Date(year, number, 1).toLocaleDateString("en-GB", { month: "long", year: "numeric" });
}

router.post("/exports/consume", async (_req, res): Promise<void> => {
  const parsed = ConsumeExportQuotaBody.safeParse(_req.body);
  if (!parsed.success) { res.status(400).json({ error: "Choose a valid table and row count." }); return; }
  try {
    const session = res.locals.authenticatedSession as AuthenticatedSession;
    if (session.role !== "user") {
      res.status(403).json({ error: "Sign in with your individual account to download exports." });
      return;
    }
    const quota = await consumeExportRows(session.username, parsed.data.table, parsed.data.rows);
    if (quota.allowedRows === 0) {
      res.status(429).json({
        error: `You have reached your 1,000-row monthly export limit for this table. It resets in ${resetLabel(quota.month)}.`,
        month: quota.month,
        limit: MONTHLY_EXPORT_ROW_LIMIT,
        used: quota.used,
        remaining: quota.remaining,
      });
      return;
    }
    res.json(ConsumeExportQuotaResponse.parse({
      table: parsed.data.table,
      ...quota,
      limit: MONTHLY_EXPORT_ROW_LIMIT,
    }));
  } catch (error) {
    _req.log.error({ err: error }, "Could not record export usage");
    res.status(503).json({ error: "Export limits are temporarily unavailable. Please try again." });
  }
});

export default router;
