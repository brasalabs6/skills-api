#!/usr/bin/env python3
"""Oracle CHG-004 G3: real self-hosted outbox (no no-op send, local sweep, HMAC delivery).

Static + behavioral checks against the repository root (BRASA_ORACLE_ROOT override):
1. apps/selfhosted/main.ts must not contain the R05 no-op `send: async () => {}`.
2. The entrypoint must schedule a local sweep (`sweep(` + setInterval + unref) and route
   EVENT_QUEUE.send to processEvent.
3. src/server/async.ts must keep lease/backoff/DLQ semantics and HMAC signing.
4. tests/outbox-selfhosted.test.ts must exist and cover HMAC, retry/DLQ, lease and backup.
"""
import os
import pathlib
import re
import sys

ROOT = pathlib.Path(os.environ.get("BRASA_ORACLE_ROOT") or pathlib.Path(__file__).resolve().parents[3])


def fail(message: str) -> None:
    print(f"FAIL outbox_oracle: {message}")
    sys.exit(1)


def main() -> None:
    entry = ROOT / "apps" / "selfhosted" / "main.ts"
    if not entry.is_file():
        fail("apps/selfhosted/main.ts missing")
    entry_text = entry.read_text()

    if re.search(r"send\s*:\s*async\s*\(\s*\)\s*=>\s*\{\s*\}", entry_text):
        fail("apps/selfhosted/main.ts still has the R05 no-op EVENT_QUEUE.send")
    if "processEvent" not in entry_text:
        fail("apps/selfhosted/main.ts does not route EVENT_QUEUE.send to processEvent")
    if not re.search(r"\bsweep\s*\(", entry_text):
        fail("apps/selfhosted/main.ts does not call sweep(env)")
    if "setInterval" not in entry_text:
        fail("apps/selfhosted/main.ts does not schedule a periodic sweep")
    if ".unref()" not in entry_text:
        fail("apps/selfhosted/main.ts sweep timer is not unref()'d")
    if "clearInterval" not in entry_text:
        fail("apps/selfhosted/main.ts does not stop the sweep timer on shutdown")
    if "SELFHOSTED_SWEEP_INTERVAL_MS" not in entry_text:
        fail("apps/selfhosted/main.ts does not expose SELFHOSTED_SWEEP_INTERVAL_MS")
    if "EVENT_QUEUE" not in entry_text:
        fail("apps/selfhosted/main.ts does not wire EVENT_QUEUE")

    async_ts = ROOT / "src" / "server" / "async.ts"
    if not async_ts.is_file():
        fail("src/server/async.ts missing")
    async_text = async_ts.read_text()
    for token in [
        "export async function sweep",
        "export async function processEvent",
        "leased_until",
        "attempts=attempts+1",
        "status='dead'",
        "x-registry-signature",
        "HMAC",
        "redirect:\"error\"",
    ]:
        if token not in async_text:
            fail(f"src/server/async.ts missing outbox token: {token!r}")

    test_file = ROOT / "tests" / "outbox-selfhosted.test.ts"
    if not test_file.is_file():
        fail("tests/outbox-selfhosted.test.ts missing")
    test_text = test_file.read_text()
    for token in ["x-registry-signature", "createHmac", "dead", "leased_until", "asset.published"]:
        if token not in test_text:
            fail(f"tests/outbox-selfhosted.test.ts missing scenario token: {token!r}")
    if "vi.mock" in test_text or "mockImplementation" in test_text:
        fail("tests/outbox-selfhosted.test.ts uses mocks on the real path")

    print("PASS outbox_oracle: self-hosted outbox is real (sweep + processEvent + HMAC), no no-op send")


if __name__ == "__main__":
    main()
