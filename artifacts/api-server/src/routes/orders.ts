import { Router, type IRouter } from "express";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { GetOrdersResponse } from "@workspace/api-zod";
import { activeOrders } from "../lib/analytics-data";

const router: IRouter = Router();
const dataPath = fileURLToPath(new URL("../data/orders.json", import.meta.url));
let dataset: ReturnType<typeof GetOrdersResponse.parse> | undefined;
let activeDataset: { id: number; promise: Promise<ReturnType<typeof GetOrdersResponse.parse>> } | undefined;

router.get("/orders", async (_req, res): Promise<void> => {
  const current = await activeOrders();
  if (current) {
    const releaseId = current.importId;
    if (activeDataset?.id !== releaseId) {
      activeDataset = { id: releaseId, promise: Promise.resolve(GetOrdersResponse.parse(current)) };
    }
    res.setHeader("Cache-Control", "private, max-age=300");
    res.json(await activeDataset.promise);
    return;
  }
  if (!dataset) {
    dataset = GetOrdersResponse.parse(JSON.parse(await readFile(dataPath, "utf8")));
  }
  res.setHeader("Cache-Control", "private, max-age=300");
  res.json(dataset);
});

export default router;
