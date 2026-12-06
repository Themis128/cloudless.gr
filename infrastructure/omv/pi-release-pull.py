#!/usr/bin/env python3
"""pi-release-pull.py — load-guarded pull of Next standalone from R2.

Port of pi-release-pull.sh.

Reads desired.json via the orchestrator Worker (or R2 S3 API), downloads the
tarball when load is low, promotes hostPath symlink, restarts cloudless-app.

Env file: /etc/cloudless/pi-release-pull.env (mode 600)
  DEPLOY_ORCHESTRATOR_URL   e.g. https://pi-deploy-orchestrator.<acct>.workers.dev
  DEPLOY_ORCHESTRATOR_TOKEN
  LOAD1_MAX                 default 6
  IOWAIT_MAX_PCT            default 40 (0 disables iowait check)
Optional S3 fallback (only if orchestrator /artifact is unavailable):
  CF_ACCOUNT_ID CF_R2_ACCESS_KEY_ID CF_R2_SECRET_ACCESS_KEY R2_BUCKET

Tracking: every line is key=value; also POST /agent-event when URL is set.
"""

import json
import os
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import UTC, datetime
from pathlib import Path

ENV_FILE = Path(os.environ.get("ENV_FILE", "/etc/cloudless/pi-release-pull.env"))


def load_env(path: Path) -> None:
    if not path.is_file():
        return
    for line in path.read_text().splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        os.environ.setdefault(k.strip(), v.strip().strip('"').strip("'"))


load_env(ENV_FILE)
env = os.environ.get

LOG_TAG = "pi-release-pull"
STANDALONE = env("STANDALONE_HOSTPATH", "/home/tbaltzakis/cloudless-standalone")
RELEASES = str(Path(STANDALONE).parent / "cloudless-releases")
OWNER = env("OMV_OWNER", "tbaltzakis")
NS = env("K3S_NAMESPACE", "cloudless")
DEP = env("K3S_DEPLOYMENT", "cloudless-app")
BUCKET = env("R2_BUCKET", "cloudless-pi-releases")
LOAD1_MAX = float(env("LOAD1_MAX", "6"))
IOWAIT_MAX_PCT = int(env("IOWAIT_MAX_PCT", "40"))
ENDPOINT = env("R2_ENDPOINT", f"https://{env('CF_ACCOUNT_ID', '')}.r2.cloudflarestorage.com")

DEPLOY_ORCHESTRATOR_URL = env("DEPLOY_ORCHESTRATOR_URL", "")
DEPLOY_ORCHESTRATOR_TOKEN = env("DEPLOY_ORCHESTRATOR_TOKEN", "")

# Cloudflare's Browser Integrity Check rejects the default "Python-urllib/x.y"
# User-Agent on *.workers.dev with HTTP 403 (error code 1010) before the
# orchestrator Worker ever runs. curl (used by the old pi-release-pull.sh) was
# allowed, so every request here must send an explicit, non-default UA.
USER_AGENT = env("PI_RELEASE_PULL_USER_AGENT", "pi-release-pull/1.0 (+cloudless.gr omv)")


def log(msg: str) -> None:
    print(f"[{LOG_TAG}] {msg}")
    subprocess.run(["logger", "-t", LOG_TAG, msg], check=False, capture_output=True)


def track(**kvs: str) -> None:
    ts = datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
    log(" ".join([f"ts={ts}", *[f"{k}={v}" for k, v in kvs.items()]]))
    if DEPLOY_ORCHESTRATOR_URL and DEPLOY_ORCHESTRATOR_TOKEN:
        try:
            req = urllib.request.Request(
                f"{DEPLOY_ORCHESTRATOR_URL.rstrip('/')}/agent-event",
                data=json.dumps(kvs).encode(),
                headers={
                    "Authorization": f"Bearer {DEPLOY_ORCHESTRATOR_TOKEN}",
                    "content-type": "application/json",
                    "User-Agent": USER_AGENT,
                },
                method="POST",
            )
            urllib.request.urlopen(req, timeout=8)
        except Exception:
            pass


def need(key: str) -> str:
    val = env(key, "")
    if not val:
        log(f"missing env {key}")
        sys.exit(1)
    return val


def run(*args: str, check: bool = True) -> subprocess.CompletedProcess[str]:
    """Run a command, aborting on failure like the original shell's `set -e`.

    Pass check=False only where pi-release-pull.sh deliberately tolerated
    failure (`|| true`); every other non-zero exit stops the promote before it
    can reach the symlink flip / rollout with a half-unpacked tree.
    """
    r = subprocess.run(list(args), capture_output=True, text=True, check=False)
    if check and r.returncode != 0:
        err = (r.stderr or r.stdout or "").strip().splitlines()
        track(
            event="error",
            reason="cmd_failed",
            rc=str(r.returncode),
            cmd=" ".join(args)[:200],
            stderr=(err[-1] if err else "")[:300],
        )
        sys.exit(r.returncode or 1)
    return r


def http_download(url: str, dest: Path, timeout: int) -> str:
    """Stream an authenticated GET to `dest` in chunks (curl -f -o equivalent).

    Never holds the whole body in memory: release tarballs can be hundreds of
    MB and the Pi has little RAM headroom. Returns the HTTP status (or "000");
    on any failure the partial file is removed.
    """
    req = urllib.request.Request(
        url,
        headers={
            "Authorization": f"Bearer {DEPLOY_ORCHESTRATOR_TOKEN}",
            "User-Agent": USER_AGENT,
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp, dest.open("wb") as f:
            shutil.copyfileobj(resp, f, length=1024 * 1024)
            return str(resp.status)
    except urllib.error.HTTPError as e:
        dest.unlink(missing_ok=True)
        return str(e.code)
    except Exception:
        dest.unlink(missing_ok=True)
        return "000"


def http_get(url: str, timeout: int, auth: bool = False) -> tuple[str, bytes]:
    headers = {"User-Agent": USER_AGENT}
    if auth:
        headers["Authorization"] = f"Bearer {DEPLOY_ORCHESTRATOR_TOKEN}"
    req = urllib.request.Request(url, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return str(resp.status), resp.read()
    except urllib.error.HTTPError as e:
        return str(e.code), e.read()
    except Exception:
        return "000", b""


need("DEPLOY_ORCHESTRATOR_URL")
need("DEPLOY_ORCHESTRATOR_TOKEN")

load1 = float(Path("/proc/loadavg").read_text().split()[0])
iowait_pct = 0
if IOWAIT_MAX_PCT != 0 and shutil.which("mpstat"):
    r = run("mpstat", "1", "1", check=False)
    for line in (r.stdout or "").splitlines():
        if "Average:" in line:
            cols = line.split()
            if cols[-1].replace(".", "").isdigit():
                iowait_pct = int(float(cols[-2]))

load_high = load1 > LOAD1_MAX
io_high = IOWAIT_MAX_PCT > 0 and iowait_pct > IOWAIT_MAX_PCT

code, body = http_get(f"{DEPLOY_ORCHESTRATOR_URL.rstrip('/')}/desired", 15, auth=True)
if code == "404":
    track(event="noop_no_desired")
    sys.exit(0)
if code != "200":
    track(event="error", reason="desired_http", http=code)
    sys.exit(1)

try:
    desired = json.loads(body)
except json.JSONDecodeError:
    track(event="error", reason="bad_desired")
    sys.exit(1)

SHA = desired.get("sha", "")
ARTIFACT_KEY = desired.get("artifactKey", "")
WF_ID = desired.get("workflowInstanceId") or ""
SHA12 = SHA[:12]

if not SHA or not ARTIFACT_KEY:
    track(event="error", reason="bad_desired")
    sys.exit(1)

standalone_path = Path(STANDALONE)
# A symlink whose target was deleted still resolves — requires exists() so a
# dangling link is not mistaken for a live release.
CURRENT = (
    standalone_path.resolve().name
    if standalone_path.is_symlink() and standalone_path.exists()
    else ""
)
# forceRebuild: same-SHA redeploy requested (e.g. build-time NEXT_PUBLIC_* env
# changed after the SHA first went live) — pull + re-extract instead of noop.
# desired.json keeps forceRebuild until the next trigger, so forced runs are
# deduped per workflowInstanceId (.done on promote, .tries capped at 3) —
# otherwise every pull-timer tick would reinstall + restart production.
FORCE = bool(desired.get("forceRebuild"))
MARKER_ID = "".join(
    c for c in str(WF_ID or desired.get("githubRunId") or "manual") if c.isalnum() or c in ".-_"
)
FORCED_DONE = Path(RELEASES) / f".forced-{MARKER_ID}.done"
FORCED_TRIES = Path(RELEASES) / f".forced-{MARKER_ID}.tries"
# CURRENT may be "<sha12>-f<id>" after a forced deploy — compare the base.
live_base = CURRENT.split("-")[0] if CURRENT else ""
if live_base == SHA12 and (not FORCE or FORCED_DONE.exists()):
    track(event="noop_already_live", sha12=SHA12, workflowInstanceId=WF_ID)
    sys.exit(0)

force_tries = 0
if FORCE:
    if FORCED_TRIES.exists():
        try:
            force_tries = int(FORCED_TRIES.read_text().strip() or "0")
        except (OSError, ValueError):
            force_tries = 3
    if force_tries >= 3:
        track(
            event="noop_forced_exhausted",
            sha12=SHA12,
            workflowInstanceId=WF_ID,
        )
        sys.exit(0)

if load_high or io_high:
    track(
        event="skip_load_high",
        sha12=SHA12,
        load1=str(load1),
        iowait_pct=str(iowait_pct),
        want=SHA12,
        current=CURRENT or "none",
        workflowInstanceId=WF_ID,
    )
    sys.exit(0)

if FORCE:
    run(
        "sudo",
        "sh",
        "-c",
        f"mkdir -p {RELEASES} && printf %s '{force_tries + 1}' > '{FORCED_TRIES}'",
    )

track(
    event="pull_start",
    sha12=SHA12,
    artifactKey=ARTIFACT_KEY,
    workflowInstanceId=WF_ID,
    githubRunId=str(desired.get("githubRunId") or ""),
)

TMP = Path(f"/tmp/cloudless-pull-{SHA12}")
TAR = TMP / "release.tar.zst"
shutil.rmtree(TMP, ignore_errors=True)
TMP.mkdir(parents=True)

# Prefer authenticated orchestrator download (no R2 keys on omv).
key_q = urllib.parse.quote(ARTIFACT_KEY, safe="/")
code = http_download(f"{DEPLOY_ORCHESTRATOR_URL.rstrip('/')}/artifact?key={key_q}", TAR, 600)
if code.startswith("2") and TAR.is_file() and TAR.stat().st_size > 0:
    track(event="download_via_orchestrator", sha12=SHA12, artifactKey=ARTIFACT_KEY)
elif env("CF_R2_ACCESS_KEY_ID") and env("CF_R2_SECRET_ACCESS_KEY") and env("CF_ACCOUNT_ID"):
    if not shutil.which("rclone"):
        track(event="error", reason="rclone_missing", sha12=SHA12)
        sys.exit(1)
    r = run(
        "nice",
        "-n",
        "10",
        "ionice",
        "-c2",
        "-n7",
        "rclone",
        "copyto",
        f":s3:{BUCKET}/{ARTIFACT_KEY}",
        str(TAR),
        "--s3-provider",
        "Cloudflare",
        "--s3-access-key-id",
        env("CF_R2_ACCESS_KEY_ID", ""),
        "--s3-secret-access-key",
        env("CF_R2_SECRET_ACCESS_KEY", ""),
        "--s3-endpoint",
        ENDPOINT,
        "--s3-region",
        "auto",
        "--s3-no-check-bucket",
        check=False,
    )
    if r.returncode != 0:
        track(event="error", reason="download_failed", sha12=SHA12, artifactKey=ARTIFACT_KEY)
        sys.exit(1)
    track(event="download_via_r2_s3", sha12=SHA12, artifactKey=ARTIFACT_KEY)
else:
    track(event="error", reason="download_failed", sha12=SHA12, artifactKey=ARTIFACT_KEY)
    sys.exit(1)

# Forced same-SHA redeploys extract to <sha12>-f<id> so the live release dir
# is untouched until the replacement validates — PREV stays a real rollback.
NEW_REL = (
    Path(RELEASES) / f"{SHA12}-f{MARKER_ID}r{force_tries}" if FORCE else Path(RELEASES) / SHA12
)
PREV = os.readlink(STANDALONE) if standalone_path.is_symlink() else ""

run("sudo", "mkdir", "-p", RELEASES)
shutil.rmtree(NEW_REL, ignore_errors=True)
run("sudo", "rm", "-rf", str(NEW_REL))
run("sudo", "mkdir", "-p", str(NEW_REL))
# Unpack with low priority onto SSD-backed home
run(
    "nice",
    "-n",
    "10",
    "ionice",
    "-c2",
    "-n7",
    "sudo",
    "tar",
    "--zstd",
    "-xf",
    str(TAR),
    "-C",
    str(NEW_REL),
)

# Tarball layout: top-level standalone/ static/ public/ BUILD_ID (from pack OUT).
# Never rsync standalone/ into its parent (NEW_REL) — that is a classic infinite
# recursion footgun (dest contains source). Merge via a sibling temp dir instead.
if (NEW_REL / "standalone").is_dir():
    import tempfile

    merge = Path(tempfile.mkdtemp(prefix=f".merge-{SHA12}.", dir=RELEASES))
    run("sudo", "rsync", "-a", f"{NEW_REL}/standalone/", f"{merge}/")
    run("sudo", "rsync", "-a", "--exclude", "standalone", f"{NEW_REL}/", f"{merge}/")
    run("sudo", "rm", "-rf", str(NEW_REL))
    run("sudo", "mv", str(merge), str(NEW_REL))
if (NEW_REL / "static").is_dir():
    run("sudo", "mkdir", "-p", str(NEW_REL / ".next" / "static"))
    # static/ is a sibling of the app root, not a child of itself — safe.
    run("sudo", "rsync", "-a", f"{NEW_REL}/static/", f"{NEW_REL}/.next/static/")
    run("sudo", "rm", "-rf", str(NEW_REL / "static"))
build_id = NEW_REL / "BUILD_ID"
next_build_id = NEW_REL / ".next" / "BUILD_ID"
if build_id.is_file() and not next_build_id.is_file():
    run("sudo", "mkdir", "-p", str(NEW_REL / ".next"))
    run("sudo", "cp", "-a", str(build_id), str(next_build_id))

if (
    not next_build_id.is_file()
    or next_build_id.stat().st_size == 0
    or not (NEW_REL / "server.js").is_file()
):
    track(event="error", reason="missing_build_id_or_server", sha12=SHA12)
    run("sudo", "rm", "-rf", str(NEW_REL))
    shutil.rmtree(TMP, ignore_errors=True)
    sys.exit(1)

next_files = (
    sum(1 for _ in (NEW_REL / ".next").rglob("*") if _.is_file())
    if (NEW_REL / ".next").is_dir()
    else 0
)
if next_files < 10:
    track(event="error", reason="empty_next", sha12=SHA12, next_files=str(next_files))
    run("sudo", "rm", "-rf", str(NEW_REL))
    shutil.rmtree(TMP, ignore_errors=True)
    sys.exit(1)

run("sudo", "chmod", "-R", "a+rX", str(NEW_REL))
run("sudo", "ln", "-sfn", f"cloudless-releases/{NEW_REL.name}", STANDALONE)
run("sudo", "chown", "-h", f"{OWNER}:users", STANDALONE)

KUBECTL = ["sudo", "k3s", "kubectl"]
APP_VER = f"{SHA}-f{MARKER_ID}" if FORCE else SHA
# The symlink already targets NEW_REL, so a failed rollout must NOT abort via
# run()'s sys.exit: that would leave the link on the new SHA while the pod
# still serves the old one, and every later timer tick would then see
# CURRENT == SHA12 and noop_already_live forever (e.g. k3s API 127.0.0.1:6443
# refused under load). Fall through to the rollback path instead, which
# restores PREV so the next tick retries the promote.
rollout_ok = True
for step in (
    (
        *KUBECTL,
        "set",
        "env",
        f"deployment/{DEP}",
        "-n",
        NS,
        f"APP_VERSION={APP_VER}",
        f"NEXT_PUBLIC_APP_VERSION={SHA}",
        "NEXT_PUBLIC_AUTH_PROVIDER=d1",
        "SSM_DISABLED=1",
    ),
    (*KUBECTL, "rollout", "restart", f"deployment/{DEP}", "-n", NS),
    (*KUBECTL, "rollout", "status", f"deployment/{DEP}", "-n", NS, "--timeout=300s"),
):
    r = run(*step, check=False)
    if r.returncode != 0:
        err = (r.stderr or r.stdout or "").strip().splitlines()
        track(
            event="error",
            reason="rollout_failed",
            sha12=SHA12,
            rc=str(r.returncode),
            cmd=" ".join(step)[:200],
            stderr=(err[-1] if err else "")[:300],
        )
        rollout_ok = False
        break

health_ok = False
for _ in range(8 if rollout_ok else 0):
    code, resp_body = http_get("http://127.0.0.1:30300/api/health", 8)
    try:
        d = json.loads(resp_body)
        v = str(d.get("version", ""))
        if d.get("status") == "ok" and (v == APP_VER or (not FORCE and v.startswith(SHA12))):
            health_ok = True
            break
    except json.JSONDecodeError:
        pass
    time.sleep(5)

shutil.rmtree(TMP, ignore_errors=True)

if health_ok:
    if FORCE:
        run("sudo", "touch", str(FORCED_DONE), check=False)
        # Drop superseded attempt dirs of this forced deploy so rollback's
        # newest-dir selection can never pick a rejected attempt.
        for stale in Path(RELEASES).glob(f"{SHA12}-f{MARKER_ID}r*"):
            if stale.is_dir() and stale != NEW_REL:
                run("sudo", "rm", "-rf", str(stale))
    track(event="promote_ok", sha12=SHA12, workflowInstanceId=WF_ID, next_files=str(next_files))
    # prune old releases (keep 5)
    releases = sorted(
        (p for p in Path(RELEASES).iterdir() if p.is_dir() and not p.name.startswith(".merge-")),
        key=lambda p: p.stat().st_mtime,
        reverse=True,
    )
    for old in releases[5:]:
        if f"cloudless-releases/{old.name}" == (
            os.readlink(STANDALONE) if standalone_path.is_symlink() else ""
        ):
            continue
        run("sudo", "rm", "-rf", str(old))
    sys.exit(0)

# rollback
track(event="rollback", sha12=SHA12, prev=PREV or "none", workflowInstanceId=WF_ID)
prev_name = Path(PREV).name if PREV else ""
# PREV is a recorded symlink target — only a different, still-existing dir is
# a real rollback: a pruned target would restore a dangling link, and when the
# link dangled at this same SHA, PREV names NEW_REL itself (restoring it and
# then deleting it below would leave the live link dangling again).
if PREV and prev_name != NEW_REL.name and (Path(RELEASES) / prev_name).is_dir():
    run("sudo", "ln", "-sfn", PREV, STANDALONE)
    run("sudo", "chown", "-h", f"{OWNER}:users", STANDALONE)
    prev_sha = prev_name
    run(
        *KUBECTL,
        "set",
        "env",
        f"deployment/{DEP}",
        "-n",
        NS,
        f"APP_VERSION={prev_sha}",
        f"NEXT_PUBLIC_APP_VERSION={prev_sha}",
    )
    run(*KUBECTL, "rollout", "restart", f"deployment/{DEP}", "-n", NS)
    # The shell tolerated a slow rollback rollout (`|| true`); we exit 1 anyway.
    run(*KUBECTL, "rollout", "status", f"deployment/{DEP}", "-n", NS, "--timeout=180s", check=False)
    # Remove the rejected release dir — a leftover NEW_REL would be picked by
    # `rollback.py previous` (newest-dir selection) on the next manual
    # rollback. Only safe once the symlink was restored to PREV; with no
    # previous release the symlink still targets NEW_REL and deleting it
    # would dangle the live path.
    run("sudo", "rm", "-rf", str(NEW_REL))
sys.exit(1)
