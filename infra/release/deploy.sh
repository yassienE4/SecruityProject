#!/usr/bin/env bash
# Ship one committed revision to the demo host and build its images there.
# Activation stays a separate manual step: `ssh <host> sudo aegis activate <rev>`.
set -euo pipefail
host=${1:?ssh host}
revision=$(git rev-parse --short=12 "${2:-HEAD}")
target=/opt/aegis/releases/$revision
git archive --format=tar "$revision" | ssh "$host" \
  "sudo install -d -m 0755 /opt/aegis $target && sudo tar -xf - -C $target && sudo ln -sfn $target/infra/release/aegis /usr/local/sbin/aegis && sudo install -m 0644 '$target/infra/host/srv-aegis\\x2ddata.mount' /etc/systemd/system/ && sudo systemctl daemon-reload"
ssh "$host" "sudo aegis build $revision"
echo "$revision"
