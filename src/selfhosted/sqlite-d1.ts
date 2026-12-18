import { DatabaseSync } from "node:sqlite";
import type { Store, StoreResult, StoreStatement } from "../server/store/port.ts";

type Param = unknown;

export class SqliteStatement implements StoreStatement {
  #db: DatabaseSync;
  #sql: string;
  #params: Param[];
  constructor(db: DatabaseSync, sql: string, params: Param[] = []) {
    this.#db = db;
    this.#sql = sql;
    this.#params = params;
  }
  bind(...params: Param[]): SqliteStatement {
    return new SqliteStatement(this.#db, this.#sql, params);
  }
  async first<T = any>(col?: string): Promise<T | null> {
    const row = this.#db.prepare(this.#sql).get(...(this.#params as any[])) as any;
    if (!row) return null;
    if (col) return (row[col] ?? null) as T;
    return { ...row } as T;
  }
  async all<T = any>(): Promise<StoreResult<T>> {
    const rows = this.#db.prepare(this.#sql).all(...(this.#params as any[])) as any[];
    return {
      results: rows.map((r) => ({ ...r })) as T[],
      success: true,
      meta: { changes: 0, last_row_id: 0, duration: 0, served_by: "selfhosted", changed_db: false, size_after: 0, rows_read: rows.length, rows_written: 0 },
    };
  }
  async run(): Promise<StoreResult<unknown>> {
    const info = this.#db.prepare(this.#sql).run(...(this.#params as any[]));
    const changes = Number(info.changes ?? 0);
    return {
      results: [],
      success: true,
      meta: { changes, last_row_id: Number(info.lastInsertRowid ?? 0), duration: 0, served_by: "selfhosted", changed_db: changes > 0, size_after: 0, rows_read: 0, rows_written: changes },
    };
  }
  sql(): string {
    return this.#sql;
  }
  params(): Param[] {
    return this.#params;
  }
}

export class SqliteD1 implements Store {
  #db: DatabaseSync;
  constructor(path: string) {
    this.#db = new DatabaseSync(path);
    this.#db.exec("PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
  }
  prepare(sql: string): SqliteStatement {
    return new SqliteStatement(this.#db, sql);
  }
  withSession(_constraint?: string): SqliteD1 {
    return this;
  }
  async batch(statements: SqliteStatement[]): Promise<unknown[]> {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const results: unknown[] = [];
      for (const statement of statements) {
        const sql = statement.sql();
        if (/^\s*(SELECT|PRAGMA|WITH)\b/i.test(sql) || /\bRETURNING\b/i.test(sql)) results.push(await statement.all());
        else results.push(await statement.run());
      }
      this.#db.exec("COMMIT");
      return results;
    } catch (error) {
      try {
        this.#db.exec("ROLLBACK");
      } catch {
        /* transaction already closed */
      }
      throw error;
    }
  }
  async exec(sql: string): Promise<{ count: number; duration: number }> {
    this.#db.exec(sql);
    return { count: 0, duration: 0 };
  }
  rawDb(): DatabaseSync {
    return this.#db;
  }
  close(): void {
    this.#db.close();
  }
}
