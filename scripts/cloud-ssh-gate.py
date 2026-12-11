#!/usr/bin/python3
"""Panelavo Cloud command-only SSH gate.

The root-owned authorized key forces this program. The SSH client supplies only
the one-use nonce; the command itself remains in Panelavo's in-memory pending
request and is executed through the existing site-user Terminal service.
"""

import json
import os
import pwd
import re
import sys
import urllib.error
import urllib.request

FORCED = re.compile(r"^panelavo-cloud-v1 ([0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$", re.I)
ORIGINAL = re.compile(r"^panelavo-cloud-v1 ([A-Za-z0-9_-]{43})$")


def fail(message: str, code: int = 126) -> None:
    sys.stderr.write(message + "\n")
    raise SystemExit(code)


def main() -> None:
    if len(sys.argv) != 3 or sys.argv[1] != "-c":
        fail("Panelavo Cloud SSH authorization is invalid.")
    forced = FORCED.fullmatch(sys.argv[2])
    if not forced:
        fail("Panelavo Cloud SSH authorization is invalid.")
    match = ORIGINAL.fullmatch(os.environ.get("SSH_ORIGINAL_COMMAND", ""))
    if not match:
        fail("Panelavo Cloud SSH accepts prepared commands only.")
    unix_user = pwd.getpwuid(os.getuid()).pw_name
    if unix_user != "panelavo-cloud":
        fail("Panelavo Cloud SSH transport identity is invalid.")
    payload = json.dumps(
        {
            "authorizationId": forced.group(1).lower(),
            "nonce": match.group(1),
            "transportUser": unix_user,
        },
        separators=(",", ":"),
    ).encode("utf-8")
    request = urllib.request.Request(
        "http://127.0.0.1:10443/api/internal/cloud-ssh/execute",
        data=payload,
        method="POST",
        headers={"content-type": "application/json", "accept": "application/json"},
    )
    try:
        with urllib.request.urlopen(request, timeout=195) as response:
            result = json.loads(response.read(8 * 1024 * 1024 + 1))
    except (urllib.error.URLError, TimeoutError, ValueError):
        fail("Panelavo could not authorize this SSH command.")
    data = result.get("data") if result.get("success") is True else None
    if not isinstance(data, dict):
        message = result.get("error", {}).get("message") if isinstance(result.get("error"), dict) else None
        fail(str(message or "Panelavo refused this SSH command."))
    output = data.get("output", "")
    exit_code = data.get("exitCode", 1)
    if not isinstance(output, str) or not isinstance(exit_code, int):
        fail("Panelavo returned an invalid SSH command result.")
    sys.stdout.write(output)
    if output and not output.endswith("\n"):
        sys.stdout.write("\n")
    raise SystemExit(max(0, min(255, exit_code)))


if __name__ == "__main__":
    main()
