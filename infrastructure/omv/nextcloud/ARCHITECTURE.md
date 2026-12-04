# Nextcloud architecture (omv)

> **Historical (pre-2026-08-08).** the 2-node keepalived/VIP HA cluster was retired on 2026-08-08; k3s is single-node on `omv` and omv-ha is a mail host. Kept for reference — do not follow as current ops.

Live layout for Nextcloud on host `omv` (LAN `192.168.1.128`). Verified
2026-11-28 from the running Docker compose project `workspace`, the
Cloudflare Tunnel ingress on omv and OMV-HA, and
[README.md](./README.md).

## Diagram

```mermaid
%% 04-nextcloud-containers — Docker compose project "workspace" on omv.
%% Sources: docker ps + docker compose ls on omv (read-only, 2026-11-28),
%% infrastructure/omv/nextcloud/README.md, tunnel ingress on omv + OMV-HA.
flowchart TB
  subgraph Legend["Legend"]
    direction LR
    L1["verified"]:::verified
    L2["unverified"]:::unverified
    L3["datastore"]:::ds
  end

  users["Users / clients"]
  users -->|"HTTPS:443"| cf["Cloudflare DNS + TLS"]

  subgraph TUN["Cloudflare Tunnel e977a490… (connectors: omv + OMV-HA)"]
    tunO["cloudflared (systemd, omv)"]
    tunH["cloudflared (systemd, OMV-HA 192.168.1.130)"]
  end
  cf --> tunO
  cf --> tunH

  subgraph OMV["omv 192.168.1.128 — compose project workspace / net workspace_default"]
    subgraph NCPods["Nextcloud app containers"]
      nc["nextcloud — nextcloud:35.0.2-apache<br/>Apache :80 published :11000 (healthy)<br/>vols: zz-jit-off.ini · zz-proxy.conf · substitute.load"]
      cron["nextcloud-cron<br/>(same image, cron)"]
      wk["nextcloud-worker<br/>(same image, bg jobs)"]
      npush["notify-push :7867→7867"]
    end
    db[("nextcloud-db — postgres:16-alpine :5432")]:::ds
    rds[("nextcloud-redis — redis:7-alpine :6379")]:::ds

    subgraph HPB["talk-hpb — nextcloud/aio-talk (dinit)"]
      sig["signaling :8081<br/>published :8090"]
      janus["Janus WebRTC gw"]
      nats[("NATS bus")]:::ds
      turn["coturn TURN/STUN<br/>:3478 tcp+udp (published)"]
    end
    rec["talk-recording — aio-talk-recording<br/>(healthy)"]
    harp["appapi-harp — nextcloud-appapi-harp<br/>(healthy)"]
    collab["collabora — collabora/code 26.04<br/>:9980→9980 (healthy)"]

    subgraph OTHER["other host containers"]
      sip["talk-sip-bridge<br/>separate compose project<br/>health: starting at capture"]:::unverified
    end

    vip["keepalived VIP 192.168.1.200"]
    nas[("NAS-Backup/nextcloud/nightly/<br/>on /srv/dev-disk-…-400f767a89d7<br/>14-day rotation")]:::ds
    bkTimer["systemd nextcloud-backup.timer<br/>daily 03:15 EET +≤10m rand"]
  end

  tunO -->|"HTTP:11000"| nc
  tunH -->|"HTTP:11000"| nc
  tunO -->|"HTTP:8090"| sig
  tunH -->|"HTTP:8090"| sig
  tunO -->|"HTTP:7867"| npush
  tunH -->|"HTTP:7867"| npush
  tunO -->|"HTTP:9980"| collab
  tunH -->|"HTTP:9980"| collab

  nc -->|"TCP:5432"| db
  nc -->|"TCP:6379"| rds
  cron --> db
  wk --> db
  npush --> db
  npush --> rds
  sig -->|"HTTP:80"| nc
  janus --> nats
  sig --> nats
  rec -.->|"NATS (aio wiring)"| nats
  harp -.->|"Docker socket proxy (AppAPI)"| nc
  collab -->|"WOPI HTTP:80"| nc
  turn --- vip
  vip -.->|"TURN advertised as TALK_HOST<br/>LAN-only :3478 udp/tcp"| users

  bkTimer -->|"pg_dump gz + config/ copy"| nas
  bkTimer -.-> db
  sip -.->|"SIP bridge into Talk"| sig

  classDef verified fill:#e7f5e9,stroke:#2f9e44,color:#1a1a1a
  classDef unverified fill:#fff4e6,stroke:#d9480f,stroke-dasharray:5 4,color:#d9480f
  classDef ds fill:#f3e8ff,stroke:#7048e8,color:#1a1a1a
  classDef cf fill:#fde8d8,stroke:#dd6b20,color:#1a1a1a

  class users,cf,tunO,tunH,nc,cron,wk,npush,sig,janus,turn,rec,collab,vip,bkTimer verified
```

_Source: [../../../docs/diagrams/04-nextcloud-containers.mmd](../../../docs/diagrams/04-nextcloud-containers.mmd) · Render: [../../../docs/diagrams/04-nextcloud-containers.png](../../../docs/diagrams/04-nextcloud-containers.png)_

## Components

| Component | Where | Role |
|-----------|--------|------|
| `nextcloud` (`nextcloud:35.0.2-apache`) | Docker, project `workspace` | Apache + PHP app; published `11000→80` |
| `nextcloud-cron` | same | Background cron |
| `nextcloud-worker` | same | Background worker |
| `nextcloud-notify-push` (compose service `notify-push`) | same, `:7867` | File-change push; public `push.cloudless.gr` |
| `nextcloud-talk-hpb` (compose service `talk-hpb`, image `nextcloud/aio-talk`) | same; `8090→8081`, `3478/tcp+udp` | Talk signaling at `signal.cloudless.gr` |
| `nextcloud-talk-recording` (compose service `talk-recording`) | same | Talk recording |
| `nextcloud-db` (`postgres:16-alpine`) | same | App database |
| `nextcloud-redis` (compose service `redis`, `redis:7-alpine`) | same | Cache / queue |
| `collabora` | same; `:9980` | Collabora Online; public `office.cloudless.gr` |
| `nextcloud-appapi-harp` (compose service `appapi-harp`) | same | Nextcloud AppAPI HARP; present and healthy on 2026-11-28 |
| `talk-sip-bridge` | separate compose project `talk-sip-bridge` | SIP bridge; was `health: starting` at check time |
| Cloudflare Tunnel | connectors on omv and OMV-HA (`192.168.1.130`) | Public HTTPS ingress (no origin TLS on these ports) |
| keepalived VIP `192.168.1.200` | omv (VIP is hosted here when keepalived is master) | Talk TURN/STUN `3478/udp+tcp` advertised as `TALK_HOST` |
| `nextcloud-backup.timer` | systemd on omv | Nightly `pg_dump` + `config/` copy to NAS, 14-day rotation, 03:15 + up to 10m delay |

Proxy / PHP hardening (see [README.md](./README.md) and the files in
this folder): `zz-proxy.conf` sets `HTTPS=on` from `X-Forwarded-Proto`,
`ServerTokens Prod`, and CalDAV/CardDAV 301 redirects to
`https://cloud.cloudless.gr/remote.php/dav/`. PHP has `opcache.jit`
disabled and `expose_php Off`. Nextcloud `forwarded_for_headers` are
`CF-Connecting-IP` and `X-Forwarded-For`. `trusted_proxies` must stay
narrow (OMV-HA `192.168.1.130` and the `workspace_default` bridge
subnet) so LAN clients cannot spoof those headers.

## Request flow

1. **Public app traffic** — browser or client → Cloudflare (HTTPS) →
   Cloudflare Tunnel (either connector) → origin on omv:
   - `cloud.cloudless.gr` → `http://192.168.1.128:11000` (`nextcloud`)
   - `signal.cloudless.gr` → `http://192.168.1.128:8090` (`talk-hpb`)
   - `push.cloudless.gr` → `http://192.168.1.128:7867` (`notify-push`)
   - `office.cloudless.gr` → `http://192.168.1.128:9980` (`collabora`)
2. **Talk media** — the HPB advertises TURN/STUN at the keepalived VIP
   `192.168.1.200:3478` (UDP and TCP), not at `signal.cloudless.gr`.
   The tunnel carries HTTP(S)/WebSocket only. `192.168.1.200` is
   LAN-only; guests outside the LAN need a router port-forward or a
   public TURN hostname. See [../README.md](../README.md#nextcloud-talk-turn-host-no-relay-candidates).
3. **Admin / host access** — over Tailscale. `omv` is on the tailnet as
   `github-omv` (`100.74.191.58`) and is also reachable by jumping
   through OMV-HA (`100.95.117.84` / LAN `192.168.1.130`) to
   `192.168.1.128`.

## Known issue (fixed, still documented)

Missing Docker `DOCKER`-chain `ACCEPT` rules for published ports (they
can go stale after firewall reloads) caused ~30% of `cloud.cloudless.gr`
requests to hang and Talk to return `502`. Recreating the affected
containers (`docker compose up -d --no-deps --force-recreate <svc>`)
regenerates the rules. Details: [README.md](./README.md).

## Backup

See [README.md](./README.md#backup) and
[../../backup/README.md](../../backup/README.md#nextcloud-nightly-backup-omv-local-nas).
