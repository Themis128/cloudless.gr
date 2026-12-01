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
STATE = os.path.join(HERE, os.path.splitext(os.path.basename(__file__))[0] + "-state.json")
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
    urllib.request.urlopen(f"https://api.telegram.org/bot{BOT}/sendMessage", data=data, timeout=15)


def scan(cut_ts):
    r = subprocess.run(
        SSH + ["sudo -n python3 - " + str(cut_ts)],
        input=REMOTE.encode(),
        capture_output=True,
        timeout=120,
    )
    if r.returncode != 0:
        raise RuntimeError("ssh scan failed: " + r.stderr.decode("utf-8", "replace")[:300])
    return json.loads(r.stdout.decode("utf-8", "replace"))


def mkey(filename):
    """Stable Maildir identity: everything before the first comma. Flag
    changes (seen/unseen, info suffix) rename the file but keep this part."""
    return filename.split(",", 1)[0]


def load_state():
    try:
        st = json.load(open(STATE, encoding="utf-8"))
    except Exception:
        st = {}
    st.setdefault("seen", [])
    st.setdefault("seeded", False)
    st.setdefault("fails", {})
    # normalize seen entries to stable keys (older states stored full names)
    st["seen"] = sorted({mkey(f) for f in st["seen"]})
    return st


def save_state(st):
    tmp = STATE + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(st, f, ensure_ascii=False, indent=1)
    os.replace(tmp, STATE)


def main():
    st = load_state()
    now = time.time()
    prev_scan = float(st.get("last_scan", now - 3600))
    if st.get("seeded"):
        # never scan more than 48h back — bounds work if alerts keep failing
        cut = max(prev_scan - 60, now - 48 * 3600)
    else:
        cut = 0
    msgs = scan(cut)

    seen = set(st["seen"])
    fails = st["fails"]
    fresh = []
    for m in msgs:
        k = mkey(m["file"])
        if k in seen or k in fails:
            continue
        sender = (m.get("from") or "").lower()
        if any(s in sender for s in SENDER_MATCH):
            fresh.append((k, m))

    if not st.get("seeded"):
        # Seed run: mark everything seen, alert NOTHING.
        st["seeded"] = True
        st["seeded_at"] = time.strftime("%Y-%m-%dT%H:%M:%S")
        seen.update(mkey(m["file"]) for m in msgs)
        st["seen"] = sorted(seen)[-5000:]
        st["last_scan"] = now
        save_state(st)
        print(json.dumps({"scanned": len(msgs), "fresh": 0, "seeded": True}))
        return

    # fails[k] = {"n": attempts, "m": {from, subject, date, file}} — pending
    # alerts carry their own payload so retries work even after the message
    # falls outside the scan window (last_scan always advances).
    def alert_text(m):
        return (
            f"{ALERT_PREFIX}\n"
            f"Аπό: {m['from']}\n"
            f"Θέμα: {m['subject']}\n"
            f"Ημερομηνία: {m['date']}\n"
            "(cloudless.gr INBOX)"
        )

    def drop(k, m):
        seen.add(k)
        fails.pop(k, None)
        try:
            tg(
                f"{ALERT_PREFIX}\n⚠ Could not deliver alert for {m.get('subject', '?')[:80]} after 3 tries — giving up.\n(cloudless.gr INBOX)"
            )
        except Exception:
            pass

    # 1) retry pending alerts from previous runs
    for k in list(fails):
        ent = fails[k]
        m = ent.get("m") if isinstance(ent, dict) else None
        if not m:
            fails.pop(k, None)
            continue
        try:
            tg(alert_text(m))
            seen.add(k)
            fails.pop(k, None)
        except Exception as e:
            ent["n"] = ent.get("n", 1) + 1
            print("tg retry failed for", k, ":", e)
            if ent["n"] >= 3:
                drop(k, m)

    # 2) alert new matches; failures go to pending with their payload
    for k, m in fresh:
        try:
            tg(alert_text(m))
            seen.add(k)
        except Exception as e:
            fails[k] = {
                "n": 1,
                "m": {
                    "from": m["from"],
                    "subject": m["subject"],
                    "date": m["date"],
                    "file": m["file"],
                },
            }
            print("tg alert failed for", m["file"], ":", e)

    for m in msgs:
        k = mkey(m["file"])
        if k not in fails:  # pending alerts stay unseen until delivered
            seen.add(k)
    st["seen"] = sorted(seen)[-5000:]
    st["fails"] = fails
    st["last_scan"] = now
    save_state(st)

    print(
        json.dumps(
            {
                "scanned": len(msgs),
                "fresh": len(fresh),
                "pending_retries": len(fails),
                "seeded": True,
            }
        )
    )


if __name__ == "__main__":
    main()
