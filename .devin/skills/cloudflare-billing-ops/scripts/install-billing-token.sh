#!/usr/bin/env bash
# Install a Cloudflare Billing:Read token into the cloudless-app k3s
# secret and restart the deployment so envFrom picks it up.
#
# The app reads CLOUDFLARE_BILLING_API_TOKEN first and falls back to
# CLOUDFLARE_API_TOKEN (src/lib/cloudflare-cost.ts). Patching
# cloudless-secrets is preferred over editing cloudless-app-cf so the
# broad Workers/AI token stays untouched.
#
# Usage:
#   CLOUDFLARE_BILLING_API_TOKEN=... .devin/skills/cloudflare-billing-ops/scripts/install-billing-token.sh
#   .devin/skills/cloudflare-billing-ops/scripts/install-billing-token.sh /path/to/token-file
#   add --no-restart to patch the secret only.
#
# Never echoes the token. Requires kubectl access to the omv k3s cluster.
set -euo pipefail

NS="${K8S_NAMESPACE:-cloudless}"
SECRET="${K8S_SECRET:-cloudless-secrets}"
DEPLOY="${K8S_DEPLOY:-cloudless-app}"
KEY="CLOUDFLARE_BILLING_API_TOKEN"
RESTART=1

if [ "${1:-}" = "--no-restart" ]; then RESTART=0; shift; fi

if [ -n "${CLOUDFLARE_BILLING_API_TOKEN:-}" ]; then
  TOKEN="$CLOUDFLARE_BILLING_API_TOKEN"
elif [ -n "${1:-}" ]; then
  TOKEN="$(tr -d '[:space:]' < "$1")"
else
  echo "usage: $0 [--no-restart] [token-file]   (or set CLOUDFLARE_BILLING_API_TOKEN)" >&2
  exit 2
fi
[ -n "$TOKEN" ] || { echo "empty token" >&2; exit 2; }

# Guard: token must pass ALL four billing endpoints before we store it —
# a partially scoped token would install fine but leave the cost page in
# mixed error states (validating only billable-usage/info is not enough).
HERE="$(cd "$(dirname "$0")" && pwd)"
REPORT="$(CLOUDFLARE_BILLING_API_TOKEN="$TOKEN" bash "$HERE/check-billing-token.sh")"
echo "$REPORT"
BILLING_OK=$(printf '%s\n' "$REPORT" \
  | grep -E '^(billable-usage|subscriptions|billing/history)' \
  | grep -c 'HTTP 200$' || true)
if [ "$BILLING_OK" != "4" ]; then
  echo "token passes $BILLING_OK/4 billing endpoints — not installing." >&2
  echo "mint one with Account → Billing:Read on the account (see SKILL.md)." >&2
  exit 1
fi

echo "patching secret/$SECRET ($NS) key $KEY ..."
kubectl -n "$NS" patch secret "$SECRET" --type merge \
  -p "{\"stringData\":{\"$KEY\":\"$TOKEN\"}}" >/dev/null
unset TOKEN

if [ "$RESTART" = "1" ]; then
  echo "rolling $DEPLOY to pick up the new env var ..."
  kubectl -n "$NS" rollout restart "deploy/$DEPLOY"
  kubectl -n "$NS" rollout status "deploy/$DEPLOY" --timeout=180s
else
  echo "secret patched. Run: kubectl -n $NS rollout restart deploy/$DEPLOY"
fi

echo "verify: kubectl -n $NS get secret $SECRET -o jsonpath='{.data.$KEY}' | wc -c  (expect >20)"
echo "then load /en/admin/cost — the Cloudflare section should show live numbers."
