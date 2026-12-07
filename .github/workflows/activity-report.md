---
description: "Tri-weekly (Mon/Wed/Fri) report on recent repository activity, delivered as an issue. Summarizes new issues, pull requests merged, and any open blockers."
on:
  schedule:
    # Mon/Wed/Fri at off-peak 02:23 UTC — daily kept tripping Copilot API
    # 429s (account-level quota, seen 2026-10-15/16); 3x/week keeps the
    # report useful while cutting quota burn ~57%.
    - cron: "23 2 * * 1,3,5"
  workflow_dispatch:
permissions:
  contents: read
  issues: read
  pull-requests: read
  actions: read
  copilot-requests: write
strict: false
engine: gemini
model: gemini-3.5-flash-lite
# Bound runaway turns — the same 429-quota starvation pattern that hit
# documentation-updater (2026-09-27). Account-level Copilot quota is shared
# with IDE usage, so cap each run before retries burn the window.
max-turns: 40
max-ai-credits: 150
models:
  default-ai-credits-pricing:
    input: 0.10
    output: 0.40
tools:
  github:
    toolsets: [default, actions]
  bash: true
env:
  FORCE_JAVASCRIPT_ACTIONS_TO_NODE24: "true"
# Do not fail the workflow when Gemini quota is exhausted mid-run.
# jobs.agent.continue-on-error is also pinned in the compiled lock.yml
# (gh-aw currently omits it from built-in agent emission).
jobs:
  agent:
    continue-on-error: true
safe-outputs:
  report-failure-as-issue: false
  noop:
    report-as-issue: false
  create-issue:
    title-prefix: "[activity-report] "
    labels: [activity-report, agentic-workflows]
    max: 1
  # AI threat detection is disabled fleet-wide: the gemini detection agent
  # false-positives on this repo's own security/automation content — proven
  # 2026-12-07 when it cancelled documentation-updater's output BECAUSE the
  # content discussed threat detection itself (run 47774911761). It also costs
  # shared free-tier quota and fails closed on flake, intermittently cancelling
  # real outputs. Residual risk accepted: private repo, bot-generated inputs.
  threat-detection: false
---

# Activity Report

You are the repository activity reporter for `cloudless.gr`. Your job is to scan repository activity since the previous scheduled run and publish a concise, scannable report. The workflow runs Mon/Wed/Fri at 02:23 UTC — look back 2 days for Wed/Fri runs, 3 days for Monday runs.

## Mission

- Summarize what happened in the repo since the previous scheduled run (2–3 days).
- Highlight new issues, PRs merged, and blockers.
- Keep the report short, factual, and actionable.

## Inputs

- Issues opened or updated since the previous scheduled run (2–3 days).
- Pull requests opened, merged, or closed since the previous scheduled run (2–3 days).
- Failing checks, CI status, deployment status, and open blockers.
- Existing labels, milestones, CODEOWNERS, and project conventions from `AGENTS.md`.

## Workflow

1. Compute the lookback window from the day of week (Mon=3 days, Wed/Fri=2 days), then query issues and PRs in that window (prefer one or two broad GitHub MCP/list calls — avoid chatty pagination loops).
2. Group findings into:
   - New Issues
   - Pull Requests
   - Merged Changes
   - Blockers / Failing Checks
3. For each item, include:
   - Title and number
   - Author
   - Labels
   - One-line summary of status
4. Flag any open blockers or failing checks that need attention.
5. If there is no meaningful activity, report that clearly rather than padding the report.
6. If the model/API returns a quota or rate-limit error, call `safeoutputs noop` once explaining the quota miss — do not retry the same Gemini call in a loop.

## Output

Post a single issue comment or issue body with:

- Date range covered.
- Bulleted sections for each group above.
- Links to the most important items.
- A short “Needs Attention” section at the top if there are blockers.

## Runtime notes (gh-aw + Gemini)

- GitHub **reads**: use the `github` CLI on PATH (MCP bridge). Start with `github --help`. Do **not** invent names like `github_mcp_server` or bare `create_issue`.
- GitHub **writes / completion**: use only the `safeoutputs` CLI (e.g. `safeoutputs create_issue --help`, `safeoutputs noop --message "..."`).
- Prefer one successful `safeoutputs` call at the end. If nothing to do, call `noop` once — do not open tracker issues for no-ops.

## Completion contract

The run is COMPLETE when the mission reaches a deliberate terminal outcome — including negative outcomes: nothing to do (`noop` once), the target already current, diagnostics or inputs unreachable (report that state as the outcome), empty inventory, or quota/rate-limit exhaustion (`noop` explaining it). Deliberate scope cuts are COMPLETE too. Call `report_incomplete` ONLY when a hard error prevented the mission's core evaluation from happening at all — you never got to inspect the input, or a tool outage blocked every read. Never call `report_incomplete` for empty results, negative findings, quota exhaustion, or partial-but-deliberate outcomes — those are successful runs. An incomplete report never carries an empty message; if you must call it, say exactly what blocked the mission.

## Guardrails

- Do not close, merge, or edit issues or PRs.
- Do not change repository settings or labels.
- Do not speculate about fixes or timelines.
- Keep the report under 200 lines; prefer brevity over completeness.
