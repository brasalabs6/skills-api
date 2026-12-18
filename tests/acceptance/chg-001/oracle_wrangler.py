#!/usr/bin/env python3
"""Oracle REQ-SKILLSAPI-004: no real Cloudflare identifiers in the public repo."""
import json
import os
import pathlib
import re
import sys

ROOT = pathlib.Path(os.environ.get("BRASA_ORACLE_ROOT") or pathlib.Path(__file__).resolve().parents[3])
PLACEHOLDER_UUID = "00000000-0000-0000-0000-000000000000"
UUID_RE = re.compile(r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}")

# Fragments are assembled at runtime so this oracle never contains a literal real identifier.
FORBIDDEN_FRAGMENTS = [
    "d928" + "23bc",
    "guibelong" + "tovi",
    "skills-registry" + "-dev",
    "skills-api" + "-dev",
    "skills-registry-assets" + "-dev",
    "skills-registry-events" + "-dev",
    "skills-registry-dlq" + "-dev",
]
SKIP_DIRS = {".git", "node_modules", "dist", "build", "coverage", ".wrangler", "data"}
SKIP_FILES = {"package-lock.json"}


def fail(message: str) -> None:
    print(f"FAIL oracle_wrangler: {message}")
    sys.exit(1)


def strip_jsonc(text: str) -> str:
    out = []
    i = 0
    in_string = False
    while i < len(text):
        ch = text[i]
        if in_string:
            out.append(ch)
            if ch == "\\" and i + 1 < len(text):
                out.append(text[i + 1])
                i += 2
                continue
            if ch == '"':
                in_string = False
            i += 1
            continue
        if ch == '"':
            in_string = True
            out.append(ch)
            i += 1
            continue
        if ch == "/" and i + 1 < len(text) and text[i + 1] == "/":
            while i < len(text) and text[i] != "\n":
                i += 1
            continue
        if ch == "/" and i + 1 < len(text) and text[i + 1] == "*":
            end = text.find("*/", i + 2)
            i = len(text) if end == -1 else end + 2
            continue
        out.append(ch)
        i += 1
    return "".join(out)


def main() -> None:
    wrangler_path = ROOT / "wrangler.jsonc"
    if not wrangler_path.is_file():
        fail("wrangler.jsonc missing")
    raw = wrangler_path.read_text()
    try:
        config = json.loads(strip_jsonc(raw))
    except json.JSONDecodeError as exc:
        fail(f"wrangler.jsonc is not valid JSONC: {exc}")

    if config.get("name") != "skills-api":
        fail(f"wrangler.jsonc name must be the placeholder 'skills-api', found {config.get('name')!r}")

    d1 = (config.get("d1_databases") or [{}])[0]
    if d1.get("binding") != "DB":
        fail("d1_databases[0].binding must be DB")
    if d1.get("database_name") != "skills-registry":
        fail(f"d1_databases[0].database_name must be 'skills-registry', found {d1.get('database_name')!r}")
    if d1.get("database_id") != PLACEHOLDER_UUID:
        fail(
            "d1_databases[0].database_id must be the synthetic placeholder "
            f"{PLACEHOLDER_UUID}, found {d1.get('database_id')!r}"
        )

    r2 = (config.get("r2_buckets") or [{}])[0]
    if r2.get("binding") != "ASSETS" or r2.get("bucket_name") != "skills-registry-assets":
        fail(f"r2_buckets[0] must be ASSETS/skills-registry-assets, found {r2!r}")

    if (config.get("ai") or {}).get("binding") != "AI":
        fail("ai.binding must be AI")

    queues = config.get("queues") or {}
    producer = (queues.get("producers") or [{}])[0]
    consumer = (queues.get("consumers") or [{}])[0]
    if producer.get("binding") != "EVENT_QUEUE" or producer.get("queue") != "skills-registry-events":
        fail(f"queues.producers[0] must be EVENT_QUEUE/skills-registry-events, found {producer!r}")
    if consumer.get("queue") != "skills-registry-events":
        fail(f"queues.consumers[0].queue must be skills-registry-events, found {consumer.get('queue')!r}")
    if consumer.get("dead_letter_queue") != "skills-registry-dlq":
        fail(
            f"queues.consumers[0].dead_letter_queue must be skills-registry-dlq, "
            f"found {consumer.get('dead_letter_queue')!r}"
        )

    for match in UUID_RE.findall(raw):
        if match.lower() != PLACEHOLDER_UUID:
            fail(f"wrangler.jsonc contains a non-placeholder UUID: {match}")

    hits = []
    for dirpath, dirnames, filenames in os.walk(ROOT):
        dirnames[:] = [d for d in dirnames if d not in SKIP_DIRS]
        for filename in filenames:
            if filename in SKIP_FILES:
                continue
            path = pathlib.Path(dirpath) / filename
            try:
                content = path.read_text(errors="ignore")
            except OSError:
                continue
            for fragment in FORBIDDEN_FRAGMENTS:
                if fragment in content:
                    hits.append((str(path.relative_to(ROOT)), fragment[:4] + "****"))
    if hits:
        fail("real Cloudflare identifiers found in repo: " + ", ".join(f"{p} ({f})" for p, f in hits[:10]))

    print("PASS oracle_wrangler: wrangler.jsonc uses placeholders and repo has zero real identifiers")


if __name__ == "__main__":
    main()
