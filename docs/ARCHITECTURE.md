# cloudless.gr platform architecture

> **Historical (pre-2026-08-08).** the 2-node keepalived/VIP HA cluster was retired on 2026-08-08; k3s is single-node on `omv` and omv-ha is a mail host. Kept for reference — do not follow as current ops.

Overview of the hosts, public edge, and self-hosted platforms that make
up cloudless.gr. This is the canonical platform map; detailed runbooks
live in the per-platform docs linked below.

Live checks were run read-only over Tailscale on 2026-11-28, about
19:05–19:10 Europe/Athens (EET, UTC+2), against `omv`, `omv-ha`, and
`office-1` (including its WSL2 Ubuntu-24.04 Docker Desktop environment).
Items not confirmed in that pass or in the repo are marked unverified.
See [DISCREPANCIES.md](./DISCREPANCIES.md) for doc-vs-live gaps.

## System diagram

```mermaid
%% 01-platform-overview — hosts, edge, and admin fabric.
%% Verified 2026-11-28 (read-only checks on omv, OMV-HA, office-1 + repo docs).
flowchart TB
  subgraph Legend["Legend"]
    direction LR
    L1["solid = verified 2026-11-28"]:::verified
    L2["dashed / orange = unverified"]:::unverified
    L3["physical host"]:::hostbox
    L4["Cloudflare"]:::cf
  end

  users["Users / clients"]
  ts["Tailscale admin fabric<br/>tail4ecae1.ts.net"]

  subgraph CF["Cloudflare edge"]
    cfDns["DNS + TLS termination :443"]
    cfWk["Workers — cloudless2 (pi-origin proxy),<br/>mail-ingest, mail-outbound, edge-forms,<br/>fleet-watch, funnel-events, others"]
    cfD1[("D1 user-auth-db")]
    cfR2[("R2 buckets: datalake-bucket,<br/>cloudless-assets, cloudless-analytics,<br/>app-media-bucket")]
    cfAcc["Cloudflare Access<br/>(gates social.cloudless.gr)"]
    tun["Tunnel e977a490…636a — same ingress<br/>connector on omv + connector on OMV-HA"]
  end

  subgraph omvHost["omv — LAN 192.168.1.128 — Tailscale github-omv 100.74.191.58"]
    k3s["k3s v1.36.2+k3s1 — unit k3s-k3s-omv.service<br/>cloudless-app :30300 · AppFlowy :30810 · EspoCRM :30700<br/>Authentik :30910 · ntfy :30080 · Kuma :32501<br/>docs :30901 · meili :30902 · Headlamp :30460 · alert-api :30820"]
    ncd["Docker workspace — Nextcloud :11000 · Talk HPB :8090+:3478<br/>notify-push :7867 · Collabora :9980"]
    other["Docker — Pi-hole · Portainer :9000/:9443 · Homepage :3000<br/>Uptime Kuma :3001 · matlab-python-api :8010 · cloudflared-omv"]
    vip["keepalived VIP 192.168.1.200 — Talk TURN :3478 udp/tcp"]
  end

  subgraph haHost["OMV-HA — LAN 192.168.1.130 — Tailscale omv-ha 100.95.117.84"]
    mail["Postfix SMTPS :465 · submission :587<br/>SMTP :25 localhost-only · Dovecot IMAP :143 · IMAPS :993"]
    rc["nginx :80 → Roundcube 1.6.22<br/>(webmail.cloudless.gr)"]
  end

  subgraph officeHost["office-1 — Windows 11 + WSL2 Ubuntu-24.04<br/>Tailscale OFFICE 100.83.120.93 / wsl-ubuntu2404 100.100.186.88"]
    sa["Docker Desktop — SocialAuto cu130-slim:<br/>social-api :8083 · frontend :8082 · workers ×6 ·<br/>celery-beat · flower · postgres :5433 · redis :6379"]
    n8n["n8n 2.47.0 :5678 + n8n-task-runner"]
    othW["Also: mautic :8021 · swetrix :80 · infisical<br/>ollama · promtail → Loki · continuwuity"]
  end

  users -->|"HTTPS:443"| cfDns
  cfDns --> cfWk
  cfDns --> cfAcc
  cfWk --> cfD1
  cfWk --> cfR2
  cfDns --> tun
  tun -->|"HTTP :30300 etc"| k3s
  tun -->|"HTTP :11000/:8090/:7867/:9980"| ncd
  tun -->|"HTTP:80 (webmail)"| rc
  cfAcc -.->|"Access-protected tunnel<br/>social.cloudless.gr"| officeHost

  ts --- omvHost
  ts --- haHost
  ts --- officeHost

  classDef verified fill:#e7f5e9,stroke:#2f9e44,color:#1a1a1a
  classDef unverified fill:#fff4e6,stroke:#d9480f,stroke-dasharray:5 4,color:#d9480f
  classDef hostbox fill:#fff8e1,stroke:#b7791f,color:#1a1a1a
  classDef cf fill:#fde8d8,stroke:#dd6b20,color:#1a1a1a
  classDef k3sns fill:#e8f4ff,stroke:#2b6cb0,color:#1a1a1a

  class k3s,ncd,other,vip,mail,rc,sa,n8n,othW verified
  class cfDns,cfWk,cfD1,cfR2,cfAcc,tun cf
  class omvHost,haHost,officeHost hostbox
```

_Source: [diagrams/01-platform-overview.mmd](diagrams/01-platform-overview.mmd) · Render: [diagrams/01-platform-overview.png](diagrams/01-platform-overview.png)_

## Hosts

| Host | LAN | Tailscale | Role (verified 2026-11-28) |
|------|-----|-----------|----------------------------|
| `omv` | `192.168.1.128`; keepalived VIP `192.168.1.200` | `github-omv` `100.74.191.58` | Pi 5 running single-node k3s (`k3s-k3s-omv.service`, v1.36.2+k3s1, Ready control-plane) plus Docker platforms (Nextcloud, Collabora, Pi-hole, Portainer, Homepage, a second Uptime Kuma, cloudflared) |
| `OMV-HA` | `192.168.1.130` | `omv-ha` `100.95.117.84` | Mail host (Postfix, Dovecot, nginx, Roundcube). Second Cloudflare Tunnel connector. `k3s` is disabled; not a cluster node. keepalived is active (standby/peer for the VIP). Docker was installed but the inventory user could not talk to the daemon socket, so HA containers were not listed |
| `office-1` | not collected | `office-1-win-exitnode` (`OFFICE`, `100.83.120.93`); WSL2 `wsl-ubuntu2404` `100.100.186.88` | Windows 11 host with Docker Desktop + Ubuntu-24.04 WSL2. Runs the SocialAuto (`cu130-slim`) stack and a live n8n 2.47.0. Do not restart Docker or this host without an explicit request |

The box used for this inventory was `grokbot-box` on the same tailnet
(`tail4ecae1.ts.net`). k3s also publishes Tailscale Operator devices
(`kube-0`, `ingress-0`, `k3s-subnet-router-0`, `tailscale-operator`).

Admin access to omv is over Tailscale (`github-omv`) or by jumping
through OMV-HA to `192.168.1.128`.

## Public edge (Cloudflare)

**Website (`cloudless.gr` / `www.cloudless.gr`):** Cloudflare → Worker
`cloudless2` (`workers/pi-origin-proxy`) → Tunnel hostname
`pi-origin.cloudless.gr` → k3s Service `cloudless-app` NodePort `30300`
on omv. The Worker is a reverse proxy only; it does not run Next.js and
holds no app secrets. App deploys go through `.github/workflows/deploy-pi.yml`.
See `.cursor/rules/cloudless2-pi-proxy.mdc`.

Root `wrangler.jsonc` still defines a `cloudless-web` Worker with custom
domains `cloudless.gr` and `www.cloudless.gr` (OpenNext-style bindings to
D1/R2). That path is **not** the documented production edge; treat it as
config that needs a human check before changing routes. See
[DISCREPANCIES.md](./DISCREPANCIES.md).

**Data plane (Cloudflare):** D1 database `user-auth-db` (auth sessions;
`NEXT_PUBLIC_AUTH_PROVIDER=d1`) and R2 buckets including
`datalake-bucket`, `cloudless-assets`, `cloudless-analytics`, and
`app-media-bucket`.

**Other Workers in `workers/` (from wrangler `name` fields, not all
have public routes):** `edge-forms`, `cloudless-esp32-proxy`,
`espocrm-fanout`, `fleet-watch` (cron every 5 minutes), `funnel-events`,
`lead-scheduler`, `mail-ingest`, `mail-outbound`,
`pi-deploy-orchestrator`, `postiz-ai-proxy`, `tools-pdf`,
`agent-sandbox`, `cloudless-analytics`.

**Tunnel:** both omv and OMV-HA run a `cloudflared` connector with the
same ingress. Public HTTP(S) hostnames and origins, from `/etc/cloudflared/config.yml`
on both hosts (2026-11-28):

| Hostname | Origin |
|----------|--------|
| `cloudless.gr`, `pi-origin.cloudless.gr` | `omv:30300` (`cloudless-app`) |
| `manage.cloudless.gr` | `omv:30460` (Headlamp) |
| `grafana.cloudless.gr` | `omv:30850` |
| `postiz.cloudless.gr` | `omv:30500` (k3s Service exists; Deployment is scaled to 0) |
| `espocrm.cloudless.gr` | `omv:30700` |
| `appflowy.cloudless.gr` | `omv:30810` |
| `n8n.cloudless.gr` | `omv:30900` (k3s Deployment is scaled to 0; a live n8n runs on office-1 instead) |
| `kuma.cloudless.gr` | `omv:32501` (k3s Uptime Kuma) |
| `ntfy.cloudless.gr`, `ntfy-ws.cloudless.gr` | `omv:30080` |
| `docs.cloudless.gr` | `omv:30901` |
| `meili.cloudless.gr` | `omv:30902` |
| `webmail.cloudless.gr` | OMV-HA nginx `:80` (Roundcube). omv's connector points at `192.168.1.130:80`; HA's connector points at `localhost:80` |
| `logs.cloudless.gr` | `omv:30820` (k3s `alert-manager/alert-api`, not Loki; Loki's NodePort is `30100`) |
| `otel.cloudless.gr` | `omv:4319` (host port; no matching k3s NodePort was found) |
| `cloud.cloudless.gr` | `omv:11000` (Nextcloud) |
| `signal.cloudless.gr` | `omv:8090` (Talk HPB) |
| `push.cloudless.gr` | `omv:7867` (notify-push) |
| `office.cloudless.gr` | `omv:9980` (Collabora) |
| `auth.cloudless.gr`, `omv.cloudless.gr`, `files.cloudless.gr` | `omv:30910` (Authentik) |

`~/.cloudflared/config.yml` on omv is older (dated 2026-09-20) and does
not list the Nextcloud / Talk / Authentik routes. The live systemd
config is `/etc/cloudflared/config.yml`.

### Hostname → origin map

```mermaid
%% 02-public-hostnames — every verified public hostname → edge → origin:port.
%% Sources: /etc/cloudflared/config.yml on omv AND OMV-HA (identical, 2026-11-28),
%% workers/pi-origin-proxy/wrangler.jsonc routes, SocialAuto compose (social-cloudflared),
%% docs/SAFEDEPLOY-WATCHDOG.md probe table.
flowchart LR
  subgraph Legend["Legend"]
    direction LR
    L1["solid = verified"]:::verified
    L2["dashed / orange = unverified"]:::unverified
    L3["scaled-to-0 target"]:::dead
  end

  subgraph PUB["Public hostnames (HTTPS:443)"]
    hSite["cloudless.gr<br/>www.cloudless.gr"]
    hPi["pi-origin.cloudless.gr"]
    hSocial["social.cloudless.gr"]
    hEv["evidence.cloudless.gr"]
    hManage["manage.cloudless.gr"]
    hGraf["grafana.cloudless.gr"]
    hEspo["espocrm.cloudless.gr"]
    hAf["appflowy.cloudless.gr"]
    hKuma["kuma.cloudless.gr"]
    hNtfy["ntfy.cloudless.gr<br/>ntfy-ws.cloudless.gr"]
    hDocs["docs.cloudless.gr"]
    hMeili["meili.cloudless.gr"]
    hAuth["auth/omv/files.cloudless.gr"]
    hLogs["logs.cloudless.gr"]
    hOtel["otel.cloudless.gr"]
    hCloud["cloud.cloudless.gr"]
    hSig["signal.cloudless.gr"]
    hPush["push.cloudless.gr"]
    hOffice["office.cloudless.gr"]
    hPostiz["postiz.cloudless.gr"]
    hN8n["n8n.cloudless.gr"]
    hMail["webmail.cloudless.gr"]
    hMailIn["mail-ingest.cloudless.gr"]
  end

  subgraph EDGE["Edge"]
    wProxy["Worker cloudless2<br/>pi-origin-proxy"]
    wEv["Worker evidence-r2<br/>(.devin skill docs)"]
    tun["Cloudflare Tunnel — connectors<br/>on omv + OMV-HA (same ingress)"]
    tunSoc["cloudflared social-cloudflared<br/>container on office-1 (token tunnel)"]
    cfAccess["Cloudflare Access"]
  end

  subgraph ORG["Origins"]
    oApp["omv :30300<br/>k3s cloudless-app"]
    oHead["omv :30460<br/>Headlamp"]
    oGraf["omv :30850<br/>Grafana"]
    oEspo["omv :30700<br/>EspoCRM"]
    oAf["omv :30810<br/>AppFlowy nginx"]
    oKuma["omv :32501<br/>Uptime Kuma (k3s)"]
    oNtfy["omv :30080<br/>ntfy"]
    oDocs["omv :30901<br/>docs-server"]
    oMeili["omv :30902<br/>Meilisearch"]
    oAuth["omv :30910<br/>Authentik :9000"]
    oLogs["omv :30820<br/>alert-api (not Loki)"]
    oOtel["omv :4319<br/>host port, owner unknown"]:::unverified
    oNc["omv :11000<br/>Nextcloud Apache"]
    oSig["omv :8090→8081<br/>Talk HPB signaling"]
    oPush["omv :7867<br/>notify-push"]
    oCollab["omv :9980<br/>Collabora"]
    oPostiz["omv :30500<br/>postiz — Deployment 0/0"]:::dead
    oN8n["omv :30900<br/>n8n — Deployment 0/0"]:::dead
    oMail["OMV-HA nginx :80<br/>Roundcube"]
    oMailIn["OMV-HA nginx :80<br/>mail-ingest site"]
    oSoc["office-1 social stack<br/>social-api :8083 / gateway :80"]:::unverified
    oR2[("R2 bucket evidence-mpaltzakis")]
  end

  hSite -->|"Worker route (custom domain)"| wProxy
  wProxy -->|"fetch https://pi-origin…"| hPi
  hPi --> tun
  hManage --> tun
  hGraf --> tun
  hEspo --> tun
  hAf --> tun
  hKuma --> tun
  hNtfy --> tun
  hDocs --> tun
  hMeili --> tun
  hAuth --> tun
  hLogs --> tun
  hOtel --> tun
  hCloud --> tun
  hSig --> tun
  hPush --> tun
  hOffice --> tun
  hPostiz --> tun
  hN8n --> tun
  hMail --> tun
  hMailIn --> tun

  tun -->|"HTTP:30300"| oApp
  tun -->|"HTTP:30460"| oHead
  tun -->|"HTTP:30850"| oGraf
  tun -->|"HTTP:30700"| oEspo
  tun -->|"HTTP:30810"| oAf
  tun -->|"HTTP:32501"| oKuma
  tun -->|"HTTP:30080"| oNtfy
  tun -->|"HTTP:30901"| oDocs
  tun -->|"HTTP:30902"| oMeili
  tun -->|"HTTP:30910"| oAuth
  tun -->|"HTTP:30820"| oLogs
  tun -.->|"HTTP:4319"| oOtel
  tun -->|"HTTP:11000"| oNc
  tun -->|"HTTP:8090"| oSig
  tun -->|"HTTP:7867"| oPush
  tun -->|"HTTP:9980"| oCollab
  tun -->|"HTTP:30500"| oPostiz
  tun -->|"HTTP:30900"| oN8n
  tun -->|"HTTP:80"| oMail
  tun -->|"HTTP:80"| oMailIn

  hSocial --> cfAccess --> tunSoc
  tunSoc -.->|"dashboard-managed ingress"| oSoc
  hEv --> wEv --> oR2

  classDef verified fill:#e7f5e9,stroke:#2f9e44,color:#1a1a1a
  classDef unverified fill:#fff4e6,stroke:#d9480f,stroke-dasharray:5 4,color:#d9480f
  classDef dead fill:#f1f3f5,stroke:#868e96,stroke-dasharray:2 3,color:#868e96
  classDef cf fill:#fde8d8,stroke:#dd6b20,color:#1a1a1a

  class wProxy,wEv,tun,tunSoc,cfAccess cf
  class oApp,oHead,oGraf,oEspo,oAf,oKuma,oNtfy,oDocs,oMeili,oAuth,oLogs,oNc,oSig,oPush,oCollab,oMail,oMailIn,oR2 verified
```

_Source: [diagrams/02-public-hostnames.mmd](diagrams/02-public-hostnames.mmd) · Render: [diagrams/02-public-hostnames.png](diagrams/02-public-hostnames.png)_

## k3s on omv

Single-node cluster, unit name **`k3s-k3s-omv.service`** (not
`k3s.service`). Node `omv` is Ready, control-plane, v1.36.2+k3s1,
internal IP `192.168.1.128`, age 129 days at the check.

Namespaces with running workloads: `cloudless`, `appflowy`, `espocrm`,
`authentik`, `monitoring`, `ntfy`, `uptime-kuma`, `meilisearch`,
`alert-manager`, `headlamp`, `default` (docs-server), `tailscale`,
`kube-system`, `kube-cleanup-operator`.

Namespaces that exist but had **no running pods**: `n8n` (Deployment
`0/0`), `postiz` (Deployments `0/0`, backup CronJob suspended),
`database` (empty), `omv-ops` (CronJob only).

Failed Jobs at check time (not investigated): `espocrm` mariadb
xbstream backup (two `Error` pods), `monitoring` `ops-verify` (three
`Error` pods).

### Workload map

```mermaid
%% 03-omv-k3s-workloads — single-node k3s on omv, grouped by namespace.
%% Sources: kubectl get pods -A / get svc -A / get deploy,cronjob -A (read-only, 2026-11-28)
%% + tunnel ingress for the public NodePorts.
flowchart TB
  subgraph Legend["Legend"]
    direction LR
    L1["running workload"]:::verified
    L2["scaled to 0 / no pods"]:::dead
    L3["failing Job pods"]:::warn
    L4["ClusterIP / internal"]:::internal
  end

  node["Node omv — Ready, control-plane<br/>v1.36.2+k3s1 · containerd 2.3.2-k3s2<br/>192.168.1.128 · age 129d"]

  subgraph nsCloud["ns cloudless"]
    cApp["cloudless-app ×1<br/>NodePort :30300"]
    cTunH["cloudflare-tunnel-health ClusterIP"]:::internal
  end

  subgraph nsApps["app namespaces"]
    subgraph nsAf["ns appflowy"]
      afNginx["nginx → nginx-nodeport :30810"]
      afOther["appflowy-cloud · appflowy-web ·<br/>admin-frontend · appflowy-worker · gotrue<br/>minio · postgres 2/2 · redis"]
    end
    subgraph nsEspo["ns espocrm"]
      espo["espocrm 2/2 → NodePort :30700"]
      espoDb["espocrm-mariadb · espocrm-exporter"]
      espoBak["mariadb-xbstream-backup<br/>2× Error pods"]:::warn
    end
    subgraph nsAuth["ns authentik"]
      auth["authentik-server ×1<br/>NodePort :30910 (:9000), :32717 (:9300)"]
      authOther["authentik-worker · postgres-0 · redis"]
    end
  end

  subgraph nsMon["ns monitoring"]
    prom["prometheus-0 2/2 · operator<br/>kube-state-metrics · node-exporter"]
    graf["kube-prom-grafana 3/3 → NodePort :30850"]
    loki["loki-0 2/2 → NodePort :30100<br/>loki-canary · promtail"]
    probe["blackbox-exporter · cloudflare-exporter"]
    mqtt["mosquitto → NodePort :31883"]
    am["alertmanager-0 2/2"]
    opsV["ops-verify 3× Error pods"]:::warn
    extraSVC["ClusterIP scrapers: socialauto-metrics,<br/>n8n-metrics, tailscale-metrics, cloudflared-metrics"]:::internal
  end

  subgraph nsPub["public utility namespaces"]
    ntfy["ns ntfy — ntfy ×1 → NodePort :30080"]
    kuma["ns uptime-kuma — uptime-kuma ×1 → NodePort :32501<br/>kuma-slack-bridge Deployment replicas=0"] 
    meili["ns meilisearch — meilisearch ×1 → NodePort :30902"]
    headlamp["ns headlamp — headlamp ×1 → NodePort :30460"]
    docs["ns default — docs-server ×1 → NodePort :30901"]
    alert["ns alert-manager — alert-api ×1 → NodePort :30820"]
  end

  subgraph nsScaled["scaled to 0 (Services + tunnel routes still exist)"]
    sN8n["ns n8n — Deployment 0/0<br/>NodePort :30900 · pvc-backup-n8n CronJob 04:15"]:::dead
    sPostiz["ns postiz — postiz/postgres/redis 0/0<br/>NodePort :30500 · pvc-backup-postiz suspended"]:::dead
  end

  subgraph nsSys["system + fabric namespaces"]
    ksys["kube-system: traefik LB 192.168.1.128 · svclb-traefik<br/>coredns · local-path-provisioner · metrics-server"]
    tsns["tailscale: operator · kube-0 · ingress-0 · ts-k3s-cidrs-0"]
    gc["kube-cleanup-operator ×1"]
    empty["ns database: EMPTY · ns omv-ops: CronJob only<br/>ns tailscale-operator: empty"]:::dead
  end

  node --- nsCloud
  node --- nsApps
  node --- nsMon
  node --- nsPub
  node --- nsScaled
  node --- nsSys

  classDef verified fill:#e7f5e9,stroke:#2f9e44,color:#1a1a1a
  classDef unverified fill:#fff4e6,stroke:#d9480f,stroke-dasharray:5 4,color:#d9480f
  classDef dead fill:#f1f3f5,stroke:#868e96,stroke-dasharray:2 3,color:#868e96
  classDef warn fill:#ffe3e3,stroke:#c92a2a,color:#c92a2a
  classDef internal fill:#e7f0ff,stroke:#4c6ef5,color:#1a1a1a

  class node,cApp,afNginx,afOther,espo,espoDb,auth,authOther,prom,graf,loki,probe,mqtt,am,ntfy,meili,headlamp,docs,alert,ksys,tsns,gc verified
  class kuma verified
```

_Source: [diagrams/03-omv-k3s-workloads.mmd](diagrams/03-omv-k3s-workloads.mmd) · Render: [diagrams/03-omv-k3s-workloads.png](diagrams/03-omv-k3s-workloads.png)_

Pod atlas: [pods/](./pods/). Cluster notes: [cluster/README.md](./cluster/README.md),
[../CLUSTER-MAP.md](../CLUSTER-MAP.md).

## Per-platform docs

### Website (cloudless-app)

Production Next.js app on k3s, fronted by Worker `cloudless2`. Auth is
D1 sessions. [pods/cloudless-app/README.md](./pods/cloudless-app/README.md),
`.cursor/rules/cloudless2-pi-proxy.mdc`.

### Nextcloud

Docker on omv, `cloud.cloudless.gr`. Talk signaling `signal.cloudless.gr`,
notify-push `push.cloudless.gr`, Collabora `office.cloudless.gr`, TURN on
VIP `192.168.1.200:3478`.

- [../infrastructure/omv/nextcloud/ARCHITECTURE.md](../infrastructure/omv/nextcloud/ARCHITECTURE.md)
- [../infrastructure/omv/nextcloud/README.md](../infrastructure/omv/nextcloud/README.md)
- [../infrastructure/omv/nextcloud/README-notify-push.md](../infrastructure/omv/nextcloud/README-notify-push.md)
- [../infrastructure/omv/README.md](../infrastructure/omv/README.md) (Talk TURN section)

### Mail (OMV-HA)

Postfix (submission `587`, SMTPS `465`; port 25 listening on localhost
only), Dovecot IMAP/`143` and IMAPS/`993`, nginx `:80`, Roundcube
`1.6.22` at `webmail.cloudless.gr`. Enabled nginx sites:
`webmail.cloudless.gr`, `mail-ingest.cloudless.gr`. `rspamd` is
installed but disabled; `opendkim` was not found as a unit. The
[../infrastructure/snappymail/README.md](../infrastructure/snappymail/README.md)
write-up is historical; live webmail is Roundcube, not Snappymail.

```mermaid
%% 05-mail-omv-ha — mail stack on OMV-HA (192.168.1.130).
%% Sources: ss -tlnp ports, dpkg -l packages, nginx sites-enabled, systemctl
%% states on OMV-HA (read-only, 2026-11-28) + docs/EMAIL-INFRASTRUCTURE.md,
%% .devin/skills/cloudless-mail-ops.
flowchart TB
  subgraph Legend["Legend"]
    direction LR
    L1["verified"]:::verified
    L2["unverified"]:::unverified
    L3["disabled / absent"]:::dead
  end

  senders["External senders → *@cloudless.gr"]
  cfEmail["Cloudflare Email Routing"]
  wIngest["mail-ingest Worker<br/>(header scorer, fail-open)"]
  users["Webmail users"]
  cfDns["Cloudflare DNS + TLS :443"]
  tunHa["cloudflared on OMV-HA<br/>(tunnel e977a490…)"]
  tunOmv["cloudflared on omv<br/>(same ingress, →192.168.1.130:80)"]

  subgraph HA["OMV-HA — LAN 192.168.1.130 — Tailscale omv-ha 100.95.117.84"]
    ngx["nginx :80<br/>sites-enabled: webmail.cloudless.gr,<br/>mail-ingest.cloudless.gr"]
    rc["Roundcube 1.6.22<br/>(roundcube-core, sqlite3)"]
    dove["Dovecot 2.4.1<br/>imapd + lmtpd + sieve<br/>IMAP :143 · IMAPS :993"]
    pfx["Postfix 3.10.13<br/>SMTPS :465 · submission :587<br/>SMTP :25 localhost-only"]
    mdir[("Maildir store")]:::ds
    off["rspamd installed, DISABLED<br/>opendkim: no unit found"]:::dead
    kal["keepalived active<br/>(standby peer for VIP 192.168.1.200)"]
    snap["Snappymail? — docker socket not<br/>readable this pass; no dpkg pkg"]:::unverified
  end

  resend["Resend relay<br/>(outbound, per CLAUDE.md)"]
  social["SocialAuto on office-1<br/>social-api + workers"]

  senders -->|"SMTP (MX)"| cfEmail
  cfEmail -->|"mail event"| wIngest
  wIngest -->|"HTTP ingest POST"| ngx
  users -->|"HTTPS:443"| cfDns
  cfDns --> tunHa
  cfDns --> tunOmv
  tunHa -->|"HTTP localhost:80"| ngx
  tunOmv -->|"HTTP 192.168.1.130:80"| ngx
  ngx -->|"webmail.cloudless.gr"| rc
  ngx -.->|"mail-ingest.cloudless.gr<br/>(ingest endpoint)"| mdir
  rc -.->|"IMAP :143 (config not read)"| dove
  dove --> mdir
  wIngest -.->|"delivery path per docs:<br/>ingest → Maildir"| mdir

  pfx -->|"relay via Resend"| resend
  social -->|"SMTP STARTTLS :587<br/>mail.cloudless.gr→192.168.1.130"| pfx
  dove <-.->|"IMAP :143 (EspoCRM polling per docs)"| pfx

  classDef verified fill:#e7f5e9,stroke:#2f9e44,color:#1a1a1a
  classDef unverified fill:#fff4e6,stroke:#d9480f,stroke-dasharray:5 4,color:#d9480f
  classDef dead fill:#f1f3f5,stroke:#868e96,stroke-dasharray:2 3,color:#868e96
  classDef ds fill:#f3e8ff,stroke:#7048e8,color:#1a1a1a
  classDef cf fill:#fde8d8,stroke:#dd6b20,color:#1a1a1a

  class senders,users,cfEmail,wIngest,cfDns,tunHa,tunOmv,ngx,rc,dove,pfx,kal,resend,social verified
  class cfEmail,wIngest,cfDns,tunHa,tunOmv,resend cf
```

_Source: [diagrams/05-mail-omv-ha.mmd](diagrams/05-mail-omv-ha.mmd) · Render: [diagrams/05-mail-omv-ha.png](diagrams/05-mail-omv-ha.png)_

[../infrastructure/omv-ha/README.md](../infrastructure/omv-ha/README.md),
[MAIL-SERVER-SETUP.md](./MAIL-SERVER-SETUP.md),
[EMAIL-INFRASTRUCTURE.md](./EMAIL-INFRASTRUCTURE.md).

### AppFlowy, EspoCRM, Authentik, ntfy, Meilisearch, docs, Headlamp

Running in k3s on omv (see the hostname table). Self-hosted notes:
[self-hosted/README.md](./self-hosted/README.md),
[../infrastructure/espocrm/README.md](../infrastructure/espocrm/README.md),
[../infrastructure/authentik/README.md](../infrastructure/authentik/README.md).

### Postiz and n8n (k3s scaled to 0)

k3s Services and NodePorts still exist, and the tunnel still routes
`postiz.cloudless.gr` and `n8n.cloudless.gr` to omv. Deployments were
`0/0` on 2026-11-28, so those public hostnames should not be assumed
to work. A live n8n `2.47.0` (plus task runner) was running on
office-1 Docker instead. [POSTIZ.md](./POSTIZ.md),
[../infrastructure/postiz/helm/postiz/README.md](../infrastructure/postiz/helm/postiz/README.md),
[../infrastructure/n8n/workflows/README.md](../infrastructure/n8n/workflows/README.md).

### SocialAuto

Runs on office-1 (WSL2 / Docker Desktop), images from
`ghcr.io/themis128/cu130-slim`. Observed running: `social-api` (healthy),
`social-frontend`, `social-api-gateway`, workers (`social-worker-*`),
`celery-beat`, `social-media-comfyui-gpu`, messenger / LinkedIn /
Facebook sidecars, plus supporting containers (`postgres`, Metabase,
Infisical, Portainer, Flower, `social-metrics`, and others). Detailed
product docs live in the `Themis128/cu130-slim` repo, not in this one.
k3s `monitoring` has a `socialauto-metrics` ClusterIP Service; the scrape
path was not verified in this pass.

```mermaid
%% 06-socialauto-office1 — SocialAuto cu130-slim on office-1 (WSL2/Docker Desktop).
%% Sources: docker ps -a on office-1 (read-only, 2026-11-28 ~20:0x EET) and
%% deploy/socialauto-standalone/docker-compose.yml (project socialauto-standalone).
flowchart TB
  subgraph Legend["Legend"]
    direction LR
    L1["verified running"]:::verified
    L2["exited at check / unverified"]:::unverified
    L3["datastore"]:::ds
  end

  pub["social.cloudless.gr (Cloudflare Access)"]
  scf["social-cloudflared container<br/>token tunnel (dashboard ingress)"]

  subgraph OFF["office-1 — Docker Desktop / WSL2 — project socialauto-standalone"]
    subgraph EDGE["edge"]
      gw["social-api-gateway<br/>nginx :80"]
      fe["social-frontend :8082→8083"]
      api["social-api :8083→8000 (healthy)<br/>→ postgres, redis, minio"]
      met["social-metrics nginx :9390"]
    end

    subgraph WORK["celery workers (image cu130-slim backend)"]
      wd["worker-default Q:default"]
      wm["worker-media Q:media"]
      wme["worker-meta Q:meta"]
      wmsg["worker-messenger Q:messenger"]
      wp["worker-publishing Q:publishing"]
      wr["worker-reports Q:reports"]
      beat["celery-beat"]
      flower["flower :5555 (healthy)"]
    end

    subgraph SIDE["browser sidecars"]
      sLi["linkedin-browser-sidecar :9225"]
      sFb["facebook-browser-sidecar :9226"]
      sTt["tiktok-browser-sidecar :9224"]
      sMsgr["messenger-sidecar :9230"]
      sEng["engagement-browser :6080/:9223"]
      sNoV["browser-novnc"]
    end

    subgraph DATA["data"]
      pg[("social-postgres :5433→5432 (pg17)")]:::ds
      rds[("redis :6379")]:::ds
      minio[("minio :9101/:9102")]:::ds
      chroma[("chroma :8001→8000")]:::ds
      pg2[("postgres :5432 (pg16 — infisical db)")]:::ds
    end

    subgraph AUTO["automation + ai"]
      n8n["n8n 2.47.0 :5678<br/>+ n8n-task-runner :5680"]
      comfy["social-media-comfyui-gpu :8000<br/>EXITED (143) ~20:0x"]:::unverified
      oll["ollama :11434"]
      jup["social-jupyter :8888"]
    end

    subgraph OPS["ops/support"]
      inf["infisical :8090→8080"]
      port["portainer :9000/:9443"]
      stx["stack-ops · stack-watchers :9099<br/>compose-healer · dmr-watchdog · autoheal"]
      dsb["dockersock-bridge :2375 · docker-socket-proxy :2375"]
      prm["promtail"]
      mcp["MCPs: linkedin-mcp · airbyte-mcp :9329<br/>nextcloud-mcp :9231 · pg-mcp"]
    end
  end

  subgraph OTHER["other compose projects also running"]
    mau["mautic + mautic-cron + mautic-db :8021"]
    swe["swetrix-selfhost: nginx :80 · api · clickhouse · redis"]
    mtx["continuwuity :8008 + mautrix-meta"]
    misc["languagetool · warp-proxy · adb-shim<br/>env-manager · dmr-lan-proxy :12436"]
  end

  omv["omv Loki :30100 (VIP 192.168.1.200)"]
  omvMail["OMV-HA Postfix :587<br/>(mail.cloudless.gr→192.168.1.130)"]

  pub --> scf
  scf -.->|"dashboard-managed ingress<br/>exact origin port not in repo"| gw
  fe -->|"depends_on healthy"| api
  gw -.-> api
  wd --> pg
  wd --> rds
  wm --> pg
  wm --> rds
  wme --> pg
  wme --> rds
  wmsg --> pg
  wmsg --> rds
  wp --> pg
  wp --> rds
  wr --> pg
  wr --> rds
  beat --> rds
  api --> pg
  api --> rds
  api --> minio
  n8n -.-> api
  sLi -.-> api
  sFb -.-> api
  sTt -.-> api
  sMsgr -.-> api
  prm -->|"push logs"| omv
  api -->|"LOKI_PUSH_URL :30100"| omv
  api -->|"SMTP STARTTLS :587"| omvMail

  classDef verified fill:#e7f5e9,stroke:#2f9e44,color:#1a1a1a
  classDef unverified fill:#fff4e6,stroke:#d9480f,stroke-dasharray:5 4,color:#d9480f
  classDef ds fill:#f3e8ff,stroke:#7048e8,color:#1a1a1a
  classDef cf fill:#fde8d8,stroke:#dd6b20,color:#1a1a1a

  class pub,scf,gw,fe,api,met,wd,wm,wme,wmsg,wp,wr,beat,flower,sLi,sFb,sTt,sMsgr,sEng,sNoV,n8n,oll,jup,inf,port,stx,dsb,prm,mcp,mau,swe,mtx,misc,omv,omvMail verified
  class scf,pub cf
```

_Source: [diagrams/06-socialauto-office1.mmd](diagrams/06-socialauto-office1.mmd) · Render: [diagrams/06-socialauto-office1.png](diagrams/06-socialauto-office1.png)_

### Monitoring

k3s `monitoring`: kube-prometheus-stack (Grafana at
`grafana.cloudless.gr:30850`), Prometheus, Alertmanager, Loki, Promtail,
blackbox-exporter, cloudflare-exporter, node-exporter, Loki canary,
Mosquitto. A **second** Uptime Kuma also runs as a Docker container on
omv (`:3001`); the public `kuma.cloudless.gr` hostname points at the
k3s NodePort `32501`. ```mermaid
%% 07-observability — monitoring/logging/alerting topology.
%% Sources: kubectl get pods/svc -A (2026-11-28), infrastructure/monitoring/*.yaml,
%% docs/cluster/in-cluster-monitoring.md, docker ps on omv + office-1.
flowchart TB
  subgraph Legend["Legend"]
    direction LR
    L1["verified"]:::verified
    L2["unverified path"]:::unverified
    L3["scaled-to-0 / disabled"]:::dead
  end

  subgraph MON["omv k3s — ns monitoring"]
    prom["prometheus-0 2/2<br/>kube-prometheus-stack"]
    am["alertmanager-0 2/2"]
    graf["kube-prom-grafana 3/3<br/>NodePort :30850 → grafana.cloudless.gr"]
    loki["loki-0 2/2<br/>NodePort :30100"]
    canary["loki-canary"]
    prt["promtail DaemonSet"]
    bb["blackbox-exporter<br/>probes public hostnames"]
    cfx["cloudflare-exporter"]
    nex["kube-prom-prometheus-node-exporter"]
    ksm["kube-state-metrics"]
    mqx["mosquitto MQTT<br/>NodePort :31883"]
    svcM["scraper ServiceMonitors:<br/>cloudflared-metrics · tailscale-metrics<br/>socialauto-metrics · n8n-metrics"]
    opsV["ops-verify CronJob — 3× Error pods"]:::dead
  end

  subgraph AL["ns alert-manager"]
    aapi["alert-api ×1<br/>NodePort :30820 → logs.cloudless.gr<br/>(ESP32/fleet alert API, MQTT publisher)"]
  end

  subgraph PUSH["push / uptime"]
    ntfyN["ns ntfy — ntfy ×1<br/>NodePort :30080 → ntfy*.cloudless.gr"]
    kuma["ns uptime-kuma — ×1<br/>NodePort :32501 → kuma.cloudless.gr"]
    ksb["kuma-slack-bridge — replicas=0"]:::dead
    kumaD["Docker uptime-kuma on omv :3001<br/>(second instance, not the public one)"]
  end

  subgraph SRC["scrape / log sources"]
    cluster["k3s pods + node omv"]
    off1["office-1 containers<br/>promtail + social-api LOKI_PUSH"]
    espo["ns espocrm — espocrm-exporter"]
    cfEdge["Cloudflare API<br/>(zone metrics)"]
    ext["public HTTPS targets<br/>*.cloudless.gr"]
  end

  slack["Slack C09AF5W3X16<br/>(in-cluster CronJob alerts)"]
  cronj["21 in-cluster CronJobs<br/>(cluster-alerts 5m, omv-disk-watchdog 15m,<br/>omv-backup-verify 6h, auto-healer 3m, …)"]

  prom -->|"scrape"| nex
  prom -->|"scrape"| ksm
  prom -->|"scrape"| bb
  prom -->|"scrape"| cfx
  prom -->|"scrape"| svcM
  prom -->|"scrape"| espo
  bb -->|"probe HTTPS:443"| ext
  cfx -->|"query API"| cfEdge
  prom --> am
  am -.->|"receivers not in repo<br/>Slack/ntfy wiring unverified"| ntfyN
  graf -->|"datasource"| prom
  graf -->|"datasource"| loki
  prt -->|"push logs"| loki
  off1 -->|"HTTP:30100 (VIP 192.168.1.200)"| loki
  canary -->|"probe"| loki
  aapi -->|"publish MQTT"| mqx
  aapi -.->|"alerts"| ntfyN
  kuma -->|"monitor HTTPS"| ext
  kuma -.-> ksb
  cronj -->|"alert webhooks"| slack
  cronj -.-> ntfyN
  cluster --- prom

  classDef verified fill:#e7f5e9,stroke:#2f9e44,color:#1a1a1a
  classDef unverified fill:#fff4e6,stroke:#d9480f,stroke-dasharray:5 4,color:#d9480f
  classDef dead fill:#f1f3f5,stroke:#868e96,stroke-dasharray:2 3,color:#868e96

  class prom,am,graf,loki,canary,prt,bb,cfx,nex,ksm,mqx,svcM,aapi,ntfyN,kuma,kumaD,cluster,off1,espo,cfEdge,ext,slack,cronj verified

```

_Source: [diagrams/07-observability.mmd](diagrams/07-observability.mmd) · Render: [diagrams/07-observability.png](diagrams/07-observability.png)_

[cluster/in-cluster-monitoring.md](./cluster/in-cluster-monitoring.md),
[in-cluster-monitoring.md](./in-cluster-monitoring.md).

### Backups

```mermaid
%% 08-backups-dr — backup jobs and restore paths.
%% Sources: infrastructure/backup/, infrastructure/k3s-backup/, infrastructure/etcd-backup/,
%% infrastructure/omv/nextcloud/ README + timer states on omv (2026-11-28),
%% live CronJob list (postiz suspended, espocrm xbstream Error pods).
flowchart TB
  subgraph Legend["Legend"]
    direction LR
    L1["verified job"]:::verified
    L2["suspended / failing"]:::dead
    L3["target / storage"]:::ds
  end

  subgraph K3S["omv k3s — stateful apps"]
    afPvc["appflowy/postgres<br/>pg_dump — CronJob 03:30 UTC"]
    espoPvc["espocrm/mariadb<br/>mariadb-dump+gzip — 03:45 UTC<br/>xbstream Job pods ERROR live"]:::dead
    postizPvc["postiz/postgres<br/>pg_dump — 04:00 UTC — SUSPENDED"]:::dead
    n8nPvc["n8n SQLite<br/>sqlite3 .backup+gzip — 04:15 UTC"]
    afMinio["appflowy/minio<br/>rclone sync — 04:30 UTC"]
    kumaPvc["uptime-kuma SQLite<br/>sqlite3 .backup — 04:45 UTC"]
    stateDb["k3s datastore state.db (kine/SQLite)<br/>+ server/{cred,tls,manifests,…}"]
  end

  subgraph OMV["omv host (systemd)"]
    k3sTimer["k3s-state-backup.timer — hourly<br/>sqlite .backup + AES-256-CBC tar<br/>48-file retention"]
    ncTimer["nextcloud-backup.timer — 03:15 EET +≤10m<br/>pg_dump nextcloud-db + config/"]
    defrag["k3s-etcd-defrag.timer — Sun 04:30<br/>(maintenance, not a backup)"]:::dead
    etcdOld["infrastructure/etcd-backup — DEAD config<br/>since SQLite switch 2026-07-22"]:::dead
    verify["CronJob omv-backup-verify<br/>freshness <2h SLO → Slack"]
  end

  subgraph NC["Nextcloud data on omv"]
    ncDb[("nextcloud-db pg :5432")]
    ncConf[("config/ dir")]
  end

  subgraph TGT["targets"]
    nas[("NAS mount on omv<br/>/srv/dev-disk-…-400f767a89d7<br/>Backups/k3s-db · NAS-Backup/nextcloud/nightly<br/>14-day rotation")]:::ds
    r2[("Cloudflare R2 datalake-bucket<br/>pvc-backups/<app>/daily/<br/>k3s-state/ (rclone S3 API)")]:::ds
    slack["Slack C09AF5W3X16"]
  end

  subgraph GAPS["not verified this pass"]
    haBak["OMV-HA mail backup — none found"]:::unverified
    offBak["office-1 SocialAuto/wsl backup — none found"]:::unverified
  end

  afPvc --> r2
  espoPvc --> r2
  postizPvc --> r2
  n8nPvc --> r2
  afMinio --> r2
  kumaPvc --> r2
  stateDb --> k3sTimer
  k3sTimer -->|"local copy"| nas
  k3sTimer -->|"rclone copy --max-age 2h"| r2
  ncTimer --> ncDb
  ncTimer --> ncConf
  ncTimer --> nas
  verify -->|"watch Backups/k3s-db"| nas
  verify --> slack

  subgraph DR["restore paths"]
    r1["k3s: stop k3s-k3s-omv.service →<br/>swap state.db (+ server config tar) → start"]
    r2r["PVC apps: rclone copy R2 →<br/>restore dump into app pod"]
    r3["nextcloud: restore pg_dump + config/<br/>from nightly/<ts>"]
  end
  r2 -.-> r2r
  nas -.-> r3
  nas -.-> r1

  classDef verified fill:#e7f5e9,stroke:#2f9e44,color:#1a1a1a
  classDef unverified fill:#fff4e6,stroke:#d9480f,stroke-dasharray:5 4,color:#d9480f
  classDef dead fill:#f1f3f5,stroke:#868e96,stroke-dasharray:2 3,color:#868e96
  classDef ds fill:#f3e8ff,stroke:#7048e8,color:#1a1a1a

  class afPvc,n8nPvc,afMinio,kumaPvc,stateDb,k3sTimer,ncTimer,ncDb,ncConf,verify,slack,r1,r2r,r3 verified
```

_Source: [diagrams/08-backups-dr.mmd](diagrams/08-backups-dr.mmd) · Render: [diagrams/08-backups-dr.png](diagrams/08-backups-dr.png)_

- **k3s PVC apps → R2** (AppFlowy, EspoCRM, Postiz, n8n, AppFlowy MinIO,
  Uptime Kuma): [../infrastructure/backup/README.md](../infrastructure/backup/README.md).
  Postiz's CronJob was suspended; n8n's was still scheduled. Whether
  those jobs succeed while the Deployments are scaled to 0 was not
  verified.
- **Nextcloud nightly** (omv systemd, local NAS, 14-day rotation):
  [../infrastructure/backup/README.md](../infrastructure/backup/README.md#nextcloud-nightly-backup-omv-local-nas).
  The timer last ran at 2026-11-28 03:19:08 EET and is next due
  2026-11-29 03:17:48 EET, consistent with 03:15 + `RandomizedDelaySec=10m`.
- **k3s datastore:** `k3s-state-backup.timer` (hourly) and
  `k3s-etcd-defrag.timer` (Sunday 04:30) on omv.
  [../infrastructure/k3s-backup/README.md](../infrastructure/k3s-backup/README.md),
  [../infrastructure/etcd-backup/README.md](../infrastructure/etcd-backup/README.md).

### Tailscale

Private admin fabric. Public `*.cloudless.gr` stays on Cloudflare
(Worker + Tunnel). [cluster/TAILSCALE-FABRIC.md](./cluster/TAILSCALE-FABRIC.md),
[../infrastructure/tailscale/README.md](../infrastructure/tailscale/README.md).

## Other Docker services on omv

Not k3s, observed running: `pihole`, `portainer` (`:9000`, `:9443`),
`homepage` (`:3000`), Docker `uptime-kuma` (`:3001`),
`matlab-python-api` (`:8010`), `cloudflared-omv`, `talk-sip-bridge`.
These have no dedicated docs in this repo (unverified product role
beyond the container names and ports).
