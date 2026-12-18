#!/usr/bin/env python3
"""Mutation control for the CHG-002 oracles.

Each mutant re-introduces one real authentication defect into a disposable copy
of the repository under /tmp and requires the matching oracle to FAIL. Exits 0
only when every mutant is killed (oracle exit != 0).
"""
import os
import pathlib
import re
import shutil
import subprocess
import sys
import tempfile

HERE = pathlib.Path(__file__).resolve().parent
ROOT = HERE.parents[2]
ORACLES = HERE.parent / "chg-002" / "oracles"
TIMEOUT = 240
COPY_IGNORE = shutil.ignore_patterns("node_modules", ".git", "dist", "build", "coverage", ".wrangler", "data")


def copy_tree(dest: pathlib.Path) -> None:
    shutil.copytree(ROOT, dest, ignore=COPY_IGNORE)
    src_modules = ROOT / "node_modules"
    if src_modules.is_dir():
        os.symlink(src_modules, dest / "node_modules")


def replace_once(path: pathlib.Path, old: str, new: str) -> None:
    text = path.read_text(encoding="utf-8")
    if old not in text:
        raise RuntimeError(f"mutant anchor not found in {path.relative_to(ROOT)}: {old!r}")
    path.write_text(text.replace(old, new, 1), encoding="utf-8")


def mutate_oidc_exp_optional(root: pathlib.Path) -> None:
    replace_once(
        root / "src/server/identity/verify.ts",
        'requiredClaims: ["exp", "sub", "email"],',
        'requiredClaims: ["sub", "email"],',
    )


def mutate_oidc_allow_hs256(root: pathlib.Path) -> None:
    replace_once(
        root / "src/server/identity/verify.ts",
        'export const ALLOWED_ALGORITHMS = ["RS256", "ES256", "PS256"] as const;',
        'export const ALLOWED_ALGORITHMS = ["RS256", "ES256", "PS256", "HS256"] as const;',
    )


def mutate_oidc_skew_unbounded(root: pathlib.Path) -> None:
    replace_once(
        root / "src/server/identity/verify.ts",
        "export const DEFAULT_CLOCK_TOLERANCE_SECONDS = 30;",
        "export const DEFAULT_CLOCK_TOLERANCE_SECONDS = 600;",
    )


def mutate_oidc_kid_rate_limit_removed(root: pathlib.Path) -> None:
    replace_once(
        root / "src/server/identity/verify.ts",
        "    if (!consumeJwksRefreshBudget(opts.jwks.rateLimitKey, opts.jwks.rateLimitPerMinute)) return null;\n",
        "",
    )


def mutate_oidc_issuer_check_removed(root: pathlib.Path) -> None:
    replace_once(
        root / "src/server/identity/verify.ts",
        "        issuer: opts.issuer,\n",
        "",
    )


def mutate_dev_bypass_active_in_production(root: pathlib.Path) -> None:
    replace_once(
        root / "src/server/auth.ts",
        '    c.env.APP_ENV === "local" &&\n',
        "",
    )


def mutate_dev_bypass_cloudflare_profile(root: pathlib.Path) -> None:
    replace_once(
        root / "src/server/auth.ts",
        '    c.env.PROFILE !== "cloudflare" &&\n',
        "",
    )


def mutate_local_exp_optional(root: pathlib.Path) -> None:
    replace_once(
        root / "src/server/identity/local.ts",
        'requiredClaims: ["exp", "sub", "email"],',
        'requiredClaims: ["sub", "email"],',
    )


def mutate_access_adapter_removed(root: pathlib.Path) -> None:
    (root / "src/server/identity/access.ts").unlink()


def mutate_adr_removed(root: pathlib.Path) -> None:
    (root / "docs/adr/ADR-0002-identidade-oidc-plugavel.md").unlink()


def mutate_bootstrap_second_admin_allowed(root: pathlib.Path) -> None:
    replace_once(
        root / "src/server/auth.ts",
        '  if ((existing?.count ?? 1) !== 0) throw new ApiError("identity_not_provisioned", 403);\n',
        "",
    )


def mutate_bootstrap_unlisted_email_allowed(root: pathlib.Path) -> None:
    replace_once(
        root / "src/server/auth.ts",
        '  if (!allowed || email !== allowed) throw new ApiError("identity_not_provisioned", 403);\n',
        "",
    )


def mutate_cross_workspace_header_trusted(root: pathlib.Path) -> None:
    replace_once(
        root / "src/server/auth.ts",
        "  const member = selected ? rows.results.find((r) => r.workspace_id === selected) : rows.results[0];",
        "  const member = selected ? { ...rows.results[0], workspace_id: selected } : rows.results[0];",
    )


def mutate_token_revocation_ignored(root: pathlib.Path) -> None:
    replace_once(
        root / "src/server/auth.ts",
        "WHERE t.token_hash=? AND t.revoked_at IS NULL AND (t.expires_at IS NULL OR datetime(t.expires_at)>CURRENT_TIMESTAMP)",
        "WHERE t.token_hash=? AND (t.expires_at IS NULL OR datetime(t.expires_at)>CURRENT_TIMESTAMP)",
    )


def mutate_token_expiry_ignored(root: pathlib.Path) -> None:
    replace_once(
        root / "src/server/auth.ts",
        "WHERE t.token_hash=? AND t.revoked_at IS NULL AND (t.expires_at IS NULL OR datetime(t.expires_at)>CURRENT_TIMESTAMP)",
        "WHERE t.token_hash=? AND t.revoked_at IS NULL",
    )


def mutate_legacy_scope_allowed(root: pathlib.Path) -> None:
    replace_once(
        root / "src/worker.ts",
        'const allowed=["asset:resolve","execution:report"]',
        'const allowed=["asset:resolve","execution:report","resolve"]',
    )


def mutate_token_plaintext_storage(root: pathlib.Path) -> None:
    replace_once(
        root / "src/worker.ts",
        "hash=await sha256(secret)",
        "hash=secret",
    )


MUTANTS = [
    ("oidc-exp-optional", "identity_oracle.py", mutate_oidc_exp_optional),
    ("oidc-allow-hs256", "identity_oracle.py", mutate_oidc_allow_hs256),
    ("oidc-skew-unbounded", "identity_oracle.py", mutate_oidc_skew_unbounded),
    ("oidc-kid-rate-limit-removed", "identity_oracle.py", mutate_oidc_kid_rate_limit_removed),
    ("oidc-issuer-check-removed", "identity_oracle.py", mutate_oidc_issuer_check_removed),
    ("dev-bypass-active-in-production", "identity_oracle.py", mutate_dev_bypass_active_in_production),
    ("dev-bypass-cloudflare-profile", "identity_oracle.py", mutate_dev_bypass_cloudflare_profile),
    ("local-exp-optional", "identity_oracle.py", mutate_local_exp_optional),
    ("access-adapter-removed", "identity_oracle.py", mutate_access_adapter_removed),
    ("adr-removed", "identity_oracle.py", mutate_adr_removed),
    ("bootstrap-second-admin-allowed", "bootstrap_oracle.py", mutate_bootstrap_second_admin_allowed),
    ("bootstrap-unlisted-email-allowed", "bootstrap_oracle.py", mutate_bootstrap_unlisted_email_allowed),
    ("cross-workspace-header-trusted", "bootstrap_oracle.py", mutate_cross_workspace_header_trusted),
    ("token-revocation-ignored", "scope_oracle.py", mutate_token_revocation_ignored),
    ("token-expiry-ignored", "scope_oracle.py", mutate_token_expiry_ignored),
    ("legacy-scope-allowed", "scope_oracle.py", mutate_legacy_scope_allowed),
    ("token-plaintext-storage", "scope_oracle.py", mutate_token_plaintext_storage),
]


def run_oracle(oracle: str, root: pathlib.Path) -> int:
    env = os.environ.copy()
    env["BRASA_ORACLE_ROOT"] = str(root)
    try:
        proc = subprocess.run(
            [sys.executable, str(ORACLES / oracle)],
            cwd=str(root),
            env=env,
            capture_output=True,
            text=True,
            timeout=TIMEOUT,
        )
    except subprocess.TimeoutExpired:
        return 124
    output = ((proc.stdout or "") + (proc.stderr or "")).strip()
    if output:
        print(output, flush=True)
    return proc.returncode


def main() -> int:
    tmp = pathlib.Path(tempfile.mkdtemp(prefix="skills-chg002-mutants-"))
    survivors = []
    try:
        for name, oracle, mutate in MUTANTS:
            mutant_root = tmp / name
            copy_tree(mutant_root)
            mutate(mutant_root)
            print(f"--- mutant {name} -> {oracle} must fail", flush=True)
            code = run_oracle(oracle, mutant_root)
            print(f"oracle exit={code}", flush=True)
            if code == 0:
                survivors.append(name)
            else:
                print(f"mutant killed: {name}", flush=True)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    if survivors:
        print("FAIL mutants: survivors = " + ", ".join(survivors), flush=True)
        return 1
    print(f"PASS mutants: {len(MUTANTS)} mutants killed", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
