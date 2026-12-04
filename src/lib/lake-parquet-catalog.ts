/** Shared bronze parquet catalog for lake explore (server + client safe). */

export const LAKE_PARQUET_CATALOG = [
  { id: "gsc", label: "GSC keywords", path: "lake/gsc-keywords/keywords.parquet" },
  { id: "gsc-countries", label: "GSC countries", path: "lake/gsc-countries/countries.parquet" },
  { id: "gsc-devices", label: "GSC devices", path: "lake/gsc-devices/devices.parquet" },
  { id: "gsc-totals", label: "GSC totals", path: "lake/gsc-totals/totals.parquet" },
  { id: "gsc-daily", label: "GSC daily", path: "lake/gsc-daily/daily.parquet" },
  {
    id: "gsc-query-daily",
    label: "GSC query daily",
    path: "lake/gsc-query-daily/query-daily.parquet",
  },
  {
    id: "gsc-country-daily",
    label: "GSC country daily",
    path: "lake/gsc-country-daily/country-daily.parquet",
  },
  {
    id: "gsc-device-daily",
    label: "GSC device daily",
    path: "lake/gsc-device-daily/device-daily.parquet",
  },
  { id: "ga4-daily", label: "GA4 daily", path: "lake/ga4-daily/daily.parquet" },
  {
    id: "ga4-channels",
    label: "GA4 channels",
    path: "lake/ga4-channels/channels.parquet",
  },
  {
    id: "clarity-insights",
    label: "Clarity UX insights",
    path: "lake/clarity-insights/insights.parquet",
  },
  { id: "stripe", label: "Stripe transactions", path: "lake/transactions/transactions.parquet" },
  {
    id: "espocrm-contacts",
    label: "EspoCRM contacts",
    path: "lake/espocrm-contacts/contacts.parquet",
  },
  {
    id: "espocrm-leads",
    label: "EspoCRM leads",
    path: "lake/espocrm-leads/leads.parquet",
  },
  {
    id: "espocrm-opps",
    label: "EspoCRM opportunities",
    path: "lake/espocrm-opportunities/opportunities.parquet",
  },
  {
    id: "espocrm-accounts",
    label: "EspoCRM accounts",
    path: "lake/espocrm-accounts/accounts.parquet",
  },
  { id: "espocrm-cases", label: "EspoCRM cases", path: "lake/espocrm-cases/cases.parquet" },
  {
    id: "espocrm-campaigns",
    label: "EspoCRM campaigns",
    path: "lake/espocrm-campaigns/campaigns.parquet",
  },
  { id: "sentry", label: "Sentry issues", path: "lake/sentry-issues/issues.parquet" },
  { id: "linkedin", label: "LinkedIn ads", path: "lake/linkedin-ads/insights.parquet" },
  {
    id: "linkedin-demo",
    label: "LinkedIn ad demographics",
    path: "lake/linkedin-ads/demographics.parquet",
  },
  { id: "n8n-wf", label: "n8n workflows", path: "lake/n8n-workflows/workflows.parquet" },
  { id: "n8n-ex", label: "n8n executions", path: "lake/n8n-executions/executions.parquet" },
  { id: "postiz-posts", label: "Postiz posts", path: "lake/postiz-posts/posts.parquet" },
  {
    id: "postiz-int",
    label: "Postiz integrations",
    path: "lake/postiz-integrations/integrations.parquet",
  },
  {
    id: "appflowy-ws",
    label: "AppFlowy workspaces",
    path: "lake/appflowy-workspaces/workspaces.parquet",
  },
  { id: "appflowy-users", label: "AppFlowy users", path: "lake/appflowy-users/users.parquet" },
  { id: "portals", label: "Client portals", path: "lake/portals/portals.parquet" },
  { id: "clients", label: "Clients", path: "lake/clients/clients.parquet" },
  { id: "rfm", label: "RFM scores", path: "ml-parquet/scores_rfm.parquet" },
  { id: "churn", label: "Churn scores", path: "ml-parquet/scores_churn.parquet" },
] as const;

export function lakeParquetPathById(id: string): string | null {
  const hit = LAKE_PARQUET_CATALOG.find((entry) => entry.id === id);
  return hit ? hit.path : null;
}
