import { and, desc, eq } from "drizzle-orm";
import { Router, type IRouter } from "express";
import { db, savedWorkTable } from "@workspace/db";
import { CreateSavedWorkBody, CreateSavedWorkResponse, DeleteSavedWorkParams, ListSavedWorkResponse } from "@workspace/api-zod";
import type { AuthenticatedSession } from "../lib/team-auth";

const router: IRouter = Router();
const MAX_FILTER_BYTES = 64 * 1024;
const WORKSPACE_KEY = "workspace";
const MODULE_KEYS = new Set([
  "summary", "deliveries", "orders", "aircraft-utilisation", "aviation-finance",
  "airline-financials", "market-value-lease-rates", "emissions", "aircraft-registry",
  "engine-profile", "jurisdiction-risk",
]);

function asResponse(row: typeof savedWorkTable.$inferSelect) {
  return {
    id: row.id,
    name: row.name,
    filters: row.filters,
    createdAt: row.createdAt.toISOString(),
  };
}

router.get("/saved-work", async (req, res): Promise<void> => {
  try {
    const session = res.locals.authenticatedSession as AuthenticatedSession;
    const rows = await db.select().from(savedWorkTable)
      .where(and(eq(savedWorkTable.username, session.username), eq(savedWorkTable.moduleKey, WORKSPACE_KEY)))
      .orderBy(desc(savedWorkTable.createdAt), desc(savedWorkTable.id));
    res.json(ListSavedWorkResponse.parse(rows.map(asResponse)));
  } catch (error) {
    req.log.error({ err: error }, "Could not load saved work");
    res.status(503).json({ error: "Saved work is temporarily unavailable. Please try again." });
  }
});

router.post("/saved-work", async (req, res): Promise<void> => {
  const parsed = CreateSavedWorkBody.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: "Enter a valid name and saved filter selection." }); return; }
  const name = parsed.data.name.trim();
  if (!name || name.length > 80) { res.status(400).json({ error: "Name your saved work using 1–80 characters." }); return; }
  const serialized = JSON.stringify(parsed.data.filters);
  if (serialized.length > MAX_FILTER_BYTES) { res.status(400).json({ error: "This filter selection is too large to save." }); return; }
  const entries = Object.entries(parsed.data.filters);
  if (!entries.length || entries.some(([module, filters]) =>
    !MODULE_KEYS.has(module) || !filters || typeof filters !== "object" || Array.isArray(filters)
  )) {
    res.status(400).json({ error: "Save filters from at least one valid dashboard tab." }); return;
  }
  try {
    const session = res.locals.authenticatedSession as AuthenticatedSession;
    const nameKey = name.toLocaleLowerCase("en");
    const [row] = await db.insert(savedWorkTable).values({
      username: session.username,
      moduleKey: WORKSPACE_KEY,
      name,
      nameKey,
      filters: parsed.data.filters,
    }).onConflictDoNothing({
      target: [savedWorkTable.username, savedWorkTable.moduleKey, savedWorkTable.nameKey],
    }).returning();
    if (!row) { res.status(409).json({ error: "A saved work item with that name already exists." }); return; }
    res.status(201).json(CreateSavedWorkResponse.parse(asResponse(row)));
  } catch (error) {
    req.log.error({ err: error }, "Could not save filter selection");
    res.status(503).json({ error: "Could not save this work right now. Please try again." });
  }
});

router.delete("/saved-work/:id", async (req, res): Promise<void> => {
  const params = DeleteSavedWorkParams.safeParse(req.params);
  if (!params.success) { res.status(400).json({ error: "Choose a valid saved work item." }); return; }
  try {
    const session = res.locals.authenticatedSession as AuthenticatedSession;
    const [row] = await db.delete(savedWorkTable)
      .where(and(eq(savedWorkTable.id, params.data.id), eq(savedWorkTable.username, session.username)))
      .returning({ id: savedWorkTable.id });
    if (!row) { res.status(404).json({ error: "Saved work item not found." }); return; }
    res.sendStatus(204);
  } catch (error) {
    req.log.error({ err: error }, "Could not delete saved work");
    res.status(503).json({ error: "Could not delete this work right now. Please try again." });
  }
});

export default router;
