---
name: espo-leads-pipeline
description: Operate and extend the EspoCRM leads pipeline — Lead Inbox merge, Contact/Lead pagination, test-lead filtering, Slack/ROI/digest consumers, and the espocrm-* datalake ETL into gold funnel/email metrics. Use when touching src/lib/espocrm.ts, src/lib/test-leads.ts, /api/admin/leads, /api/admin/crm/contacts, /api/admin/email/contacts, cron owner-digest, roi.ts, slack-commands-extra, or scripts/etl/*espocrm*.
---

# EspoCRM leads pipeline

EspoCRM is the CRM (replaced HubSpot). Three entities matter for "leads":

- **Lead** — top-of-funnel records (700+ rows)
- **Contact** — enriched contacts linked to Accounts
- **Opportunity** — deals with `stage`/`amount`

Admin **Lead Inbox** (`/api/admin/leads`) merges Lead + Contact + portal
pending-clients into one list. Gold `espocrm_funnel` / `espocrm_email`
insights are built from the R2 parquet exports, NOT the API.

## Hard rules

- **Never use `listContacts()`/`listLeads()` for full-set work.** They cap at
  `maxSize=100` and `listContacts` has no ordering — callers silently see an
  arbitrary subset. Use `listAllContacts()` / `listAllLeads()` (paginate via
  `espoListAll`, `createdAt desc`, D1-cached under `espocrm:listAll*`).
  `listContacts(limit)` survives only for tiny bounded reads.
- **Filtered full-set reads:** `espoListAllWhere(entity, where, select)`
  walks `collection` with a `searchParams` JSON `where` array
  (`{type, attribute, value}` objects — same id-dedupe walk). Espo
  datetimes are `"YYYY-MM-DD HH:mm:ss"` — `espoDayBound()` expands
  date-only bounds to the full day, and `createdAtRangeWhere({since,
  until})` builds the range where. `getPipelineStats()` takes
  `{since, until}` ISO dates → `Opportunity.createdAt` day-expanded range
  (unscoped call = all-time). `espoListAllPages` is the shared paged-walk
  both use.
- **Test-lead filtering is centralized** in `src/lib/test-leads.ts`
  (`isTestLead` / `isTestLeadEmail`). It hides E2E/webhook-suite records:
  `*.example.*`/reserved domains, `*.test`/`*.invalid`/`*.localhost` TLDs,
  `e2e-*`/`*.e2e.*` localparts, `@cloudless.gr`, "E2E" in the name. Every
  admin/Slack/cron surface must apply it; `?includeTest=1` is the opt-out and
  responses expose a `*Hidden` count. The ETL `.mjs` scripts cannot import
  `src/lib` — `isTestEspoContact` in `materialize-datalake-snapshots.mjs` is
  a deliberate inline mirror; keep them in sync.
- **EspoCRM returns flat records** (`emailAddress`, `firstName`, `lastName`,
  `createdAt`) — NOT the HubSpot `{properties: {...}}` bag. Reading
  `.properties`/`createdate` is always a bug.
- **EspoCRM/Apache intermittently returns empty 401s** to bursts of valid
  `X-Api-Key` requests. `espoFetch` treats 401 as retryable (a real bad key
  still fails after `MAX_RETRIES`); `scripts/etl/espocrm-to-r2.mjs`
  `shouldRetry` does the same. Don't "fix" 401 handling back to fail-fast.
- Service/interest metadata lives inside Contact `description` as
  `Service: <slug>` / `Tier:` / `Campaign:` lines — parse, don't add columns.

## Contact.leadSource (custom field, added 2026-12-04)

Contact has **no** `source`/`status`/`leadSource` in stock EspoCRM — unknown
select fields are silently ignored and unknown where-attributes return **400**.
A custom `leadSource` varchar(100) now exists (custom
`entityDefs/Contact.json` on the pod PVC + `php rebuild.php`), carrying
newsletter/source state: `Email` = subscriber, `Other` = unsubscribed.
The whole newsletter pipeline (`/api/subscribe`, `/api/unsubscribe`,
`listNewsletterSubscribers`, cron newsletter-auto recipients, Slack
subscriber counts) depends on it — if the field ever disappears (pod
rebuild without the PVC, EspoCRM upgrade wiping custom/), all of these
silently return empty again. Verify with:
`GET /api/v1/Contact?where[0][attribute]=leadSource` → expect 200.
Lead (the entity) is different: it has native `source`/`status`, and
`leadSource` in Lead API responses is an alias of `source`.

## Cache invalidation

List reads go through `readThrough` (`src/lib/espocrm-cache.ts`, D1
`espocrm_cache`). New list helpers MUST:

1. use a distinct cache key (`espocrm:<fnName>`),
2. be added to `invalidateEspoListCaches()` prefixes after writes.

## Ops tools (`scripts/`)

- **`espocrm-counts.sh [--api|--db]`** — entity counts. `--db` (default)
  pipes SQL through `ssh omv → kubectl exec -i deploy/espocrm-mariadb`
  (pod env already has `MARIADB_PASSWORD`; override host via `OMV_SSH`).
  Reports live+deleted per entity, lead status/source breakdown, and the
  `entity_email_address`+`email_address` join count (leads with email —
  Lead has NO direct email column; the API's `emailAddress` field is a
  resolved join). `--api` uses `?maxSize=1` totals (live rows only).
- **`etl-local-run.mjs [--out DIR]`** — runs the REAL
  `scripts/etl/espocrm-to-r2.mjs` against the live API with R2 writes
  stubbed to local parquet files. Needs `ESPOCRM_BASE_URL` +
  `ESPOCRM_API_KEY`. Output lands in `DIR/lake/espocrm-*/`.
- **`funnel-check.mjs [--dir DIR] [--raw]`** — feeds local parquets through
  the repo's actual `espocrmFunnel`/`espocrmEmail`/`isTestEspoContact` and
  prints the gold JSON sections. Use after `etl-local-run` or after
  downloading lake objects to verify what insights will see.

Gotchas the tools encode:

- **`__placeholder__` rows are written by the ETL itself** when an entity
  returns 0 rows (keeps parquet schema valid) — NOT API sentinels. DB may
  show 0 opportunities while the parquet has 1 placeholder row;
  `espocrmFunnel`/`espocrmEmail` filter them. Don't "clean" them upstream.
- Lead `emailAddress` via the REST API resolves the
  `entity_email_address`/`email_address` join — only ~27 of 727 leads have
  one; `email` is absent (not null) otherwise.
- EspoCRM `select` takes comma-separated field names in ONE param
  (`select=a,b,c`) — repeated params are not supported.

## Datalake path

`scripts/etl/espocrm-to-r2.mjs` exports per-entity parquets:
`lake/espocrm-contacts/contacts.parquet`,
`lake/espocrm-leads/leads.parquet` (lead_id, email, names, status, source,
account_name, created_at, modified_at),
`lake/espocrm-opportunities/opportunities.parquet`,
`lake/espocrm-campaigns/campaigns.parquet`.

- Every new parquet needs a schema-contract entry in
  `scripts/etl/_r2-config.mjs` (`"lake/<path>": [required columns]`).
- `materialize-datalake-snapshots.mjs` `espocrmFunnel(contacts,
  opportunities, leads)` emits per-source `lead_count` /
  `leads_with_email` / `contact_count` / pipeline columns;
  `espocrmEmail(contacts, campaigns, leads)` emits `total_leads`,
  `total_contacts`, campaign send/open/click totals. Both filter
  `__placeholder__` rows and test contacts.
- `materialize-datalake-insights.mjs` `SECTION_TOTAL_SPECS.espocrm_*` must
  list any new total fields or insights won't cite them.
- ETL `.mjs` files are **tab-indented** and outside `format:check`'s
  `src/**` glob — match tabs, don't run prettier on them.

## Consumers checklist (when changing lead semantics)

| Surface | File | Notes |
|---|---|---|
| Lead Inbox API | `src/app/api/admin/leads/route.ts` | merges entities, `warnings[]`, `includeTest` |
| Lead Inbox UI | `src/app/[locale]/admin/leads/page.tsx` | test-leads toggle, warnings block |
| CRM contacts | `src/app/api/admin/crm/contacts/route.ts` + `admin/crm/page.tsx` | `testContactsHidden`, show-test toggle |
| Email contacts | `src/app/api/admin/email/contacts/route.ts` | `?tab=all` uses `listAllContacts` |
| ROI | `src/lib/roi.ts` `countNewLeads` | filters test + counts `createdAt >= since` |
| Owner digest | `src/app/api/cron/owner-digest/route.ts` | 7-day new-lead count |
| Slack | `src/lib/slack-commands-extra.ts` `buildLeadsBlocks` / `buildSubscribersBlocks` | newest-first via `listAllContacts` |
| Funnel audit | `src/lib/funnel-audit.ts` via `getFunnelStageData` | already paginates |

## Tests

- Route tests mock `@/lib/espocrm` — when swapping list helpers, update the
  mock factory AND every `vi.mocked(...)` reference in the same file.
- `__tests__/lib/gemini-roi-tail.test.ts` and `__tests__/roi.test.ts` use the
  flat EspoCRM shape; keep fixtures in that shape.
- Coverage ratchet is global (lines ≥99.5%) — new lib functions need tests
  in `__tests__/espocrm-client.test.ts` style (mock fetch, `lib()` dynamic
  import, `listResp`/`jsonResponse` helpers).

## Companies / Account entities (2026-12-04 backfill)

The admin `/admin/crm/companies` page lists EspoCRM **Account** entities —
NOT lead accountNames. Accounts only materialize via `upsertCompany()`
(contact upserts) or Espo's `/Lead/action/convert` (hot-lead conversion),
so a lead-heavy CRM shows "No companies yet" even with 500+ company-named
leads. Verified 2026-12-04: 727 leads / 3 contacts / 0 accounts.

`scripts/espo_company_backfill.py` fixes this: pages all leads, dedupes +
junk-filters `accountName` (placeholder/person/freelancer patterns),
exact-name-checks `/Account`, creates only what's missing. Idempotent —
re-runs create zero. Lives on host cron daily 09:20 (after the 08:50
lifecycle sweep):

```
docker exec -i social-api python - < .devin/skills/espo-leads-pipeline/scripts/espo_company_backfill.py
```

Runs inside `social-api` (ESPOCRM_BASE_URL/API_KEY env already set);
log → `~/logs/espo-company-backfill.log`. Gotchas: Espo 403s on
`maxSize>200` (paginate at 200); transient `Server disconnected` on the
Pi — re-run converges.
