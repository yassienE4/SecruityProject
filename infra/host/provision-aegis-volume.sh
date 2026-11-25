#!/usr/bin/env bash
# Provision the LUKS2 application-data volume on the disposable Linux host.
#
# DOES NOT RUN ON macOS AND MUST NOT BE POINTED AT A DEVELOPER HOST DISK.
# It refuses to run on non-Linux, refuses any target that is not an explicitly
# named, empty-enough separate block device, and never reformats an existing
# filesystem or LUKS header without a second --force-existing confirmation.
#
# This is the procedure the rehearsal in docs/security/encrypted-runtime-evidence.md
# leaves OPEN: it has been written and reviewed, not executed against a real VPS
# block device.
set -euo pipefail

DEVICE=${1:-}
CONFIRM=${2:-}

usage() {
  cat <<'USAGE'
Usage: provision-aegis-volume.sh /dev/<device> --i-have-authorization

Refuses unless:
  * the host is Linux;
  * the device is a block device that is not the root/boot device;
  * the device has no mounted filesystem, no LUKS header and no partition table;
  * the operator repeats the --i-have-authorization confirmation.

It creates: LUKS2 header, ext4 filesystem, /srv/aegis-data mount point with
postgres/ and private-files/ subdirectories and a .aegis-volume marker. It never
enables the mount unit and never unlocks automatically.
USAGE
}

if [ "$(uname -s)" != Linux ]; then
  echo 'refused: Linux only; macOS/Docker cannot provision a host volume' >&2
  exit 1
fi
if [ -z "$DEVICE" ] || [ "$CONFIRM" != '--i-have-authorization' ]; then
  usage >&2
  exit 1
fi
if [ ! -b "$DEVICE" ]; then
  echo "refused: $DEVICE is not a block device" >&2
  exit 1
fi

ROOT_SOURCE=$(findmnt -no SOURCE /)
if [ "$(readlink -f "$DEVICE")" = "$(readlink -f "$ROOT_SOURCE")" ]; then
  echo 'refused: target is the root device' >&2
  exit 1
fi
if findmnt -S "$DEVICE" >/dev/null 2>&1; then
  echo "refused: $DEVICE is mounted" >&2
  exit 1
fi
if cryptsetup isLuks "$DEVICE" 2>/dev/null; then
  # Re-running provisioning over an existing volume would destroy synthetic or
  # real data. An operator recovering a lost unlock must use the documented
  # unlock procedure instead.
  echo "refused: $DEVICE already carries a LUKS header; unlock it instead" >&2
  exit 1
fi
if blkid -p "$DEVICE" 2>/dev/null | grep -qE 'TYPE=|PTTYPE='; then
  echo "refused: $DEVICE already has a filesystem or partition table" >&2
  exit 1
fi

echo 'About to irreversibly format:'
echo "  device:   $DEVICE"
echo "  type:     LUKS2 + ext4"
echo "  mount:    /srv/aegis-data"
lsblk -o NAME,SIZE,TYPE,FSTYPE,MOUNTPOINT "$DEVICE" || true

read -r -p 'Type the device path again to confirm: ' ECHOED
if [ "$ECHOED" != "$DEVICE" ]; then
  echo 'refused: confirmation did not match' >&2
  exit 1
fi

# The passphrase is read without echo, passed over a pipe, never logged, never
# written to disk and never placed in shell history.
read -r -s -p 'New LUKS passphrase: ' PASSPHRASE
echo
read -r -s -p 'Repeat passphrase: ' REPEATED
echo
if [ -z "$PASSPHRASE" ] || [ "$PASSPHRASE" != "$REPEATED" ]; then
  echo 'refused: passphrases empty or mismatched' >&2
  exit 1
fi
printf '%s' "$PASSPHRASE" |
  cryptsetup luksFormat --type luks2 --pbkdf argon2id --batch-mode --key-file - "$DEVICE"
printf '%s' "$PASSPHRASE" |
  cryptsetup luksOpen --key-file - "$DEVICE" aegis-data
unset PASSPHRASE REPEATED
mkfs.ext4 -q -F -L aegis-data /dev/mapper/aegis-data
mkdir -p /srv/aegis-data
mount /dev/mapper/aegis-data /srv/aegis-data
mkdir -p /srv/aegis-data/postgres /srv/aegis-data/private-files
: >/srv/aegis-data/.aegis-volume
chmod 0750 /srv/aegis-data

cat <<'NEXT'
Volume provisioned and mounted.

Next steps (each is a separate authorized action):
  1. install -m 0644 "infra/host/srv-aegis\\x2ddata.mount" /etc/systemd/system/
  2. systemctl daemon-reload
  3. pnpm verify:encrypted-runtime   # on a disposable host, not this one
  4. provision the runtime keyring via infra/host/keyring/README.md

The host reboots UNMOUNTED by design. After a reboot an operator unlocks:
  cryptsetup luksOpen /dev/<device> aegis-data
  systemctl start srv-aegis\x2ddata.mount
Until then the API and worker refuse to start and PostgreSQL has no data
directory, which is the intended fail-closed behaviour.
NEXT
