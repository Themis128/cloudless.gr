# omv-ha host scripts

Tracked-in-git copies of the system-level scripts running on the
`omv-ha` **mail host + deploy-pi rollout proxy**, so they're versioned +
auditable instead of "installed once and forgotten."

**Role (as of 2026-08-08):** omv-ha is a **dedicated mail host** — Pi 4,
1GB, SSH-reachable over Tailscale (`omv-ha`, 100.95.117.84) and LAN
(`192.168.1.130`). It was drained + removed from k3s that day and is no
longer a cluster node. See `CLAUDE.md` "Cluster Topology" note.

**Role (as of 2026-08-12):** omv-ha also runs the **`omv-ha-deploy`**
GitHub Actions runner (`labels: self-hosted, omv-ha, deploy`). It does
**not** build Next.js (1GB RAM will OOM) — it only rsyncs the standalone
artifact to omv and runs `kubectl` over SSH. See `docs/deploy/runners.md`
and `scripts/pi-rollout-from-artifact.py`.

## Webmail (live, 2026-11-28)

Public `webmail.cloudless.gr` is served by nginx on this host (site
`webmail.cloudless.gr`, listen `:80`) in front of **Roundcube 1.6.22**
(`roundcube-core`), not Snappymail. The tunnel origin is this host's
port 80. Postfix and Dovecot are active (submission `587`, SMTPS `465`,
IMAP `143`, IMAPS `993`; SMTP `25` is localhost-only). `rspamd` is
installed but disabled; no `opendkim` unit was found. See
[`docs/ARCHITECTURE.md`](../../docs/ARCHITECTURE.md) and
[`docs/DISCREPANCIES.md`](../../docs/DISCREPANCIES.md).

## Deploy runner + GHA heal

```bash
# Register (once) — get token from:
#   gh api -X POST repos/Themis128/cloudless.gr/actions/runners/registration-token --jq .token
scp .github/scripts/register-deploy-runner.py tbaltzakis@192.168.1.130:~/
ssh tbaltzakis@192.168.1.130 "python3 ~/register-deploy-runner.py <REG_TOKEN>"

# Install runner heal (boot + every 5 min) — clears ghost-busy after power cycle
scp infrastructure/omv-ha/gha-runner-heal* infrastructure/omv-ha/install-gha-runner-heal.py \
  tbaltzakis@192.168.1.130:/tmp/gha-heal/
ssh tbaltzakis@192.168.1.130 "sudo python3 /tmp/gha-heal/install-gha-runner-heal.py"
```

SSH from omv-ha → omv for rollout uses `~/.ssh/omv_ha` → `tbaltzakis@192.168.1.128`
(passwordless sudo on omv required for hostPath + kubectl).

## `setup-mail-server.py`

One-shot idempotent installer for the self-hosted mail stack (postfix
relay via Resend + dovecot IMAP/LMTP). Reads `RESEND_API_KEY` and
`MAIL_TBALTZAKIS_PASSWORD` from the environment; never hard-codes secrets.
See `docs/MAIL-SERVER-SETUP.md` for the full architecture.

```bash
ssh tbaltzakis@omv-ha  # over Tailscale
sudo RESEND_API_KEY=re_… MAIL_TBALTZAKIS_PASSWORD=… \
  python3 /path/to/setup-mail-server.py
```

## `cloudless-cleanup.py`

Daily disk-cleanup script triggered by
`/etc/systemd/system/cloudless-cleanup.timer` at 03:45 EEST.

**The systemd unit + timer are NOT in this repo** — they were created
on the host in 2026-06-16 (see CLAUDE.md "Pi Housekeeping"). Only the
shell script body lives here so the cleanup logic can be diff'd +
PR-reviewed like any other code.

### Install / refresh on the node

This is the one-shot operator command (or use a privileged k8s pod
to do it from CI without SSH — pattern below):

```bash
ssh tbaltzakis@omv-ha
sudo curl -fsSL \
  https://raw.githubusercontent.com/Themis128/cloudless.gr/main/infrastructure/omv-ha/cloudless-cleanup.sh \
  -o /usr/local/sbin/cloudless-cleanup.py
sudo chmod +x /usr/local/sbin/cloudless-cleanup.py
sudo systemctl daemon-reload
# Force one off-schedule run for verification:
sudo systemctl start cloudless-cleanup.service
sudo tail -30 /var/log/cloudless-cleanup.log
```

The old "install via k8s privileged pod (no SSH needed)" pattern **no longer
works** — omv-ha is no longer a k3s node. Use the SSH command above or the
Tailscale-based cluster ops path.

### Recent fixes

| Date | Fix |
|---|---|
| 2026-06-22 | crictl race: wait up to 30s for `/run/k3s/containerd/containerd.sock` before invoking `k3s crictl rmi`; pass `--runtime-endpoint` explicitly. Previously the bare invocation would fail with "connection refused" if cron beat k3s-agent's socket-bind; cleanup still "completed" because individual steps soft-fail, but the containerd image prune was silently a no-op. |

## See also

- CLAUDE.md "Pi Housekeeping" — the full overview
- `infrastructure/omv-sdb1/` — the sdb1 capacity probe (sibling daily CronJob)
- `infrastructure/omv/` — equivalent host scripts for `omv-main` (if/when extracted)
