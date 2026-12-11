import { and, desc, eq } from "drizzle-orm";
import { Router, type IRouter } from "express";
import {
  GetMarketRateFeedbackCasesQueryParams,
  GetMarketRateFeedbackCasesResponse,
  ReviewMarketRateFeedbackBody,
  ReviewMarketRateFeedbackParams,
  ReviewMarketRateFeedbackResponse,
  SubmitMarketRateFeedbackBody,
  SubmitMarketRateFeedbackResponse,
} from "@workspace/api-zod";
import { db, marketRateFeedbackCasesTable } from "@workspace/db";
import { marketRates } from "../lib/market-rates";

const router: IRouter = Router();
const feedbackFields = ["leaseRateHigh", "leaseRateLow", "marketValue"] as const;
const rateLimits = new Map<string, { count: number; reset: number }>();
const caseShape = (item: typeof marketRateFeedbackCasesTable.$inferSelect) => ({
  ...item,
  aircraft: item.aircraft,
  originalValues: item.originalValues,
  proposedValues: item.proposedValues,
});

router.get("/market-value-lease-rates/feedback", async (req, res): Promise<void> => {
  const parsed = GetMarketRateFeedbackCasesQueryParams.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: "Choose a valid feedback case status." });
    return;
  }
  const query = db.select().from(marketRateFeedbackCasesTable);
  const cases = await (parsed.data.status
    ? query.where(eq(marketRateFeedbackCasesTable.status, parsed.data.status))
    : query).orderBy(desc(marketRateFeedbackCasesTable.submittedAt), desc(marketRateFeedbackCasesTable.id)).limit(200);
  res.json(GetMarketRateFeedbackCasesResponse.parse({ cases: cases.map(caseShape) }));
});

router.post("/market-value-lease-rates/feedback", async (req, res): Promise<void> => {
  const parsed = SubmitMarketRateFeedbackBody.safeParse(req.body);
  if (!parsed.success || !parsed.data.rationale.trim()) {
    res.status(400).json({ error: "Choose at least one valuation field and explain the suggestion." });
    return;
  }
  const proposed = parsed.data.proposedValues;
  const fields = Object.keys(proposed);
  if (!fields.length || fields.some(field => !feedbackFields.includes(field as typeof feedbackFields[number]))) {
    res.status(400).json({ error: "Suggest at least one supported valuation field." });
    return;
  }

  const now = Date.now();
  for (const [key, limit] of rateLimits) if (limit.reset <= now) rateLimits.delete(key);
  const key = req.ip ?? req.socket.remoteAddress ?? "shared";
  const limit = rateLimits.get(key) ?? { count: 0, reset: now + 60_000 };
  if (limit.count >= 10 || rateLimits.size > 5000) {
    res.setHeader("Retry-After", "60");
    res.status(429).json({ error: "Please wait a minute before submitting another suggestion." });
    return;
  }

  const dataset = await marketRates();
  const row = dataset.rows.find(item => item.id === parsed.data.recordId);
  if (!row) {
    res.status(404).json({ error: "That valuation record is no longer available." });
    return;
  }
  const originalValues: Record<string, number | null> = {};
  for (const field of fields) {
    const value = proposed[field as keyof typeof proposed];
    if (value !== null && (typeof value !== "number" || !Number.isFinite(value))) {
      res.status(400).json({ error: "Suggested values must be valid numbers or blank." });
      return;
    }
    originalValues[field] = row[field as typeof feedbackFields[number]];
  }
  if (fields.every(field => originalValues[field] === proposed[field as keyof typeof proposed])) {
    res.status(400).json({ error: "At least one suggested value must differ from the current record." });
    return;
  }

  limit.count++;
  rateLimits.set(key, limit);
  const [saved] = await db.insert(marketRateFeedbackCasesTable).values({
    recordId: row.id,
    aircraft: {
      vintage: row.vintage,
      manufacturer: row.manufacturer,
      aircraftType: row.aircraftType,
      aircraftRole: row.aircraftRole,
      marketGroup: row.marketGroup,
      family: row.family,
      icao1: row.icao1,
      icao2: row.icao2,
    },
    originalValues,
    proposedValues: proposed,
    rationale: parsed.data.rationale.trim(),
  }).returning();
  res.status(201).json(SubmitMarketRateFeedbackResponse.parse(caseShape(saved)));
});

router.patch("/market-value-lease-rates/feedback/:id", async (req, res): Promise<void> => {
  const params = ReviewMarketRateFeedbackParams.safeParse(req.params);
  const body = ReviewMarketRateFeedbackBody.safeParse(req.body);
  if (!params.success || !body.success) {
    res.status(400).json({ error: "Provide a valid approval or rejection decision." });
    return;
  }
  const [reviewed] = await db.update(marketRateFeedbackCasesTable).set({
    status: body.data.decision === "approve" ? "approved" : "rejected",
    reviewNote: body.data.reviewNote?.trim() || null,
    reviewedAt: new Date(),
  }).where(and(
    eq(marketRateFeedbackCasesTable.id, params.data.id),
    eq(marketRateFeedbackCasesTable.status, "pending"),
  )).returning();
  if (!reviewed) {
    const [existing] = await db.select({ id: marketRateFeedbackCasesTable.id })
      .from(marketRateFeedbackCasesTable)
      .where(eq(marketRateFeedbackCasesTable.id, params.data.id)).limit(1);
    res.status(existing ? 409 : 404).json({
      error: existing ? "This feedback case has already been reviewed." : "Feedback case not found.",
    });
    return;
  }
  res.json(ReviewMarketRateFeedbackResponse.parse(caseShape(reviewed)));
});

export default router;
