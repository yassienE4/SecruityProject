#!/bin/sh
# Container-side stage driver for the encrypted-runtime rehearsal.
#
# Runs ONLY inside the disposable privileged container created by
# rehearse-encrypted-runtime.sh, whose writable state is that container's own
# tmpfs. It creates a loopback-file-backed LUKS2 volume there, never touches a
# host block device, and destroys everything it makes before exiting.
#
# Every accept/refuse decision is made by the *shipped* guard
# (apps/api/src/encrypted-storage.ts, compiled to /work/dist) executed under
# Node, so the rehearsal exercises real code rather than a re-implementation.
set -u

export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
export AEGIS_RUN_ID=${AEGIS_RUN_ID:-run}
REPORT=${AEGIS_REPORT:-/work/report.jsonl}

DATA_ROOT=/srv/aegis-data
WORK=/run/aegis-loop
# Per-run file names. Loop devices can outlive an aborted run inside the shared
# Docker Desktop VM kernel, so a fixed name would make every later run look
# "stale" forever.
IMAGE_FILE="$WORK/volume-$AEGIS_RUN_ID.img"
PLAIN_IMAGE_FILE="$WORK/plain-$AEGIS_RUN_ID.img"
PASSPHRASE_FILE="$WORK/passphrase-$AEGIS_RUN_ID"
PGSOCK="$WORK/pg-$AEGIS_RUN_ID"
# Device-mapper names are kernel-global in that same VM, so use a per-run name.
MAPPER="aegis-data-$AEGIS_RUN_ID"
LOOP=''
PLAIN_LOOP=''

mkdir -p "$WORK"
# 0711: unprivileged postgres must traverse into its own socket directory, but
# must not be able to list the passphrase or image files held here.
chmod 711 "$WORK"
mkdir -p "$PGSOCK"
chown postgres:postgres "$PGSOCK"
chmod 700 "$PGSOCK"
: >"$REPORT"

record() { node /work/stage-record.cjs "$REPORT" "$@"; }

finish() {
  node /work/stage-summarise.cjs "$REPORT"
  status=$?
  printf 'BEGIN-AEGIS-REPORT\n'
  cat "$REPORT"
  printf 'END-AEGIS-REPORT\n'
  exit "$status"
}

pg_start() {
  su-exec postgres pg_ctl -D "$DATA_ROOT/postgres" \
    -l "$PGSOCK/postgres.log" -o "-k $PGSOCK" -w start >/dev/null 2>&1
}

pg_stop() {
  su-exec postgres pg_ctl -D "$DATA_ROOT/postgres" -m fast -w stop \
    >/dev/null 2>&1
}

preflight() {
  # Fail loudly rather than silently reusing leftover kernel state.
  [ -e "/dev/mapper/$MAPPER" ] && return 1
  losetup -a 2>/dev/null | grep -F "$IMAGE_FILE" >/dev/null 2>&1 && return 1
  return 0
}

prepare() {
  # Synthetic passphrase, generated fresh per run; never printed, never written
  # outside this container, destroyed with it.
  head -c 32 /dev/urandom >"$PASSPHRASE_FILE"
  chmod 600 "$PASSPHRASE_FILE"
  dd if=/dev/zero of="$IMAGE_FILE" bs=1M count="${AEGIS_LOOP_MIB:-512}" status=none || return 1
  LOOP=$(losetup -f)
  [ -n "$LOOP" ] || return 1
  losetup "$LOOP" "$IMAGE_FILE" || return 1
  cryptsetup luksFormat --type luks2 --batch-mode \
    --key-file "$PASSPHRASE_FILE" "$LOOP" >/dev/null 2>&1 || return 1
  cryptsetup luksOpen --key-file "$PASSPHRASE_FILE" "$LOOP" "$MAPPER" \
    >/dev/null 2>&1 || return 1
  mkfs.ext4 -q -F "/dev/mapper/$MAPPER" || return 1
  mkdir -p "$DATA_ROOT"
  mount -t ext4 "/dev/mapper/$MAPPER" "$DATA_ROOT" || return 1
  mkdir -p "$DATA_ROOT/postgres" "$DATA_ROOT/private-files"
  : >"$DATA_ROOT/.aegis-volume"
  chown -R postgres:postgres "$DATA_ROOT"
}

reunlock() {
  cryptsetup luksOpen --key-file "$PASSPHRASE_FILE" "$LOOP" "$MAPPER" \
    >/dev/null 2>&1 || return 1
  mount -t ext4 "/dev/mapper/$MAPPER" "$DATA_ROOT" || return 1
}

lock() {
  umount "$DATA_ROOT" >/dev/null 2>&1
  cryptsetup close "$MAPPER" >/dev/null 2>&1
}

# guard <stage> <expected verdict/reason>
# Runs the shipped guard against the current state of $DATA_ROOT and records
# whether the observed verdict matched, plus whether a fallback directory exists.
guard() {
  stage=$1
  expected=$2
  OUT=$(node /work/guard-probe.cjs "$DATA_ROOT" 2>&1)
  code=$?
  verdict=$(printf '%s' "$OUT" | sed -n 's/^verdict:\(.*\)$/\1/p')
  actual=$verdict
  fallback=absent
  [ -e "$DATA_ROOT/private-files" ] && fallback=present
  record "$stage" "$expected" "$actual" \
    "probe-exit=$code fallback-dir=$fallback"
}

echo '== stage 0: preflight — no stale kernel state from an aborted run'
if preflight; then
  record preflight-clean ok ok 'no stale mapper or loop device'
else
  record preflight-clean ok failed \
    "stale mapper=$MAPPER or loop=$IMAGE_FILE still present"
  finish
fi

echo '== stage 1: provision LUKS2 volume and accept it'
if prepare; then
  record provisioned-luks2 ok ok 'luksFormat+luksOpen+mkfs+mount'
  guard unlocked-luks2-ext4 ok/ext4
else
  record provisioned-luks2 ok failed 'cryptsetup/losetup/mkfs/mount unavailable'
  finish
fi

echo '== stage 2: PostgreSQL 18 data written to the LUKS2 volume'
if su-exec postgres initdb -D "$DATA_ROOT/postgres" -U aegis \
  >"$PGSOCK/initdb.log" 2>&1; then
  if pg_start; then
    su-exec postgres psql -h "$PGSOCK" -U aegis -d postgres -q -c \
      "CREATE TABLE synthetic_probe (id int primary key, note text);
       INSERT INTO synthetic_probe VALUES (1, 'encrypted-runtime');" \
      >/dev/null 2>&1
    ROW=$(su-exec postgres psql -h "$PGSOCK" -U aegis -d postgres -tAc \
      'SELECT note FROM synthetic_probe WHERE id = 1')
    pg_stop
    if [ "$ROW" = "encrypted-runtime" ]; then
      record postgres-on-volume ok ok 'row=round-trip-ok'
    else
      record postgres-on-volume ok 'row-empty' 'MISMATCH: query returned nothing'
    fi
  else
    record postgres-on-volume ok failed 'pg_ctl start failed'
  fi
else
  record postgres-on-volume ok failed 'initdb failed'
fi

echo '== stage 3: locked volume refuses and creates no plaintext fallback'
lock
mkdir -p "$DATA_ROOT"
guard locked-volume refused/not-a-mount-point
if [ -e "$DATA_ROOT/private-files" ]; then
  record locked-volume-no-fallback fallback-absent fallback-present \
    'MISMATCH: guard created a plaintext directory'
else
  record locked-volume-no-fallback fallback-absent fallback-absent ''
fi

echo '== stage 4: absent mount point refuses'
rmdir "$DATA_ROOT"
guard absent-path refused/absent

echo '== stage 5: plain ext4 loop mount with no dm layer refuses'
# A second, independent loop file: the LUKS2 container above is never
# reformatted, because stage 7 needs it intact.
mkdir -p "$DATA_ROOT"
dd if=/dev/zero of="$PLAIN_IMAGE_FILE" bs=1M count=64 status=none
PLAIN_LOOP=$(losetup -f)
losetup "$PLAIN_LOOP" "$PLAIN_IMAGE_FILE"
mkfs.ext4 -q -F "$PLAIN_LOOP" >/dev/null 2>&1
mount -t ext4 "$PLAIN_LOOP" "$DATA_ROOT"
guard plaintext-loop-ext4 refused/not-device-mapper
umount "$DATA_ROOT" >/dev/null 2>&1
losetup -d "$PLAIN_LOOP" >/dev/null 2>&1
PLAIN_LOOP=''
rm -f "$PLAIN_IMAGE_FILE"

echo '== stage 6: tmpfs mount refuses'
mount -t tmpfs -o size=16m tmpfs "$DATA_ROOT"
guard tmpfs-mount refused/unexpected-filesystem
umount "$DATA_ROOT" >/dev/null 2>&1
rmdir "$DATA_ROOT"

echo '== stage 7: manual unlock restores the pre-lock data'
mkdir -p "$DATA_ROOT"
if reunlock; then
  guard unlocked-again ok/ext4
  if pg_start; then
    ROW_AFTER=$(su-exec postgres psql -h "$PGSOCK" -U aegis -d postgres -tAc \
      'SELECT note FROM synthetic_probe WHERE id = 1')
    pg_stop
    if [ "$ROW_AFTER" = "encrypted-runtime" ]; then
      record data-survives-lock-unlock ok ok 'row=round-trip-ok'
    else
      record data-survives-lock-unlock ok 'row-empty' \
        'MISMATCH: pre-lock row not readable after unlock'
    fi
  else
    record data-survives-lock-unlock ok failed 'pg_ctl start failed'
  fi
else
  record unlocked-again ok failed 're-unlock failed'
fi

echo '== stage 8: a wrong passphrase cannot unlock the volume'
lock
head -c 32 /dev/urandom >"$WORK/wrong-$AEGIS_RUN_ID"
chmod 600 "$WORK/wrong-$AEGIS_RUN_ID"
cryptsetup luksOpen --key-file "$WORK/wrong-$AEGIS_RUN_ID" "$LOOP" \
  "aegis-wrong-$AEGIS_RUN_ID" >/dev/null 2>&1
WRONG=$?
if [ "$WRONG" -ne 0 ]; then
  record wrong-passphrase-unlock denied denied "cryptsetup-exit=$WRONG"
else
  record wrong-passphrase-unlock denied granted 'MISMATCH: wrong key unlocked'
  cryptsetup close "aegis-wrong-$AEGIS_RUN_ID" >/dev/null 2>&1
fi

echo '== stage 9: cleanup — destroy every artifact of this run'
umount "$DATA_ROOT" >/dev/null 2>&1
cryptsetup close "$MAPPER" >/dev/null 2>&1
rm -rf "$DATA_ROOT"
[ -n "$LOOP" ] && losetup -d "$LOOP" >/dev/null 2>&1
[ -n "$PLAIN_LOOP" ] && losetup -d "$PLAIN_LOOP" >/dev/null 2>&1
rm -f "$IMAGE_FILE" "$PLAIN_IMAGE_FILE" "$PASSPHRASE_FILE" \
  "$WORK/wrong-$AEGIS_RUN_ID"
rm -rf "$PGSOCK"
rmdir "$WORK" >/dev/null 2>&1
# Only this run's artifacts are judged. Loop devices and mappings belonging to
# other containers share the VM kernel and are reported, not claimed.
OWN_LOOPS=$(losetup -a 2>/dev/null | grep -cF "$IMAGE_FILE")
OWN_MAPPERS=$(ls /dev/mapper 2>/dev/null | grep -cF "$MAPPER")
FOREIGN_LOOPS=$(losetup -a 2>/dev/null | grep -vcF "$IMAGE_FILE")
if [ -e "$IMAGE_FILE" ] || [ -d "$DATA_ROOT" ] ||
  [ "$OWN_LOOPS" -ne 0 ] || [ "$OWN_MAPPERS" -ne 0 ]; then
  record cleanup ok failed \
    "image=$([ -e "$IMAGE_FILE" ] && echo present || echo absent) own-loops=$OWN_LOOPS own-mappers=$OWN_MAPPERS"
else
  record cleanup ok ok \
    "own-loops=0 own-mappers=0 foreign-loops=$FOREIGN_LOOPS"
fi

finish
