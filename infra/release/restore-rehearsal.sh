#!/usr/bin/env bash
# Scratch rehearsal of the clean-host restore pipeline (#30). Run as root on a Linux
# host with Docker while the encrypted volume is unlocked, e.g. the demo VPS.
#
# This is a REHEARSAL, not the clean-host exercise, and the evidence says so: it runs
# on a host that already holds the live keyring and the live repository credentials,
# so it does not prove the recovery-bundle path or a clean machine. What it does prove
# is the pipeline against real artifacts: it restores the newest real snapshot from
# the real off-host repository, verifies it, loads it with the real pg_restore into a
# scratch PostgreSQL, applies this revision's migrations to it, holds it, replays the
# real off-host audit chain, and checks the result, with timings for each phase.
#
# Safety: it only reads the repository (restic restore, cat, snapshots), never
# `forget`, `prune`, `backup` or `unlock`. It never starts a live service, never
# writes the live database, the live files or the live backup state, and never
# publishes a port. Everything it creates is under one scratch directory, one scratch
# Docker network and one scratch container, all removed on exit. Scratch PostgreSQL
# data lives in tmpfs.
#
# Usage: restore-rehearsal.sh <revision>   (images aegis-tools:<revision> must exist;
#        ship and build with infra/release/deploy.sh, which does not activate)
set -euo pipefail
umask 077
REV=${1:?revision whose aegis-tools image holds the restore tool}
ROOT=${AEGIS_DATA_ROOT:-/srv/aegis-data}
SCRATCH=$ROOT/restore-rehearsal
NETWORK=aegis-restore-rehearsal
PG=aegis-restore-rehearsal-pg
IMAGE=aegis-tools:$REV
PG_IMAGE='postgres:18-bookworm@sha256:afc7e2d441324c0388fa80c3d24f733b4194a4eb7f47dd8ee2b08eb1a24a647c'
CONF=$ROOT/secrets/backup.env
KEYRING=$ROOT/secrets/keyring.json
[ "$(id -u)" = 0 ] || { echo 'refused: run as root' >&2; exit 1; }
mountpoint -q "$ROOT" && [ -f "$ROOT/.aegis-volume" ] || { echo 'refused: volume locked' >&2; exit 1; }
docker image inspect "$IMAGE" >/dev/null 2>&1 || { echo "refused: no image $IMAGE" >&2; exit 1; }
[ "$(stat -c %a "$CONF")" = 600 ] || { echo "refused: $CONF must be 0600" >&2; exit 1; }
[ -d "/opt/aegis/releases/$REV" ] || { echo "refused: no release directory for $REV" >&2; exit 1; }

cleanup() {
  docker rm -f "$PG" >/dev/null 2>&1 || true
  docker network rm "$NETWORK" >/dev/null 2>&1 || true
  rm -rf "$SCRATCH"
}
trap cleanup EXIT
cleanup
install -d -m 0700 "$SCRATCH" "$SCRATCH/restore" "$SCRATCH/files" "$SCRATCH/cache"
chown 10001:10001 "$SCRATCH/restore" "$SCRATCH/files"

utc() { date -u +%Y-%m-%dT%H:%M:%SZ; }
failures=0
result() { # name expected actual
  local verdict=PASS; [ "$2" = "$3" ] || { verdict=FAIL; failures=$((failures + 1)); }
  printf '%-4s %-62s expected=%s actual=%s\n' "$verdict" "$1" "$2" "$3"
}
outcome() { if "$@" >"$SCRATCH/out" 2>&1; then echo ok; else echo refused; fi; }
phases=()
phase() { # name command...   records start/end; keeps going so every phase is reported
  local name=$1 started ended ok=true; shift
  started=$(utc); set +e; ( set -e; "$@" ); [ $? = 0 ] || ok=false; set -e; ended=$(utc)
  phases+=("{\"name\":\"$name\",\"startedAt\":\"$started\",\"endedAt\":\"$ended\",\"ok\":$ok}")
  result "phase $name" ok "$([ $ok = true ] && echo ok || echo failed)"
}

set -a; . "$CONF"; set +a
export RESTIC_PASSWORD_FILE=$ROOT/secrets/restic.pass RESTIC_CACHE_DIR=$SCRATCH/cache
[[ $RESTIC_REPOSITORY =~ ^s3:(https://s3\.([a-z0-9-]+)\.backblazeb2\.com)/([a-z0-9-]+)/ ]] ||
  { echo 'refused: not a B2 S3 repository' >&2; exit 1; }
ENDPOINT=${BASH_REMATCH[1]} REGION=${BASH_REMATCH[2]} BUCKET=${BASH_REMATCH[3]}

# Scratch credentials: never the live ones. They travel in a 0600 file, not on a
# command line, where `ps` and `docker inspect` would show them.
rand() { openssl rand -hex 24; }
BOOTSTRAP=$(rand) MIGRATOR=$(rand) API=$(rand) WORKER=$(rand)
KEY_TOKEN=$(openssl rand -hex 32)
cat >"$SCRATCH/pg.env" <<EOF
POSTGRES_USER=aegis_bootstrap
POSTGRES_PASSWORD=$BOOTSTRAP
POSTGRES_DB=aegis_local
MIGRATOR_DB_PASSWORD=$MIGRATOR
API_DB_PASSWORD=$API
WORKER_DB_PASSWORD=$WORKER
EOF
cat >"$SCRATCH/tool.env" <<EOF
APP_MODE=synthetic-release
NODE_ENV=production
API_PORT=3001
APP_ORIGIN=https://rehearsal.invalid
TRUSTED_PROXY_ADDRESSES=172.30.20.10
AEGIS_EDGE_TOKEN=$KEY_TOKEN
AEGIS_DATA_ROOT=/srv/aegis-data
AEGIS_KEYRING_FILE=/run/aegis/keys/keyring.json
AEGIS_STORAGE_GUARD=verify
AEGIS_SYNTHETIC_DEMO=1
DATABASE_URL=postgresql://aegis_api:$API@postgres:5432/aegis_local
WORKER_DATABASE_URL=postgresql://aegis_worker:$WORKER@postgres:5432/aegis_local
MIGRATION_DATABASE_URL=postgresql://aegis_migrator:$MIGRATOR@postgres:5432/aegis_local
EOF

docker network create "$NETWORK" >/dev/null
docker run -d --name "$PG" --network "$NETWORK" --network-alias postgres \
  --cap-drop ALL --cap-add CHOWN --cap-add DAC_OVERRIDE --cap-add FOWNER --cap-add SETGID --cap-add SETUID \
  --security-opt no-new-privileges:true --memory 1536m --shm-size 256m \
  --tmpfs /var/lib/postgresql:rw --tmpfs /run/postgresql:rw \
  --env-file "$SCRATCH/pg.env" \
  -v "/opt/aegis/releases/$REV/infra/local/init-database.sql:/docker-entrypoint-initdb.d/010-roles.sql:ro" \
  "$PG_IMAGE" >/dev/null
ready=false
for _ in $(seq 1 90); do
  docker exec "$PG" pg_isready -h 127.0.0.1 -U aegis_bootstrap -d aegis_local >/dev/null 2>&1 && { ready=true; break; }
  sleep 1
done
$ready || { echo 'refused: the scratch database did not become ready' >&2; exit 1; }
sleep 2

tool() { # one-shot restore tool on the scratch network, application user, no live mounts but the keyring
  docker run --rm -i --network "$NETWORK" --user 10001:10001 --read-only --cap-drop ALL \
    --security-opt no-new-privileges:true --tmpfs /tmp:rw,size=256m --memory 1g \
    --env-file "$SCRATCH/tool.env" \
    -e AWS_ACCESS_KEY_ID -e AWS_SECRET_ACCESS_KEY -e AEGIS_AUDIT_EXPORT_ENDPOINT \
    -e AEGIS_AUDIT_EXPORT_REGION -e AEGIS_AUDIT_EXPORT_BUCKET \
    -e AEGIS_RESTORE_SNAPSHOT_ID -e AEGIS_RESTORE_OPERATOR \
    -v "$SCRATCH/restore:/restore" -v "$SCRATCH/files:/srv/aegis-data/private-files" \
    -v "$KEYRING:/run/aegis/keys/keyring.json:ro" \
    "$IMAGE" "$@"
}
restore_tool() { tool pnpm --silent --filter @aegis/api exec tsx scripts/restore.ts "$@"; }
export AEGIS_AUDIT_EXPORT_ENDPOINT=$ENDPOINT AEGIS_AUDIT_EXPORT_REGION=$REGION AEGIS_AUDIT_EXPORT_BUCKET=$BUCKET
export AEGIS_RESTORE_OPERATOR='Rehearsal Operator'
field() { python3 -I -c 'import json,sys; print(json.loads(sys.stdin.read().strip().splitlines()[-1])[sys.argv[1]])' "$1"; }

echo "restore rehearsal $(utc) revision $REV restic $(restic version | cut -d' ' -f2) host $(hostname -s)"
DECLARED=$(utc)

# --- fetch the newest real snapshot (read-only) ---------------------------------------
fetch() {
  local id found
  id=$(restic snapshots --json latest | python3 -I -c 'import json,sys; s=json.load(sys.stdin); print(s[-1]["id"])')
  restic restore -q "$id" --target "$SCRATCH/extract"
  found=$(find "$SCRATCH/extract" -maxdepth 8 -name meta.json -printf '%h\n')
  [ "$(printf '%s\n' "$found" | grep -c .)" = 1 ]
  mv "$found" "$SCRATCH/restore/stage"; rm -rf "$SCRATCH/extract"
  chown -R 10001:10001 "$SCRATCH/restore"
  printf '%s' "$id" >"$SCRATCH/snapshot-id"
}
phase fetch fetch
AEGIS_RESTORE_SNAPSHOT_ID=$(cat "$SCRATCH/snapshot-id")
export AEGIS_RESTORE_SNAPSHOT_ID

verify_out=$(restore_tool verify --dir /restore/stage || true)
result 'newest real snapshot verifies (hashes, completeness, keys)' true \
  "$(printf '%s' "$verify_out" | python3 -I -c 'import json,sys; print(str(json.loads(sys.stdin.read().strip().splitlines()[-1])["ok"]).lower())')"
POINT=$(printf '%s' "$verify_out" | field consistencyPoint)
AGE=$(printf '%s' "$verify_out" | field ageHours)
echo "     consistency point $POINT, age ${AGE}h at rehearsal start"

# --- negative controls on a copy: corrupt, missing, extra, stale ------------------------
control() { # name expected-finding mutate-function [argument]
  rm -rf "$SCRATCH/restore/bad"; cp -a "$SCRATCH/restore/stage" "$SCRATCH/restore/bad"
  ( cd "$SCRATCH/restore/bad" && "$3" "${4:-}" ); chown -R 10001:10001 "$SCRATCH/restore/bad"
  local out; out=$(restore_tool verify --dir /restore/bad || true)
  result "$1" "$2" "$(printf '%s' "$out" | python3 -I -c 'import json,sys; d=json.loads(sys.stdin.read().strip().splitlines()[-1]); print(d["findings"][0]["code"] if d["findings"] else "accepted")')"
  rm -rf "$SCRATCH/restore/bad"
}
drop_file() { rm -- "files/$1"; }
corrupt_file() { printf '\000' | dd of="files/$1" bs=1 seek=0 conv=notrunc status=none; }
add_file() { head -c 64 /dev/urandom >"files/$1"; }
append_dump() { printf x >>database.dump; }
append_manifest() { printf '%s\t%s\t1\n' "$1" "$(openssl rand -hex 32)" >>manifest.tsv; }
FIRST=$(head -1 "$SCRATCH/restore/stage/manifest.tsv" | cut -f1)
# The key comes from the repository, so it is validated before it names a path.
if [[ $FIRST =~ ^[0-9a-f]{48}$ ]]; then
  control 'a missing accepted file is refused' file-missing drop_file "$FIRST"
  control 'a corrupted accepted file is refused' file-hash-mismatch corrupt_file "$FIRST"
  control 'an extra, unnamed file is refused' file-unexpected add_file "$(openssl rand -hex 24)"
fi
control 'a replaced database dump is refused' database-hash-mismatch append_dump
control 'an edited manifest is refused' manifest-hash-mismatch append_manifest "$(openssl rand -hex 24)"
openssl rand -base64 48 >"$SCRATCH/wrong"
result 'the wrong repository password cannot decrypt' refused \
  "$(outcome env RESTIC_PASSWORD_FILE="$SCRATCH/wrong" restic cat config)"

# --- load into a scratch PostgreSQL with the real pg_restore -------------------------------
load() {
  docker exec -i "$PG" pg_restore -U aegis_bootstrap -d aegis_local --exit-on-error <"$SCRATCH/restore/stage/database.dump"
  if [ -n "$(find "$SCRATCH/restore/stage/files" -mindepth 1 -print -quit)" ]; then
    cp -a --no-preserve=ownership "$SCRATCH/restore/stage/files/." "$SCRATCH/files/"
  fi
  chown -R 10001:10001 "$SCRATCH/files"
}
phase load load
psql_scratch() { docker exec "$PG" psql -U aegis_bootstrap -d aegis_local -qAtX -v ON_ERROR_STOP=1 "$@"; }
ACCOUNTS=$(psql_scratch -c 'SELECT count(*) FROM user_account')
LIVE=$(psql_scratch -c "SELECT count(*) FROM user_account WHERE status = 'ACTIVE' AND password_hash IS NOT NULL")
SESSIONS=$(psql_scratch -c 'SELECT count(*) FROM session')
FACTORS=$(psql_scratch -c 'SELECT count(*) FROM totp_factor')
echo "     restored: $ACCOUNTS accounts, $LIVE with a live password, $FACTORS factors, $SESSIONS sessions"
result 'the naive restore holds credentials (what the hold must end)' true "$([ $((LIVE + FACTORS)) -gt 0 ] && echo true || echo false)"

migrate() { tool pnpm --filter @aegis/api db:migrate; }
phase migrate migrate

hold() { restore_tool hold --dir /restore/stage --operator "$AEGIS_RESTORE_OPERATOR" --synthetic-only >"$SCRATCH/hold.json"; cat "$SCRATCH/hold.json"; }
phase hold hold
RESTORE_ID=$(field restoreId <"$SCRATCH/hold.json")
result 'every restored, non-closed account is held' "$(psql_scratch -c "SELECT count(*) FROM user_account WHERE status <> 'CLOSED'")" "$(psql_scratch -c "SELECT count(*) FROM restore_hold WHERE run_id = '$RESTORE_ID'")"
result 'no restored account has a usable password or factor' 0 \
  "$(psql_scratch -c "SELECT (SELECT count(*) FROM user_account WHERE status <> 'CLOSED' AND password_hash IS NOT NULL) + (SELECT count(*) FROM totp_factor) + (SELECT count(*) FROM recovery_code) + (SELECT count(*) FROM session) + (SELECT count(*) FROM action_token WHERE consumed_at IS NULL)")"
result 'nothing replayable is queued' 0 \
  "$(psql_scratch -c "SELECT (SELECT count(*) FROM notification WHERE status = 'queued' OR encrypted_secret IS NOT NULL) + (SELECT count(*) FROM outbox_event WHERE dispatched_at IS NULL AND topic = 'notification.deliver')")"
check_out=$(restore_tool check || true)
result 'held-state check passes' true "$(printf '%s' "$check_out" | python3 -I -c 'import json,sys; print(str(json.loads(sys.stdin.read().strip().splitlines()[-1])["ok"]).lower())')"

reconcile() { restore_tool reconcile --restore-id "$RESTORE_ID" --out /restore/reconciliation-report.json >"$SCRATCH/reconcile.json"; cat "$SCRATCH/reconcile.json"; }
phase reconcile reconcile
echo "     $(python3 -I -c 'import json; d=json.load(open("'"$SCRATCH"'/restore/reconciliation-report.json")); print("off-host chain head", d["offHost"]["head"], "batches", d["offHost"]["batches"], "post-backup events", d["postBackupEvents"], "applied", d["applied"], "unresolved", d["unresolved"], "unmapped", d["unmapped"])')"

# --- independent confirmation with a scratch key, then the consistency check -----------------
DIGEST=$(field reportSha256 <"$SCRATCH/reconcile.json")
confirm() {
  openssl genpkey -algorithm ed25519 -out "$SCRATCH/restore/confirmer.key" 2>/dev/null
  openssl pkey -in "$SCRATCH/restore/confirmer.key" -pubout -out "$SCRATCH/restore/trusted.pem"
  python3 -I - "$RESTORE_ID" "$DIGEST" >"$SCRATCH/restore/manifest.json" <<'PY'
import json, sys
from datetime import datetime, timedelta, timezone
now = datetime.now(timezone.utc)
print(json.dumps({"restoreId": sys.argv[1], "reportSha256": sys.argv[2],
  "confirmerName": "Rehearsal Confirmer", "attestation": "current-access-reconciled", "syntheticOnly": True,
  "issuedAt": (now - timedelta(minutes=1)).isoformat(), "expiresAt": (now + timedelta(minutes=30)).isoformat()}))
PY
  openssl pkeyutl -sign -inkey "$SCRATCH/restore/confirmer.key" -rawin -in "$SCRATCH/restore/manifest.json" -out "$SCRATCH/restore/manifest.sig"
  chown -R 10001:10001 "$SCRATCH/restore"
  restore_tool confirm --restore-id "$RESTORE_ID" --manifest /restore/manifest.json \
    --signature /restore/manifest.sig --trusted-public-key /restore/trusted.pem
}
phase confirm confirm
result 'the confirmation path accepts a scratch-key manifest (self-signed: NOT independent)' 1 \
  "$(psql_scratch -c "SELECT count(*) FROM restore_run WHERE id = '$RESTORE_ID' AND reconciled_at IS NOT NULL")"
result 'confirmation does not release any account' 0 \
  "$(psql_scratch -c "SELECT count(*) FROM restore_hold WHERE run_id = '$RESTORE_ID' AND released_at IS NOT NULL")"
result 'no account is ACTIVE after confirmation' 0 "$(psql_scratch -c "SELECT count(*) FROM user_account WHERE status = 'ACTIVE'")"

consistency() { restore_tool consistency --files-dir /srv/aegis-data/private-files; }
phase consistency consistency
VERIFIED=$(utc)   # the data path is verified; no service is started in a rehearsal

# --- measurement ------------------------------------------------------------------------------
{
  printf '{"declaredAt":"%s","consistencyPoint":"%s","phases":[' "$DECLARED" "$POINT"
  (IFS=,; printf '%s' "${phases[*]}")
  printf '],"serviceVerifiedAt":"%s","environment":{"where":"%s (rehearsal: live keys and credentials present, not a clean host)","synthetic":true,"keysAndAccessPresent":true,"serviceStarted":false}}\n' \
    "$VERIFIED" "$(hostname -s)"
} >"$SCRATCH/restore/timeline.json"
chown 10001:10001 "$SCRATCH/restore/timeline.json"
# The measurement is the point of the exercise: a failure to measure is a failure.
measure_out=$(restore_tool measure --timeline /restore/timeline.json || true)
printf '%s\n' "$measure_out"
result 'RPO and RTO were both measured' true \
  "$(printf '%s' "$measure_out" | python3 -I -c 'import json,sys; d=json.loads(sys.stdin.read().strip().splitlines()[-1]); print(str(d["rpoHours"] is not None and d["rtoMinutes"] is not None).lower())')"

echo "failures=$failures"
[ "$failures" = 0 ]
