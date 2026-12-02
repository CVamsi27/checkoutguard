import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { Context, MiddlewareHandler } from "hono";
import type {
  AuthMode,
  AuthUser,
  AuthWorkspace,
  PlanTier,
  WorkspaceRole,
} from "../shared/types.ts";
import { ensureDefaultLocalWorkspace } from "./db.ts";

export const SESSION_COOKIE_NAME = "checkoutguard_session";

const MAGIC_LINK_TTL_MS = 15 * 60_000;
const SESSION_TTL_MS = 7 * 24 * 60 * 60_000;
const DEV_SESSION_SECRET_FALLBACK =
  "checkoutguard-dev-session-secret-local-only";

export class AuthValidationError extends Error {
  readonly statusCode: 400 | 401;

  constructor(message: string, statusCode: 400 | 401 = 400) {
    super(message);
    this.name = "AuthValidationError";
    this.statusCode = statusCode;
  }
}

export interface MagicLinkResult {
  rawToken: string;
  expiresAt: string;
  email: string;
  name: string | null;
}

export interface WorkspaceSession {
  sessionId: string;
  user: AuthUser;
  workspace: AuthWorkspace;
  role: WorkspaceRole;
  expiresAt: string;
  authMode?: AuthMode;
}

export interface VerifyMagicLinkResult extends WorkspaceSession {
  sessionCookieValue: string;
}

export interface RequireWorkspaceSessionOptions {
  db: DatabaseSync;
  authMode?: AuthMode;
  sessionSecret?: string;
}

type SqlRow = Record<string, unknown>;

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function asNullableString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

export function resolveSessionSecret(secretOverride?: string): string {
  const candidate =
    typeof secretOverride === "string"
      ? secretOverride.trim()
      : (process.env.CHECKOUTGUARD_SESSION_SECRET ?? "").trim();

  if (candidate) {
    return candidate;
  }

  if (process.env.NODE_ENV === "production") {
    throw new Error(
      "CHECKOUTGUARD_SESSION_SECRET is required when NODE_ENV=production",
    );
  }

  return DEV_SESSION_SECRET_FALLBACK;
}

export function resolveAuthMode(override?: AuthMode): AuthMode {
  if (override === "none" || override === "required") {
    return override;
  }
  return process.env.CHECKOUTGUARD_AUTH_MODE === "none" ? "none" : "required";
}

function signSessionId(sessionId: string, secret?: string): string {
  const key = resolveSessionSecret(secret);
  const sig = crypto
    .createHmac("sha256", key)
    .update(sessionId, "utf8")
    .digest("hex");
  return `${sessionId}.${sig}`;
}

function verifySignedSessionToken(
  token: string,
  secret?: string,
): string | null {
  const dotIdx = token.indexOf(".");
  if (dotIdx <= 0 || dotIdx === token.length - 1) {
    return null;
  }
  const sessionId = token.slice(0, dotIdx);
  const providedSig = token.slice(dotIdx + 1).toLowerCase();
  if (!sessionId || !/^[0-9a-f]{64}$/.test(providedSig)) {
    return null;
  }

  const key = resolveSessionSecret(secret);
  const expectedSig = crypto
    .createHmac("sha256", key)
    .update(sessionId, "utf8")
    .digest("hex");

  const providedBuf = Buffer.from(providedSig, "utf8");
  const expectedBuf = Buffer.from(expectedSig, "utf8");
  if (
    providedBuf.length !== expectedBuf.length ||
    !crypto.timingSafeEqual(providedBuf, expectedBuf)
  ) {
    return null;
  }

  return sessionId;
}

export function parseCookies(
  cookieHeader: string | null | undefined,
): Record<string, string> {
  const result: Record<string, string> = {};
  if (!cookieHeader) {
    return result;
  }

  for (const part of cookieHeader.split(";")) {
    const eqIdx = part.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = part.slice(0, eqIdx).trim();
    const rawVal = part.slice(eqIdx + 1).trim();
    if (!key) continue;
    try {
      result[key] = decodeURIComponent(rawVal);
    } catch {
      result[key] = rawVal;
    }
  }

  return result;
}

export function buildSessionCookieHeader(
  sessionCookieValue: string,
  maxAgeSeconds = Math.floor(SESSION_TTL_MS / 1000),
): string {
  const secureFlag = process.env.NODE_ENV === "production" ? "; Secure" : "";
  return `${SESSION_COOKIE_NAME}=${encodeURIComponent(sessionCookieValue)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAgeSeconds}${secureFlag}`;
}

export function buildClearSessionCookieHeader(): string {
  const secureFlag = process.env.NODE_ENV === "production" ? "; Secure" : "";
  return `${SESSION_COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secureFlag}`;
}

function slugifyLabel(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned.slice(0, 32) || "workspace";
}

export function requestMagicLink(
  db: DatabaseSync,
  input: { email: string; name?: string | null },
): MagicLinkResult {
  const email = typeof input.email === "string" ? input.email.trim().toLowerCase() : "";
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new AuthValidationError("A valid email address is required", 400);
  }

  const name =
    typeof input.name === "string" && input.name.trim().length > 0
      ? input.name.trim().slice(0, 80)
      : null;

  const rawToken = crypto.randomBytes(32).toString("base64url");
  const tokenHash = crypto
    .createHash("sha256")
    .update(rawToken, "utf8")
    .digest("hex");
  const nowMs = Date.now();
  const createdAt = new Date(nowMs).toISOString();
  const expiresAt = new Date(nowMs + MAGIC_LINK_TTL_MS).toISOString();

  db.prepare(`
    INSERT INTO auth_magic_links (
      id, email, name, token_hash, expires_at, consumed_at, created_at
    ) VALUES (?, ?, ?, ?, ?, NULL, ?)
  `).run(crypto.randomUUID(), email, name, tokenHash, expiresAt, createdAt);

  return {
    rawToken,
    expiresAt,
    email,
    name,
  };
}

export function verifyMagicLink(
  db: DatabaseSync,
  rawToken: string,
  sessionSecret?: string,
): VerifyMagicLinkResult {
  const normalizedToken = typeof rawToken === "string" ? rawToken.trim() : "";
  if (!normalizedToken) {
    throw new AuthValidationError("Magic link token is required", 400);
  }

  const tokenHash = crypto
    .createHash("sha256")
    .update(normalizedToken, "utf8")
    .digest("hex");
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  db.exec("BEGIN IMMEDIATE");
  try {
    const linkRow = db
      .prepare("SELECT * FROM auth_magic_links WHERE token_hash = ?")
      .get(tokenHash) as SqlRow | undefined;

    if (!linkRow) {
      throw new AuthValidationError("Invalid or unknown magic link token", 401);
    }

    if (linkRow.consumed_at !== null && linkRow.consumed_at !== undefined) {
      throw new AuthValidationError("Magic link token has already been used", 401);
    }

    const linkExpiresMs = Date.parse(asString(linkRow.expires_at));
    if (!Number.isFinite(linkExpiresMs) || linkExpiresMs <= nowMs) {
      throw new AuthValidationError("Magic link token has expired", 401);
    }

    const consumeResult = db
      .prepare(
        "UPDATE auth_magic_links SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL",
      )
      .run(nowIso, asString(linkRow.id));

    if (Number(consumeResult.changes) !== 1) {
      throw new AuthValidationError("Magic link token has already been used", 401);
    }

    const email = asString(linkRow.email).toLowerCase();
    const linkName = asNullableString(linkRow.name);

    let userRow = db
      .prepare("SELECT * FROM users WHERE email = ?")
      .get(email) as SqlRow | undefined;

    if (!userRow) {
      const userId = crypto.randomUUID();
      db.prepare(
        "INSERT INTO users (id, email, name, created_at) VALUES (?, ?, ?, ?)",
      ).run(userId, email, linkName, nowIso);
      userRow = db
        .prepare("SELECT * FROM users WHERE id = ?")
        .get(userId) as SqlRow | undefined;
    } else if (linkName && !asNullableString(userRow.name)) {
      db.prepare("UPDATE users SET name = ? WHERE id = ?").run(
        linkName,
        asString(userRow.id),
      );
      userRow = db
        .prepare("SELECT * FROM users WHERE id = ?")
        .get(asString(userRow.id)) as SqlRow | undefined;
    }

    if (!userRow) {
      throw new Error("Failed to upsert user");
    }

    const user: AuthUser = {
      id: asString(userRow.id),
      email: asString(userRow.email),
      name: asNullableString(userRow.name),
      createdAt: asString(userRow.created_at),
    };

    let memberRow = db
      .prepare(
        `SELECT w.*, wm.role as member_role
         FROM workspaces w
         INNER JOIN workspace_members wm ON wm.workspace_id = w.id
         WHERE wm.user_id = ?
         ORDER BY w.created_at ASC
         LIMIT 1`,
      )
      .get(user.id) as SqlRow | undefined;

    if (!memberRow) {
      const workspaceId = crypto.randomUUID();
      const localPart = email.split("@")[0] ?? "team";
      const workspaceName = user.name
        ? `${user.name}'s Workspace`
        : `${localPart}'s Workspace`;
      const slug = `${slugifyLabel(localPart)}-${crypto.randomBytes(3).toString("hex")}`;

      db.prepare(
        `INSERT INTO workspaces (id, name, slug, plan_tier, owner_user_id, created_at)
         VALUES (?, ?, ?, 'free', ?, ?)`,
      ).run(workspaceId, workspaceName, slug, user.id, nowIso);

      db.prepare(
        `INSERT INTO workspace_members (workspace_id, user_id, role, created_at)
         VALUES (?, ?, 'owner', ?)`,
      ).run(workspaceId, user.id, nowIso);

      memberRow = db
        .prepare(
          `SELECT w.*, wm.role as member_role
           FROM workspaces w
           INNER JOIN workspace_members wm ON wm.workspace_id = w.id
           WHERE wm.workspace_id = ? AND wm.user_id = ?`,
        )
        .get(workspaceId, user.id) as SqlRow | undefined;
    }

    if (!memberRow) {
      throw new Error("Failed to resolve user workspace");
    }

    const workspace: AuthWorkspace = {
      id: asString(memberRow.id),
      name: asString(memberRow.name),
      slug: asString(memberRow.slug),
      planTier: asString(memberRow.plan_tier, "free") as PlanTier,
      ownerUserId: asString(memberRow.owner_user_id),
      createdAt: asString(memberRow.created_at),
    };
    const role = asString(memberRow.member_role, "owner") as WorkspaceRole;

    const sessionId = crypto.randomUUID();
    const sessionExpiresAt = new Date(nowMs + SESSION_TTL_MS).toISOString();

    db.prepare(
      `INSERT INTO auth_sessions (id, user_id, workspace_id, expires_at, revoked_at, created_at)
       VALUES (?, ?, ?, ?, NULL, ?)`,
    ).run(sessionId, user.id, workspace.id, sessionExpiresAt, nowIso);

    db.exec("COMMIT");

    const sessionCookieValue = signSessionId(sessionId, sessionSecret);

    return {
      sessionId,
      sessionCookieValue,
      expiresAt: sessionExpiresAt,
      user,
      workspace,
      role,
    };
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // Ignore rollback errors
    }
    throw err;
  }
}

export function resolveSession(
  db: DatabaseSync,
  cookieHeader: string | null | undefined,
  secret?: string,
): WorkspaceSession | null {
  const cookies = parseCookies(cookieHeader);
  const rawCookieVal = cookies[SESSION_COOKIE_NAME];
  if (!rawCookieVal) {
    return null;
  }

  const sessionId = verifySignedSessionToken(rawCookieVal, secret);
  if (!sessionId) {
    return null;
  }

  const row = db
    .prepare(
      `SELECT
         s.id AS session_id,
         s.expires_at AS session_expires_at,
         s.revoked_at AS session_revoked_at,
         u.id AS u_id,
         u.email AS u_email,
         u.name AS u_name,
         u.created_at AS u_created_at,
         w.id AS w_id,
         w.name AS w_name,
         w.slug AS w_slug,
         w.plan_tier AS w_plan_tier,
         w.owner_user_id AS w_owner_user_id,
         w.created_at AS w_created_at,
         wm.role AS member_role
       FROM auth_sessions s
       INNER JOIN users u ON u.id = s.user_id
       INNER JOIN workspaces w ON w.id = s.workspace_id
       LEFT JOIN workspace_members wm ON wm.workspace_id = w.id AND wm.user_id = u.id
       WHERE s.id = ? AND s.revoked_at IS NULL`,
    )
    .get(sessionId) as SqlRow | undefined;

  if (!row) {
    return null;
  }

  const expiresMs = Date.parse(asString(row.session_expires_at));
  if (!Number.isFinite(expiresMs) || expiresMs <= Date.now()) {
    return null;
  }

  return {
    sessionId: asString(row.session_id),
    expiresAt: asString(row.session_expires_at),
    user: {
      id: asString(row.u_id),
      email: asString(row.u_email),
      name: asNullableString(row.u_name),
      createdAt: asString(row.u_created_at),
    },
    workspace: {
      id: asString(row.w_id),
      name: asString(row.w_name),
      slug: asString(row.w_slug),
      planTier: asString(row.w_plan_tier, "free") as PlanTier,
      ownerUserId: asString(row.w_owner_user_id),
      createdAt: asString(row.w_created_at),
    },
    role: asString(row.member_role, "member") as WorkspaceRole,
    authMode: "required",
  };
}

export function revokeSession(db: DatabaseSync, sessionId: string): boolean {
  const nowIso = new Date().toISOString();
  const result = db
    .prepare(
      "UPDATE auth_sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL",
    )
    .run(nowIso, sessionId);
  return Number(result.changes) > 0;
}

export function verifySameOriginCsrf(req: Request): boolean {
  const method = req.method.toUpperCase();
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") {
    return true;
  }

  const forwardedHost = req.headers
    .get("x-forwarded-host")
    ?.split(",")[0]
    ?.trim();
  const hostHeader = req.headers.get("host")?.trim();
  const fallbackHost = new URL(req.url).host;
  const expectedHost = (forwardedHost || hostHeader || fallbackHost).toLowerCase();

  const originHeader = req.headers.get("origin");
  if (originHeader !== null) {
    const trimmed = originHeader.trim();
    if (!trimmed || trimmed === "null") {
      return false;
    }
    try {
      const parsedOrigin = new URL(trimmed);
      return parsedOrigin.host.toLowerCase() === expectedHost;
    } catch {
      return false;
    }
  }

  const refererHeader = req.headers.get("referer");
  if (refererHeader !== null && refererHeader.trim()) {
    try {
      const parsedReferer = new URL(refererHeader.trim());
      return parsedReferer.host.toLowerCase() === expectedHost;
    } catch {
      return false;
    }
  }

  return true;
}

export function requireWorkspaceSession(
  options: RequireWorkspaceSessionOptions,
): MiddlewareHandler {
  return async (c, next) => {
    if (!verifySameOriginCsrf(c.req.raw)) {
      return c.json(
        {
          error:
            "Cross-origin mutating request blocked (CSRF Origin host mismatch)",
        },
        403,
      );
    }

    const authMode = resolveAuthMode(options.authMode);
    if (authMode === "none") {
      const local = ensureDefaultLocalWorkspace(options.db);
      const session: WorkspaceSession = {
        sessionId: "local-dev-session",
        user: local.user,
        workspace: local.workspace,
        role: "owner",
        expiresAt: new Date(Date.now() + SESSION_TTL_MS).toISOString(),
        authMode: "none",
      };
      c.set("workspaceSession", session);
      await next();
      return;
    }

    const session = resolveSession(
      options.db,
      c.req.header("cookie"),
      options.sessionSecret,
    );
    if (!session) {
      return c.json({ error: "Authentication required" }, 401);
    }

    c.set("workspaceSession", session);
    await next();
  };
}

export function getContextWorkspaceSession(c: Context): WorkspaceSession {
  const session = c.get("workspaceSession") as WorkspaceSession | undefined;
  if (!session) {
    throw new Error("Workspace session missing from request context");
  }
  return session;
}
