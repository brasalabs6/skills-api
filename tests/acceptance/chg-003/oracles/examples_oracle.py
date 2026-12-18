#!/usr/bin/env python3
"""CHG-003 oracle: examples/*.json must match the real versioned catalog contract.

Checks:
  1. examples/skill.json has no legacy content_hash field.
  2. examples/skill.json declares definition_hash and content_digest, both
     sha256:<64 lowercase hex>.
  3. The declared content_digest equals the real digest computed with the
     canonical() rule over the normalized definition (skill assets normalized
     to r2_key/sha256/size_bytes/is_executable).
  4. examples/prompt.json declares definition_hash and content_digest matching
     the canonical definition digest.
  5. Both examples carry the real create payload fields (name, title,
     sharing_scope, definition) and no secrets.

Reads the repository root from BRASA_ORACLE_ROOT (default: repo containing this file).
Exit 0 = PASS, 1 = FAIL.
"""
import hashlib
import json
import os
import pathlib
import re
import sys

ROOT = pathlib.Path(os.environ.get("BRASA_ORACLE_ROOT") or pathlib.Path(__file__).resolve().parents[4])
DIGEST_RE = re.compile(r"^sha256:[0-9a-f]{64}$")
SECRET_RE = re.compile(
    r"-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|sk_(?:live|test)_[a-z0-9]{20,}|AKIA[0-9A-Z]{16}|ghp_[a-zA-Z0-9]{30,}",
    re.IGNORECASE,
)


def fail(message: str) -> None:
    print(f"FAIL examples_oracle: {message}")
    sys.exit(1)


def canonical(value) -> str:
    if value is None or not isinstance(value, (dict, list)):
        return json.dumps(value, ensure_ascii=False, separators=(",", ":"))
    if isinstance(value, list):
        return "[" + ",".join(canonical(v) for v in value) + "]"
    return "{" + ",".join(
        json.dumps(k, ensure_ascii=False) + ":" + canonical(value[k]) for k in sorted(value)
    ) + "}"


def sha256_hex(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def normalize_skill(definition: dict) -> dict:
    assets = definition.get("assets") or {}
    out = {}
    for name, f in assets.items():
        text = f.get("text_content")
        if not isinstance(text, str):
            fail(f"examples/skill.json asset {name} must use text_content in the create payload")
        h = sha256_hex(text)
        out[name] = {
            "r2_key": "skill-files/sha256/" + h,
            "sha256": h,
            "size_bytes": len(text.encode("utf-8")),
            "is_executable": False,
        }
    return {**definition, "assets": out}


def load(path: pathlib.Path) -> dict:
    if not path.is_file():
        fail(f"missing file: {path.relative_to(ROOT)}")
    raw = path.read_text()
    if SECRET_RE.search(raw):
        fail(f"secret-like value found in {path.relative_to(ROOT)}")
    try:
        return json.loads(raw)
    except json.JSONDecodeError as exc:
        fail(f"{path.relative_to(ROOT)} is not valid JSON: {exc}")


def check_common(example: dict, label: str) -> None:
    for field in ("name", "title", "sharing_scope", "definition"):
        if field not in example:
            fail(f"{label} missing create payload field: {field}")
    for field in ("definition_hash", "content_digest"):
        if field not in example:
            fail(f"{label} missing versioned contract field: {field}")
    if not re.fullmatch(r"[0-9a-f]{64}", str(example["definition_hash"])):
        fail(f"{label} definition_hash must be 64 lowercase hex chars")
    if not DIGEST_RE.match(str(example["content_digest"])):
        fail(f"{label} content_digest must match sha256:<64 lowercase hex>")


def main() -> None:
    skill_path = ROOT / "examples" / "skill.json"
    skill = load(skill_path)
    if "content_hash" in skill_path.read_text():
        fail("examples/skill.json still contains legacy content_hash")
    if "content_hash" in json.dumps(skill):
        fail("examples/skill.json still contains legacy content_hash")
    check_common(skill, "examples/skill.json")
    for name, asset in (skill.get("definition", {}).get("assets") or {}).items():
        if "content_hash" in asset:
            fail(f"examples/skill.json asset {name} still contains content_hash")
    normalized = normalize_skill(skill["definition"])
    raw = canonical(normalized)
    expected_hash = sha256_hex(raw)
    if skill["definition_hash"] != expected_hash:
        fail(
            "examples/skill.json definition_hash does not match canonical normalized definition: "
            f"declared={skill['definition_hash']} computed={expected_hash}"
        )
    if skill["content_digest"] != "sha256:" + expected_hash:
        fail(
            "examples/skill.json content_digest does not match canonical normalized definition: "
            f"declared={skill['content_digest']} computed=sha256:{expected_hash}"
        )

    prompt_path = ROOT / "examples" / "prompt.json"
    prompt = load(prompt_path)
    check_common(prompt, "examples/prompt.json")
    prompt_hash = sha256_hex(canonical(prompt["definition"]))
    if prompt["definition_hash"] != prompt_hash:
        fail(
            "examples/prompt.json definition_hash does not match canonical definition: "
            f"declared={prompt['definition_hash']} computed={prompt_hash}"
        )
    if prompt["content_digest"] != "sha256:" + prompt_hash:
        fail(
            "examples/prompt.json content_digest does not match canonical definition: "
            f"declared={prompt['content_digest']} computed=sha256:{prompt_hash}"
        )

    print("PASS examples_oracle: examples/prompt.json and examples/skill.json match the real digest contract")


if __name__ == "__main__":
    main()
