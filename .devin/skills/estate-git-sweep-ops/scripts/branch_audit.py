#!/usr/bin/env python3
"""estate-git-sweep-ops — audit local/remote branches of a repo before deletion.

Read-only. For every non-default branch (local and remote-tracking) it reports:
  - commits ahead of the default branch
  - `git cherry` unmerged-patch count (UNRELIABLE alone for squash-merged repos)
  - associated PRs (open / merged / closed-unmerged) via `gh`
  - a SUPERSEDED verdict when the branch's touched files are all equal-or-older
    than the default branch tip (the squash-merge-safe check)

Usage:
    branch_audit.py [repo_path] [--default master|main] [--remote owner/name]
                    [--json] [--all-files]

Exit code is always 0 unless git/gh itself fails; verdicts are advisory —
review the table before deleting anything.
"""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
from pathlib import Path


def run(cmd: list[str], cwd: Path) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        cmd, cwd=cwd, capture_output=True, text=True, encoding="utf-8", errors="replace"
    )


def git(repo: Path, *args: str) -> str:
    res = run(["git", *args], repo)
    if res.returncode != 0:
        raise RuntimeError(f"git {' '.join(args)} failed: {res.stderr.strip()}")
    return res.stdout.strip()


def detect_default(repo: Path) -> str:
    for cand in ("master", "main"):
        if run(["git", "rev-parse", "--verify", f"origin/{cand}"], repo).returncode == 0:
            return cand
    raise RuntimeError("cannot detect default branch (no origin/master or origin/main)")


def remote_slug(repo: Path) -> str | None:
    url = git(repo, "remote", "get-url", "origin")
    # git@github.com:owner/name.git or https://github.com/owner/name.git
    for sep in (":", "/"):
        if sep in url:
            tail = url.rsplit(sep, 1)[-1]
            if tail.endswith(".git"):
                tail = tail[:-4]
            parts = tail.split("/")
            if len(parts) >= 2:
                return "/".join(parts[-2:])
    return None


def prs_for(repo_slug: str | None, branch: str) -> list[dict]:
    """All PRs (any state) whose head is `branch`."""
    if not repo_slug:
        return []
    res = run(
        [
            "gh",
            "pr",
            "list",
            "-R",
            repo_slug,
            "--state",
            "all",
            "--head",
            branch,
            "--json",
            "number,state,mergedAt,title",
            "--limit",
            "10",
        ],
        Path.cwd(),
    )
    if res.returncode != 0 or not res.stdout.strip():
        return []
    try:
        return json.loads(res.stdout)
    except json.JSONDecodeError:
        return []


def cherry_unmerged(repo: Path, base: str, branch: str) -> int:
    out = git(repo, "cherry", base, branch)
    return sum(1 for line in out.splitlines() if line.startswith("+"))


def touched_files(repo: Path, base: str, branch: str) -> list[str]:
    out = git(repo, "diff", "--name-only", f"{base}...{branch}")
    return [f for f in out.splitlines() if f.strip()]


def unique_content_files(repo: Path, base: str, branch: str, files: list[str]) -> list[str]:
    """Files where branch tip differs from base tip (base -> branch direction).

    If the ONLY differences are base being newer (branch would delete lines
    base added), git diff still lists the file — so we additionally check
    whether the branch's merge-base version equals its tip for that file:
    files where branch tip == merge-base content are fully merged already.
    """
    if not files:
        return []
    # diff base tip vs branch tip restricted to touched files
    res = run(["git", "diff", "--name-only", base, branch, "--", *files], repo)
    differing = [f for f in res.stdout.splitlines() if f.strip()]
    still_unique = []
    for f in differing:
        # if branch did not modify f relative to merge-base, its content is
        # already an ancestor state -> not unique work
        mb = git(repo, "merge-base", base, branch)
        branch_changed = run(
            ["git", "diff", "--name-only", mb, branch, "--", f], repo
        ).stdout.strip()
        if branch_changed:
            still_unique.append(f)
    return still_unique


def audit_branch(
    repo: Path, base: str, name: str, remote_slug_: str | None, check_content: bool
) -> dict:
    ahead = git(repo, "rev-list", "--count", f"{base}..{name}")
    behind = git(repo, "rev-list", "--count", f"{name}..{base}")
    unmerged = cherry_unmerged(repo, base, name)
    prs = prs_for(remote_slug_, name.removeprefix("origin/"))
    files = touched_files(repo, base, name)
    unique = unique_content_files(repo, base, name, files) if check_content and files else []

    if prs and any(p["state"] == "OPEN" for p in prs):
        verdict = "OPEN-PR"
    elif unique:
        verdict = "HAS-UNIQUE-WORK"
    elif files and not unique:
        verdict = "SUPERSEDED"  # touched files all equal-or-older than base
    elif not files:
        verdict = "NO-DIFF"
    else:
        verdict = "REVIEW"

    return {
        "branch": name,
        "ahead": int(ahead),
        "behind": int(behind),
        "cherry_unmerged": unmerged,
        "files_touched": len(files),
        "unique_files": len(unique),
        "prs": prs,
        "verdict": verdict,
    }


def main() -> int:
    ap = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    ap.add_argument("repo", nargs="?", default=".", help="repo path (default: cwd)")
    ap.add_argument(
        "--default", dest="default_branch", help="default branch name (auto: master|main)"
    )
    ap.add_argument(
        "--remote", dest="remote_slug_", help="owner/name for gh PR lookup (auto-detected)"
    )
    ap.add_argument("--json", action="store_true", help="emit JSON instead of a table")
    ap.add_argument(
        "--skip-content-check",
        action="store_true",
        help="skip the per-file superseded diff (faster, less precise)",
    )
    args = ap.parse_args()

    repo = Path(args.repo).resolve()
    if not (repo / ".git").exists():
        print(f"error: {repo} is not a git repo", file=sys.stderr)
        return 2

    base_name = args.default_branch or detect_default(repo)
    base = f"origin/{base_name}"
    slug = args.remote_slug_ or remote_slug(repo)

    local = [
        b.strip().lstrip("* ").strip()
        for b in git(repo, "branch", "--format=%(refname:short)").splitlines()
        if b.strip() and b.strip().lstrip("* ").strip() != base_name
    ]
    remote = [
        b.strip()
        for b in git(repo, "branch", "-r", "--format=%(refname:short)").splitlines()
        if b.strip()
        and "/" in b.strip()
        and not b.strip().endswith("/HEAD")
        and b.strip() != f"origin/{base_name}"
    ]

    results = []
    for name in local:
        results.append(audit_branch(repo, base, name, slug, not args.skip_content_check))
    for name in remote:
        results.append(audit_branch(repo, base, name, slug, not args.skip_content_check))

    if args.json:
        print(
            json.dumps(
                {"repo": str(repo), "base": base, "slug": slug, "branches": results}, indent=2
            )
        )
        return 0

    print(f"repo={repo}  base={base}  gh_repo={slug or '(none)'}\n")
    hdr = (
        f"{'branch':48} {'ahead':>5} {'behind':>6} {'cherry+':>7} {'files':>5} {'uniq':>5}  verdict"
    )
    print(hdr)
    print("-" * len(hdr))
    for r in sorted(results, key=lambda x: (x["verdict"], x["branch"])):
        print(
            f"{r['branch']:48} {r['ahead']:>5} {r['behind']:>6} "
            f"{r['cherry_unmerged']:>7} {r['files_touched']:>5} {r['unique_files']:>5}  {r['verdict']}"
        )
        for p in r["prs"]:
            merged = f" merged={p['mergedAt'][:10]}" if p.get("mergedAt") else ""
            print(f"{'':48}   PR #{p['number']} {p['state']}{merged} {p['title'][:60]}")

    worktrees = git(repo, "worktree", "list", "--porcelain")
    n_wt = sum(1 for line in worktrees.splitlines() if line.startswith("worktree ")) - 1
    if n_wt > 0:
        print(f"\nNOTE: {n_wt} extra worktree(s) — branches checked out there cannot be deleted.")
    print(
        "\nVerdicts: OPEN-PR=leave it | HAS-UNIQUE-WORK=review diff first | "
        "SUPERSEDED/NO-DIFF=safe to delete after eyeballing | REVIEW=manual check"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
