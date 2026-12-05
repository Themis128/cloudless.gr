#!/usr/bin/env python3
"""wmbox health-checker v2: probes targets with retry + consecutive-failure
confirmation before alerting. State transitions only - no spam."""

import json
import os
import socket
import subprocess
import time
import urllib.error
import urllib.request

BASE = os.path.dirname(os.path.abspath(__file__))
CONF = json.load(open(os.path.join(BASE, "config.json")))
STATE_F = os.path.join(BASE, "state.json")
LOG_F = os.path.join(BASE, "healthcheck.log")

STRIKES = 2  # consecutive failures required before DOWN alert
PROBE_RETRIES = 2  # attempts per probe, 3s apart


def log(msg):
    line = f"{time.strftime('%Y-%m-%d %H:%M:%S')} {msg}"
    with open(LOG_F, "a") as f:
        f.write(line + "\n")
    # keep log under 200KB
    try:
        if os.path.getsize(LOG_F) > 200000:
            with open(LOG_F) as f:
                tail = f.read()[-100000:]
            with open(LOG_F, "w") as f:
                f.write(tail)
    except Exception:
        pass


def tg(msg):
    tok = CONF["telegram_token"]
    chat = CONF["telegram_chat_id"]
    url = f"https://api.telegram.org/bot{tok}/sendMessage"
    data = json.dumps({"chat_id": chat, "text": msg, "disable_web_page_preview": True}).encode()
    try:
        urllib.request.urlopen(
            urllib.request.Request(url, data=data, headers={"Content-Type": "application/json"}),
            timeout=10,
        )
        return True
    except Exception as e:
        log(f"telegram send failed: {e}")
        return False


def probe_once(t):
    typ = t["type"]
    target = t["target"]
    timeout = t.get("timeout", 5)
    try:
        if typ == "ping":
            r = subprocess.run(["ping", "-c1", f"-W{timeout}", target], capture_output=True)
            return r.returncode == 0
        if typ == "tcp":
            host, port = target.rsplit(":", 1)
            socket.create_connection((host, int(port)), timeout=timeout).close()
            return True
        if typ == "http":
            req = urllib.request.Request(target, headers={"User-Agent": "wmbox-health/1.0"})
            code = urllib.request.urlopen(req, timeout=timeout).status
            return code == t.get("expect", 200)
    except urllib.error.HTTPError as e:
        return e.code == t.get("expect", 200)
    except Exception:
        return False
    return False


def probe(t):
    for attempt in range(PROBE_RETRIES):
        if probe_once(t):
            return True
        if attempt < PROBE_RETRIES - 1:
            time.sleep(3)
    return False


def main():
    state = {}
    if os.path.exists(STATE_F):
        try:
            state = json.load(open(STATE_F))
        except Exception:
            pass
    alerts = []
    local_ok = True
    for lc in CONF.get("local_checks", []):
        if not probe(lc):
            local_ok = False
            log(f"local check FAIL: {lc['name']}")
    if not local_ok:
        if state.get("_local", "up") != "down":
            alerts.append("⚠️ wmbox: LOCAL connectivity lost - target checks skipped")
            state["_local"] = "down"
    else:
        if state.get("_local") == "down":
            alerts.append("✅ wmbox: local connectivity restored")
        state["_local"] = "up"
        for t in CONF["targets"]:
            key = t["name"]
            ok = probe(t)
            fails_key = key + ".fails"
            updown_key = key
            was = state.get(updown_key, "up")
            fails = state.get(fails_key, 0)
            if ok:
                if was == "down":
                    alerts.append(f"🟢 wmbox: {key} recovered")
                    log(f"{key} down->up")
                    state[updown_key] = "up"
                state[fails_key] = 0
            else:
                fails += 1
                state[fails_key] = fails
                log(f"{key} probe fail ({fails}/{STRIKES})")
                if fails >= STRIKES and was == "up":
                    alerts.append(
                        f"🔴 wmbox: {key} DOWN ({t['target']}) - {fails} consecutive failures"
                    )
                    log(f"{key} up->down")
                    state[updown_key] = "down"
    json.dump(state, open(STATE_F, "w"))
    sent = 0
    for a in alerts:
        if tg(a):
            sent += 1
    if not alerts:
        log("all normal")
    else:
        log(f"{sent}/{len(alerts)} alerts delivered")


main()
