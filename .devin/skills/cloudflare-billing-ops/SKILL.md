---
name: cloudflare-billing-ops
description: Provision and verify the Cloudflare Billing:Read token that powers the live Cloudflare section on /en/admin/cost (PR #2536). Use when the cost page shows the "token needs Account → Billing:Read" hint, when rotating CLOUDFLARE_BILLING_API_TOKEN, or when billing endpoints return 403. Covers token minting, k8s secret install, and end-to-end verification.
---

# cloudflare-billing-ops

The admin cost dashboard (`/en/admin/cost`) reads live Cloudflare spend via
`src/lib/cloudflare-cost.ts` → `GET /api/admin/cost`. It needs an API token
with **Account → Billing:Read** on account
`fb7dc7b69b662480cd5961a4d1913c78` (override: `CF_ACCOUNT_ID`).

Env resolution order in code: `CLOUDFLARE_BILLING_API_TOKEN` →
`CLOUDFLARE_API_TOKEN` → `CLOUDFLARE_ACCOUNT_ID`/`CF_ACCOUNT_ID` for the
account. The shared pod `CLOUDFLARE_API_TOKEN` gets **403** on every billing
endpoint — it is scoped for Workers/AI/D1, not Billing. A dedicated token is
required.

## Symptom → meaning

| Cost page shows | Cause |
|---|---|
| "not configured" hint | neither `CLOUDFLARE_BILLING_API_TOKEN` nor `CLOUDFLARE_API_TOKEN` set on the pod |
| "token needs Account → Billing:Read" | token present but 403 on billing endpoints (the current state until this skill is run) |
| numbers | done |

## Step 1 — probe an existing token (no dashboard needed)

```bash
.devin/skills/cloudflare-billing-ops/scripts/check-billing-token.sh /path/to/token
# or: CLOUDFLARE_BILLING_API_TOKEN=... check-billing-token.sh
```

Prints HTTP status per endpoint (`billable-usage/info`, `billable-usage`,
`subscriptions`, `billing/history`, `memberships`). All four billing
endpoints must return **200** — `subscriptions` alone is not sufficient.

## Step 2 — mint the token (human/dashboard step)

The Cloudflare API cannot mint tokens without **API Tokens:Write**, which
no session credential here has (verified 2026-12-04: MCP OAuth lacks the
scope, `POST /user/tokens/permission_groups` → 403/9109).

1. dash.cloudflare.com → **My Profile → API Tokens → Create Token → Create Custom Token**
2. Permissions: **Account → Billing → Read**
3. Account Resources: **Include → Specific account → cloudless** (`fb7dc7b6…`)
4. Create → copy the token (shown once).

## Step 3 — install into k3s (automated)

```bash
CLOUDFLARE_BILLING_API_TOKEN=<token> \
  .devin/skills/cloudflare-billing-ops/scripts/install-billing-token.sh
```

The script re-probes the token first (refuses to store a bad one), patches
`secret/cloudless-secrets` key `CLOUDFLARE_BILLING_API_TOKEN` in ns
`cloudless`, then `rollout restart deploy/cloudless-app` — **required**,
because `envFrom.secretRef` only injects env vars at container start.

Manual equivalent:

```bash
kubectl -n cloudless patch secret cloudless-secrets --type merge \
  -p '{"stringData":{"CLOUDFLARE_BILLING_API_TOKEN":"<token>"}}'
kubectl -n cloudless rollout restart deploy/cloudless-app
```

## Step 4 — verify end-to-end

```bash
# secret key exists
kubectl -n cloudless get secret cloudless-secrets \
  -o jsonpath='{.data.CLOUDFLARE_BILLING_API_TOKEN}' | wc -c   # >20

# pod picked it up
kubectl -n cloudless exec deploy/cloudless-app -- \
  sh -c 'echo ${#CLOUDFLARE_BILLING_API_TOKEN}'                # >20

# app health on the deployed SHA
curl -s https://pi-origin.cloudless.gr/api/health | jq .version
```

Then load `https://cloudless.gr/en/admin/cost` — the **CLOUDFLARE · LIVE
BILLING** section should show current-period total, 30-day billable,
subscriptions, top services, and recent charges. `/api/admin/cost` is
admin-auth-gated (401 without a session) so browser verification is the
real check.

## Notes

- Never commit the token; it lives only in the k8s secret.
- `billing/history` may return an empty `result` on some plans — the code
  treats that as "no recent charges", not an error.
- If the pod runs on Workers/OpenNext instead of k3s, the equivalent is
  `wrangler secret put CLOUDFLARE_BILLING_API_TOKEN` — but the production
  path is the Pi k3s pod (`cloudless2-pi-proxy` rule).
