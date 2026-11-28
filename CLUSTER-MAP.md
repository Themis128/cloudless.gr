# Cluster map

Live topology notes for the omv k3s cluster.

## Current topology (2026-11-28)

- **Single-node k3s:** `omv` (Pi 5) only — control-plane + workloads. Unit name is `k3s-k3s-omv.service`. Tailscale name: `github-omv` (`100.74.191.58`), LAN `192.168.1.128`.
- **Edge path:** `cloudless.gr` → Worker `cloudless2` (`workers/pi-origin-proxy`) → Tunnel `pi-origin.cloudless.gr` → `cloudless-app` NodePort `30300`
- **Mail host:** `omv-ha` (not in k3s) — Postfix + Dovecot + Roundcube at `webmail.cloudless.gr`
- **Nextcloud:** Docker on `omv` — `cloud.cloudless.gr` (Talk `signal.cloudless.gr`, Collabora `office.cloudless.gr`)
- **office-1:** SocialAuto (`cu130-slim`) and a live n8n in Docker Desktop / WSL2. k3s `n8n` and `postiz` Deployments were scaled to 0.

## Canonical docs

| Topic | Doc |
|-------|-----|
| Platform overview | [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) |
| Nextcloud | [`infrastructure/omv/nextcloud/ARCHITECTURE.md`](infrastructure/omv/nextcloud/ARCHITECTURE.md) |
| Pod atlas | [`docs/pods/`](docs/pods/) |
| Tailscale fabric | [`docs/cluster/TAILSCALE-FABRIC.md`](docs/cluster/TAILSCALE-FABRIC.md) |
| App pod | [`docs/pods/cloudless-app/README.md`](docs/pods/cloudless-app/README.md) |
| Doc vs live | [`docs/DISCREPANCIES.md`](docs/DISCREPANCIES.md) |
| Project memory | [`CLAUDE.md`](CLAUDE.md) |

Refresh this map when topology changes; prefer linking pod READMEs over duplicating manifests here.
