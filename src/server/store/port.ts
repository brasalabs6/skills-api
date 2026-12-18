export type StoreResult<T = any> = {
  results: T[];
  success: boolean;
  meta: Record<string, unknown>;
};

export interface StoreStatement {
  bind(...params: unknown[]): StoreStatement;
  first<T = any>(col?: string): Promise<T | null>;
  all<T = any>(): Promise<StoreResult<T>>;
  run(): Promise<StoreResult<unknown>>;
}

export interface Store {
  prepare(sql: string): StoreStatement;
  batch(statements: StoreStatement[]): Promise<unknown[]>;
  withSession(constraint?: string): Store;
  exec(sql: string): Promise<{ count: number; duration: number }>;
  close(): Promise<void> | void;
}
