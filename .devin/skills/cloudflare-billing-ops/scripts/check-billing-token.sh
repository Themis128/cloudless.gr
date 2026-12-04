#!/usr/bin/env bash
# Probe a Cloudflare API token against the Billing endpoints used by
# src/lib/cloudflare-cost.ts. Prints only endpoint + HTTP status — never
# the token.
#
# Usage:
#   CLOUDFLARE_BILLING_API_TOKEN=... .devin/skills/cloudflare-billing-ops/scripts/check-billing-token.sh
#   .devin/skills/cloudflare-billing-ops/scripts/check-billing-token.sh /path/to/token-file
#
# Account defaults to the cloudless.gr account; override with CF_ACCOUNT_ID.
set -euo pipefail

ACCOUNT="${CF_ACCOUNT_ID:-fb7dc7b69b662480cd5961a4d1913c78}"

if [ -n "${CLOUDFLARE_BILLING_API_TOKEN:-}" ]; then
  TOKEN="$CLOUDFLARE_BILLING_API_TOKEN"
elif [ -n "${1:-}" ]; then
  TOKEN="$(tr -d '[:space:]' < "$1")"
else
  echo "usage: $0 [token-file]   (or set CLOUDFLARE_BILLING_API_TOKEN)" >&2
  exit 2
fi
[ -n "$TOKEN" ] || { echo "empty token" >&2; exit 2; }

probe() {
  local name="$1" path="$2"
  local code
  code=$(curl -s -o /dev/null -w "%{http_code}" \
    -H "Authorization: Bearer $TOKEN" \
    "https://api.cloudflare.com/client/v4$path") || code=000
  printf '%-28s HTTP %s\n' "$name" "$code"
}

probe "billable-usage/info" "/accounts/$ACCOUNT/billable-usage/info"
probe "billable-usage"      "/accounts/$ACCOUNT/billable-usage?per_page=1"
probe "subscriptions"      "/accounts/$ACCOUNT/subscriptions"
probe "billing/history"    "/accounts/$ACCOUNT/billing/history"
probe "memberships(read)"  "/memberships"
