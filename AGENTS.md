<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

# Cloudless.gr — Project Architecture & Agent Guide

## Tech Stack

- **Framework:** Next.js 16.5.x (App Router, React 19, Turbopack)
- **Styling:** Tailwind CSS 4 with `@theme inline` custom tokens
- **3D:** @react-three/fiber + @react-three/drei + three.js
- **Animation:** GSAP (ScrollTrigger) + Lenis smooth scroll
- **Command palette:** cmdk
- **Auth:** Cloudflare D1 (`user-auth-db`) + opaque session cookies
- **Payments:** Stripe (webhooks, checkout)
- **Email:** Cloudflare Email Service (via `email-sender.ts`)
- **Secrets:** Wrangler secrets (Production) / `.env.local` (Development)
- **Testing:** Vitest + @testing-library/react + Playwright
- **Deployment target:** Cloudflare Workers (via OpenNext)

## Agentic Workflows (Python)

The project includes a suite of Python-based agents for research and documentation, located in `agents/`.

- **Research Agent:** `agents/run_cloudless_agent.py` — Uses Tavily search + Deep Agents for technical analysis.
- **Docs Research:** `agents/run_langchain_docs_research.py` — Specialized for LangChain/LangGraph documentation.
- **Memory:** Persistent filesystem memory at `.agent-memory/memories/AGENTS.md`.
- **Setup:** Run `./setup-agents.py` to initialize the Python environment.

### Booking, Consultation & Talk Room Integration (2026-10)

- The booking flow (see `src/app/api/agent/book/route.ts`) now provisions a Nextcloud Talk room join link at booking time, integrating SocialAuto and Nextcloud Talk. When a user books a consultation, the system creates a Talk room and includes the join link in the confirmation (via Slack/email). This is coordinated via `src/lib/socialauto.ts` and `src/lib/cal-com.ts`.

### Custom Claude Agents (2026-10)

The following Claude-powered agents are available (see `.claude/agents/*.md` for full docs):

- **api-security-audit** — Audits `/api` route handlers for auth, validation, error leakage, rate limiting, and secret logging issues.
- **cms-populate** — Bootstraps Notion CMS databases (testimonials, case studies, services, FAQs) with static content.
- **lighthouse-triage** — Diagnoses failing Lighthouse/Core Web Vitals CI runs, distinguishes variance from regressions, and identifies likely causes.
- **notion-schema-drift** — Detects schema drift between expected Notion DB schemas and the live workspace.
- **pr-review-debug** — Inspects and debugs the Phase 4a PR review workflow (triggers, model, prompt, comment posting).
- **release-notes** — Drafts release notes from commit ranges, grouping by Features/Fixes/Performance/Internal.
- **slack-routing-verify** — Verifies Slack notification routing (channels, bot invites, SSM params, test messages).
- **sonarcloud-cleanup** — Audits and fixes SonarCloud-style code quality issues in changed files (dup strings, complexity, void, global fetch).

## Shared Memory

All agents write their findings to the **shared memory file**:

```
{workspace_root}/.agent-memory/memories/AGENTS.md
```

If you add new research notes, append them **at the end** of that file so existing entries stay intact.

## Integration with the Cloudless Repo

- The agents automatically set `WORKSPACE=/home/$(whoami)/cloudless.gr`.
- They respect the `.cursor/` configuration (e.g., they respect the `mcp.json` server list).
- When you open a PR, the CI step `npm run research:reports` will run both agents and commit the updated `docs/research/*.md` files.

## Design System (Cyberpunk × Quantum Devflow)

- **Void colors:** `#0a0a0f` (void), `#12121a` (void-light), `#1a1a2e` (void-lighter)
- **Neon colors:** cyan `#00fff5`, magenta `#ff00ff`, green `#00ff41`, blue `#4d7cff`
- **Fonts:** Instrument Sans (heading), Work Sans (body), Geist Mono (code)
- **Font loading:** Imported via `next/font/google` with `preload: false`.
- **Effects:** scanlines, cyber-grid, neon-border, glow-cyan, dot-matrix

### Card & Section Patterns

- **Cards:** `rounded-xl border border-slate-800 bg-void-light/50 hover:border-neon-cyan/50`
- **Buttons:** `rounded-lg` (WCAG 44px+ touch targets)
- **Backdrop:** `bg-void/90 backdrop-blur-xl` on navbar
- **Top accent bar:** 1px neon-cyan glow line on navbar
- **IMPORTANT:** Never use dynamic Tailwind class names (e.g., `bg-${var}/10`). Tailwind 4 JIT cannot detect them. Use a static class mapping object instead.

## Project Structure

```
src/
├── app/
│   ├── layout.tsx               # Root layout: AuthProvider → CartProvider → LenisProvider
│   ├── [locale]/                # i18n routing (en · el · fr · de)
│   │   ├── page.tsx             # Homepage
│   │   ├── services/            # Service offerings
│   │   ├── store/               # E-commerce
│   │   ├── auth/                # Login · Signup (D1)
│   │   ├── dashboard/           # Customer portal
│   │   └── admin/               # Admin panel (magenta accent)
│   └── api/
│       ├── auth/                # D1 Auth endpoints
│       ├── checkout/            # Stripe Checkout
│       ├── slack/               # Two-way Slack integration
│       └── webhooks/            # Stripe, Postiz, n8n, EspoCRM, Kuma, MQTT, Sentry, SocialAuto lead webhooks
├── components/                  # UI Components (HolographicCard, TerminalBlock, etc.)
├── context/                     # AuthContext, CartContext
├── lib/                         # Server + shared utilities
│   ├── auth-d1.ts               # D1 session/password helpers
│   ├── ssm-config-d1.ts         # Cloudflare secrets loader
│   ├── slack-notify.ts          # Block Kit notifications
│   ├── gsc.ts                   # Google Search Console (11x SEO functions)
│   └── i18n.ts                  # Locale system
└── locales/                     # en.json, el.json, fr.json, de.json
```

## Authentication (Cloudflare D1)

- **Store:** Cloudflare D1 `user-auth-db` — users, sessions, roles, PBKDF2 hashes.
- **Session:** Opaque `session_token` cookie. Default 30 days.
- **Admin:** Membership in D1 `roles` table. Promote via `POST /api/admin/users` `{ action: "promote", username }`.
- **Route protection:** Server-side via `src/proxy.ts` and layout guards.

## Internationalization (i18n)

- **Supported locales:** `en` (default), `el`, `fr`, `de`.
- **Detection:** Cookie-based (`NEXT_LOCALE`).
- **Rule:** Always import locale/currency constants from `locale-defaults.ts`.
- **Rule:** For new UI strings, update ALL locale JSON files in `src/locales/`.

## Security & Secrets

- **No .env in Production:** Use Wrangler secrets for `STRIPE_SECRET_KEY`, `SLACK_BOT_TOKEN`, etc.
- **Rate Limiting:** Centralized in `proxy.ts` (IP-based).
- **Validation:** All inbound Slack/Stripe requests verified via HMAC-SHA256.

## Testing

- **Unit:** `pnpm test` (Vitest + jsdom)
- **E2E:** `npx playwright test`
- **Coverage:** `pnpm test:coverage:full`

## OMV Self-Healing Automation

- **nas-auto-remediate**: Automated self-healing script for the omv node. Handles:
  - Failed systemd units: clears stale flags, resets/restarts wedged units (one per day), reports persistent failures.
  - Stuck k3s pods: deletes CrashLoopBackOff, bad-image, or Pending>30m pods for controller recreation.
  - Critical k3s namespaces (`tailscale`, `appflowy`, `monitoring`): a namespace with **zero deployments** means the workload was evicted/deleted — invisible to pod-level checks. Logs `CRITICAL` (the fix is the deploy workflow, not a pod restart); a deployment whose available replicas drop below desired gets `rollout restart`. Note: the Tailscale operator release and pods live in ns `tailscale`, **not** `tailscale-operator` (which is empty by design).
  - Root disk pressure: triggers journal vacuum and docker prune at 85% usage.
  - Docker containers stuck `unhealthy`: restarts them (per-container daily budget) — Docker marks the state but never acts on it. Runs standalone via `--docker-health` from the 10-min `/etc/cron.d/nas-docker-health` entry, so container outages self-heal in minutes.
  - Tailscale: restarts tailscaled if status check fails.
- State is tracked in `/var/lib/nas-auto-remediate/state.json` (per-unit daily restart budget).
- Each remediation pass is isolated—one failing checker does not abort the run.

## Modern Web Guidance (mandatory for client-side web work)

This repo ships Google's **Modern Web Guidance** skill at
`.agents/skills/modern-web-guidance/` (also installed globally at
`~/.config/devin/skills/`). Before writing or changing HTML/CSS or
client-side JS/TSX — components, layouts, styles, interactions, forms,
animations, CWV/perf work — invoke the `modern-web-guidance` skill and run:

```bash
npx -y modern-web-guidance@latest search "<2-5 word action query>"
npx -y modern-web-guidance@latest retrieve "<guide-id>"
```

It returns current, cross-browser-verified patterns (dialogs, scroll
effects, forms/autofill, a11y, performance). Do not skip it — training-data
patterns are often obsolete. Backend/infra/tooling changes don't need it.

**CI enforcement:** `.github/workflows/modern-web-guidance.yml` runs
`legacy-scan` on every PR touching web sources and fails on deterministic
legacy patterns. Conventions the scanner enforces (keep them inline — it
cannot see through helpers):

- Custom `Enter` keydown submit handlers MUST check
  `e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229` before
  acting (IME/CJK safety, incl. Safari's compositionend ordering bug).
- Theme/color overrides MUST declare `color-scheme` on `:root`/`html` and
  pin it per `[data-theme]` (see `src/app/theme-v2.css`).

A weekly `modern-web-guidance-audit.yml` sweep (incl. docs/tests) updates
a tracking issue with any remaining findings — non-blocking.

## Concurrent Agents (multi-session safety)

Multiple Devin/agent sessions on this host can act on this clone at the same
time. If `git branch --show-current` returns a feature branch (not `main`),
another agent is mid-work — do **not** checkout, pull, or rebase that tree.
Batch `git add` + `git commit` in one shell command so a HEAD flip cannot
interleave between them.
