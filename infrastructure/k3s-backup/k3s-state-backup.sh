#!/usr/bin/env bash
# k3s datastore backup — SQLite (kine) edition.
#
# Why this exists:
#   The cluster migrated from etcd to the embedded SQLite/kine datastore on
#   2026-07-22 (data-dir: /srv/.../omv-ai-cluster/data, db/state.db + kine.sock).
#   The etcd-snapshot-schedule-cron in /etc/rancher/k3s/config.yaml is inert on
#   a SQLite datastore — no snapshots have been produced since Jul 22.
#
#   This script produces a consistent hot backup instead:
#     - VACUUM INTO of state.db to a temp name, quick_check, then
#       atomic rename (a failed run leaves no fresh-looking partial file).
#       VACUUM INTO is used instead of .backup because kine's state.db is
#       ~98% freelist pages — .backup copied all 1.5GB page-for-page and
#       routinely exceeded even the 60min timeout under disk contention,
#       while VACUUM INTO rebuilds only live pages (~35MB, <1s observed).
#     - tar of server/{cred,tls,manifests,token,agent-token,etc} encrypted
#       with openssl AES-256 (key: /root/.k3s-backup-key, host-only, 0600) —
#       the tar contains TLS private keys + the secrets-encryption keys, so
#       it is never stored or uploaded in plaintext
#     - rclone copy to Cloudflare R2 datalake-bucket/k3s-state/ (off-site)
#   Output lands in Backups/k3s-db/ where the omv-backup-verify CronJob
#   checks freshness (<2h SLO). Runs hourly via k3s-state-backup.timer.
#
# Source-of-truth: cloudless.gr repo, infrastructure/k3s-backup/
#   rclone remote "r2" is configured at /root/.config/rclone/rclone.conf.
#   NOTE: the retired k3s-snapshot-mirror (rsync --delete into snapshots/)
#   was disabled+removed 2026-10-15 — it must never be re-enabled against
#   this destination dir.

set -euo pipefail

DATA_DIR="/srv/dev-disk-by-uuid-fa6231ab-eae7-40ea-a4b6-400f767a89d7/omv-ai-cluster/data/server"
DST="/srv/dev-disk-by-uuid-fa6231ab-eae7-40ea-a4b6-400f767a89d7/Backups/k3s-db/snapshots"
LOG="/var/log/k3s-state-backup.log"
KEYFILE="/root/.k3s-backup-key"
KEEP=48   # 48 hourly state.db backups + 48 config tars
STAMP="$(date -u '+%Y-%m-%dT%H:%M:%SZ')"
TS="$(date -u '+%Y%m%d-%H%M%S')"
EPOCH_START="$(date +%s)"
RC=0
BACKUP_OK=0
ENC_OK=0
UPLOAD_OK=0
TMP_DB="${DST}/.k3s-state-${TS}.db.tmp"
TMP_DB_JOURNAL="${TMP_DB}-journal"
ENC_TMP="${DST}/.k3s-server-config-${TS}.tar.gz.enc.tmp"
ENC_FINAL="${DST}/k3s-server-config-${TS}.tar.gz.enc"

# systemd SIGTERM on TimeoutStartSec kills the whole cgroup before the
# in-block cleanup runs — without this trap every timed-out run leaves a
# multi-GB .tmp (+ -journal) behind (observed 2026-12-08: ~7GB of orphans
# accumulating while runs repeatedly died at the 30min timeout).
cleanup_tmps() {
  rm -f "${TMP_DB}" "${TMP_DB_JOURNAL}" "${ENC_TMP}"
}
trap cleanup_tmps EXIT INT TERM

{
  echo "[${STAMP}] === k3s-state-backup start ==="
  install -d -m 0700 -o root -g root "${DST}"

  # Reap temp files orphaned by previously killed runs. -mmin +60 guards
  # against deleting the temp of a concurrently running instance.
  find "${DST}" -maxdepth 1 \( -name '.k3s-state-*.db.tmp*' \
      -o -name '.k3s-server-config-*.enc.tmp*' \) -mmin +60 -delete

  # 1) Consistent online backup of the SQLite datastore — temp file first,
  #    quick_check, then atomic rename so a failed/partial backup can
  #    never look fresh to the watchdog. VACUUM INTO takes a single read
  #    snapshot (WAL mode: does not block kine writers) and emits a
  #    compacted image; quick_check still catches structural damage.
  #    Retried because a burst of writer commits can force
  #    SQLITE_BUSY_SNAPSHOT mid-vacuum.
  rm -f "${TMP_DB}" "${TMP_DB_JOURNAL}"
  VACUUM_OK=0
  for attempt in 1 2 3 4 5; do
    if sqlite3 "${DATA_DIR}/db/state.db" "VACUUM INTO '${TMP_DB}';" 2>/dev/null; then
      VACUUM_OK=1
      break
    fi
    echo "[${STAMP}] NOTE: VACUUM INTO attempt ${attempt} failed — retrying in 15s"
    sleep 15
    rm -f "${TMP_DB}" "${TMP_DB_JOURNAL}"
  done
  if [ "${VACUUM_OK}" = "1" ] \
     && [ "$(sqlite3 "${TMP_DB}" 'PRAGMA quick_check;' 2>/dev/null)" = "ok" ]; then
    mv "${TMP_DB}" "${DST}/k3s-state-${TS}.db"
    BACKUP_OK=1
    echo "[${STAMP}] state.db -> k3s-state-${TS}.db $(stat -c %s "${DST}/k3s-state-${TS}.db") bytes (vacuumed, quick_check ok)"
  else
    rm -f "${TMP_DB}" "${TMP_DB_JOURNAL}"
    echo "[${STAMP}] ERROR: state.db backup failed — no file produced"
    RC=1
  fi

  # 2) Config/identity material — encrypted before it touches disk as .enc.
  #    The plaintext tar exists only as openssl's stdin.
  if [ -f "${KEYFILE}" ]; then
    # Write to .tmp then atomic rename — a killed run must not leave a
    # partial .enc that rclone could mistake for a fresh artifact.
    rm -f "${ENC_TMP}"
    if tar -czf - -C "${DATA_DIR}" cred tls manifests token agent-token etc 2>/dev/null \
        | openssl enc -aes-256-cbc -pbkdf2 -salt -pass "file:${KEYFILE}" \
            -out "${ENC_TMP}"; then
      mv "${ENC_TMP}" "${ENC_FINAL}"
      ENC_OK=1
      echo "[${STAMP}] server config -> k3s-server-config-${TS}.tar.gz.enc (aes-256-cbc)"
    else
      rm -f "${ENC_TMP}"
      echo "[${STAMP}] ERROR: config tar pipeline failed — partial .enc removed"
      RC=1
    fi
  else
    echo "[${STAMP}] ERROR: ${KEYFILE} missing — skipping config backup (no plaintext fallback)"
    RC=1
  fi

  # 3) Off-site sync -> Cloudflare R2 datalake-bucket/k3s-state/, then
  #    prune remote objects older than the retention window so off-site
  #    storage stays bounded like the local copy.
  if command -v rclone >/dev/null 2>&1; then
    rclone copy "${DST}" "r2:datalake-bucket/k3s-state" \
      --include "k3s-state-*.db" --include "k3s-server-config-*.enc" \
      --max-age 2h --s3-upload-cutoff 64M --transfers 2 --low-level-retries 3 \
      --log-level INFO --log-file "${LOG}.rclone" \
      && UPLOAD_OK=1 \
      || { echo "[${STAMP}] ERROR: rclone off-site sync failed"; RC=1; }
    # Remote prune is gated per artifact on a fresh local backup AND a
    # successful upload this run — a local outage, persistent upload
    # failure, or a failed config tar must never drain the off-site copy
    # of the artifact that did not get replaced.
    if [ "${BACKUP_OK}" = "1" ] && [ "${UPLOAD_OK}" = "1" ]; then
      rclone delete "r2:datalake-bucket/k3s-state" \
        --include "k3s-state-*.db" --min-age 48h \
        --log-level INFO --log-file "${LOG}.rclone" \
        || { echo "[${STAMP}] ERROR: rclone remote prune (.db) failed"; RC=1; }
    else
      echo "[${STAMP}] NOTE: remote .db prune skipped — no fresh uploaded backup"
    fi
    if [ "${ENC_OK}" = "1" ] && [ "${UPLOAD_OK}" = "1" ]; then
      rclone delete "r2:datalake-bucket/k3s-state" \
        --include "k3s-server-config-*.enc" --min-age 48h \
        --log-level INFO --log-file "${LOG}.rclone" \
        || { echo "[${STAMP}] ERROR: rclone remote prune (.enc) failed"; RC=1; }
    else
      echo "[${STAMP}] NOTE: remote .enc prune skipped — no fresh uploaded config archive"
    fi
  else
    echo "[${STAMP}] ERROR: rclone not found — no off-site copy possible"
    RC=1
  fi

  # 4) Retention (find is exit-safe on empty dirs; ls+pipefail is not).
  find "${DST}" -maxdepth 1 -name 'k3s-state-*.db' -printf '%T@ %p\n' 2>/dev/null \
    | sort -rn | tail -n +$((KEEP+1)) | cut -d' ' -f2- | xargs -r rm -f
  find "${DST}" -maxdepth 1 -name 'k3s-server-config-*.enc' -printf '%T@ %p\n' 2>/dev/null \
    | sort -rn | tail -n +$((KEEP+1)) | cut -d' ' -f2- | xargs -r rm -f

  echo "[${STAMP}] === k3s-state-backup done (rc=${RC}, elapsed=$(( $(date +%s) - EPOCH_START ))s) ==="
  exit "${RC}"
} >> "${LOG}" 2>&1
