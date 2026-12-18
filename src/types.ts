import type { Store } from "./server/store/port.ts";

export type Env = {
  DB: Store;
  ASSETS: R2Bucket;
  AI: Ai;
  EVENT_QUEUE: Queue<{event_id:string}>;
  APP_ENV: string;
  AI_MODEL: string;
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
  WEBHOOK_ENCRYPTION_KEY?: string;
  BOOTSTRAP_ADMIN_EMAIL?: string;
  LOCAL_DEV_KEY?: string;
  SELFHOSTED_JWT_SECRET?: string;
  SELFHOSTED_JWT_ISSUER?: string;
  SELFHOSTED_JWT_AUDIENCE?: string;
  PROFILE?: "cloudflare" | "selfhosted";
  STORE_KIND?: "sqlite" | "postgres";
};
export type Principal = {kind:"human"|"service"; id:string; workspace_id:string; organization_id:string; role:string; email?:string; scopes?:string[]};
export type Vars = {Bindings:Env; Variables:{principal:Principal; requestId:string}};
