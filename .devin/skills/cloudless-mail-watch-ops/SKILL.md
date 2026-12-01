# cloudless-mail-watch-ops

Watch the **tbaltzakis@cloudless.gr** mailbox (Dovecot Maildir on omv-ha) for
inbound mail matching a rule — replies to outreach, bounces, specific senders —
and alert Telegram. Use when Gmail-side watchers (`gmail-telegram-watch`) can't
see the mail because it lands in the **cloudless.gr** mailbox instead.

## Why a separate watcher exists

- `cloudless.gr` inbound routes Cloudflare Email Routing → `mail-ingest` worker →
  `webmail.cloudless.gr/ingest` → Maildir at
  `/var/mail/vhosts/cloudless.gr/tbaltzakis/` on omv-ha (Tailscale `100.95.117.84`).
- The Gmail watches in `gmail-telegram-watch/scripts/watches/*.json` only poll
  `baltzakis.themis@gmail.com` — **they never see cloudless.gr mail**.
- `cloudless-mail-ops` `search` parses the whole INBOX (~3.9k files, 30-60s) —
  fine for one-shot lookups, too heavy to run every few minutes. Watchers
  instead SSH-scan only files with `mtime > last_run` (seconds).

## Reference implementation (live)

`gmail-telegram-watch/scripts/iordanakeion-pitch-watch.py` — watches for replies
from `iordanakeion.gr`/`epafos.gr` to the 2026-12-01 pitch sent from
`tbaltzakis@cloudless.gr` → `contact@iordanakeion.gr`.

- State: `iordanakeion-pitch-watch-state.json` (`seen` filenames, `seeded`,
  `last_scan` epoch).
- Scheduled as **`IordanakeionPitchWatch`** schtask, every 15 min, `pythonw.exe`.
- First run seeds silently (cut=0 scans all, alerts nothing); later runs pass
  `last_scan - 60s` as the mtime cutoff.

## Making a new watcher

Copy `scripts/cloudless-mail-watch-template.py` and set:

- `SENDER_MATCH` — tuple of lowercase substrings matched against the `From`
  header (e.g. `("example.com",)` or `("mailer-daemon", "cloudless.gr")`)
- `STATE` filename — unique per watch
- Alert text prefix

Schedule it (Git Bash needs `MSYS_NO_PATHCONV=1` or PowerShell):

```powershell
schtasks /create /tn <Name> /tr "\"C:\Program Files\Python312\pythonw.exe\" \"<script path>\"" /sc minute /mo 15 /f
```

Register-ScheduledTask with `-RepetitionDuration ([TimeSpan]::MaxValue)` FAILS
("incorrectly formatted") — use `schtasks /sc minute /mo N` instead.

## How the remote scan works

The script pipes an embedded Python program to
`ssh tbaltzakis@100.95.117.84 "sudo -n python3 - <cut_ts>"` (stdin = script,
argv = cutoff). It walks `INBOX/{new,cur}`, stats each file, and only
`email.message_from_bytes`-parses files newer than the cutoff — returns JSON
`[{file, from, subject, date, to}]`.

- `sudo -n` is passwordless on omv-ha; SSH key `~/.ssh/id_rsa`, `BatchMode=yes`.
- Maildir folders are **dot-folders**: `.Sent`, `.Drafts`, `.Trash`, `.Junk`,
  `.Heartbeat` — INBOX is the root `cur`/`new`. `cloudless-mail.py list Sent`
  maps `.Sent`→`Sent`; a plain `Sent/` dir is wrong (created one by accident
  2026-12-01, removed).
- Files need `vmail:vmail` ownership to be seen properly; mode `0660`.

## Alerting

Telegram via `secrets/tg-bot-token`, chat `7017840434` — same as all watches.
Keep alerts one-line-summary style: sender, subject, date, source mailbox.

## Gotchas

- **Bounces**: Resend/CF final-hop bounces arrive as new INBOX mail from
  `MAILER-DAEMON@cloudless.gr` — include that in `SENDER_MATCH` if the watch is
  for delivery confirmation of a specific send (match subject too if needed).
- **Seed discipline**: always seed on first run (`cut=0`) or you'll get an alert
  storm for historical mail.
- **mtime vs Date header**: the scan filters on filesystem mtime (arrival time),
  which is what you want for "new since last check".
- The mail-outbound worker 502s on non-@cloudless.gr recipients — external sends
  go via omv-ha postfix→Resend fallback and **do not appear in any Sent folder**;
  file a copy manually if a record is needed (see session 2026-12-01).
- `cloudless-mail.py search/read/list` remains the right tool for ad-hoc reads;
  this skill is only for continuous watching.

## Related

- `cloudless-mail-ops` — read/send/inspect the same mailbox ad-hoc.
- `gmail-telegram-watch` — Gmail-side watches + `tg-send.py` + schtasks patterns.
- `4schools-portal-ops` — the portal side of the Ιορδανάκειον thread this watch
  belongs to.
