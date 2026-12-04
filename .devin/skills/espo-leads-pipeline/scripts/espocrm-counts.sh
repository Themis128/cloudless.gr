#!/usr/bin/env bash
# espocrm-counts.sh — entity counts straight from EspoCRM MariaDB on omv k3s.
#
# Two lanes:
#   --api   REST counts via /api/v1/<Entity>?maxSize=1 (needs ESPOCRM_BASE_URL
#           + ESPOCRM_API_KEY; live/non-deleted rows only, fast)
#   --db    SQL counts incl. deleted rows + lead-email join stats (default;
#           needs ssh access to omv — OMV_SSH env or default tailnet addr)
#
# Examples:
#   ESPOCRM_BASE_URL=http://100.74.191.58:30700 ESPOCRM_API_KEY=… ./espocrm-counts.sh --api
#   OMV_SSH="ssh -i ~/.ssh/omv_id_rsa tbaltzakis@100.74.191.58" ./espocrm-counts.sh
set -euo pipefail

OMV_SSH="${OMV_SSH:-ssh -i $HOME/.ssh/omv_id_rsa -o ConnectTimeout=10 tbaltzakis@100.74.191.58}"
MODE="${1:---db}"

api_count() {
	local entity="$1"
	curl -sS -m 15 -H "X-Api-Key: ${ESPOCRM_API_KEY:?set ESPOCRM_API_KEY}" \
		"${ESPOCRM_BASE_URL:?set ESPOCRM_BASE_URL}/api/v1/${entity}?maxSize=1" \
		| node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{console.log(JSON.parse(s).total)}catch{console.log("ERR")}})'
}

if [ "$MODE" = "--api" ]; then
	: "${ESPOCRM_BASE_URL:?set ESPOCRM_BASE_URL}"
	: "${ESPOCRM_API_KEY:?set ESPOCRM_API_KEY}"
	printf "%-14s %s\n" "entity" "total"
	for e in Contact Lead Account Opportunity Case Campaign; do
		printf "%-14s %s\n" "$e" "$(api_count "$e")"
	done
	exit 0
fi

# --- DB lane ---------------------------------------------------------------
# SQL is piped through ssh → kubectl exec -i → mariadb stdin. The pod already
# carries MARIADB_PASSWORD from espocrm-secrets, so no secret handling here.
SQL=$(cat <<'EOSQL'
SELECT 'contact' AS entity, COUNT(*) AS live, COALESCE(SUM(deleted),0) AS deleted FROM contact
UNION ALL SELECT 'lead', COUNT(*), COALESCE(SUM(deleted),0) FROM lead
UNION ALL SELECT 'account', COUNT(*), COALESCE(SUM(deleted),0) FROM account
UNION ALL SELECT 'opportunity', COUNT(*), COALESCE(SUM(deleted),0) FROM opportunity
UNION ALL SELECT 'case', COUNT(*), COALESCE(SUM(deleted),0) FROM `case`
UNION ALL SELECT 'campaign', COUNT(*), COALESCE(SUM(deleted),0) FROM campaign;
SELECT 'lead_status' AS section, status AS v, COUNT(*) AS n FROM lead WHERE deleted=0 GROUP BY status;
SELECT 'lead_source' AS section, COALESCE(source,'(null)') AS v, COUNT(*) AS n FROM lead WHERE deleted=0 GROUP BY source ORDER BY n DESC;
SELECT 'lead_with_email' AS section, COUNT(DISTINCT l.id) AS n
FROM lead l
JOIN entity_email_address eea ON eea.entity_id=l.id AND eea.entity_type='Lead' AND eea.deleted=0
JOIN email_address ea ON ea.id=eea.email_address_id AND ea.deleted=0 AND ea.invalid=0
WHERE l.deleted=0;
EOSQL
)

# shellcheck disable=SC2086
printf '%s\n' "$SQL" | $OMV_SSH \
	'sudo -n kubectl -n espocrm exec -i deploy/espocrm-mariadb -- \
	 sh -c '"'"'mariadb -uespocrm -p"$MARIADB_PASSWORD" espocrm'"'"''
