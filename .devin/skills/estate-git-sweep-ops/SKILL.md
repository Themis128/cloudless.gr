# estate-git-sweep-ops — cross-repo branch/PR/worktree cleanup

Use for "address all leftovers", "clean up branches/PRs", estate-wide git
hygiene across Themis128 repos (cloudless.gr, cu130-slim, tailnet-watch, ...).
Production branches: `main` (cloudless.gr) / `master` (cu130-slim, tailnet-watch).

## Tool

`scripts/branch_audit.py` — read-only auditor, stdlib only.

```
python C:/Users/tbaltzakis/AppData/Roaming/devin/skills/estate-git-sweep-ops/scripts/branch_audit.py <repo_path>
```

Per non-default branch (local + remote-tracking) it prints ahead/behind,
`git cherry` unmerged count, touched-file count, unique-content file count,
associated PRs (any state, via `gh -R` auto-detected from origin URL), and a
verdict: `OPEN-PR` / `HAS-UNIQUE-WORK` / `SUPERSEDED` / `NO-DIFF` / `REVIEW`.
`--json` for scripting, `--skip-content-check` for a fast pass.

## The squash-merge trap (why `git cherry` lies)

Repos here squash-merge PRs, so a merged branch's commits are NEVER ancestors
of the base and `git cherry` reports them as "unmerged" even when the content
landed. Never delete on `git branch -d` failure or cherry count alone.

Reliable superseded check (what the script automates):

1. `files=$(git diff --name-only origin/BASE...branch)` — files the branch touched.
2. `git diff --name-only origin/BASE branch -- $files` — files still differing
   at the tips.
3. For each differing file, check `git diff --name-only $(git merge-base origin/BASE branch) branch -- $f`.
   If the branch did NOT modify it relative to merge-base, the difference is
   just base being newer → not unique work.
4. Files the branch DID modify that still differ from base = unique work →
   `HAS-UNIQUE-WORK`, review the diff before deciding.

When both sides touched the same file, eyeball `git diff origin/BASE branch -- <file>`:
if it only shows the branch REMOVING lines base added (branch is older), the
branch is superseded.

## PR-state cross-check

`gh pr list -R <slug> --state all --head <branch>` returns EVERY PR from that
head branch — a branch can have a merged PR AND a later closed-unmerged PR
(e.g. cu130-slim `feat/sip-dialin-ivr-ux`: #2715 MERGED core work, #2719 CLOSED
follow-up, content re-landed via #2720 from a `-rebuilt` head). Check all of
them, not just the latest.

## Deletion rules

- `git branch -d` fails on squash-merged branches — use `-D` ONLY after the
  superseded check above passes.
- Remote: `git push origin --delete <b1> <b2> ...` (batch).
- A branch checked out in a linked worktree can't be deleted —
  `git worktree list`, verify the worktree is clean (`git -C <wt> status`),
  then `git worktree remove <path>` first. Worktrees are the usual reason a
  "merged" branch survives cleanup (e.g. wt_docs_platform held
  docs/platform-architecture-refresh-2026-11-28).
- Auto WIP snapshots (`wip/auto-*`) with 0 commits ahead of base are safe.
- NEVER delete a branch with an OPEN PR or `HAS-UNIQUE-WORK` verdict without
  explicit user sign-off.

## Sweep workflow

1. `git fetch origin --prune` in each repo; note default branch.
2. Run `branch_audit.py` per repo; eyeball `HAS-UNIQUE-WORK`/`REVIEW` rows.
3. Delete verified-safe locals + remotes; remove clean worktrees.
4. Open PRs: check `gh pr checks` — if failing, fix on-branch; if green and
   auto-merge armed, leave it (do NOT poll forever; report and stop).
5. Estate-wide open-PR check: `gh search prs --owner Themis128 --state open`.
6. Write a Serena memory (`estate-*-sweep-<date>`) recording deletions,
   verdicts, and anything left for the user — via `write_memory` on the
   relevant project (activate with `activate_project` + session id).

## Gotchas

- `gh pr list --head` matches head BRANCH name, not PR title — query both
  `feat/x` and `feat/x-rebuilt` variants; rebuilt heads are common here.
- cloudless.gr has a second checkout in WSL (`~/cloudless.gr`) — audit both.
- tailnet-watch has NO separate WSL clone; `/mnt/d/tailnet-watch` is the only one.
- cu130-slim has two checkouts: `C:\Users\tbaltzakis\cu130-slim` (Windows) and
  WSL `~/cu130-slim` — keep them on the same branch or you'll chase ghosts.
- Local `node_modules` in Themis128_cloudless.gr is broken (rolldown-binding
  missing) — vitest can't run locally; rely on CI for verification.
