import { existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

export class FsBucket {
  #root: string;
  constructor(root: string) {
    this.#root = resolve(root);
    mkdirSync(this.#root, { recursive: true });
  }
  #path(key: string): string {
    if (!key || key.startsWith("/") || key.includes("..")) throw new Error("invalid_key");
    const path = resolve(this.#root, key);
    if (path !== this.#root && !path.startsWith(this.#root + "/")) throw new Error("invalid_key");
    return path;
  }
  async put(key: string, value: string | Uint8Array, _options?: unknown): Promise<{ key: string; size: number }> {
    const path = this.#path(key);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, value);
    return { key, size: typeof value === "string" ? Buffer.byteLength(value) : value.byteLength };
  }
  async head(key: string): Promise<{ key: string; size: number; etag: string; httpMetadata: Record<string, unknown> } | null> {
    const path = this.#path(key);
    if (!existsSync(path)) return null;
    return { key, size: statSync(path).size, etag: "fs", httpMetadata: {} };
  }
  async get(key: string): Promise<{ key: string; size: number; etag: string; httpMetadata: Record<string, unknown>; text: () => Promise<string>; arrayBuffer: () => Promise<ArrayBuffer> } | null> {
    const path = this.#path(key);
    if (!existsSync(path)) return null;
    const buffer = readFileSync(path);
    return {
      key,
      size: buffer.byteLength,
      etag: "fs",
      httpMetadata: {},
      async text() {
        return buffer.toString("utf8");
      },
      async arrayBuffer() {
        return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength) as ArrayBuffer;
      },
    };
  }
  async delete(key: string): Promise<void> {
    const path = this.#path(key);
    if (existsSync(path)) unlinkSync(path);
  }
}
