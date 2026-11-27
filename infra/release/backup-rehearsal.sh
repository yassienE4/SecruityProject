#!/usr/bin/env bash
# Failure rehearsal for aegis-backup (#29). Run as root on the VPS while the
# encrypted volume is unlocked and the release is running.
#
# It never touches the B2 repository, the live backup state or the live files:
# it uses a scratch restic repository, scratch state and an independent *copy*
# (not hard links) of the accepted files, all on the encrypted volume, and
# removes them afterwards. The database is only read (pg_dump and a SELECT).
#
# Usage: backup-rehearsal.sh [path to aegis-backup]   (prints an evidence log)
set -euo pipefail
umask 077
BACKUP=${1:-$(dirname "$(readlink -f "$0")")/aegis-backup}
WORK=/srv/aegis-data/backup-rehearsal
[ "$(id -u)" = 0 ] || { echo 'refused: run as root' >&2; exit 1; }
mountpoint -q /srv/aegis-data || { echo 'refused: volume locked' >&2; exit 1; }
rm -rf "$WORK"; install -d -m 0700 "$WORK" "$WORK/state"
trap 'rm -rf "$WORK"' EXIT

openssl rand -base64 48 | tr -d '\n' >"$WORK/password"
printf 'RESTIC_REPOSITORY=%s\nRESTIC_PASSWORD_FILE=%s\n' "$WORK/repo" "$WORK/password" >"$WORK/backup.env"
cp -a /srv/aegis-data/app/private-files "$WORK/files"
export AEGIS_BACKUP_CONF=$WORK/backup.env AEGIS_BACKUP_STATE=$WORK/state \
  AEGIS_BACKUP_FILES=$WORK/files AEGIS_BACKUP_STAGE=$WORK/stage AEGIS_BACKUP_CHECK_SUBSET=100%
backup() { "$BACKUP" "$@"; }
repo() { RESTIC_REPOSITORY=$WORK/repo RESTIC_PASSWORD_FILE=$WORK/password RESTIC_CACHE_DIR=$WORK/state/cache restic "$@"; }
snapshots() { repo snapshots --json | python3 -I -c 'import json,sys; print(len(json.load(sys.stdin)))'; }
success_id() { python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["snapshot_id"])' "$WORK/state/last-success.json"; }
failures=0
result() { # name expected actual
  local verdict=PASS; [ "$2" = "$3" ] || { verdict=FAIL; failures=$((failures + 1)); }
  printf '%-4s %-58s expected=%s actual=%s\n' "$verdict" "$1" "$2" "$3"
}
outcome() { if "$@" >"$WORK/out" 2>&1; then echo ok; else echo refused; fi; }
failed_step() { python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["step"])' "$WORK/state/last-failure.json"; }

echo "aegis-backup rehearsal $(date -u +%FT%TZ) revision $(cat /opt/aegis/current) restic $(restic version | cut -d' ' -f2)"
repo init -q

# Expiry: a 40-day-old snapshot must be forgotten by the next run.
mkdir "$WORK/old"; echo synthetic >"$WORK/old/x"
repo backup -q --host aegis-vps --tag aegis --time "$(date -u -d '40 days ago' '+%F %T')" "$WORK/old"
# Orphan/quarantine: bytes on disk without a CLEAN, undeleted row.
head -c 4096 /dev/urandom >"$WORK/files/$(openssl rand -hex 24)"

result 'baseline run succeeds' ok "$(outcome backup run)"
first=$(success_id)
result 'expired 40-day snapshot forgotten (one snapshot left)' 1 "$(snapshots)"
manifest_rows=$(repo dump -q latest "$WORK/stage/manifest.tsv" | wc -l)
stored_files=$(repo ls latest "$WORK/stage/files" | grep -c "$WORK/stage/files/")
result 'snapshot holds exactly the manifest files' "$manifest_rows" "$stored_files"
excluded=$(repo dump -q latest "$WORK/stage/meta.json" | python3 -I -c 'import json,sys; print(json.load(sys.stdin)["excluded_files"])')
result 'orphan/unaccepted bytes excluded' 1 "$excluded"
result 'status reports a fresh verified backup' ok "$(outcome backup status)"
result 'status STALE when older than the RPO limit' refused "$(AEGIS_BACKUP_MAX_AGE_HOURS=0 outcome backup status)"

# Decryptability: restore with the repository key and re-verify every hash.
repo restore -q latest --target "$WORK/restore"
restored=$WORK/restore$WORK/stage
verified=$(cd "$restored" && awk -F'\t' '{print $2"  files/"$1}' manifest.tsv | sha256sum -c --quiet - >/dev/null 2>&1 && echo ok || echo mismatch)
result 'restored files match manifest hashes' ok "$verified"
result 'restored dump is a valid pg_restore archive' ok \
  "$(outcome sh -c "aegis compose exec -T postgres pg_restore -l <'$restored/database.dump'")"
openssl rand -base64 48 >"$WORK/wrong"
result 'wrong repository password cannot decrypt' refused \
  "$(outcome env RESTIC_PASSWORD_FILE="$WORK/wrong" RESTIC_REPOSITORY="$WORK/repo" restic cat config)"
victim=$(head -1 "$restored/manifest.tsv" | cut -f1)
rm -rf "$WORK/restore"

# Missing and corrupt accepted files fail the run and never replace the success record.
mv "$WORK/files/$victim" "$WORK/held"
result 'missing accepted file fails the run' refused "$(outcome backup run)"
result '  failure recorded at step' files "$(failed_step)"
result '  last success unchanged' "$first" "$(success_id)"
result '  status reports the failure' refused "$(outcome backup status)"
mv "$WORK/held" "$WORK/files/$victim"
printf '\x00' | dd of="$WORK/files/$victim" bs=1 seek=0 conv=notrunc status=none
result 'corrupt accepted file (hash mismatch) fails the run' refused "$(outcome backup run)"
result '  no new snapshot created' 1 "$(snapshots)"
cp -a "/srv/aegis-data/app/private-files/$victim" "$WORK/files/$victim"

# Interrupted run: kill the whole job while restic is uploading.
setsid "$BACKUP" run >"$WORK/out" 2>&1 & job=$!
for _ in $(seq 1 600); do pgrep -f "restic backup.*$WORK/stage" >/dev/null && break; sleep 0.05; done
kill -KILL -- "-$job" 2>/dev/null || true; wait "$job" 2>/dev/null || true
result 'interrupted run leaves last success unchanged' "$first" "$(success_id)"
result 'interrupted run adds no snapshot' 1 "$(snapshots)"
result 'next run after interruption succeeds' ok "$(outcome backup run)"
result '  and records a new snapshot' 2 "$(snapshots)"

# Repository corruption is detected by the read-back check.
pack=$(find "$WORK/repo/data" -type f | head -1)
printf 'corrupt' | dd of="$pack" bs=1 seek=100 conv=notrunc status=none
result 'corrupted repository pack detected by check' refused "$(outcome repo check -q --read-data)"
result 'run against corrupted repository fails' refused "$(outcome backup run)"

echo "failures=$failures"
[ "$failures" = 0 ]
