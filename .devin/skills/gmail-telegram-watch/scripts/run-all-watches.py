"""Runs every watch config in scripts/watches/*.json via gmail-thread-watch.py.
One-shot — schedule this once; new watches are picked up automatically.

The scheduled lane runs this file with pythonw.exe so no console flashes.
pythonw has no reliable inherited stdout for grandchildren, so this runner
writes watches.log explicitly instead of relying on cmd redirection. Each
child gets a hard timeout: one wedged network call must not block the whole
10-minute schedule for days.
"""

import glob
import os
import subprocess
import time

DIR = os.path.dirname(os.path.abspath(__file__))
PY = r"C:\Program Files\Python312\python.exe"
WATCHER = os.path.join(DIR, "gmail-thread-watch.py")
LOG = os.path.join(DIR, "watches.log")
PER_WATCH_TIMEOUT = 120


def stamp():
    return time.strftime("%Y-%m-%d %H:%M:%S")


def write_out(log, out):
    if out:
        log.write(out)
        if not out.endswith("\n"):
            log.write("\n")


def main():
    cfgs = sorted(
        c
        for c in glob.glob(os.path.join(DIR, "watches", "*.json"))
        if not c.endswith("-state.json")
    )
    creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    with open(LOG, "a", encoding="utf-8", errors="replace", buffering=1) as log:
        log.write(f"\n[run-all] start {stamp()} ({len(cfgs)} watches)\n")
        for cfg in cfgs:
            name = os.path.splitext(os.path.basename(cfg))[0]
            proc = None
            try:
                proc = subprocess.Popen(
                    [PY, WATCHER, cfg],
                    stdout=subprocess.PIPE,
                    stderr=subprocess.STDOUT,
                    text=True,
                    encoding="utf-8",
                    errors="replace",
                    creationflags=creationflags,
                )
                out, _ = proc.communicate(timeout=PER_WATCH_TIMEOUT)
                write_out(log, out)
                if proc.returncode:
                    log.write(f"[{name}] exit {proc.returncode}\n")
            except subprocess.TimeoutExpired:
                if proc is not None:
                    proc.kill()
                    try:
                        out, _ = proc.communicate(timeout=5)
                    except Exception:
                        out = ""
                    write_out(log, out)
                log.write(f"[{name}] TIMEOUT after {PER_WATCH_TIMEOUT}s; killed\n")
            except Exception as e:
                log.write(f"[{name}] runner error {type(e).__name__}: {e}\n")
        log.write(f"[run-all] end {stamp()}\n")


if __name__ == "__main__":
    main()
