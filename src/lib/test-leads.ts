/**
 * Test-lead detection shared by the admin Lead Inbox, ROI new-lead counts,
 * and Slack lead digests. E2E suites and manual webhook tests write real
 * records into production EspoCRM — they can never be real prospects.
 *
 * Keep in sync with isTestEspoContact in
 * scripts/etl/materialize-datalake-snapshots.mjs (plain .mjs, cannot import).
 */

const RESERVED_EMAIL_DOMAINS = new Set([
  "example.com",
  "example.org",
  "example.net",
  "example.edu",
  "localhost",
  "invalid",
  "test",
]);
const RESERVED_TLDS = new Set(["test", "invalid", "localhost", "example"]);

export function isTestLeadEmail(email: string): boolean {
  const at = email.lastIndexOf("@");
  if (at < 0) return false;
  const local = email.slice(0, at).toLowerCase();
  const domain = email.slice(at + 1).toLowerCase();
  if (domain === "cloudless.gr" || RESERVED_EMAIL_DOMAINS.has(domain)) return true;
  if (RESERVED_TLDS.has(domain.split(".").pop() ?? "")) return true;
  return /^e2e([-.]|$)/.test(local) || /[+.](e2e|test)([-.]|$)/.test(local);
}

export function isTestLead(lead: { email?: string; name?: string }): boolean {
  if (lead.email && isTestLeadEmail(lead.email)) return true;
  return /\be2e\b/i.test(lead.name ?? "");
}
