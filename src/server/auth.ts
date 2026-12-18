import type { Context, MiddlewareHandler } from "hono";
import type { Vars, Principal } from "../types.ts";
import { ApiError, parse, secureCompare, sha256, uid } from "./core.ts";
import type { Identity, IdentityProvider } from "./identity/types.ts";
import { identitySubjectKey } from "./identity/types.ts";
import { oidcProvider } from "./identity/oidc.ts";
import { accessProvider } from "./identity/access.ts";
import { localProvider } from "./identity/local.ts";

const providers: IdentityProvider[] = [oidcProvider, accessProvider, localProvider];

function extractToken(c: Context<Vars>): string | undefined {
  const cookie = c.req.header("cookie")?.match(/(?:^|;\s*)CF_Authorization=([^;]+)/)?.[1];
  const authorization = c.req.header("authorization");
  const bearer =
    authorization?.startsWith("Bearer ") && !authorization.startsWith("Bearer reg_")
      ? authorization.slice(7)
      : undefined;
  return c.req.header("cf-access-jwt-assertion") || cookie || bearer;
}

async function getIdentity(c: Context<Vars>): Promise<{ provider: string; identity: Identity } | null> {
  const token = extractToken(c);
  if (token) {
    for (const provider of providers) {
      let identity: Identity | null = null;
      try {
        identity = await provider.verify(token, c.env);
      } catch {
        identity = null;
      }
      if (identity) return { provider: provider.name, identity };
    }
  }
  // Explicit localhost-only dev bypass; never active in a deployed environment.
  const devKey = c.env.LOCAL_DEV_KEY ?? "";
  if (
    c.env.APP_ENV === "local" &&
    c.env.PROFILE !== "cloudflare" &&
    devKey.length > 0 &&
    new URL(c.req.url).hostname === "localhost" &&
    secureCompare(c.req.header("x-local-dev-key") ?? "", devKey)
  ) {
    return {
      provider: "dev",
      identity: {
        issuer: "local-dev",
        subject: "local-dev",
        email: String(c.env.BOOTSTRAP_ADMIN_EMAIL || "local@example.test").toLowerCase(),
        claims: {},
      },
    };
  }
  return null;
}

async function bootstrap(c: Context<Vars>, sub: string, email: string): Promise<void> {
  const db = c.env.DB, allowed = c.env.BOOTSTRAP_ADMIN_EMAIL?.toLowerCase();
  if (!allowed || email !== allowed) throw new ApiError("identity_not_provisioned", 403);
  const existing = await db.prepare("SELECT COUNT(*) AS count FROM users").first<{ count: number }>();
  if ((existing?.count ?? 1) !== 0) throw new ApiError("identity_not_provisioned", 403);
  const org = uid(), ws = uid(), user = uid();
  try {
    await db.batch([
      db.prepare("INSERT INTO organizations(id,name) VALUES(?,?)").bind(org, "Internal"),
      db.prepare("INSERT INTO workspaces(id,organization_id,name) VALUES(?,?,?)").bind(ws, org, "Default Workspace"),
      db.prepare("INSERT INTO users(id,access_subject,email) VALUES(?,?,?)").bind(user, sub, email),
      db.prepare("INSERT INTO workspace_members(workspace_id,user_id,role) VALUES(?,?,'admin')").bind(ws, user),
    ]);
  } catch {
    throw new ApiError("identity_not_provisioned", 403);
  }
}

async function resolveServicePrincipal(c: Context<Vars>, token: string): Promise<Principal | null> {
  const hashed = await sha256(token);
  const row = await c.env.DB.prepare(
    "SELECT t.*,w.organization_id FROM service_tokens t JOIN workspaces w ON w.id=t.workspace_id WHERE t.token_hash=? AND t.revoked_at IS NULL AND (t.expires_at IS NULL OR datetime(t.expires_at)>CURRENT_TIMESTAMP)",
  )
    .bind(hashed)
    .first<any>();
  if (!row) return null;
  return {
    kind: "service",
    id: row.id,
    workspace_id: row.workspace_id,
    organization_id: row.organization_id,
    role: "service",
    scopes: parse(row.scopes_json, []),
  };
}

async function resolveHumanPrincipal(c: Context<Vars>): Promise<Principal | null> {
  let verified: { provider: string; identity: Identity } | null = null;
  try {
    verified = await getIdentity(c);
  } catch {
    throw new ApiError("authentication_required", 401);
  }
  if (!verified) return null;
  const subjectKey = identitySubjectKey(verified.provider, verified.identity);
  const selectMembers =
    "SELECT u.id,u.email,m.role,m.workspace_id,w.organization_id FROM users u JOIN workspace_members m ON u.id=m.user_id JOIN workspaces w ON w.id=m.workspace_id WHERE u.access_subject=? AND m.active=1";
  let rows = await c.env.DB.prepare(selectMembers).bind(subjectKey).all<any>();
  if (!rows.results.length) {
    await bootstrap(c, subjectKey, verified.identity.email);
    rows = await c.env.DB.prepare(selectMembers).bind(subjectKey).all<any>();
  }
  const selected = c.req.header("x-workspace-id");
  const member = selected ? rows.results.find((r) => r.workspace_id === selected) : rows.results[0];
  if (!member) return null;
  return {
    kind: "human",
    id: member.id,
    workspace_id: member.workspace_id,
    organization_id: member.organization_id,
    role: member.role,
    email: member.email,
    issuer: verified.identity.issuer,
  };
}

export const authenticate: MiddlewareHandler<Vars> = async (c, next) => {
  const authorization = c.req.header("authorization");
  let principal: Principal | null = null;
  if (authorization?.startsWith("Bearer reg_")) {
    principal = await resolveServicePrincipal(c, authorization.slice(7));
  } else {
    principal = await resolveHumanPrincipal(c);
  }
  if (!principal) throw new ApiError("authentication_required", 401);
  c.set("principal", principal);
  await next();
};
export function p(c: Context<Vars>): Principal {
  return c.get("principal");
}
export function requireScope(c: Context<Vars>, scope: string): void {
  const actor = p(c);
  if (actor.kind !== "service" || !actor.scopes?.includes(scope)) throw new ApiError("permission_denied", 403);
}
