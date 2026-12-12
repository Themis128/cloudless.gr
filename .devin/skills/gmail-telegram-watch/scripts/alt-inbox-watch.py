"""Alt-account inbox watcher: alerts Telegram on ANY new inbox mail for
themis.baltzakis@gmail.com, minus Gmail's promotions/social/forums
categories. Mirror of inbox-watch.py (which covers baltzakis.themis).

Auth: secrets/gmail-send-token-themis.baltzakis.json (gmail.modify,
verified 2026-12-07). NOTE: secrets/gmail-token-themis.baltzakis.json is
MISLABELED — it resolves to baltzakis.themis; do not use it here.

One-shot per run via schtasks (AltInboxMailWatch, every 5 min).
First run seeds the seen-set silently (no alert storm).
State: alt-inbox-watch-state.json next to this file."""

import json
import os
import re
import time
import urllib.parse
import urllib.request
from email.header import decode_header, make_header

KEYS = "C:/Users/tbaltzakis/AppData/Roaming/devin/secrets"
TOKEN_FILE = KEYS + "/gmail-send-token-themis.baltzakis.json"
DIR = os.path.dirname(os.path.abspath(__file__))
STATE = os.path.join(DIR, "alt-inbox-watch-state.json")
CHAT_ID = "7017840434"
BOT = open(KEYS + "/tg-bot-token").read().strip()
TAG = "[ALT]"

QUERY = "in:anywhere -in:sent newer_than:1d -category:promotions -category:social -category:forums"


def gmail_token():
    t = json.load(open(TOKEN_FILE))
    if t.get("expires_at", 0) < time.time():
        data = urllib.parse.urlencode(
            {
                "client_id": t["client_id"],
                "client_secret": t["client_secret"],
                "refresh_token": t["refresh_token"],
                "grant_type": "refresh_token",
            }
        ).encode()
        n = json.loads(urllib.request.urlopen(t["token_uri"], data=data, timeout=30).read())
        t.update(n)
        t["expires_at"] = time.time() + n["expires_in"] - 60
        if "refresh_token_expires_in" in n:
            t["refresh_expires_at"] = time.time() + n["refresh_token_expires_in"] - 3600
        json.dump(t, open(TOKEN_FILE, "w"))
    return t["access_token"]


def api(path):
    r = urllib.request.Request(
        "https://gmail.googleapis.com/gmail/v1/users/me/" + path,
        headers={"Authorization": "Bearer " + gmail_token()},
    )
    return json.loads(urllib.request.urlopen(r, timeout=30).read())


def tg(text):
    data = urllib.parse.urlencode({"chat_id": CHAT_ID, "text": text}).encode()
    urllib.request.urlopen(f"https://api.telegram.org/bot{BOT}/sendMessage", data=data, timeout=15)


def header(m, name):
    return next(
        (h["value"] for h in m["payload"]["headers"] if h["name"].lower() == name.lower()), ""
    )


OTP_SUBJ = re.compile(
    r"κωδικ|κωδικό|επιβεβαίωσ|one[- ]?time|verification code|"
    r"\botp\b|passcode|security code|2fa|two[- ]factor|sign[- ]?in code",
    re.IGNORECASE,
)


def dec(raw):
    try:
        return str(make_header(decode_header(raw or "")))
    except Exception:
        return raw or ""


def is_otp(subject):
    return bool(OTP_SUBJ.search(dec(subject)))


def load_state():
    try:
        return json.load(open(STATE, encoding="utf-8"))
    except Exception:
        return {}


def save_state(st):
    tmp = STATE + ".tmp"
    json.dump(st, open(tmp, "w", encoding="utf-8"))
    os.replace(tmp, STATE)


def main():
    st = load_state()
    seen = set(st.get("seen", []))
    seeded = st.get("seeded", False)
    res = api("messages?q=" + urllib.parse.quote(QUERY) + "&maxResults=50")
    msgs = res.get("messages", [])
    fresh = []
    for m in msgs:
        if m["id"] in seen:
            continue
        seen.add(m["id"])
        if seeded:
            fresh.append(m["id"])
    st["seen"] = list(seen)[-1000:]
    st["seeded"] = True
    save_state(st)
    if not seeded or not fresh:
        print(f"[alt-inbox] {'seeded' if not seeded else 'no new'} ({len(msgs)} matched)")
        return
    for mid in fresh[:20]:
        m = api(
            "messages/"
            + mid
            + "?format=metadata&metadataHeaders=Subject&metadataHeaders=From&metadataHeaders=Date"
        )
        frm = header(m, "From")
        sub = dec(header(m, "Subject"))
        if is_otp(sub):
            tg(
                TAG
                + " 🔐 Κωδικός επαλήθευσης ελήφθη (σώμα κρυμμένο):\n\nFrom: "
                + frm
                + "\nSubject: "
                + sub
                + "\n\nΆνοιξε το Gmail αν χρειαστεί."
            )
            continue
        tg(
            TAG
            + " 📬 Νέο mail (themis.baltzakis):\n\nFrom: "
            + frm
            + "\nDate: "
            + header(m, "Date")
            + "\nSubject: "
            + sub
            + "\n\n"
            + (m.get("snippet") or "")[:300]
        )
    print(f"[alt-inbox] alerted {len(fresh)}")


if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        print("err", e)
        st = load_state()
        if time.time() - st.get("err_alert", 0) > 86400:
            try:
                tg(TAG + " alt-inbox-watch error: " + str(e))
                st["err_alert"] = time.time()
                save_state(st)
            except Exception:
                pass
