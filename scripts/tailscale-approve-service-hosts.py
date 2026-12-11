#!/usr/bin/env python3
"""Sync Tailscale Services console with the k3s fabric:
  1) Approve all advertised hosts for every svc:*
  2) Delete orphan VIP Services no longer backed by cluster
     Ingress/ProxyGroup

Expected (operator-managed): all svc:* VIPs backed by `tailscale` Ingresses —
currently appflowy, docs, espocrm, grafana, kube, kuma, manage, meilisearch,
ntfy (see EXPECTED). Retired: svc:n8n. Legacy orphans matching ORPHAN_RE are
deleted; unknown svc:* names are kept.

Env: TAILSCALE_TAILNET, TS_CLIENT_ID/SECRET (or TAILSCALE_OAUTH_*),
DRY_RUN=1."""

import json
import os
import re
import sys
import urllib.parse
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent / "lib"))
import ts_api  # noqa: E402

T = ts_api.TAILNET
DRY_RUN = os.environ.get("DRY_RUN", "0").lower() in ("1", "true", "yes")

# VIP Services backed by live k3s `tailscale` Ingresses / ProxyGroups
# (verified 2026-12-11). Update this set when an Ingress is added or removed —
# anything NOT listed and NOT matching ORPHAN_RE/RETIRED is KEPT, because the
# Tailscale operator owns the svc:* lifecycle.
EXPECTED = {
    "svc:appflowy",
    "svc:docs",
    "svc:espocrm",
    "svc:grafana",
    "svc:kube",
    "svc:kuma",
    "svc:manage",
    "svc:meilisearch",
    "svc:ntfy",
}

# Retired VIPs — delete if the operator has not garbage-collected them yet.
RETIRED = {"svc:n8n"}

# Legacy per-stack orphan pattern from the pre-ProxyGroup era
# (e.g. svc:monitoring-grafana-tailscale-ingress).
ORPHAN_RE = re.compile(r"^svc:(monitoring-|.*-tailscale-ingress)")

print("== List VIP Services ==")
_, svcs, _ = ts_api.call("GET", f"tailnet/{T}/services")
vip = svcs.get("vipServices") or []
for s in vip:
    print(
        "\t".join(
            [
                s.get("name", ""),
                ",".join(s.get("addrs") or []),
                ",".join(map(str, s.get("ports") or [])),
                ",".join(s.get("tags") or []),
            ]
        )
    )

print("\n== Approve hosts for every service ==")
for s in vip:
    svc = s.get("name", "")
    if not svc:
        continue
    enc = urllib.parse.quote(svc, safe="")
    code, hosts, _ = ts_api.call("GET", f"tailnet/{T}/services/{enc}/devices")
    print(f"-- {svc} devices HTTP {code}")
    if code != 200:
        continue
    for h in hosts.get("hosts") or []:
        nid = h.get("nodeId")
        print(f"   host {nid} approval={h.get('approvalLevel')} configured={h.get('configured')}")
        if DRY_RUN:
            print("   DRY_RUN skip approve")
            continue
        acode, resp, _ = ts_api.call(
            "POST", f"tailnet/{T}/services/{enc}/device/{nid}/approved", {"approved": True}
        )
        print(f"   POST approved -> {acode} {json.dumps(resp)}")

print("\n== Delete retired/orphan services ==")
for s in vip:
    svc = s.get("name", "")
    if not svc:
        continue
    if svc in EXPECTED:
        print(f"KEEP  {svc}")
        continue
    if svc not in RETIRED and not ORPHAN_RE.match(svc):
        print(f"KEEP  {svc}  (unlisted — operator-managed)")
        continue
    enc = urllib.parse.quote(svc, safe="")
    if DRY_RUN:
        print(f"ORPHAN {svc} (would DELETE)")
        continue
    dcode, resp, _ = ts_api.call("DELETE", f"tailnet/{T}/services/{enc}")
    print(f"DELETE {svc} -> {dcode} {json.dumps(resp)[:200]}")

print("\n== Final service list ==")
_, svcs, _ = ts_api.call("GET", f"tailnet/{T}/services")
for s in svcs.get("vipServices") or []:
    print(s.get("name"))
print("== Done ==")
