#!/usr/bin/env python3
"""espo_company_backfill.py — materialize EspoCRM Accounts from Lead.accountName.

The CRM has 700+ leads carrying free-text ``accountName`` but zero real
Account entities — nothing creates them until a hot lead converts, which
basically never happens for cold harvested leads. The admin
/api/admin/crm/companies page therefore shows "No companies yet".

This script is the one-shot fix AND the periodic repair:

  1. Pull every Lead (any status) with select accountName.
  2. Normalize + dedupe company names (trim, collapse whitespace,
     case-insensitive dedupe keeping first-seen casing).
  3. Skip junk values (empty, pure punctuation/digits, <2 chars,
     obvious placeholders, the lead owner's own name).
  4. For each distinct name: exact-name lookup -> create only if
     missing. Existing Accounts are never touched; leads are never
     mutated (Espo's convert merges by name later).

Idempotent — a second run creates nothing. Safe to schedule.

Usage:
    espo_company_backfill.py [--dry-run] [--limit N]

Config: ESPOCRM_BASE_URL + ESPOCRM_API_KEY from env (run inside
social-api: ``docker exec -i social-api python - < script``) or from
the cu130-slim .env fallback.

Exit: 0 ok / 1 partial errors / 2 infra.
"""

from __future__ import annotations

import argparse
import asyncio
import os
import re
import sys
from pathlib import Path

# env fallback: cu130-slim .env (canonical platform env on this host)
_env = Path.home() / "cu130-slim" / ".env"
if _env.exists() and not os.environ.get("ESPOCRM_BASE_URL"):
    for line in _env.read_text().splitlines():
        line = line.strip()
        if line and not line.startswith("#") and "=" in line:
            k, _, v = line.partition("=")
            os.environ.setdefault(k.strip(), v.strip().strip('"').strip("'"))

import httpx  # noqa: E402

BASE = (os.environ.get("ESPOCRM_BASE_URL") or "").rstrip("/")
KEY = os.environ.get("ESPOCRM_API_KEY") or ""

JUNK_RE = re.compile(r"^[\W_0-9]+$")

# hoisted literals used in several request-param dicts
P_MAXSIZE = "maxSize"
P_SELECT = "select"
PLACEHOLDERS = {
    "n/a",
    "na",
    "none",
    "unknown",
    "-",
    "--",
    "test",
    "nn",
    "freelancer",
    "self employed",
    "self-employed",
    "private",
    "private company",
    "personal",
    "individual",
    "independent",
    "stealth startup",
    "nomad career",
    "education management",
    "auxiliar administrativo",
    "liber-profesionist",
    "disabled survivor of cptsd",
    "μεμονωμένη επιχείρηση",
}
# Free-text accountName values that are people, not companies
_PERSON_NAMES = {
    "farida gupta",
    "dr. robert holloway, ph.d.",
    "sarantis karydas",
    "mihal grameno",
    "rachel darden - lifestyle & health coach",
    "perfectaki able",
    "krish & partners - digital transformation & " "productivity specialists uk-sl",
}
# names that are people, not companies — skip by heuristic below
_OWNER_NAMES = {"themis baltzakis", "themistoklis baltzakis", "cloudless", "cloudless.gr"}


def normalize(name: str) -> str:
    return re.sub(r"\s+", " ", (name or "").strip())


# Junk only when the value consists ENTIRELY of freelancer-type stems —
# fullmatch (not search) so real companies that merely contain one stem
# ("Freelance Hub", "Ανεξάρτητη Αρχή") are not thrown away.
_STEM = r"freelanc\w*|self[ -]?employ\w*|ανεξάρτητ\w*|ιδιώτης\w*"
_NONCOMPANY_RE = re.compile(rf"(?:{_STEM})(?:\s+(?:{_STEM}))*\s*$")


def is_junk(name: str) -> bool:
    low = name.lower()
    return (
        len(name) < 2
        or JUNK_RE.match(name) is not None
        or low in PLACEHOLDERS
        or low in _OWNER_NAMES
        or low in _PERSON_NAMES
        or _NONCOMPANY_RE.fullmatch(low) is not None
    )


async def espo_get(client: httpx.AsyncClient, path: str, params: dict | None = None) -> dict:
    r = await client.get(f"{BASE}/api/v1{path}", headers={"X-Api-Key": KEY}, params=params or {})
    r.raise_for_status()
    return r.json()


async def espo_post(client: httpx.AsyncClient, path: str, payload: dict) -> dict:
    r = await client.post(
        f"{BASE}/api/v1{path}",
        headers={"X-Api-Key": KEY, "Content-Type": "application/json"},
        json=payload,
    )
    r.raise_for_status()
    return r.json()


async def paged_leads(client: httpx.AsyncClient) -> list[dict]:
    out, off = [], 0
    while True:
        d = await espo_get(
            client, "/Lead", {P_MAXSIZE: 200, "offset": off, P_SELECT: "id,accountName,status"}
        )
        out.extend(d.get("list", []))
        if len(out) >= (d.get("total") or 0) or not d.get("list"):
            return out
        off += 200


async def account_exists(client: httpx.AsyncClient, name: str) -> bool:
    d = await espo_get(
        client,
        "/Account",
        {
            "where[0][type]": "equals",
            "where[0][attribute]": "name",
            "where[0][value]": name,
            P_MAXSIZE: 1,
            P_SELECT: "id",
        },
    )
    return bool(d.get("list"))


async def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--limit", type=int, default=0)
    a = ap.parse_args()

    if not BASE or not KEY:
        print("ESPOCRM_BASE_URL/ESPOCRM_API_KEY not set", file=sys.stderr)
        return 2

    async with httpx.AsyncClient(timeout=30) as client:
        leads = await paged_leads(client)
        names: dict[str, str] = {}
        for lead in leads:
            raw = normalize(lead.get("accountName") or "")
            if not raw or is_junk(raw):
                continue
            names.setdefault(raw.lower(), raw)
        todo = list(names.values())
        if a.limit:
            todo = todo[: a.limit]
        print(
            f"{len(leads)} leads -> {len(names)} distinct company names"
            f" ({len(todo)} to process)"
        )

        created = skipped = errors = 0
        for name in todo:
            try:
                if await account_exists(client, name):
                    skipped += 1
                    continue
                if a.dry_run:
                    created += 1
                    print("  would create:", name)
                    continue
                await espo_post(client, "/Account", {"name": name})
                created += 1
                print("  created:", name)
                await asyncio.sleep(0.15)  # gentle on the Pi
            except Exception as e:  # noqa: BLE001
                errors += 1
                print(f"  ERR {name!r}: {str(e)[:120]}", file=sys.stderr)

        d = await espo_get(client, "/Account", {P_MAXSIZE: 1, P_SELECT: "id"})
        print(
            f"\ndone: created={created} existing={skipped} "
            f"errors={errors} | Account total now: {d.get('total')}"
        )
        return 1 if errors else 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
