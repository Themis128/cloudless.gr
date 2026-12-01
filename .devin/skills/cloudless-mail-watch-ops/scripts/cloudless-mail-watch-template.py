"""cloudless-mail-watch template — watch tbaltzakis@cloudless.gr INBOX for
mail matching SENDER_MATCH and alert Telegram. One-shot per run via schtasks.

Copy this file, rename it, set SENDER_MATCH / STATE / alert text, then
register a schtasks entry (see SKILL.md — `schtasks /sc minute /mo 15`).

First run seeds the seen-set silently (no alert storm).
State file: <script-name>-state.json next to this file.
"""

import json
import os
import subprocess
import time
import urllib.parse
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
STATE = os.path.join(
    HERE, os.path.splitext(os.path.basename(__file__))[0] + "-state.json"
)
KEYS = "C:/Users/tbaltzakis/AppData/Roaming/devin/secrets"
BOT = open(KEYS + "/tg-bot-token").read().strip()
CHAT_ID = "7017840434"

SSH = [
    "ssh",
    "-o",
    "BatchMode=yes",
    "-o",
    "ConnectTimeout=10",
    "-i",
    os.path.expanduser("~/.ssh/id_rsa"),
    "tbaltzakis@100.95.117.84",
]

# <<< EDIT THESE >>>
SENDER_MATCH = ("example.com",)  # lowercase substrings matched on From:
ALERT_PREFIX = "Cloudless mail — new match!"
# <<< /EDIT >>>

# Remote scan: parses only Maildir files with mtime > argv[1] (cutoff epoch).
# Returns JSON [{file, from, subject, date, to}] on stdout.
REMOTE = r"""
import os, sys, json, email
from email.header import decode_header, make_header
base = "/var/mail/vhosts/cloudless.gr/tbaltzakis"
cut = float(sys.argv[1])
out = []
for d in ("new", "cur"):
    p = os.path.join(base, d)
    if not os.path.isdir(p):
        continue
    for f in os.listdir(p):
        fp = os.path.join(p, f)
        try:
            if os.path.getmtime(fp) < cut:
                continue
            msg = email.message_from_bytes(open(fp, "rb").read())
            def h(n):
                v = msg.get(n, "")
                try:
                    return str(make_header(decode_header(v)))
                except Exception:
                    return v
            out.append({
                "file": f,
                "from": h("From"),
                "subject": h("Subject"),
                "date": h("Date"),
                "to": h("To"),
            })
        except Exception:
            pass
print(json.dumps(out))
"""


def tg(text):
    data = urllib.parse.urlencode({"chat_id": CHAT_ID, "text": text}).encode()
    urllib.request.urlopen(
        f"https://api.telegram.org/bot{BOT}/sendMessage", data=data, timeout=15
    )


def scan(cut_ts):
    r = subprocess.run(
        SSH + ["sudo -n python3 - " + str(cut_ts)],
        input=REMOTE.encode(),
        capture_output=True,
        timeout=120,
    )
    if r.returncode != 0:
        raise RuntimeError(
            "ssh scan failed: " + r.stderr.decode("utf-8", "replace")[:300]
        )
    return json.loads(r.stdout.decode("utf-8", "replace"))


def load_state():
    try:
        return json.load(open(STATE, encoding="utf-8"))
    except Exception:
        return {"seen": [], "seeded": False}


def save_state(st):
    json.dump(st, open(STATE, "w", encoding="utf-8"), ensure_ascii=False, indent=1)


def main():
    st = load_state()
    now = time.time()
    prev_scan = float(st.get("last_scan", now - 3600))
    cut = 0 if not st.get("seeded") else prev_scan - 60
    msgs = scan(cut)

    seen = set(st.get("seen", []))
    fresh = []
    for m in msgs:
        if m["file"] in seen:
            continue
        sender = (m.get("from") or "").lower()
        if any(s in sender for s in SENDER_MATCH):
            fresh.append(m)

    if not st.get("seeded"):
        # Seed run: mark everything seen, alert NOTHING.
        st["seeded"] = True
        st["seeded_at"] = time.strftime("%Y-%m-%dT%H:%M:%S")
        seen.update(m["file"] for m in msgs)
        st["seen"] = sorted(seen)[-5000:]
        st["last_scan"] = now
        save_state(st)
        print(json.dumps({"scanned": len(msgs), "fresh": 0, "seeded": True}))
        return

    # Alert first; mark files seen only AFTER a successful send. If any
    # alert fails, leave last_scan untouched so the next run rescans the
    # window and retries the missed notifications.
    failed = set()
    for m in fresh:
        try:
            tg(
                f"{ALERT_PREFIX}\n"
                f"Από: {m['from']}\n"
                f"Θέμα: {m['subject']}\n"
                f"Ημερομηνία: {m['date']}\n"
                "(cloudless.gr INBOX)"
            )
        except Exception as e:
            print("tg alert failed for", m["file"], ":", e)
            failed.add(m["file"])

    for m in msgs:
        if m["file"] not in failed:
            seen.add(m["file"])
    st["seen"] = sorted(seen)[-5000:]
    st["last_scan"] = now if not failed else prev_scan
    save_state(st)

    print(
        json.dumps(
            {
                "scanned": len(msgs),
                "fresh": len(fresh) - len(failed),
                "alert_failed": len(failed),
                "seeded": True,
            }
        )
    )


if __name__ == "__main__":
    main()
