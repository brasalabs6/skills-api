#!/usr/bin/env python3
"""CHG-005 Hub consumption surface oracle: /v1/hub/* with digest headers and scopes.

Static checks plus a behavioral probe against the real Node entrypoint + SQLite:
  1. src/server/hub/index.ts declares catalog, asset, resolve and download routes,
     mounted at /v1/hub in src/worker.ts.
  2. Digest headers (x-content-digest, x-version-id, x-stable-id, x-version) are
     emitted on resolve and download.
  3. Catalog is paginated deterministically with stable_id/latest_version/
     latest_version_id/latest_content_digest/aliases.
  4. Resolve by alias/version/version_id returns digest headers; revoked -> 410;
     digest mismatch -> 409; cross-tenant -> 404; token without asset:resolve -> 403.
  5. Download returns canonical bytes whose sha256 matches x-content-digest.
  6. contracts/openapi.yaml documents the /v1/hub/* routes.
"""
import os
import pathlib
import subprocess
import sys

ROOT = pathlib.Path(os.environ.get("BRASA_ORACLE_ROOT") or pathlib.Path(__file__).resolve().parents[4])
HERE = pathlib.Path(__file__).resolve().parent
PROBE = HERE.parent / "helpers" / "probe.mjs"

failures: list[str] = []


def check(condition: bool, message: str) -> None:
    if not condition:
        failures.append(message)


def main() -> int:
    hub = ROOT / "src" / "server" / "hub" / "index.ts"
    worker = ROOT / "src" / "worker.ts"
    shared = ROOT / "src" / "server" / "hub" / "shared.ts"
    openapi = ROOT / "contracts" / "openapi.yaml"
    for path in (hub, worker, shared, openapi):
        if not path.is_file():
            print(f"FAIL hub_oracle: missing {path.relative_to(ROOT)}")
            return 1
    hub_text = hub.read_text(encoding="utf-8")
    worker_text = worker.read_text(encoding="utf-8")
    shared_text = shared.read_text(encoding="utf-8")
    openapi_text = openapi.read_text(encoding="utf-8")

    check('app.route("/v1/hub",hub)' in worker_text, "worker.ts does not mount the Hub surface at /v1/hub")
    for route in ('r.get("/catalog"', 'r.get("/assets/:stableId"', 'r.post("/resolve"', 'r.get("/download/:stableId"'):
        check(route in hub_text, f"hub/index.ts missing route declaration: {route}")
    check("x-content-digest" in shared_text and "x-version-id" in shared_text and "x-stable-id" in shared_text and "x-version" in shared_text,
          "hub/shared.ts does not emit the digest headers")
    check("digestHeaders(" in hub_text, "hub/index.ts does not apply digest headers")
    check("latest_content_digest" in hub_text and "next_cursor" in hub_text, "hub catalog missing digest/cursor fields")
    check("requireHubResolveScope" in hub_text, "hub routes do not enforce the asset:resolve scope")
    for route in ("/v1/hub/catalog:", "/v1/hub/assets/{stableId}:", "/v1/hub/resolve:", "/v1/hub/download/{stableId}:"):
        check(route in openapi_text, f"contracts/openapi.yaml missing Hub route: {route}")

    if not failures:
        proc = subprocess.run(
            ["node", str(PROBE), str(ROOT), "hub"],
            cwd=str(ROOT),
            capture_output=True,
            text=True,
            timeout=420,
        )
        output = ((proc.stdout or "") + (proc.stderr or "")).strip()
        if output:
            print(output, flush=True)
        if proc.returncode != 0:
            failures.append(f"behavioral probe(hub) exited {proc.returncode}")

    if failures:
        print(f"FAIL hub_oracle: {len(failures)} problem(s)")
        for failure in failures:
            print(f"FAIL {failure}")
        return 1
    print("PASS hub_oracle: /v1/hub catalog/asset/resolve/download with digest headers, revocation 410, cross-tenant 404 and scope 403")
    return 0


if __name__ == "__main__":
    sys.exit(main())
