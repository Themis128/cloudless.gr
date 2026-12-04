# cloudless.gr architecture skill

> **Historical (pre-2026-08-08).** omv-ha was removed from the k3s cluster on 2026-08-08 and is now a dedicated mail host — it is not a cluster node. Kept for reference — do not follow as current ops.

Use this skill whenever answering architecture, deployment, failover, or infrastructure questions for cloudless.gr.

## Core architecture (updated 2026-11-28)

- **Production web app:** Cloudflare edge → Worker `cloudless2`
  (`workers/pi-origin-proxy`) → Tunnel `pi-origin.cloudless.gr` → Pi k3s
  `cloudless-app` on **omv** (NodePort 30300). k3s unit name is
  `k3s-k3s-omv.service` (not `k3s.service`).
- **App deploys:** `.github/workflows/deploy-pi.yml` (not OpenNext on
  Workers Free).
- **Workers Free:** Full OpenNext SSR cannot deploy on the Free plan
  size limit. Keep the edge Worker as the tiny proxy only.
- **Data plane:** Cloudflare D1 (`user-auth-db`) + R2 (`datalake-bucket`
  and related buckets).
- **Auth default:** D1 sessions. Cognito JWKS only when
  `NEXT_PUBLIC_AUTH_PROVIDER=cognito`.
- **Config default:** D1 `app_config` + k8s secrets (`SSM_DISABLED=1` on
  Pi). AWS SSM / Lambda / CloudFront / Athena are **legacy — do not expand**.
- **Hosts:** `omv` (LAN `192.168.1.128`, Tailscale `github-omv`) is the
  k3s node and Nextcloud Docker host. `OMV-HA` (LAN `192.168.1.130`,
  Tailscale `omv-ha`) is the mail host (Postfix, Dovecot, Roundcube) and
  second tunnel connector; k3s is disabled there. `office-1` runs
  SocialAuto (`cu130-slim`) in Docker Desktop / WSL2.
- **Nextcloud:** `cloud.cloudless.gr` in Docker on omv. Diagram and
  request flow:
  `infrastructure/omv/nextcloud/ARCHITECTURE.md`.
- **Self-hosted on omv k3s (running 2026-11-28):** AppFlowy, EspoCRM,
  Authentik, Grafana/Prometheus/Loki, Uptime Kuma, ntfy, Meilisearch,
  Headlamp, docs-server, alert-api. **n8n and Postiz Deployments were
  scaled to 0** in k3s; a live n8n was running on office-1 instead.
- **Platform map:** `docs/ARCHITECTURE.md`. Doc-vs-live gaps:
  `docs/DISCREPANCIES.md`.

## Important constraints

- Prefer Cloudflare (Workers / R2 / D1 / Access / Tunnel) over new AWS work.
- Do **not** install AWS CLI or add AWS SDK for agent/operator work.
- Do not assume Pi-hosted apps have AWS replicas.
- Hardware: omv + omv-ha only (no third Pi).
- For production changes, prefer incremental work aligned with
  `docs/ARCHITECTURE.md` and `.cursor/rules/cloudless2-pi-proxy.mdc`.
  (`docs/current-source-of-truth-checklist.md` is referenced in older
  docs but is not on `main`.)
- Keep secrets out of responses and patches.

## Recommended reasoning

When suggesting changes:

1. Identify whether the change affects edge proxy, Pi app, D1/R2, self-hosted apps, or legacy AWS.
2. Check if the change touches persistent k3s storage (prefer sda1 k3s disk).
3. Check if the change requires secret rotation or new env / D1 config keys.
4. Propose tests and rollback steps.
5. Canonical docs: `docs/ARCHITECTURE.md`,
   `infrastructure/omv/nextcloud/ARCHITECTURE.md`,
   `CLUSTER-MAP.md`, `docs/cluster/README.md`,
   `docs/DOCUMENTATION-SUMMARY.md` (historical, pre-2026-08-08),
   `.cursor/rules/cloudless2-pi-proxy.mdc`.
