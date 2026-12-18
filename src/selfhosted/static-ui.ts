import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, resolve } from "node:path";
import type { UiPort } from "../types.ts";

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".map": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
};

export class StaticUi implements UiPort {
  #root: string;

  constructor(root: string) {
    this.#root = resolve(root);
  }

  #indexPath(): string {
    return resolve(this.#root, "index.html");
  }

  async ready(): Promise<"ok" | "missing"> {
    return existsSync(this.#indexPath()) ? "ok" : "missing";
  }

  #file(pathname: string): string | null {
    let decoded: string;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      return null;
    }
    if (decoded.includes("\0")) return null;
    const candidate = resolve(this.#root, "." + (decoded.startsWith("/") ? decoded : "/" + decoded));
    if (candidate !== this.#root && !candidate.startsWith(this.#root + "/")) return null;
    if (!existsSync(candidate) || !statSync(candidate).isFile()) return null;
    return candidate;
  }

  #response(file: string): Response {
    const body = readFileSync(file);
    const type = CONTENT_TYPES[extname(file).toLowerCase()] ?? "application/octet-stream";
    return new Response(body, {
      status: 200,
      headers: { "content-type": type, "cache-control": "no-cache" },
    });
  }

  async serve(pathname: string): Promise<Response | null> {
    const index = this.#indexPath();
    if (!existsSync(index)) {
      return new Response(JSON.stringify({ error: { code: "ui_not_built", message: "ui_not_built", details: {} } }), {
        status: 503,
        headers: { "content-type": "application/json; charset=utf-8" },
      });
    }
    const direct = this.#file(pathname);
    if (direct) return this.#response(direct);
    if (pathname === "/" || pathname === "/index.html") return this.#response(index);
    if (pathname.startsWith("/assets/")) return null;
    if (extname(pathname) !== "") return null;
    return this.#response(index);
  }
}
