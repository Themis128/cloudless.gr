"""Iordanakeion pitch reply watcher — cloudless.gr Maildir edition.

Watches the tbaltzakis@cloudless.gr INBOX (Dovecot Maildir on omv-ha) for NEW
inbound mail From *@iordanakeion.gr — i.e. replies to the cold pitch sent
2026-12-01 from tbaltzakis@cloudless.gr to contact@iordanakeion.gr.

NOTE: the existing Gmail-side watches (watches/iordanakeion*.json) only cover
baltzakis.themis@gmail.com — replies to THIS pitch land in the cloudless.gr
mailbox, so they need this watcher.

One-shot per run (schedule via schtasks). First run seeds the seen-set
silently — only mail arriving AFTER the seed alerts.
State: iordanakeion-pitch-watch-state.json next to this file.
"""

import json
import os
import subprocess
import time
import urllib.parse
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
STATE = os.path.join(HERE, "iordanakeion-pitch-watch-state.json")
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

# Remote scan: only parses Maildir files modified after CUT_TS — fast even
# with a 3k+ message INBOX. Returns JSON list of {file, from, subject, date}.
REMOTE = r"""
import os, sys, json, email, time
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

SENDER_MATCH = ("iordanakeion.gr", "epafos.gr")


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
    # First run: seed with everything currently in INBOX, alert nothing.
    # Later runs: only look at files touched since the last run, capped at
    # 48h back so the window can't grow forever if alerts keep failing.
    prev_scan = float(st.get("last_scan", now - 3600))
    cut = 0 if not st.get("seeded") else max(prev_scan - 60, now - 48 * 3600)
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
        st["seeded"] = True
        st["seeded_at"] = time.strftime("%Y-%m-%dT%H:%M:%S")
        seen.update(mkey(m["file"]) for m in msgs)
        st["seen"] = sorted(seen)[-5000:]
        st["last_scan"] = now
        save_state(st)
        print(json.dumps({"scanned": len(msgs), "fresh_school": 0, "seeded": True}))
        return

    # fails[k] = {"n": attempts, "m": {from, subject, date, file}} — pending
    # alerts carry their own payload so retries work even after the message
    # falls outside the scan window (last_scan always advances).
    def alert_text(m):
        return (
            "Σχολείο (Ιορδανάκειον) — απάντηση στο pitch!\n"
            f"Από: {m['from']}\n"
            f"Θέμα: {m['subject']}\n"
            f"Ημερομηνία: {m['date']}\n"
            "(cloudless.gr INBOX — απάντηση στο cold email της 01/12)"
        )

    def warn_text(m):
        return (
            "Σχολείο (Ιορδανάκειον) — watch warning!\n"
            f"Could not deliver alert for {m.get('subject', '?')[:80]} after 3 tries — giving up.\n"
            "(cloudless.gr INBOX)"
        )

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
                seen.add(k)
                fails.pop(k, None)
                try:
                    tg(warn_text(m))
                except Exception:
                    pass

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
                "fresh_school": len(fresh),
                "pending_retries": len(fails),
                "seeded": True,
            }
        )
    )


if __name__ == "__main__":
    main()
