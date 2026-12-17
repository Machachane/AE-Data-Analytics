import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { Request, Response, NextFunction } from "express";
import { and, eq, gt } from "drizzle-orm";
import { db, appUsersTable, teamSessionsTable } from "@workspace/db";

export const TEAM_USERNAME = "team";
export const SESSION_COOKIE = "__Host-ae-team";
export const SESSION_DURATION = 12 * 60 * 60 * 1000;
export const cookieOptions = { httpOnly: true, secure: true, sameSite: "lax" as const, path: "/" };
export const tokenHash = (token: string) => createHash("sha256").update(token).digest("hex");
export type AuthenticatedSession = { username: string; role: "admin" | "user"; expiresAt: Date };

export function credentialVersion() {
  const password = process.env.TEAM_LOGIN_PASSWORD;
  const secret = process.env.SESSION_SECRET;
  if (!password || !secret) throw new Error("Team authentication is not configured");
  return createHmac("sha256", secret).update(password).digest("hex");
}

export function credentialsMatch(username: string, password: string) {
  const expected = process.env.TEAM_LOGIN_PASSWORD;
  if (!expected || username.trim().toLowerCase() !== TEAM_USERNAME) return false;
  const passwordMatches = timingSafeEqual(
    createHash("sha256").update(password).digest(),
    createHash("sha256").update(expected).digest(),
  );
  return passwordMatches;
}

export function requestToken(req: Request): string | null {
  const token = req.cookies?.[SESSION_COOKIE];
  return typeof token === "string" && /^[a-f0-9]{64}$/.test(token) ? token : null;
}

export async function sessionFor(req: Request) {
  const version = credentialVersion();
  const token = requestToken(req);
  if (!token) return null;
  const [session] = await db.select({
    username: teamSessionsTable.username,
    role: teamSessionsTable.role,
    expiresAt: teamSessionsTable.expiresAt,
  })
    .from(teamSessionsTable).where(and(
      eq(teamSessionsTable.tokenHash, tokenHash(token)),
      eq(teamSessionsTable.credentialVersion, version),
      gt(teamSessionsTable.expiresAt, new Date()),
    )).limit(1);
  if (!session) return null;
  if (session.role === "user") {
    const [user] = await db.select({ isActive: appUsersTable.isActive })
      .from(appUsersTable).where(eq(appUsersTable.username, session.username)).limit(1);
    if (!user?.isActive) return null;
  }
  if (session.role !== "admin" && session.role !== "user") return null;
  return session ?? null;
}

// Cookies never authorize cross-origin writes, even from related subdomains.
export function sameOriginWrite(req: Request, res: Response, next: NextFunction) {
  if (["GET", "HEAD", "OPTIONS"].includes(req.method)) { next(); return; }
  const origin = req.get("origin");
  const hosts = [req.get("host"), req.get("x-forwarded-host")?.split(",")[0].trim()].filter(Boolean);
  let allowed = req.get("sec-fetch-site") !== "cross-site";
  if (origin) {
    try { allowed = allowed && hosts.includes(new URL(origin).host); }
    catch { allowed = false; }
  }
  if (!allowed) { res.status(403).json({ error: "Please submit this request from the platform." }); return; }
  next();
}

export async function requireTeamSession(req: Request, res: Response, next: NextFunction) {
  res.setHeader("Cache-Control", "no-store");
  try {
    const session = await sessionFor(req);
    if (!session) {
      res.status(401).json({ error: "Please sign in to access the platform." });
      return;
    }
    res.locals.authenticatedSession = session;
    next();
  } catch {
    req.log.error({ category: "team_auth_unavailable" }, "Team authentication unavailable");
    res.status(503).json({ error: "Sign-in is temporarily unavailable. Please try again shortly." });
  }
}

export function requireAdmin(req: Request, res: Response, next: NextFunction) {
  const session = res.locals.authenticatedSession as AuthenticatedSession | undefined;
  if (session?.role !== "admin") {
    res.status(403).json({ error: "Administrator access is required." });
    return;
  }
  next();
}
