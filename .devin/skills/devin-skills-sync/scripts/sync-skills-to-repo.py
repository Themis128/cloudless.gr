#!/usr/bin/env python3
"""Sync roaming Devin skills into canonical git repos with privacy routing.

Public-safe skills may land in PUBLIC cloudless.gr. Everything else defaults to
PRIVATE home-ops. Runtime output, caches, binary artifacts, and secret-looking
material are never published. The tool is deliberately conservative: when in
doubt, a skill goes private; when a secret pattern appears, it is blocked.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import time
from pathlib import Path

APP_NAME = "devin-skills-sync"
MANIFEST = ".devin-skill-sync-manifest.json"
MAX_TEXT_FILE = 512 * 1024

TEXT_EXTS = {
    "",
    ".bat",
    ".cfg",
    ".css",
    ".csv",
    ".html",
    ".ini",
    ".js",
    ".json",
    ".md",
    ".ps1",
    ".py",
    ".sh",
    ".sql",
    ".toml",
    ".ts",
    ".txt",
    ".xml",
    ".yaml",
    ".yml",
}
EXCLUDE_DIRS = {
    ".cache",
    ".git",
    ".pytest_cache",
    ".ruff_cache",
    "__pycache__",
    "cache",
    "downloads",
    "gmail-fetch-out",
    "logs",
    "node_modules",
    "out",
    "output",
    "state",
    "temp",
    "tmp",
}
EXCLUDE_EXTS = {
    ".7z",
    ".avi",
    ".bmp",
    ".class",
    ".db",
    ".dll",
    ".doc",
    ".docx",
    ".eml",
    ".exe",
    ".gif",
    ".gz",
    ".ico",
    ".jpeg",
    ".jpg",
    ".log",
    ".mkv",
    ".mov",
    ".mp3",
    ".mp4",
    ".pdf",
    ".png",
    ".ppt",
    ".pptx",
    ".pyc",
    ".rar",
    ".sqlite",
    ".tar",
    ".tiff",
    ".wav",
    ".webp",
    ".xls",
    ".xlsx",
    ".zip",
    ".bak",
}
EXCLUDE_NAMES = {"desktop.ini", "thumbs.db", MANIFEST}

SECRET_PATTERNS = [
    ("private-key", re.compile(r"-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----")),
    (
        "github-token",
        re.compile(r"\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|github_pat_[A-Za-z0-9_]{20,}"),
    ),
    ("slack-token", re.compile(r"\bxox[baprs]-[A-Za-z0-9-]{10,}\b")),
    ("google-oauth-token", re.compile(r"\bya29\.[A-Za-z0-9_-]{20,}\b")),
    ("aws-access-key", re.compile(r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b")),
    ("telegram-bot-token", re.compile(r"\b\d{6,12}:[A-Za-z0-9_-]{30,}\b")),
    ("meta-access-token", re.compile(r"\bEAA[A-Za-z0-9]{30,}\b")),
    ("openai-key", re.compile(r"\bsk-(?:proj-)?[A-Za-z0-9_-]{30,}\b")),
    (
        "high-entropy-secret-assignment",
        re.compile(
            r"(?i)\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|token|secret|password|passwd)\b"
            r"[\"']?\s*[:=]\s*[\"']?([A-Za-z0-9+/=_-]{24,})"
        ),
    ),
]
PLACEHOLDER_WORDS = (
    "example",
    "placeholder",
    "redacted",
    "dummy",
    "changeme",
    "your-",
    "your_",
    "xxxx",
    "****",
    "<",
    "token_here",
    "secret_here",
    "password_here",
)

# Generic public-risk markers only. Estate-specific names/terms live in the
# local policy file, which is never synced, so this public tool does not leak
# the very sensitive vocabulary it is meant to protect.
PUBLIC_SENSITIVE = re.compile(r"(?i)(backup\s+codes?|recovery\s+codes?)")

DEFAULT_POLICY = {
    "version": 1,
    "default_target": "private",
    # Deliberately small. Everything unknown goes to the private canonical repo.
    "public_skills": [
        "devin-skills-sync",
        "cloudless-mail-mcp",
        "cloudless-mail-ops",
        "cloudless-mail-watch-ops",
    ],
    "private_skills": [],
    "dual_skills": [],
    "blocked_skills": [],
    "auto_public_existing": False,
    "targets": {
        "public": {
            "repo": "/home/tbaltzakis/cloudless.gr",
            "github": "Themis128/cloudless.gr",
            "base": "main",
            "prefix": ".devin/skills",
        },
        "private": {
            "repo": "/home/tbaltzakis/home-ops",
            "github": "Themis128/home-ops",
            "base": "main",
            "prefix": ".devin/skills",
            "merge": "immediate",
        },
    },
}


def eprint(*args):
    print(*args, file=sys.stderr)


def acquire_process_lock():
    """Serialize manual and cron invocations without depending on outer wrappers."""
    if os.name == "nt":
        return None
    try:
        import fcntl

        handle = open("/tmp/devin-skills-sync-script.lock", "w", encoding="utf-8")
        fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return handle
    except (BlockingIOError, OSError):
        return False


def default_roaming() -> Path:
    if os.name == "nt" and os.environ.get("APPDATA"):
        return Path(os.environ["APPDATA"]) / "devin" / "skills"
    wsl = Path("/mnt/c/Users/tbaltzakis/AppData/Roaming/devin/skills")
    if wsl.is_dir():
        return wsl
    return Path.home() / ".config" / "devin" / "skills"


def policy_path() -> Path:
    return Path.home() / ".config" / APP_NAME / "policy.json"


def load_policy(path: Path | None = None) -> dict:
    p = path or policy_path()
    if not p.exists():
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(json.dumps(DEFAULT_POLICY, indent=2) + "\n", encoding="utf-8")
        return json.loads(json.dumps(DEFAULT_POLICY))
    data = json.loads(p.read_text(encoding="utf-8"))
    merged = json.loads(json.dumps(DEFAULT_POLICY))
    for key, value in data.items():
        if key == "targets" and isinstance(value, dict):
            for target, cfg in value.items():
                merged["targets"].setdefault(target, {}).update(cfg)
        else:
            merged[key] = value
    return merged


def normalize(data: bytes) -> bytes:
    return data.replace(b"\r\n", b"\n").replace(b"\r", b"\n")


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def looks_text(path: Path, data: bytes) -> bool:
    if path.suffix.lower() in TEXT_EXTS:
        return True
    if b"\x00" in data[:4096]:
        return False
    try:
        data[:4096].decode("utf-8")
        return True
    except UnicodeDecodeError:
        return False


def iter_publishable_files(skill_dir: Path) -> tuple[list[Path], list[str]]:
    files: list[Path] = []
    skipped: list[str] = []
    for base, dirs, names in os.walk(skill_dir):
        dirs[:] = [d for d in dirs if d not in EXCLUDE_DIRS and not d.startswith(".")]
        for name in names:
            path = Path(base) / name
            rel = path.relative_to(skill_dir)
            lower = name.lower()
            state_json = lower.endswith(".json") and (
                lower == "state.json"
                or lower.endswith("-state.json")
                or lower.endswith("_state.json")
            )
            backupish = lower.endswith(("~", ".tmp", ".swp"))
            if (
                lower in EXCLUDE_NAMES
                or path.suffix.lower() in EXCLUDE_EXTS
                or state_json
                or backupish
            ):
                skipped.append(str(rel))
                continue
            try:
                data = path.read_bytes()
            except OSError:
                skipped.append(str(rel))
                continue
            if len(data) > MAX_TEXT_FILE:
                skipped.append(str(rel))
                continue
            if not looks_text(path, data[:4096]):
                skipped.append(str(rel))
                continue
            files.append(path)
    return sorted(files), sorted(skipped)


def entropyish(value: str) -> bool:
    classes = sum(
        bool(re.search(pattern, value)) for pattern in (r"[a-z]", r"[A-Z]", r"\d", r"[_+/-]")
    )
    return len(value) >= 24 and classes >= 3


def scan_text(text: str) -> list[str]:
    hits: list[str] = []
    for name, pattern in SECRET_PATTERNS:
        match = pattern.search(text)
        if not match:
            continue
        if name == "high-entropy-secret-assignment":
            value = match.group(1).strip("\"'")
            low = value.lower()
            if any(word in low for word in PLACEHOLDER_WORDS) or not entropyish(value):
                continue
        hits.append(name)
    return sorted(set(hits))


def scan_skill(
    skill_dir: Path, files: list[Path], sensitive_pattern: re.Pattern | None = None
) -> tuple[list[dict], list[str]]:
    secret_hits: list[dict] = []
    public_hits: set[str] = set()
    for path in files:
        try:
            text = normalize(path.read_bytes()).decode("utf-8", errors="ignore")
        except OSError:
            continue
        rel = str(path.relative_to(skill_dir))
        for rule in scan_text(text):
            secret_hits.append({"file": rel, "rule": rule})
        if (sensitive_pattern or PUBLIC_SENSITIVE).search(text):
            public_hits.add(rel)
    return secret_hits, sorted(public_hits)


def manifest_for(skill_dir: Path, files: list[Path]) -> dict:
    entries = []
    for path in files:
        data = normalize(path.read_bytes())
        entries.append(
            {
                "path": str(path.relative_to(skill_dir)).replace(os.sep, "/"),
                "sha256": sha256(data),
            }
        )
    return {"version": 1, "source": "roaming-devin-skills", "files": entries}


def read_manifest(target_dir: Path) -> dict:
    path = target_dir / MANIFEST
    if not path.exists():
        return {"version": 1, "files": []}
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return {"version": 1, "files": []}


def normalized_target_bytes(path: Path) -> bytes | None:
    try:
        return normalize(path.read_bytes())
    except OSError:
        return None


def git_show_bytes(repo: Path, ref: str, rel: str) -> bytes | None:
    """Read a file from a git ref without touching the checkout."""
    result = subprocess.run(
        ["git", "-C", str(repo), "show", f"{ref}:{rel}"],
        capture_output=True,
        timeout=60,
    )
    if result.returncode != 0:
        return None
    return result.stdout


def read_manifest_git(repo: Path, ref: str, prefix: str, skill: str) -> dict:
    data = git_show_bytes(repo, ref, f"{prefix}/{skill}/{MANIFEST}")
    if data is None:
        return {"version": 1, "files": []}
    try:
        return json.loads(data.decode("utf-8"))
    except Exception:
        return {"version": 1, "files": []}


def changed_files_git(
    skill_dir: Path,
    repo: Path,
    prefix: str,
    skill: str,
    ref: str,
    files: list[Path],
) -> list[str]:
    """Compare publishable files with origin/base, independent of checkouts."""
    changed: list[str] = []
    for path in files:
        rel = str(path.relative_to(skill_dir)).replace(os.sep, "/")
        target_data = git_show_bytes(repo, ref, f"{prefix}/{skill}/{rel}")
        src_data = normalize(path.read_bytes())
        if target_data is None or normalize(target_data) != src_data:
            changed.append(rel)
    old = read_manifest_git(repo, ref, prefix, skill)
    old_paths = {x.get("path") for x in old.get("files", []) if x.get("path")}
    new_paths = {str(p.relative_to(skill_dir)).replace(os.sep, "/") for p in files}
    return sorted(set(changed + sorted(old_paths - new_paths)))


def changed_files(skill_dir: Path, target_dir: Path, files: list[Path]) -> list[str]:
    changed: list[str] = []
    for path in files:
        rel = path.relative_to(skill_dir)
        dst = target_dir / rel
        src_data = normalize(path.read_bytes())
        if normalized_target_bytes(dst) != src_data:
            changed.append(str(rel).replace(os.sep, "/"))
    old = read_manifest(target_dir)
    old_paths = {x.get("path") for x in old.get("files", []) if x.get("path")}
    new_paths = {str(p.relative_to(skill_dir)).replace(os.sep, "/") for p in files}
    removed = sorted(old_paths - new_paths)
    return sorted(set(changed + removed))


def git(repo: Path, *args: str, check: bool = True) -> subprocess.CompletedProcess:
    cmd = [
        "git",
        "-c",
        "user.name=Devin",
        "-c",
        "user.email=158243242+devin-ai-integration[bot]@users.noreply.github.com",
        "-C",
        str(repo),
    ] + list(args)
    result = subprocess.run(cmd, capture_output=True, text=True, timeout=600)
    if check and result.returncode != 0:
        raise RuntimeError((result.stderr or result.stdout).strip())
    return result


def gh_json(args: list[str]) -> list[dict]:
    result = subprocess.run(["gh"] + args, capture_output=True, text=True, timeout=120)
    if result.returncode != 0:
        return []
    try:
        return json.loads(result.stdout or "[]")
    except json.JSONDecodeError:
        return []


def open_sync_pr(github: str) -> dict | None:
    rows = gh_json(
        [
            "pr",
            "list",
            "-R",
            github,
            "--state",
            "open",
            "--limit",
            "100",
            "--json",
            "number,title,headRefName,url",
        ]
    )
    for row in rows:
        if row.get("headRefName", "").startswith("devin/skills-sync-"):
            return row
    return None


def copy_skill(skill_dir: Path, target_root: Path, skill: str, files: list[Path]) -> int:
    target_dir = target_root / skill
    target_dir.mkdir(parents=True, exist_ok=True)
    new_rel = {str(p.relative_to(skill_dir)).replace(os.sep, "/") for p in files}
    old = read_manifest(target_dir)
    removed = 0
    for entry in old.get("files", []):
        rel = entry.get("path")
        if rel and rel not in new_rel:
            victim = target_dir / rel
            if victim.exists() and victim.is_file():
                victim.unlink()
                removed += 1
    for src in files:
        rel = src.relative_to(skill_dir)
        dst = target_dir / rel
        dst.parent.mkdir(parents=True, exist_ok=True)
        data = normalize(src.read_bytes())
        if normalized_target_bytes(dst) != data:
            dst.write_bytes(data)
        mode = src.stat().st_mode
        if mode & stat.S_IXUSR:
            dst.chmod(dst.stat().st_mode | stat.S_IXUSR)
    manifest = manifest_for(skill_dir, files)
    (target_dir / MANIFEST).write_text(
        json.dumps(manifest, indent=2, sort_keys=True) + "\n", encoding="utf-8"
    )
    return removed


def lint_public_sources(roaming: Path, repo: Path, skills: list[str]) -> None:
    if not skills:
        return
    ruff = shutil.which("ruff")
    cfg = repo / "pyproject.toml"
    if not ruff or not cfg.exists():
        return
    dirs = [str(roaming / skill) for skill in skills]
    for args in (["check", "--config", str(cfg), "--fix"], ["format", "--config", str(cfg)]):
        subprocess.run([ruff] + args + dirs, capture_output=True, text=True, timeout=300)
    result = subprocess.run(
        [ruff, "check", "--config", str(cfg)] + dirs, capture_output=True, text=True, timeout=180
    )
    if result.returncode != 0:
        raise RuntimeError("public lint gate failed:\n" + (result.stdout or result.stderr)[-4000:])


def sync_items(
    target_name: str, target: dict, items: list[dict], roaming: Path, dry_run: bool, auto: bool
) -> dict:
    if not items:
        return {"target": target_name, "changed": [], "pr": None, "note": "no drift"}
    if dry_run:
        return {
            "target": target_name,
            "changed": [x["skill"] for x in items],
            "pr": None,
            "note": "dry-run",
        }
    existing = open_sync_pr(target["github"])
    if auto and existing:
        return {
            "target": target_name,
            "changed": [x["skill"] for x in items],
            "pr": existing.get("url"),
            "note": "open sync PR exists; waiting for it to merge",
        }

    repo = Path(target["repo"])
    base = target.get("base", "main")
    print(f"{target_name}: fetch origin/{base}")
    git(repo, "fetch", "origin", base)
    stamp = time.strftime("%Y%m%d-%H%M%S")
    branch = f"devin/skills-sync-{target_name}-{stamp}"
    wt = Path(tempfile.mkdtemp(prefix=f"skills-sync-{target_name}-"))
    git(repo, "worktree", "remove", str(wt), "--force", check=False)
    shutil.rmtree(wt, ignore_errors=True)
    git(repo, "worktree", "add", str(wt), "-b", branch, f"origin/{base}")
    try:
        copied = []
        prefix = Path(target.get("prefix", ".devin/skills"))
        for item in items:
            skill = item["skill"]
            files = [roaming / skill / rel for rel in item["publishable_rel"]]
            removed = copy_skill(roaming / skill, wt / prefix, skill, files)
            copied.append(skill + (f"(-{removed} stale)" if removed else ""))
        rels = [str(prefix / item["skill"]) for item in items]
        git(wt, "add", *rels)
        if (
            subprocess.run(
                ["git", "-C", str(wt), "diff", "--cached", "--quiet"], timeout=60
            ).returncode
            == 0
        ):
            return {"target": target_name, "changed": [], "pr": None, "note": "no material diff"}
        skills = [item["skill"] for item in items]
        msg = (
            "feat(skills): sync roaming Devin skills\n\n"
            + "\n".join("- " + s for s in skills)
            + "\n\nGenerated with [Devin](https://devin.ai)\n\n"
            "Co-Authored-By: Devin <158243242+devin-ai-integration[bot]@users.noreply.github.com>"
        )
        git(wt, "commit", "-m", msg)
        git(wt, "push", "-u", "origin", branch)
        title = "feat(skills): sync roaming Devin skills"
        if len(skills) <= 3:
            title += " — " + ", ".join(skills)
        else:
            title += f" — {len(skills)} skills"
        body = (
            "## Summary\n\nSynced the publishable text/source subset of roaming Devin skills.\n\n"
            + "\n".join("- `" + s + "`" for s in skills)
            + "\n\nRuntime output, caches, binary artifacts, and secret-looking files are excluded by the sync tool.\n\n"
            "Generated with [Devin](https://devin.ai)"
        )
        pr = subprocess.run(
            [
                "gh",
                "pr",
                "create",
                "-R",
                target["github"],
                "--base",
                base,
                "--head",
                branch,
                "--title",
                title,
                "--body",
                body,
            ],
            capture_output=True,
            text=True,
            timeout=120,
        )
        if pr.returncode != 0:
            raise RuntimeError("gh pr create failed: " + (pr.stderr or pr.stdout).strip())
        url = pr.stdout.strip().splitlines()[-1]
        merge_cmd = [
            "gh",
            "pr",
            "merge",
            url.rsplit("/", 1)[-1],
            "-R",
            target["github"],
            "--squash",
            "--delete-branch",
        ]
        merge_mode = target.get("merge", "auto")
        if merge_mode != "immediate":
            merge_cmd.insert(4, "--auto")
        merge = subprocess.run(merge_cmd, capture_output=True, text=True, timeout=120)
        if merge.returncode == 0:
            note = "merged" if merge_mode == "immediate" else "auto-merge armed"
        else:
            note = "PR opened; merge not completed: " + (merge.stderr or merge.stdout).strip()[:240]
        return {"target": target_name, "changed": skills, "pr": url, "note": note}
    finally:
        git(repo, "worktree", "remove", str(wt), "--force", check=False)
        shutil.rmtree(wt, ignore_errors=True)


def discover(roaming: Path) -> list[str]:
    return sorted(
        d.name
        for d in roaming.iterdir()
        if d.is_dir() and not d.name.startswith(".") and (d / "SKILL.md").exists()
    )


def build_inventory(
    roaming: Path, policy: dict, selected: list[str] | None = None
) -> tuple[list[dict], dict]:
    public_skills = set(policy.get("public_skills", []))
    private_skills = set(policy.get("private_skills", []))
    dual_skills = set(policy.get("dual_skills", []))
    blocked_skills = set(policy.get("blocked_skills", []))
    skills = selected or discover(roaming)
    inventory: list[dict] = []
    totals = {"skills": 0, "public": 0, "private": 0, "blocked": 0, "skipped_files": 0}
    for skill in skills:
        skill_dir = roaming / skill
        if not skill_dir.is_dir():
            continue
        files, skipped = iter_publishable_files(skill_dir)
        sensitive_regex = PUBLIC_SENSITIVE
        custom_sensitive = policy.get("public_sensitive_regex")
        if custom_sensitive:
            try:
                sensitive_regex = re.compile(custom_sensitive, re.IGNORECASE)
            except re.error:
                pass
        secret_hits, public_sensitive_files = scan_skill(skill_dir, files, sensitive_regex)
        manifest = manifest_for(skill_dir, files)
        rels = [x["path"] for x in manifest["files"]]
        route = policy.get("default_target", "private")
        reason = "default-private"
        if skill in public_skills:
            route, reason = "public", "explicit-public"
        if skill in private_skills:
            route, reason = "private", "explicit-private"
        if public_sensitive_files and route == "public":
            route, reason = "private", "public-sensitive-markers"
        if secret_hits or skill in blocked_skills:
            route, reason = "blocked", "secret-scan" if secret_hits else "explicit-blocked"
        item = {
            "skill": skill,
            "route": route,
            "dual": skill in dual_skills,
            "reason": reason,
            "publishable_rel": rels,
            "publishable_count": len(rels),
            "skipped_count": len(skipped),
            "secret_rules": sorted({x["rule"] for x in secret_hits}),
            "secret_files": sorted({x["file"] for x in secret_hits}),
            "public_sensitive_count": len(public_sensitive_files),
        }
        inventory.append(item)
        totals["skills"] += 1
        totals[route] = totals.get(route, 0) + 1
        totals["skipped_files"] += len(skipped)
    return inventory, totals


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("skills", nargs="*", help="optional skill names; default is all")
    parser.add_argument("--all", action="store_true", help="scan all roaming skills")
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--auto", action="store_true", help="unattended mode: dedupe open sync PRs")
    parser.add_argument("--roaming", type=Path, default=default_roaming())
    parser.add_argument("--policy", type=Path, default=policy_path())
    parser.add_argument(
        "--report",
        type=Path,
        default=Path.home() / ".local" / "state" / APP_NAME / "last-report.json",
    )
    args = parser.parse_args()

    process_lock = acquire_process_lock()
    if process_lock is False:
        print(json.dumps({"note": "another devin-skills-sync process is active", "skipped": True}))
        return 0

    roaming = args.roaming
    if not roaming.is_dir():
        eprint("roaming skills dir not found:", roaming)
        return 2
    policy = load_policy(args.policy)
    selected = args.skills or None
    if not selected and not args.all:
        args.all = True
    inventory, totals = build_inventory(roaming, policy, selected)

    targets = policy["targets"]
    by_target: dict[str, list[dict]] = {"public": [], "private": []}
    blocked = []
    misrouted_public = []
    # Measure drift against origin/base rather than a possibly dirty/stale
    # checkout. Checkouts are read-only here; worktrees are the write surface.
    for target in targets.values():
        git(Path(target["repo"]), "fetch", "origin", target.get("base", "main"), check=False)
    for item in inventory:
        if item["route"] == "blocked":
            blocked.append(item)
            continue
        if not item["publishable_rel"]:
            continue
        route_names = [item["route"]]
        if item["route"] == "public" and item.get("dual"):
            route_names.append("private")
        files = [roaming / item["skill"] / rel for rel in item["publishable_rel"]]
        for route_name in route_names:
            target = targets[route_name]
            changed = changed_files_git(
                roaming / item["skill"],
                Path(target["repo"]),
                target.get("prefix", ".devin/skills"),
                item["skill"],
                "origin/" + target.get("base", "main"),
                files,
            )
            item.setdefault("changed_files_by_target", {})[route_name] = changed
            item["changed_files"] = changed
            if changed:
                by_target[route_name].append(item)
        if item["route"] == "private":
            public_target = targets["public"]
            public_rel = (
                public_target.get("prefix", ".devin/skills") + "/" + item["skill"] + "/SKILL.md"
            )
            public_copy_exists = (
                git_show_bytes(
                    Path(public_target["repo"]),
                    "origin/" + public_target.get("base", "main"),
                    public_rel,
                )
                is not None
            )
            if public_copy_exists and item["reason"] in {
                "public-sensitive-markers",
                "default-private",
                "explicit-private",
            }:
                misrouted_public.append(item["skill"])

    public_skills = [x["skill"] for x in by_target["public"]]
    if not args.dry_run:
        try:
            lint_public_sources(roaming, Path(targets["public"]["repo"]), public_skills)
        except RuntimeError as exc:
            eprint(str(exc))
            return 3

    results = []
    for target_name in ("public", "private"):
        results.append(
            sync_items(
                target_name,
                targets[target_name],
                by_target[target_name],
                roaming,
                args.dry_run,
                args.auto,
            )
        )

    report = {
        "ts": int(time.time()),
        "roaming": str(roaming),
        "totals": totals,
        "results": results,
        "blocked": [
            {"skill": x["skill"], "rules": x["secret_rules"], "files": x["secret_files"]}
            for x in blocked
        ],
        "misrouted_public_existing": sorted(misrouted_public),
        "inventory": [
            {k: v for k, v in x.items() if k != "publishable_rel"}
            | {"publishable_count": x["publishable_count"]}
            for x in inventory
        ],
    }
    _ = process_lock  # keep the flock handle alive until process exit
    args.report.parent.mkdir(parents=True, exist_ok=True)
    args.report.write_text(json.dumps(report, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    print(
        json.dumps(
            {
                "totals": totals,
                "results": results,
                "blocked_count": len(blocked),
                "misrouted_public_existing_count": len(set(misrouted_public)),
                "report": str(args.report),
            },
            indent=2,
        )
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
