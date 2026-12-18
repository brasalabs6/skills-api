import type { Env } from "../../types.ts";

export type Identity = {
  issuer: string;
  subject: string;
  email: string;
  claims: Record<string, unknown>;
};

export interface IdentityProvider {
  readonly name: string;
  verify(token: string, env: Env): Promise<Identity | null>;
}

/**
 * Canonical identity is the pair (issuer, subject). `users.access_subject` keeps
 * the bare `sub` for Access and local HS256 (backwards compatible with existing
 * rows and `POST /v1/admin/members`); generic OIDC stores `issuer|subject` so two
 * issuers can never collide on the same `sub`.
 */
export function identitySubjectKey(provider: string, identity: Identity): string {
  return provider === "oidc" ? `${identity.issuer}|${identity.subject}` : identity.subject;
}
