#!/usr/bin/env bash
# Disposable-Linux rehearsal of the encrypted runtime: LUKS2 data volume,
# fail-closed startup, manual unlock, and an exercised protected key copy.
#
# Safety model
# ------------
# The rehearsal runs in a *privileged, throwaway* container created by this
# script and removed by it. Inside that container it creates a loopback file and
# a LUKS2 mapping of that file in the container's own tmpfs. It never touches a
# host block device, never runs mkfs/cryptsetup against a host path, mounts no
# host directory, and deletes the container and its per-run image at exit.
#
# Idempotence
# -----------
# Each run generates a fresh synthetic passphrase, a fresh container name and a
# fresh image tag from the run id. Re-running is safe: nothing is reused, nothing
# is left behind, and a trapped failure still cleans up.
#
# What this proves
# ----------------
# Real Linux kernel dm-crypt/LUKS2, ext4, a real PostgreSQL 18 data directory on
# that mount, the shipped storage guard's accept/refuse decisions, pre-lock data
# durability across a manual unlock, and cleanup.
#
# What it does NOT prove
# ----------------------
# Ordinary Docker containers here share the Docker Desktop LinuxKit VM kernel.
# That VM is disposable, but it is not the production host: its boot sequence is
# not the VPS boot, and a container mount cannot stand in for a host-level
# systemd mount unit. Host-root resistance, provider/host firewall behaviour, a
# real host reboot and actual independent human custody are explicitly NOT
# established. See docs/security/encrypted-runtime-evidence.md.

set -euo pipefail

REPOSITORY_ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
RUN_ID=${AEGIS_RUN_ID:-$(date -u +%Y%m%dT%H%M%SZ)-$$}
CONTAINER="aegis-encrypted-rehearsal-$RUN_ID"
IMAGE="aegis-encrypted-rehearsal-build:$RUN_ID"
OUTPUT_DIR=${AEGIS_OUTPUT_DIR:-$REPOSITORY_ROOT/.local}

mkdir -p "$OUTPUT_DIR"
STAGE_LOG="$OUTPUT_DIR/encrypted-rehearsal-$RUN_ID.log"
REPORT="$OUTPUT_DIR/encrypted-rehearsal-$RUN_ID.jsonl"

say() { printf '%s\n' "$*"; }

cleanup() {
  status=$?
  docker rm --force "$CONTAINER" >/dev/null 2>&1 || true
  docker rmi --force "$IMAGE" >/dev/null 2>&1 || true
  exit "$status"
}
trap cleanup EXIT INT TERM

say "run:       $RUN_ID"
say "container: $CONTAINER"
say "log:       $STAGE_LOG"
say "report:    $REPORT"
say ''

say '== building disposable rehearsal image'
docker build --quiet --tag "$IMAGE" \
  -f "$REPOSITORY_ROOT/infra/encrypted/Dockerfile" \
  "$REPOSITORY_ROOT" >/dev/null

say '== running stages in a throwaway privileged container'
set +e
docker run --rm --name "$CONTAINER" \
  --privileged \
  --label aegis.purpose=encrypted-runtime-rehearsal \
  --label "aegis.run=$RUN_ID" \
  --tmpfs /run/aegis-loop:rw,size=1g,mode=700 \
  -e "AEGIS_RUN_ID=$RUN_ID" \
  --entrypoint /work/stages.sh \
  "$IMAGE" 2>&1 | tee "$STAGE_LOG"
STATUS=${PIPESTATUS[0]}
set -e

# The stage report is printed between markers on stdout so no host directory is
# mounted into the privileged container. Only that fixed, sanitized JSONL schema
# is extracted.
if sed -n '/^BEGIN-AEGIS-REPORT$/,/^END-AEGIS-REPORT$/p' "$STAGE_LOG" \
  | sed '1d;$d' > "$REPORT"; then
  if [ -s "$REPORT" ]; then
    say ''
    say '== sanitized stage report'
    node "$REPOSITORY_ROOT/infra/encrypted/stage-summarise.cjs" "$REPORT" || STATUS=1
  fi
else
  say 'report markers missing from the stage log'
  STATUS=1
fi

if [ "$STATUS" -eq 0 ]; then
  say ''
  say 'RESULT: PASS — rehearsal stages all matched expectations'
else
  say ''
  say "RESULT: FAIL (exit $STATUS)"
fi
exit "$STATUS"
