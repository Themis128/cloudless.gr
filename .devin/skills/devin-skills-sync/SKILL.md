# devin-skills-sync — canonical git sync for roaming Devin skills

The live Devin skills live in `%APPDATA%/devin/skills/` — user-level and not
versioned. This skill mirrors their publishable text/source subset into canonical
git repos so agents can recover, review, and reuse them.

## Privacy routing

`cloudless.gr` is a PUBLIC repository. Therefore the sync is dual-target:

- explicitly approved public-safe skills → `Themis128/cloudless.gr`
- everything else → private `Themis128/home-ops`
- explicitly dual-routed infrastructure skills → both repos
- secret-looking content → blocked locally, published nowhere

The routing policy is local-only at `~/.config/devin-skills-sync/policy.json`.
Do not commit that file. It may contain sensitive estate-specific classifier
terms. The public script carries only generic guardrails.

## What is copied

Only reviewable source/config/documentation files are copied. The tool excludes
runtime output, caches, hidden state directories, logs, mail/artifact payloads,
binary documents/media/archives, backup files, and `*-state.json` watcher state.
It normalizes text line endings to LF and writes a per-skill sync manifest so
later removals can be pruned safely without touching pre-existing repo files.

## Tool

`scripts/sync-skills-to-repo.py` — one file, stdlib only. It works from WSL using
`/mnt/c/Users/tbaltzakis/AppData/Roaming/devin/skills` by default.

```bash
S=/mnt/c/Users/tbaltzakis/AppData/Roaming/devin/skills/devin-skills-sync/scripts/sync-skills-to-repo.py
python3 "$S" --all --dry-run      # classify and report drift, change nothing
python3 "$S" --all --auto         # create/update sync PRs when drift exists
python3 "$S" skill-one skill-two  # selected skills only
```

Each run writes a local report to
`~/.local/state/devin-skills-sync/last-report.json`. The report names files and
scanner rule types only; it never prints matched secret values.

## Git behavior

- never commits to a dirty checkout directly
- uses a throwaway `git worktree` off `origin/main`
- opens one PR per target repo and attempts to arm squash auto-merge
- in `--auto` mode, skips a target if it already has an open skills-sync PR;
  the next run continues after that PR merges
- never force-pushes and never resolves conflicts automatically

## Automation

Canonical cron lane (installed on the WSL host):

```cron
*/30 * * * * flock -n /tmp/devin-skills-sync.lock /home/tbaltzakis/scripts/devin-skills-sync-cron.sh >> /home/tbaltzakis/logs/devin-skills-sync.cron.log 2>&1
```

The wrapper prefers the canonical private copy and falls back to the roaming
copy if the canonical checkout is unavailable.

## Operational rules

1. Edit the roaming skill for live use, then let the sync publish it.
2. Keep credentials, tokens, recovery material, runtime state, and fetched
   artifacts out of skill directories. Reference where they live instead.
3. If a scanner blocks a skill, inspect the named file locally, remove or
   rotate the secret as appropriate, and rerun the sync.
4. If a skill is intentionally public-safe, add it to `public_skills` in the
   local policy. Use `dual_skills` for public-safe control-plane tooling that
   must also have a private canonical copy. Default-private is the correct
   failure mode.
5. Existing public copies that classify as private are reported as
   `misrouted_public_existing`; removing them from public git history is a
   separate destructive remediation and is not done by this tool.
