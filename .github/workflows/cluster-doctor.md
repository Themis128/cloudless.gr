---
description: "Read-only diagnostics for omv k3s cluster. Posts snapshot to tracking issue #382."
on:
  workflow_dispatch:
    inputs:
      issue:
        description: "Issue number to post the snapshot to"
        required: false
        default: "382"
  push:
    branches: [main]
    paths:
      - ".github/workflows/cluster-doctor.yml"
      - "scripts/cluster-doctor.py"
permissions:
  contents: read
  issues: read
  pull-requests: read
  copilot-requests: write
strict: false
engine: gemini
# flash-lite = separate free-tier quota from gemini-2.5-flash (avoids #1485 parse_error).
model: gemini-3.5-flash-lite
models:
  default-ai-credits-pricing:
    input: 0.10
    output: 0.40
tools:
  github:
    toolsets: [default]
  bash: true
env:
  FORCE_JAVASCRIPT_ACTIONS_TO_NODE24: 'true'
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
  add-comment:
    max: 1
  # AI threat detection is disabled fleet-wide: the gemini detection agent
  # false-positives on this repo's own security/automation content — proven
  # 2026-12-07 when it cancelled documentation-updater's output BECAUSE the
  # content discussed threat detection itself (run 47774911761). It also costs
  # shared free-tier quota and fails closed on flake, intermittently cancelling
  # real outputs. Residual risk accepted: private repo, bot-generated inputs.
  threat-detection: false
---

# Cluster Doctor

Read-only visibility into the omv k3s cluster from CI.

## Mission

- Connect to Tailscale tailnet
- Configure kubectl via KUBECONFIG_B64 secret
- Run diagnostics script (pod health, OOM kills, events, logs)
- Post snapshot to tracking issue (default #382)

## Inputs

- KUBECONFIG_B64 secret
- TS_AUTHKEY secret
- `issue` input (optional, defaults to 382)

## Workflow

1. Checkout repository
2. Connect to Tailscale using `tailscale/github-action@v3.2.4`
3. Decode and configure kubectl
4. Run `scripts/cluster-doctor.py` and capture output
5. Post output as comment to the specified issue
6. If no output, post a message indicating kubectl could not reach the cluster

## Runtime notes (gh-aw + Gemini)

- GitHub **reads**: use the `github` CLI on PATH (MCP bridge). Start with `github --help`. Do **not** invent names like `github_mcp_server` or bare `create_issue`.
- GitHub **writes / completion**: use only the `safeoutputs` CLI (e.g. `safeoutputs create_issue --help`, `safeoutputs noop --message "..."`).
- Prefer one successful `safeoutputs` call at the end. If nothing to do, call `noop` once — do not open tracker issues for no-ops.

## Completion contract

The run is COMPLETE when the mission reaches a deliberate terminal outcome — including negative outcomes: nothing to do (`noop` once), the target already current, diagnostics or inputs unreachable (report that state as the outcome), empty inventory, or quota/rate-limit exhaustion (`noop` explaining it). Deliberate scope cuts are COMPLETE too. Call `report_incomplete` ONLY when a hard error prevented the mission's core evaluation from happening at all — you never got to inspect the input, or a tool outage blocked every read. Never call `report_incomplete` for empty results, negative findings, quota exhaustion, or partial-but-deliberate outcomes — those are successful runs. An incomplete report never carries an empty message; if you must call it, say exactly what blocked the mission.

## Guardrails

- Read-only: Does NOT mutate the cluster
- Safe to run anytime for diagnostics
- Works via Tailscale when direct access unavailable
