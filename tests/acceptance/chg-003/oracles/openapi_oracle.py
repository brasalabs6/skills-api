#!/usr/bin/env python3
"""CHG-003 oracle: OpenAPI paths/methods/scopes must match the real Hono app.

Checks (all must hold):
  1. Every path+method declared in contracts/openapi.yaml is served by the real
     Hono app (routes introspected from src/worker.ts via node).
  2. Every real /v1 route (excluding middleware wildcards) is declared in OpenAPI.
  3. No ghost paths (test-runs, files/validate, /v1/health, /v1/service-tokens*).
  4. Service-token scopes declared in OpenAPI are exactly the scopes accepted by
     the code (asset:resolve, execution:report); legacy scopes resolve /
     executions:create are rejected.
  5. The content_digest contract is declared in OpenAPI (canonical JSON bytes,
     sha256:<hex> lowercase prefix).
  6. Real error codes are documented in OpenAPI.

Reads the repository root from BRASA_ORACLE_ROOT (default: repo containing this file).
Exit 0 = PASS, 1 = FAIL.
"""
import json
import os
import pathlib
import re
import shutil
import subprocess
import sys
import tempfile

ROOT = pathlib.Path(os.environ.get("BRASA_ORACLE_ROOT") or pathlib.Path(__file__).resolve().parents[4])
OPENAPI = ROOT / "contracts" / "openapi.yaml"

REAL_SCOPES = {"asset:resolve", "execution:report"}
LEGACY_SCOPES = {"resolve", "executions:create"}
GHOST_PATH_FRAGMENTS = (
    "/v1/health",
    "/v1/service-tokens",
    "/test-runs",
    "/files/validate",
)
REQUIRED_ERROR_CODES = [
    "authentication_required",
    "permission_denied",
    "asset_not_found",
    "version_not_found",
    "alias_not_found",
    "validation_error",
    "payload_too_large",
    "origin_forbidden",
    "version_conflict",
    "alias_conflict",
    "digest_mismatch",
    "version_revoked",
    "immutable_version",
    "reason_required",
    "test_required",
    "review_required",
    "idempotency_conflict",
    "idempotency_in_progress",
    "file_unavailable",
    "webhook_key_unconfigured",
    "webhook_key_invalid",
    "skill_execution_not_supported",
    "conflict",
    "internal_error",
]
REQUIRED_DIGEST_TOKENS = ("canonical", "sha256:", "definition")
REQUIRED_VERSION_FIELDS = ("stable_id", "version_id", "content_digest", "is_latest", "revoked", "deduplicated")
REQUIRED_DOWNLOAD_HEADERS = ("x-content-digest", "x-version-id", "x-stable-id", "x-version")

ROUTE_DUMP_JS = r"""
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve as pathResolve } from "node:path";

const hook = pathToFileURL(process.env.BRASA_TS_HOOK).href;
register(hook);
const mod = await import(pathToFileURL(pathResolve(process.argv[2], "src/worker.ts")).href);
const app = mod.app ?? mod.default?.app;
if (!app || !Array.isArray(app.routes)) {
  console.error("worker module does not export a Hono app with routes");
  process.exit(2);
}
const routes = app.routes
  .filter((r) => r.path !== "/*")
  .map((r) => [String(r.method).toUpperCase(), String(r.path)]);
console.log(JSON.stringify(routes));
"""

TS_HOOK_JS = r"""
import { existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, resolve as pathResolve } from "node:path";
export async function resolve(specifier, context, nextResolve) {
  try {
    return await nextResolve(specifier, context);
  } catch (err) {
    if ((specifier.startsWith("./") || specifier.startsWith("../")) && context.parentURL) {
      const base = dirname(fileURLToPath(context.parentURL));
      for (const cand of [specifier + ".ts", specifier + "/index.ts", specifier + ".tsx"]) {
        const p = pathResolve(base, cand);
        if (existsSync(p)) return { url: pathToFileURL(p).href, shortCircuit: true };
      }
    }
    throw err;
  }
}
"""


def fail(message: str) -> None:
    print(f"FAIL openapi_oracle: {message}")
    sys.exit(1)


def load_yaml(path: pathlib.Path):
    try:
        import yaml  # type: ignore
    except ImportError:
        fail("PyYAML is required to parse contracts/openapi.yaml")
    try:
        return yaml.safe_load(path.read_text())
    except Exception as exc:  # noqa: BLE001
        fail(f"contracts/openapi.yaml is not valid YAML: {exc}")


def introspect_routes() -> list[tuple[str, str]]:
    tmp = pathlib.Path(tempfile.mkdtemp(prefix="brasa-chg003-routes-"))
    try:
        hook_path = tmp / "ts-hook.mjs"
        dump_path = tmp / "route-dump.mjs"
        hook_path.write_text(TS_HOOK_JS)
        dump_path.write_text(ROUTE_DUMP_JS)
        env = os.environ.copy()
        env["BRASA_TS_HOOK"] = str(hook_path)
        proc = subprocess.run(
            ["node", "--experimental-transform-types", str(dump_path), str(ROOT)],
            cwd=str(ROOT),
            env=env,
            capture_output=True,
            text=True,
            timeout=120,
        )
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    if proc.returncode == 0:
        try:
            raw = json.loads(proc.stdout.strip().splitlines()[-1])
            return [(str(m).upper(), str(p)) for m, p in raw]
        except Exception:  # noqa: BLE001
            pass
    # Fallback: parse route declarations from source when the worker does not
    # export the Hono app (e.g. the pre-CHG-001 base a519ae9).
    routes: list[tuple[str, str]] = []
    worker = ROOT / "src" / "worker.ts"
    assets = ROOT / "src" / "server" / "assets.ts"
    if worker.is_file():
        worker_text = worker.read_text()
        for method, path in re.findall(r'app\.(get|post|patch|put|delete)\(\s*"([^"]+)"', worker_text):
            routes.append((method.upper(), path))
        for prefix, target in re.findall(r'app\.route\(\s*"([^"]+)"\s*,\s*(\w+)\)', worker_text):
            if target == "assets" and assets.is_file():
                for method, path in re.findall(r'r\.(get|post|patch|put|delete)\(\s*"([^"]+)"', assets.read_text()):
                    routes.append((method.upper(), prefix.rstrip("/") + path))
    if not routes:
        fail(f"could not introspect Hono routes: {proc.stderr.strip() or proc.stdout.strip()}")
    return routes


def route_matches(openapi_path: str, real_path: str) -> bool:
    """True when a concrete OpenAPI path matches a real Hono route pattern."""
    oa_segments = openapi_path.strip("/").split("/")
    real_segments = real_path.strip("/").split("/")
    if len(oa_segments) != len(real_segments):
        return False
    for oa, real in zip(oa_segments, real_segments):
        if real == ":kind":
            if oa not in {"prompts", "skills"}:
                return False
            continue
        if real.startswith(":"):
            if oa.startswith("{") and oa.endswith("}"):
                continue
            return False
        if oa != real:
            return False
    return True


def main() -> None:
    if not OPENAPI.is_file():
        fail("contracts/openapi.yaml missing")
    spec = load_yaml(OPENAPI)
    paths = spec.get("paths") or {}
    if not isinstance(paths, dict) or not paths:
        fail("contracts/openapi.yaml has no paths")

    real_routes = introspect_routes()
    real_v1 = [(m, p) for m, p in real_routes if p.startswith("/v1/") and m != "ALL"]
    real_other = [(m, p) for m, p in real_routes if not p.startswith("/v1/") and m != "ALL"]

    # 1. OpenAPI -> real app
    missing_in_app = []
    for path, methods in paths.items():
        if not isinstance(methods, dict):
            continue
        for method in methods:
            upper = method.upper()
            if upper not in {"GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"}:
                continue
            if not any(m == upper and route_matches(path, rp) for m, rp in real_routes):
                missing_in_app.append(f"{upper} {path}")
    if missing_in_app:
        fail("OpenAPI declares paths/methods not served by the app: " + ", ".join(sorted(missing_in_app)))

    # 2. real app -> OpenAPI
    missing_in_spec = []
    for method, real_path in real_v1 + real_other:
        found = False
        for path, methods in paths.items():
            if not isinstance(methods, dict):
                continue
            if method.lower() in {k.lower() for k in methods} and route_matches(path, real_path):
                found = True
                break
        if not found:
            missing_in_spec.append(f"{method} {real_path}")
    if missing_in_spec:
        fail("real routes missing from OpenAPI: " + ", ".join(sorted(missing_in_spec)))

    # 3. ghost paths
    for path in paths:
        for fragment in GHOST_PATH_FRAGMENTS:
            if fragment in path:
                fail(f"ghost OpenAPI path still declared: {path}")

    # 4. scopes
    spec_text = OPENAPI.read_text()
    scope_enum_blocks = re.findall(
        r"scopes:\s*\n(?:\s+type: array\n)?\s+items:\s*\n\s+type: string\n\s+enum:\s*\n((?:\s+-\s+\S+\n)+)",
        spec_text,
    )
    if not scope_enum_blocks:
        fail("OpenAPI declares no service-token scopes enum")
    for block in scope_enum_blocks:
        values = set(re.findall(r"-\s+(\S+)", block))
        if values != REAL_SCOPES:
            fail(f"OpenAPI scope enum must be exactly {sorted(REAL_SCOPES)}, found {sorted(values)}")
    for legacy in LEGACY_SCOPES:
        if re.search(rf"^\s*-\s*{re.escape(legacy)}\s*$", spec_text, re.MULTILINE):
            fail(f"legacy scope still declared in OpenAPI: {legacy}")
    code_text = "\n".join(p.read_text(errors="ignore") for p in (ROOT / "src").rglob("*.ts"))
    for scope in REAL_SCOPES:
        if f'"{scope}"' not in code_text:
            fail(f"OpenAPI scope {scope!r} is not present in src/ code")

    # 5. digest contract declaration
    lower_all = spec_text.lower()
    for token in REQUIRED_DIGEST_TOKENS:
        if token.lower() not in lower_all:
            fail(f"OpenAPI does not declare content_digest bytes contract token: {token!r}")
    if "sha256:" not in spec_text:
        fail("OpenAPI does not declare the sha256:<hex> digest format")
    if "canonical" not in lower_all:
        fail("OpenAPI does not mention canonical JSON bytes for content_digest")

    # 6. version fields and download headers
    for field in REQUIRED_VERSION_FIELDS:
        if not re.search(rf"^\s+{re.escape(field)}:\s*$", spec_text, re.MULTILINE):
            fail(f"OpenAPI missing versioning field schema: {field}")
    for header in REQUIRED_DOWNLOAD_HEADERS:
        if header not in spec_text.lower():
            fail(f"OpenAPI missing download header: {header}")

    # 7. error codes
    missing_codes = [code for code in REQUIRED_ERROR_CODES if code not in spec_text]
    if missing_codes:
        fail("OpenAPI missing real error codes: " + ", ".join(missing_codes))

    # 8. skill_files must not be write-only dead storage (X6)
    writes_skill_files = "INSERT INTO skill_files" in code_text
    reads_skill_files = bool(re.search(r"FROM\s+skill_files\b", code_text))
    if writes_skill_files and not reads_skill_files:
        fail("src writes skill_files but never reads it (X6 dead write)")

    print(
        "PASS openapi_oracle: "
        f"{len(paths)} paths match {len(real_v1) + len(real_other)} real routes, "
        "scopes/digest/version fields/errors aligned"
    )


if __name__ == "__main__":
    main()
