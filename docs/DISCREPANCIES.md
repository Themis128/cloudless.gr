# Documentation vs live state

Gaps noticed while refreshing platform docs. Live checks were read-only
over Tailscale on 2026-11-28, about 19:05–19:10 Europe/Athens (EET,
UTC+2). This is not a complete audit.

## Hosts and naming

- The Tailscale device for host `omv` is named **`github-omv`**
  (`100.74.191.58`). Older notes often treat "github-omv" as a separate
  Pi. LAN `192.168.1.128` and Tailscale `github-omv` are the same
  machine. omv can also be reached by jumping through OMV-HA.
- k3s on omv is running, but the systemd unit is **`k3s-k3s-omv.service`**,
  not `k3s.service` (that unit name is not-found). Docs and scripts that
  call `systemctl start k3s` will miss the real service.
- `infrastructure/omv-ha/README.md` still says omv-ha is a "Pi 4, 1GB".
  The kernel is Raspberry Pi (`6.18.60+rpt-rpi-v8`); RAM and board
  revision were not checked in this pass.

## Website edge config

- Production edge, per current rules and live tunnel config, is Worker
  `cloudless2` → `pi-origin.cloudless.gr` → `cloudless-app:30300`.
- Root `wrangler.jsonc` still defines Worker `cloudless-web` with custom
  domains `cloudless.gr` and `www.cloudless.gr`. Whether that Worker is
  still attached in the Cloudflare dashboard was **not** verified here.
- Skill and some older docs still point at paths that 404 on `main`:
  `docs/ARCHITECTURE.md` (now added in this change set),
  `docs/ARCHITECTURE-MAP.md`, and
  `docs/current-source-of-truth-checklist.md`.

## Mail / webmail

- Live webmail on OMV-HA is **Roundcube 1.6.22** behind nginx
  (`webmail.cloudless.gr`).
  `infrastructure/snappymail/README.md` describes a Snappymail Docker
  setup. No `snappymail` package was installed; Docker on OMV-HA could
  not be listed (permission denied on the socket), so a leftover
  Snappymail container was not ruled out, but the nginx site and
  packages point at Roundcube.
- `opendkim` has no systemd unit; `rspamd` is installed but disabled.
  DKIM/spam-filter operational state was not verified beyond unit
  status.

## k3s apps vs tunnel routes

- `n8n` Deployment is `0/0` — decommissioned. **Resolved 2026-12-12:**
  the dead `n8n-tailscale` Ingress and `svc:n8n` VIP were deleted, and
  `n8n.cloudless.gr` was repointed: DNS CNAME now targets the
  `social-cloudless` tunnel (`2efdd26e-…`) with ingress
  `http://n8n:5678` → the live n8n `2.x` Docker container on office-1
  (cu130-slim / socialauto-standalone stack). Cloudflare Access "n8n"
  still guards the hostname. The omv `cloudless` tunnel no longer has
  an n8n rule.
- `postiz` is **fully decommissioned** — namespace `NotFound`, no
  Docker/other instance exists. **Resolved 2026-12-12:** the
  `postiz.cloudless.gr` ingress rule was removed from the `cloudless`
  tunnel, the DNS CNAME was deleted (hostname now returns Cloudflare
  530), and the Access "Postiz" app was deleted. k8s manifests remain
  under `infrastructure/postiz/` for a possible redeploy.
- `database` namespace is empty. `omv-ops` has only a CronJob.
- `logs.cloudless.gr` → omv `:30820` is k3s `alert-manager/alert-api`,
  not Loki (Loki NodePort is `30100`).
- `otel.cloudless.gr` → omv `:4319` has no matching k3s NodePort; the
  process bound to 4319 was not identified.
- Failed Jobs not investigated: EspoCRM `mariadb-xbstream-backup` (two
  `Error` pods), `monitoring/ops-verify` (three `Error` pods).

## Cloudflare config copies

- `/etc/cloudflared/config.yml` on omv and OMV-HA matches (same ingress
  set, checked 2026-11-28).
- `~/.cloudflared/config.yml` on omv (mtime 2026-09-20) is stale: it
  omits Nextcloud, Talk, push, Collabora, Authentik, logs, otel, and
  ntfy-ws, and still sends `manage.cloudless.gr` to `:30300` instead of
  Headlamp `:30460`. Do not use the home-directory copy as the live
  config.
- Repo file `infrastructure/cloudflare-tunnels/ingress-rules.yaml` is
  dated 2026-07-20 and still has `manage.cloudless.gr` → `:30300`. It
  does not list the Nextcloud / Talk / Collabora / Authentik routes
  present in `/etc/cloudflared/config.yml`.

## Nextcloud naming and extra services

- Compose service names (`notify-push`, `redis`, `talk-hpb`,
  `talk-recording`) differ from container names (`nextcloud-notify-push`,
  `nextcloud-redis`, `nextcloud-talk-hpb`, `nextcloud-talk-recording`).
- Extra services not covered by the original 2026-10-31 Nextcloud
  runbook: `collabora`, `appapi-harp`, and a separate
  `talk-sip-bridge` compose project. `talk-sip-bridge` was `health:
  starting` at check time.
- omv also runs Docker `pihole`, `portainer`, `homepage`, a second
  `uptime-kuma` on `:3001` (public `kuma.cloudless.gr` is the k3s
  Uptime Kuma on `:32501`), and `matlab-python-api`. These are mostly
  undocumented in this repo.

## Access limitations (this pass)

- No sudo was used. OMV-HA Docker inventory failed (socket permissions).
- k3s kubeconfig is readable as `tbaltzakis` via `~/.kube/config`;
  `/etc/rancher/k3s/k3s.yaml` is root-only.
- office-1 Windows process list and WSL distros (`Ubuntu-24.04`,
  `docker-desktop`, both Running) were collected; container inventory
  was taken from the WSL/Tailscale address `100.100.186.88`. Nothing
  was restarted.

## Tailscale fabric follow-up (2026-12-11)

- Live tailnet has **10 `svc:*` VIPs**; docs/scripts expected 3. The
  `n8n-tailscale` Ingress was deleted (backend scaled to 0 → 502), so the
  steady state is **9 VIPs**. `EXPECTED` in
  `scripts/tailscale-approve-service-hosts.py` now matches.
- Live ACL carries a legacy `acls` section (operator `*:*` + grokbot
  CGNAT exception) that was absent from `acl-policy.example.json`. Both
  rules are now codified there and the admin-api script merges `acls`
  like `grants`.
- `tailscale-admin-api.py` no longer flags `k3s-subnet-router-*` /
  `tailscale-operator` as stale (they are the live Connector/operator),
  and SSH `users` no longer includes `root` (matches live).
- `box1` (`tag:pi`, offline since 2026-12-05, stale `192.168.1.0/24`
  route) is in `STALE_RE` — the next non-`acl_only` admin-api run deletes it.
- office-1 `tailscale serve` dropped the dead
  `office-1.tail4ecae1.ts.net:443 → 127.0.0.1:8081` endpoint. Kept:
  `:443`/`:8765 → localhost:8765` (win_agent) and `:8443 →
  localhost:12435` (Docker Model Runner — verified live).

## Addendum — office-1 second pass (~20:00 EET)

A second, local `docker ps` on office-1 (read-only) confirmed the
SocialAuto inventory and added detail the remote capture could not
collect:

- `social-media-comfyui-gpu` was running at ~19:05 but had **exited
  (143)** by ~20:00 — it flaps; treat "running" status as transient.
- Compose project `socialauto-standalone`
  (`deploy/socialauto-standalone/docker-compose.yml` in `cu130-slim`)
  verifies the wiring: `social-api` + all six `social-worker-*` +
  `celery-beat` depend on `social-postgres` + `redis`;
  `social-frontend` waits on `social-api` health. `LOKI_PUSH_URL`
  defaults to `http://192.168.1.200:30100` (omv Loki NodePort) and
  `mail.cloudless.gr` is mapped to `192.168.1.130` for STARTTLS :587.
- `social.cloudless.gr` ingress is dashboard-managed (token tunnel in
  `social-cloudflared`); the exact origin port inside the stack is not
  in this repo — drawn unverified in `docs/diagrams/02` and `06`.
- Additional live stacks not previously documented here: `mautic`
  (+cron+db, :8021), `swetrix-selfhost` (:80), `continuwuity` (:8008) +
  `mautrix-meta`, `infisical`, `ollama`, `minio`, `chroma`, several
  `*-mcp-server` containers, and host `promtail`.
- Unverified items carried into the diagrams: `otel.cloudless.gr`
  origin process on omv :4319; Alertmanager receiver config (not in
  repo values); Nextcloud named data-volume inventory; Talk recording
  ↔ NATS wiring inside `aio-talk` (inferred from the image layout);
  whether a leftover Snappymail container exists on OMV-HA.
