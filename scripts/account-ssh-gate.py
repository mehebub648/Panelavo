#!/usr/bin/python3
"""Forced, one-command SSH gate for an explicitly approved Unix account."""

import json
import os
import pwd
import re
import selectors
import signal
import subprocess
import sys
import time
import urllib.error
import urllib.request

AUTH = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$", re.I)
ORIGINAL = re.compile(r"^panelavo-account-ssh-v1 ([A-Za-z0-9_-]{43})$")


def fail(message: str, code: int = 126) -> None:
    sys.stderr.write(message + "\n")
    raise SystemExit(code)


def stop(process: subprocess.Popen[bytes]) -> None:
    try:
        os.killpg(process.pid, signal.SIGTERM)
        process.wait(timeout=2)
    except (ProcessLookupError, subprocess.TimeoutExpired):
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass


def main() -> None:
    if len(sys.argv) != 2 or not AUTH.fullmatch(sys.argv[1]):
        fail("Panelavo Unix account SSH authorization is invalid.")
    original = ORIGINAL.fullmatch(os.environ.get("SSH_ORIGINAL_COMMAND", ""))
    if not original:
        fail("Panelavo Unix account SSH accepts prepared commands only.")
    identity = pwd.getpwuid(os.geteuid())
    payload = json.dumps({
        "authorizationId": sys.argv[1].lower(),
        "nonce": original.group(1),
        "targetUnixUser": identity.pw_name,
        "targetUid": identity.pw_uid,
    }, separators=(",", ":")).encode("utf-8")
    request = urllib.request.Request(
        "http://127.0.0.1:10443/api/internal/account-ssh/claim",
        data=payload,
        method="POST",
        headers={"content-type": "application/json", "accept": "application/json"},
    )
    try:
        with urllib.request.urlopen(request, timeout=20) as response:
            result = json.loads(response.read(64 * 1024 + 1))
    except (urllib.error.URLError, TimeoutError, ValueError):
        fail("Panelavo could not authorize this SSH command.")
    data = result.get("data") if result.get("success") is True else None
    if not isinstance(data, dict):
        error = result.get("error") if isinstance(result.get("error"), dict) else {}
        fail(str(error.get("message") or "Panelavo refused this SSH command."))
    command, cwd, home, shell = data.get("command"), data.get("cwd"), data.get("home"), data.get("shell")
    timeout = data.get("timeoutSeconds")
    limit = data.get("outputLimitBytes")
    if not isinstance(command, str) or not command or len(command) > 4000 or "\0" in command:
        fail("Panelavo returned an invalid SSH command.")
    if not all(isinstance(value, str) and value.startswith("/") and "\0" not in value for value in (cwd, home, shell)):
        fail("Panelavo returned an invalid Unix account environment.")
    if home != identity.pw_dir or shell != identity.pw_shell or not os.path.isdir(cwd):
        fail("The Unix account identity or working directory changed.")
    if not isinstance(timeout, int) or not 1 <= timeout <= 300 or not isinstance(limit, int) or not 1024 <= limit <= 1024 * 1024:
        fail("Panelavo returned invalid SSH command limits.")
    env = {
        "HOME": home, "USER": identity.pw_name, "LOGNAME": identity.pw_name,
        "LANG": "C.UTF-8", "TERM": "xterm-256color",
        "PATH": "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
    }
    process = subprocess.Popen([shell, "-lc", command], cwd=cwd, env=env, stdin=subprocess.DEVNULL,
                               stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True)
    selector = selectors.DefaultSelector()
    assert process.stdout is not None and process.stderr is not None
    selector.register(process.stdout, selectors.EVENT_READ, sys.stdout.buffer)
    selector.register(process.stderr, selectors.EVENT_READ, sys.stderr.buffer)
    deadline, emitted = time.monotonic() + timeout, 0
    try:
        while selector.get_map():
            if time.monotonic() >= deadline:
                stop(process); fail("Panelavo SSH command timed out.", 124)
            for key, _ in selector.select(timeout=min(0.25, max(0.0, deadline - time.monotonic()))):
                chunk = os.read(key.fileobj.fileno(), 65536)
                if not chunk:
                    selector.unregister(key.fileobj); continue
                emitted += len(chunk)
                if emitted > limit:
                    stop(process); fail("Panelavo SSH command output exceeded 1 MiB.", 125)
                try:
                    key.data.write(chunk); key.data.flush()
                except BrokenPipeError:
                    stop(process); raise SystemExit(130)
        raise SystemExit(max(0, min(255, process.wait(timeout=2))))
    finally:
        if process.poll() is None:
            stop(process)


if __name__ == "__main__":
    main()
