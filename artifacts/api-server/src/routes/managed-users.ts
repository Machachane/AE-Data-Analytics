import { Router, type IRouter } from "express";
import { and, desc, eq } from "drizzle-orm";
import {
  CreateManagedUserBody, CreateManagedUserResponse, ListManagedUsersResponse,
  ResetManagedUserPasswordBody, ResetManagedUserPasswordParams, SetManagedUserActiveBody,
  SetManagedUserActiveParams, SetManagedUserActiveResponse,
} from "@workspace/api-zod";
import { appUsersTable, db, teamSessionsTable } from "@workspace/db";
import { AuthenticatedSession, requireAdmin } from "../lib/team-auth";
import { EXPORT_TABLES, exportUsageFor, currentExportMonth, MONTHLY_EXPORT_ROW_LIMIT } from "../lib/export-usage";
import { hashPassword } from "../lib/passwords";

const router: IRouter = Router();
router.use("/auth/users", requireAdmin);

async function managedUser(username: string) {
  const [user] = await db.select().from(appUsersTable).where(eq(appUsersTable.username, username)).limit(1);
  if (!user) return null;
  const month = currentExportMonth();
  const usage = await exportUsageFor(username, month);
  const usedByTable = new Map(usage.map((item) => [item.table, item.used]));
  return {
    username: user.username,
    active: user.isActive,
    createdAt: user.createdAt.toISOString(),
    exportUsage: EXPORT_TABLES.map((table) => ({
      table,
      used: usedByTable.get(table) ?? 0,
      limit: MONTHLY_EXPORT_ROW_LIMIT,
    })),
  };
}

router.get("/auth/users", async (_req, res): Promise<void> => {
  const users = await db.select({ username: appUsersTable.username })
    .from(appUsersTable).orderBy(desc(appUsersTable.createdAt), appUsersTable.username);
  const rows = await Promise.all(users.map((user) => managedUser(user.username)));
  res.json(ListManagedUsersResponse.parse({
    month: currentExportMonth(),
    users: rows.filter((user) => user !== null),
  }));
});

router.post("/auth/users", async (req, res): Promise<void> => {
  const parsed = CreateManagedUserBody.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: "Use a 3–40 character username and a password of at least 12 characters." }); return; }
  const username = parsed.data.username.trim().toLowerCase();
  if (username === "team") { res.status(400).json({ error: "The username “team” is reserved for administrator access." }); return; }
  const passwordHash = await hashPassword(parsed.data.password);
  const [created] = await db.insert(appUsersTable)
    .values({ username, passwordHash, isActive: true })
    .onConflictDoNothing({ target: appUsersTable.username })
    .returning({ username: appUsersTable.username });
  if (!created) { res.status(409).json({ error: "That username already exists." }); return; }
  const user = await managedUser(created.username);
  res.status(201).json(CreateManagedUserResponse.parse(user));
});

router.patch("/auth/users/:username/active", async (req, res): Promise<void> => {
  const params = SetManagedUserActiveParams.safeParse(req.params);
  const body = SetManagedUserActiveBody.safeParse(req.body);
  if (!params.success || !body.success) { res.status(400).json({ error: "Invalid user or account status." }); return; }
  const username = params.data.username.trim().toLowerCase();
  const [updated] = await db.update(appUsersTable)
    .set({ isActive: body.data.active, updatedAt: new Date() })
    .where(eq(appUsersTable.username, username))
    .returning({ username: appUsersTable.username });
  if (!updated) { res.status(404).json({ error: "User account not found." }); return; }
  if (!body.data.active) {
    await db.delete(teamSessionsTable)
      .where(and(eq(teamSessionsTable.username, username), eq(teamSessionsTable.role, "user")));
  }
  const user = await managedUser(username);
  res.json(SetManagedUserActiveResponse.parse(user));
});

router.put("/auth/users/:username/password", async (req, res): Promise<void> => {
  const params = ResetManagedUserPasswordParams.safeParse(req.params);
  const body = ResetManagedUserPasswordBody.safeParse(req.body);
  if (!params.success || !body.success) { res.status(400).json({ error: "Use a password of at least 12 characters." }); return; }
  const username = params.data.username.trim().toLowerCase();
  const [updated] = await db.update(appUsersTable)
    .set({ passwordHash: await hashPassword(body.data.password), updatedAt: new Date() })
    .where(eq(appUsersTable.username, username))
    .returning({ username: appUsersTable.username });
  if (!updated) { res.status(404).json({ error: "User account not found." }); return; }
  await db.delete(teamSessionsTable)
    .where(and(eq(teamSessionsTable.username, username), eq(teamSessionsTable.role, "user")));
  res.sendStatus(204);
});

export default router;
