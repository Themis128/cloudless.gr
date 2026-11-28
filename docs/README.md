# Docs

Topic-oriented documentation for cloudless.gr. Pick a folder by subject; each folder has its own `README.md`.

**Start here:** [ARCHITECTURE.md](ARCHITECTURE.md) (platform map) ·
[DISCREPANCIES.md](DISCREPANCIES.md) ·
[BUSINESS-LOGIC-REPORT.md](BUSINESS-LOGIC-REPORT.md) ·
[DOCUMENTATION-SUMMARY.md](DOCUMENTATION-SUMMARY.md) (historical) ·
[roadmap/agency-platform-backlog.md](roadmap/agency-platform-backlog.md) ·
production edge in `.cursor/rules/cloudless2-pi-proxy.mdc`

**Notifications:** [NOTIFICATIONS.md](NOTIFICATIONS.md) — all channels (Slack, ntfy, email, D1 store), event map, watchdog, infra-layer alerts

| Folder | Topic |
|--------|--------|
| [ai/](ai/) | Workers AI, agents, analytics orchestration |
| [archive/](archive/) | Historical / superseded docs |
| [agentic-migration/](agentic-migration/) | Claude Desktop / agentic tooling migration |
| [auth/](auth/) | **Historical** — Cognito setup/automation (retired; live auth is D1) |
| [aws/](aws/) | Legacy AWS (IAM, SES, cost, credentials) |
| [cloudflare/](cloudflare/) | Cloudflare platform, Workers, R2, AWS→CF migration |
| [cluster/](cluster/) | Pi / k3s / OMV / Tailscale / in-cluster monitoring |
| [data/](data/) | Datalake, ETL, analytics SQL |
| [databases/](databases/) | DB landscape, ADR, omv inventory |
| [deploy/](deploy/) | CI/CD, runners, Pi deploy, rollback |
| [dev/](dev/) | Local developer tooling |
| [integrations/](integrations/) | Stripe, Slack, GSC, Sentry, EspoCRM, … (Notion/HubSpot retired) |
| [marketing/](marketing/) | Campaigns, LinkedIn, Meta, Agency Hub |
| [mcp/](mcp/) | MCP rules and bridges |
| [performance/](performance/) | Lighthouse / CWV |
| [pods/](pods/) | **Per-workload atlas** — every omv Deployment/StatefulSet + how the app uses it |
| [product/](product/) | Design system, use cases, tooling inventory |
| [pull-requests/](pull-requests/) | PR notes and replies |
| [roadmap/](roadmap/) | Product and agent roadmaps |
| [runbooks/](runbooks/) | Operator runbooks and checklists |
| [security/](security/) | Security posture, plans, fix logs |
| [self-hosted/](self-hosted/) | AppFlowy, EspoCRM self-host notes |
| [sessions/](sessions/) | Session summaries and audits |

Canonical entry points that other repo files still link to live as **short stubs** at the old root path (they point into the topic folder). Prefer linking the topic path going forward.
