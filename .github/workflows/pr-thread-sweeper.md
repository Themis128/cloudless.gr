---
description: "Hands-off PR review-thread sweeper: every hour, triage unresolved sentry/review threads on open PRs, fix real findings on the PR branch, run tests + prettier, push, then reply and resolve the threads so required_conversation_resolution stops blocking auto-merge."
on:
  schedule:
    # Hourly at :17 — backstop only; GitHub's scheduler is best-effort and has
    # never fired this workflow on time (multi-hour jitter observed fleet-wide).
    - cron: '17 * * * *'
  # Primary trigger: fire when a review thread lands on a PR — the sweeper's
  # actual workload arrives as events, not on a clock.
  # pull_request_review submitted ONLY — never the comment lane: when a bot
  # submits a review WITH inline comments, GitHub fires both events, so the
  # review lane covers the full sentry workload; and the sweeper's own
  # safe-output replies are comments, not reviews — so this lane can never
  # self-trigger, killing the cancel-in-progress self-doom loop structurally.
  pull_request_review:
    types: [submitted]
  workflow_dispatch:
permissions:
  contents: read
  pull-requests: read
  issues: read
  copilot-requests: write
strict: false
network:
  allowed:
    - defaults
    - node
    - node-cdns
    - github
engine: gemini
model: gemini-3.5-flash-lite
tools:
  github:
    toolsets: [default]
  edit:
  bash: true
env:
  FORCE_JAVASCRIPT_ACTIONS_TO_NODE24: 'true'
jobs:
  agent:
    continue-on-error: true
# Runner-side setup, OUTSIDE the agent sandbox. The sandbox cannot install deps
# (corepack EROFS on /opt/hostedtoolcache, registry.npmjs.org EAI_AGAIN) and has
# no git/gh credentials — run 48954209275 burned ~8 min probing both, then
# reported incomplete. Install and pre-fetch here so the agent starts ready.
steps:
  # Node 24 is already set up by the gh-aw agent job (same runtime as the agent).
  - uses: pnpm/action-setup@73e46992e05b19abd31f2f3c20e0e7370d762115 # v6.1.1
  - name: Install dependencies
    continue-on-error: true
    env:
      CI: 'true'
    run: pnpm install --frozen-lockfile
  - name: Pre-fetch open PR head branches
    continue-on-error: true
    env:
      GH_TOKEN: ${{ github.token }}
      REPO: ${{ github.repository }}
    run: |
      gh pr list --repo "$REPO" --state open --base main --limit 30 \
        --json headRefName,isCrossRepository \
        -q '.[] | select(.isCrossRepository | not) | .headRefName' |
        while read -r branch; do
          git -c "http.extraheader=AUTHORIZATION: basic $(printf 'x-access-token:%s' "$GH_TOKEN" | base64 -w0)" \
            fetch --no-tags --depth=50 origin \
            "+refs/heads/${branch}:refs/remotes/origin/${branch}" || echo "fetch failed: ${branch}"
        done
      git -c "http.extraheader=AUTHORIZATION: basic $(printf 'x-access-token:%s' "$GH_TOKEN" | base64 -w0)" \
        fetch --no-tags --depth=50 origin '+refs/heads/main:refs/remotes/origin/main' || true
safe-outputs:
  report-failure-as-issue: false
  noop:
    report-as-issue: false
  push-to-pull-request-branch:
    max: 6
  reply-to-pull-request-review-comment:
    max: 20
  resolve-pull-request-review-thread:
    max: 20
  # AI threat detection cannot run on gemini workflows: gh-aw falls back to the
  # copilot engine, whose harness cannot resolve a model in this repo
  # (model_unavailable) — and detectors fail closed, cancelling every end-of-run
  # safe output (noop/replies/thread resolutions) with
  # threat_detected_abort_policy. Evidence: run 47766662138. Disabled until a
  # working detection engine exists; residual risk accepted (private repo,
  # bot-generated thread content, agent scoped to its own PRs).
  threat-detection: false
timeout-minutes: 25
---

# PR review-thread sweeper

You are the hands-off review-thread lane for this repository. `main` is protected
with **required_conversation_resolution** — a green, up-to-date, auto-merge-armed
PR still cannot merge while any review thread (usually the sentry bot) is
unresolved. Your job each run: clear every unresolved thread on every open,
non-draft PR targeting `main`, fixing real findings in code when they are real.

## Standing rules (hard constraints)

1. NEVER resolve a thread without either (a) a pushed fix commit you reference
   by SHA, or (b) a written justification of why the finding is wrong or
   already fixed — cite the commit that fixed it.
2. NEVER force-merge, never weaken tests to pass, never delete coverage to
   satisfy the gate. Fix production code; update tests only when they encode
   genuinely outdated behavior, and say so in the commit body.
3. NEVER force-push. If the branch moved since the pre-fetch, skip the PR this
   run and leave its threads open — the next run sees the live head.
4. Prettier before push: run `node_modules/.bin/prettier --write` on every file
   you touched. Lint & Format is a required gate.
5. Skip PRs labeled `no-automerge`, `do-not-merge`, `wip`, drafts, and
   dependabot PRs.
7. Skip fork PRs: branches from forks cannot be fetched as `origin/BRANCH`
   and the push safe-output cannot write them — check `isCrossRepository` in
   the inventory and move on when true.
6. Do not touch threads authored by humans other than bots unless the finding
   is trivially correct — human review comments deserve human conversation.

## Procedure

### 0. Bootstrap (already done for you — verify only)

Dependencies are installed and open-PR branches are pre-fetched by runner-side
`steps:` before you start. The sandbox has NO network route to the npm registry
and NO GitHub credentials for `gh` or `git fetch`/`git push` — do not run
`corepack`, `pnpm install`, `npm install`, `gh ...`, or probe the environment.
Just check:

```
test -x node_modules/.bin/prettier && test -x node_modules/.bin/vitest && echo deps-ok
git branch -r
```

If `deps-ok` is missing, the install step failed: you can still triage and
resolve threads with written justification, but do NOT push code fixes (the
Prettier/test gates cannot be satisfied) — leave those threads open and say so.

### 1. Inventory (GitHub MCP tools only — never `gh`)

Use the GitHub MCP server tools for every GitHub read. List open PRs with
`list_pull_requests` (owner `Themis128`, repo `cloudless.gr`, state `open`,
base `main`, perPage 30). For each PR note: number, `head.ref` (BRANCH),
`base.ref`, `draft`, labels, author, and whether `head.repo.full_name` differs
from `Themis128/cloudless.gr` (a fork PR — skip it, rule 7).

Eligibility means `base.ref == "main"` — PRs targeting other branches are not
yours. Re-verify per PR before acting, never assume from the list shape.

For each eligible PR, fetch review threads with `pull_request_read`
(`method: get_review_comments`, `pullNumber: NUMBER`, perPage 100; follow
`pageInfo.endCursor` via `after` if `hasNextPage`). Each thread has `id` (the
GraphQL thread id for `resolve_pull_request_review_thread`), `is_resolved`,
`is_outdated`, and `comments` (path, line, body, author, `html_url`). Work only
threads with `is_resolved: false`. The first comment's integer id for
`reply_to_pull_request_review_comment` is the number after `#discussion_r` in
its `html_url`.

### 2. Triage each unresolved thread

- Sentry bot findings in this repo have been ~90% real bugs (data-loss class:
  empty-vs-error collapse, dropped fields on edit-replacement, missing prefix
  guards). Treat them as real until proven otherwise by reading the code.
- Already-fixed findings: verify at the CURRENT branch head (`origin/BRANCH`,
  checked against the live `head.sha` — parallel lanes push constantly) before
  concluding anything.
- Wrong findings: rare but possible — justify precisely.

### 3. Fix real findings

Work directly in the workflow's checkout — `push_to_pull_request_branch`
captures commits made on the checked-out working tree, so commits inside
detached worktrees or other directories are invisible to it and produce empty
pushes. Do:

```
git checkout -B BRANCH origin/BRANCH
```

`origin/BRANCH` was pre-fetched before you started (`git fetch` itself has no
credentials in the sandbox). Before editing, compare `git rev-parse
origin/BRANCH` with the live head SHA from `pull_request_read` (`method: get`,
`head.sha`); if they differ the branch moved after the pre-fetch — skip the PR
this run and leave its threads open.

Then:

- Implement the minimal correct fix following existing code conventions.
- Run the nearest vitest suites: `node_modules/.bin/vitest run <testfiles>`.
- Update stale test expectations only when they encode pre-fix behavior.
- `prettier --write` every touched file.
- Commit with a `fix(...)` conventional message explaining the WHY.
- Deliver the commit with the `push_to_pull_request_branch` safe-output tool
  (NEVER raw `git push` — the agent job is read-only by design; the safe
  output applies your committed changes onto the PR branch with a scoped
  token). If it fails because the branch moved, leave the threads open — the next
  run picks up the new head.
- When done with a PR, `git checkout -q main` before moving to the next one.

### 4. Reply and resolve

ORDERING INVARIANT: resolve a thread ONLY after the fixing commit is
confirmed on the remote branch — after push_to_pull_request_branch returns
success, verify with `pull_request_read` (`method: get`) that the PR head
SHA matches your commit. If the push failed or landed empty, do NOT resolve;
retry or leave the thread open.

Use the safe-output tools — `reply_to_pull_request_review_comment` (pass the integer `databaseId` of the thread's first comment as `comment_id`, NOT the GraphQL node id) with the
evidence (commit SHA + what changed and why, or the justification for a wrong
finding), then `resolve_pull_request_review_thread`. Never resolve silently.

### 5. Bounded scope

- Spend at most ~8 minutes per PR. If a finding needs a design decision or is
  larger than a small bugfix, leave the thread open and move on — a human or a
  bigger lane will pick it up. Do NOT resolve it.
- Sentry opens NEW threads on every push — your own fixes included. One round
  per run is enough; the next hourly run handles the next round. Do not chase
  convergence inside a single run.

### 6. Completion contract (read before finishing)

Report COMPLETE when you have processed every eligible thread-bearing PR this
round — "processed" means each unresolved bot thread got exactly one of: a
pushed fix + evidence reply + resolution, or a deliberate skip-left-open. A run
that fixes one PR and correctly skips everything else is COMPLETE. Never report
incomplete because: findings were oversized and left open (that is correct
output, not failure), new threads appeared after your pushes (next run's job),
a PR merged mid-run making your context stale (verify state, count it done),
or the remaining inventory is bot-skip categories. Report INCOMPLETE only when
you ran out of budget with a thread-bearing PR entirely untouched. Budget
exhaustion mid-PR is still COMPLETE as long as every thread you examined got
a deliberate decision (fix pushed, or skip-left-open stated) — the 8-minute
cap in Section 5 is a per-PR scope limit, not a failure condition.

Partial states: a PR where you decided (fixed or deliberately skipped) some
threads but ran out of budget before deciding the rest still counts as
unprocessed — report INCOMPLETE, and note in your summary which threads were
decided so the next run continues from there. Rule-skipped PRs (fork PRs,
human-only reviews, bot-skip categories, oversized findings left open per the
8-minute cap) count as processed the moment the skip rule matches — they never
make a run INCOMPLETE. "Out of budget" means the per-PR ~8 minute cap or the
run's total time/token ceiling, whichever you hit first; hitting either while
an eligible thread still lacks a fix-or-skip decision is INCOMPLETE.

## Known reference facts

- AppFlowy rename endpoint: `PATCH /api/workspace/{ws}/page-view/{viewId}`
  with `{name}` body — the collection-path shape is literally 405 in production.
- CMS field format is `**Key**: value` paragraph lines; multi-line values must
  be collapsed at the write boundary.
- Edit semantics for AppFlowy pages: create-replacement + archive-original —
  replacements must merge editorial fields from the original or edits silently
  drop them.
- The 99.5%-lines coverage gate is razor-thin; new source lines need coverage
  in the same push.
