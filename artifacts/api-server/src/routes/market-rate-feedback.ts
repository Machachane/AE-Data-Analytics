import { Readable } from "node:stream";
import { and, desc, eq } from "drizzle-orm";
import { Router, type IRouter } from "express";
import {
  GetMarketRateFeedbackEvidenceParams,
  GetMarketRateFeedbackCasesQueryParams,
  GetMarketRateFeedbackCasesResponse,
  RequestMarketRateEvidenceUploadBody,
  RequestMarketRateEvidenceUploadResponse,
  ReviewMarketRateFeedbackBody,
  ReviewMarketRateFeedbackParams,
  ReviewMarketRateFeedbackResponse,
  SubmitMarketRateFeedbackBody,
  SubmitMarketRateFeedbackResponse,
} from "@workspace/api-zod";
import { analyticsDatasetAdjustmentTable, db, marketRateFeedbackCasesTable } from "@workspace/db";
import { marketRateIdentity, marketRates } from "../lib/market-rates";
import { ObjectNotFoundError, ObjectStorageService } from "../lib/objectStorage";

const router: IRouter = Router();
const feedbackFields = ["leaseRateHigh", "leaseRateLow", "marketValue"] as const;
const MAX_EVIDENCE_FILES = 5;
const MAX_EVIDENCE_FILE_BYTES = 20 * 1024 * 1024;
const MAX_EVIDENCE_TOTAL_BYTES = 40 * 1024 * 1024;
const EVIDENCE_TYPES: Record<string, string> = {
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".avif": "image/avif",
  ".csv": "text/csv",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
};
const objectStorage = new ObjectStorageService();
const rateLimits = new Map<string, { count: number; reset: number }>();
const caseShape = (item: typeof marketRateFeedbackCasesTable.$inferSelect) => ({
  ...item,
  aircraft: item.aircraft,
  originalValues: item.originalValues,
  proposedValues: item.proposedValues,
  evidence: item.evidence,
});
const evidenceTypeForName = (name: string) => EVIDENCE_TYPES[name.slice(name.lastIndexOf(".")).toLowerCase()];

router.post("/market-value-lease-rates/feedback/uploads/request-url", async (req, res): Promise<void> => {
  const parsed = RequestMarketRateEvidenceUploadBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Provide a valid evidence file name, size and type." });
    return;
  }
  const { name, size } = parsed.data;
  const contentType = evidenceTypeForName(name);
  if (!contentType || size > MAX_EVIDENCE_FILE_BYTES || !name.trim() || name.includes("/") || name.includes("\\")) {
    res.status(400).json({ error: "Evidence must be a supported PDF, image, CSV or Excel file up to 20 MB." });
    return;
  }
  const suppliedType = parsed.data.contentType;
  if (suppliedType && suppliedType !== contentType && suppliedType !== "application/octet-stream") {
    res.status(400).json({ error: "The file type does not match its file name." });
    return;
  }
  try {
    const uploadURL = await objectStorage.getObjectEntityUploadURL("uploads/market-rate-feedback");
    const objectPath = objectStorage.normalizeObjectEntityPath(uploadURL);
    res.json(RequestMarketRateEvidenceUploadResponse.parse({
      uploadURL,
      objectPath,
      metadata: { ...parsed.data, contentType },
    }));
  } catch (error) {
    req.log.error({ err: error }, "Could not create a private evidence upload URL");
    res.status(500).json({ error: "Could not prepare the evidence upload. Please try again." });
  }
});

router.get("/market-value-lease-rates/feedback/:caseId/evidence/:evidenceIndex", async (req, res): Promise<void> => {
  const params = GetMarketRateFeedbackEvidenceParams.safeParse(req.params);
  if (!params.success) {
    res.status(404).json({ error: "Evidence not found." });
    return;
  }
  const [item] = await db.select().from(marketRateFeedbackCasesTable)
    .where(eq(marketRateFeedbackCasesTable.id, params.data.caseId)).limit(1);
  const evidence = item?.evidence[params.data.evidenceIndex];
  if (!evidence) {
    res.status(404).json({ error: "Evidence not found." });
    return;
  }
  try {
    const file = await objectStorage.getObjectEntityFile(evidence.objectPath);
    const response = await objectStorage.downloadObject(file, 0);
    res.status(response.status);
    response.headers.forEach((value, key) => res.setHeader(key, value));
    const safeName = evidence.name.replace(/[\r\n"\\]/g, "_");
    res.setHeader("Content-Disposition", `attachment; filename="${safeName}"`);
    res.setHeader("Cache-Control", "private, no-store");
    if (response.body) {
      Readable.fromWeb(response.body as ReadableStream<Uint8Array>).pipe(res);
    } else {
      res.end();
    }
  } catch (error) {
    if (error instanceof ObjectNotFoundError) {
      res.status(404).json({ error: "Evidence file could not be found." });
      return;
    }
    req.log.error({ err: error, caseId: params.data.caseId, evidenceIndex: params.data.evidenceIndex }, "Could not serve private feedback evidence");
    res.status(500).json({ error: "Could not download this evidence file." });
  }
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
  const evidence = parsed.data.evidence ?? [];
  if (evidence.length > MAX_EVIDENCE_FILES || evidence.reduce((total, item) => total + item.size, 0) > MAX_EVIDENCE_TOTAL_BYTES) {
    res.status(400).json({ error: "Attach no more than five evidence files with a combined size under 40 MB." });
    return;
  }
  for (const attachment of evidence) {
    const expectedType = evidenceTypeForName(attachment.name);
    if (!expectedType || attachment.contentType !== expectedType || attachment.size > MAX_EVIDENCE_FILE_BYTES ||
      !attachment.objectPath.startsWith("/objects/uploads/market-rate-feedback/")) {
      res.status(400).json({ error: "One or more evidence files are invalid or unsupported." });
      return;
    }
    try {
      const file = await objectStorage.getObjectEntityFile(attachment.objectPath);
      const [metadata] = await file.getMetadata();
      if (Number(metadata.size) !== attachment.size || metadata.contentType !== expectedType) {
        res.status(400).json({ error: "One or more evidence files are incomplete or do not match their file details." });
        return;
      }
    } catch (error) {
      if (error instanceof ObjectNotFoundError) {
        res.status(400).json({ error: "One or more evidence files could not be found. Upload them again." });
        return;
      }
      throw error;
    }
  }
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
  const identity = await marketRateIdentity(row.id);
  const [saved] = await db.insert(marketRateFeedbackCasesTable).values({
    recordId: row.id,
    recordKey: identity.recordKey,
    sourceImportId: identity.sourceImportId,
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
    evidence,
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
  const reviewed = await db.transaction(async (tx) => {
    const [updated] = await tx.update(marketRateFeedbackCasesTable).set({
      status: body.data.decision === "approve" ? "approved" : "rejected",
      reviewNote: body.data.reviewNote?.trim() || null,
      reviewedAt: new Date(),
    }).where(and(
      eq(marketRateFeedbackCasesTable.id, params.data.id),
      eq(marketRateFeedbackCasesTable.status, "pending"),
    )).returning();
    if (!updated) return null;
    if (updated.status === "approved" && updated.recordKey) {
      const now = new Date();
      for (const [field, value] of Object.entries(updated.proposedValues)) {
        if (value === undefined) continue;
        await tx.update(analyticsDatasetAdjustmentTable)
          .set({ status: "superseded", supersededAt: now })
          .where(and(
            eq(analyticsDatasetAdjustmentTable.module, "market-value-lease-rates"),
            eq(analyticsDatasetAdjustmentTable.recordKey, updated.recordKey),
            eq(analyticsDatasetAdjustmentTable.field, field),
            eq(analyticsDatasetAdjustmentTable.status, "active"),
          ));
        await tx.insert(analyticsDatasetAdjustmentTable).values({
          module: "market-value-lease-rates",
          recordKey: updated.recordKey,
          field,
          value,
          caseType: "market_rate_feedback",
          caseId: updated.id,
          baseImportId: updated.sourceImportId ?? null,
          status: "active",
        });
      }
    }
    return updated;
  });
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
