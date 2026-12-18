import pg from "pg";
import type { Pool, QueryResult } from "pg";
import type { Store, StoreResult, StoreStatement } from "../server/store/port.ts";

const { Pool: PgPool, types } = pg;

types.setTypeParser(20, (value: string) => Number(value));

function formatUtc(date: Date): string {
  return date.toISOString().slice(0, 19).replace("T", " ");
}

function parseTimestamptz(value: string): string {
  const normalized = value.replace(" ", "T").replace(/([+-]\d{2})$/, "$1:00");
  const parsed = new Date(normalized);
  return Number.isNaN(parsed.getTime()) ? value : formatUtc(parsed);
}

function parseTimestamp(value: string): string {
  const parsed = new Date(value.replace(" ", "T") + "Z");
  return Number.isNaN(parsed.getTime()) ? value : formatUtc(parsed);
}

types.setTypeParser(1184, parseTimestamptz);
types.setTypeParser(1114, parseTimestamp);

function replacePlaceholders(sql: string): string {
  let out = "";
  let index = 0;
  let inQuote = false;
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    if (inQuote) {
      out += ch;
      if (ch === "'") {
        if (sql[i + 1] === "'") {
          out += "'";
          i += 2;
          continue;
        }
        inQuote = false;
      }
      i++;
      continue;
    }
    if (ch === "'") {
      inQuote = true;
      out += ch;
      i++;
      continue;
    }
    if (ch === "?") {
      index++;
      out += "$" + index;
      i++;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

export function translateSql(sql: string): string {
  const insertOrIgnore = /^\s*INSERT\s+OR\s+IGNORE\s+INTO\s+/i.test(sql);
  let out = sql;
  out = out.replace(
    /EXISTS\s*\(\s*SELECT 1 FROM json_each\(events_json\) WHERE value=\?\)/gi,
    "EXISTS (SELECT 1 FROM jsonb_array_elements_text(events_json::jsonb) AS _je(value) WHERE _je.value=?)",
  );
  out = out.replace(/datetime\('now','\+30 seconds'\)/gi, "(CURRENT_TIMESTAMP + interval '30 seconds')");
  out = out.replace(/datetime\('now',\?\)/gi, "(CURRENT_TIMESTAMP + CAST(? AS interval))");
  out = out.replace(/datetime\(([^()]+)\)/gi, "CAST($1 AS timestamptz)");
  if (insertOrIgnore) {
    out = out.replace(/^\s*INSERT\s+OR\s+IGNORE\s+INTO\s+/i, "INSERT INTO ").trimEnd() + " ON CONFLICT DO NOTHING";
  }
  return replacePlaceholders(out);
}

function mapPgError(error: unknown): unknown {
  const candidate = error as { code?: string; constraint?: string; message?: string } | null;
  if (candidate && candidate.code === "23505") {
    return new Error(`UNIQUE constraint failed: ${candidate.constraint ?? candidate.message ?? "unique"}`);
  }
  return error;
}

function meta(changes: number, rows: number): Record<string, unknown> {
  return {
    changes,
    last_row_id: 0,
    duration: 0,
    served_by: "selfhosted-postgres",
    changed_db: changes > 0,
    size_after: 0,
    rows_read: rows,
    rows_written: changes,
  };
}

class PgStatement implements StoreStatement {
  #store: PgStore;
  #sql: string;
  #params: unknown[];

  constructor(store: PgStore, sql: string, params: unknown[] = []) {
    this.#store = store;
    this.#sql = sql;
    this.#params = params;
  }

  bind(...params: unknown[]): PgStatement {
    return new PgStatement(this.#store, this.#sql, params);
  }

  sql(): string {
    return this.#sql;
  }

  params(): unknown[] {
    return this.#params;
  }

  async first<T = any>(col?: string): Promise<T | null> {
    const result = await this.#store.queryFull(this.#sql, this.#params);
    if (!result.rows.length) return null;
    const row = result.rows[0] as Record<string, unknown>;
    if (col) return (row[col] ?? null) as T;
    return { ...row } as T;
  }

  async all<T = any>(): Promise<StoreResult<T>> {
    const result = await this.#store.queryFull(this.#sql, this.#params);
    return { results: result.rows.map((row) => ({ ...row })) as T[], success: true, meta: meta(0, result.rows.length) };
  }

  async run(): Promise<StoreResult<unknown>> {
    const result = await this.#store.queryFull(this.#sql, this.#params);
    const changes = Number(result.rowCount ?? 0);
    return { results: [], success: true, meta: meta(changes, changes) };
  }
}

export class PgStore implements Store {
  #pool: Pool;

  constructor(connectionString: string) {
    if (!connectionString) throw new Error("postgres_url_required");
    this.#pool = new PgPool({ connectionString, max: 10 });
  }

  async queryFull(sql: string, params: unknown[] = []): Promise<QueryResult> {
    try {
      return await this.#pool.query(translateSql(sql), params);
    } catch (error) {
      throw mapPgError(error);
    }
  }

  prepare(sql: string): PgStatement {
    return new PgStatement(this, sql);
  }

  withSession(_constraint?: string): PgStore {
    return this;
  }

  async batch(statements: StoreStatement[]): Promise<unknown[]> {
    const client = await this.#pool.connect();
    try {
      await client.query("BEGIN");
      const results: unknown[] = [];
      for (const statement of statements) {
        if (!(statement instanceof PgStatement)) throw new Error("pg_store_invalid_statement");
        const result = await client.query(translateSql(statement.sql()), statement.params());
        const changes = Number(result.rowCount ?? 0);
        results.push({ results: result.rows, success: true, meta: meta(changes, result.rows.length) });
      }
      await client.query("COMMIT");
      return results;
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch {
        /* transaction already closed */
      }
      throw mapPgError(error);
    } finally {
      client.release();
    }
  }

  async exec(sql: string): Promise<{ count: number; duration: number }> {
    try {
      await this.#pool.query(sql);
    } catch (error) {
      throw mapPgError(error);
    }
    return { count: 0, duration: 0 };
  }

  async close(): Promise<void> {
    await this.#pool.end();
  }
}
