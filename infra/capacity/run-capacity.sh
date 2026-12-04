#!/usr/bin/env bash
# One #32 capacity run against the synthetic demo release. Each run needs the
# owner's explicit authorization (docs/security/capacity-evidence.md).
#
#   infra/capacity/run-capacity.sh <run-id> [full|smoke|uploads]
#
# Environment: AEGIS_BASE_URL (default the demo origin), AEGIS_SSH (default
# contabo), AEGIS_K6_ON (host or local, default host). `smoke` runs 60 s warmup
# + 60 s steady without uploads to check the wiring; `uploads` runs only the
# five simultaneous uploads. Everything lands in .local/capacity/<run-id>/,
# including the actor file with synthetic passwords (0600, git-ignored).
set -euo pipefail
cd "$(dirname "$0")/../.."
run=${1:?run id}
[[ $run =~ ^[a-z0-9-]{1,32}$ ]] || { echo 'run id: lower-case letters, digits, dashes' >&2; exit 2; }
mode=${2:-full}
base=${AEGIS_BASE_URL:-https://aegis.194-163-179-150.sslip.io}
[[ $base =~ ^https://[A-Za-z0-9.-]+(:[0-9]+)?$ ]] || { echo 'AEGIS_BASE_URL: an https origin only' >&2; exit 2; }
host=${AEGIS_SSH:-contabo}
# Where k6 runs: `host` (default; the operator's network path to the demo VPS
# was lossy, see capacity-evidence.md) or `local` (this workstation).
k6_on=${AEGIS_K6_ON:-host}
k6_image=grafana/k6@sha256:d41bb79cd8de5a7ad619b53570e3712633e8bff0937010a5c6c57a4747e7a276
out=.local/capacity/$run
case $mode in
  smoke) warmup=60 steady=60 uploads=0 ;;
  uploads) warmup=0 steady=0 uploads=1 ;; # retest of the five uploads alone
  full) warmup=120 steady=900 uploads=1 ;;
  *) echo 'mode: full, smoke or uploads' >&2; exit 2 ;;
esac
gap=30
[ -e "$out" ] && { echo "$out exists; use a new run id" >&2; exit 2; }
umask 077
mkdir -p "$out"
# One multiplexed SSH connection for the whole run, opened with retries: new
# connections from a lossy client path fail intermittently, an open one rides
# out loss through TCP retransmission.
control="$HOME/.ssh/cm-aegis-capacity-$run"
ssh() { command ssh -o ControlPath="$control" -o ControlMaster=no "$@"; }
for attempt in $(seq 1 10); do
  command ssh -o ControlPath="$control" -o ControlMaster=yes -o ControlPersist=3h \
    -o ConnectTimeout=20 -o ServerAliveInterval=15 -o ServerAliveCountMax=8 -fN "$host" && break
  [ "$attempt" = 10 ] && { echo 'could not open the SSH connection' >&2; exit 1; }
  sleep 5
done

# Whatever happens, no credential copy outlives the run: not the local copy, not
# the staged actor file on the host, and no k6 container or sampler keeps going.
stage=/srv/aegis-data/capacity-$run
sampler=
cleanup() {
  rm -f "$out/credentials.json"
  [ -n "$sampler" ] && kill "$sampler" 2>/dev/null
  ssh "$host" "sudo docker rm -f aegis-capacity-k6 >/dev/null 2>&1; sudo rm -rf $stage" || true
  ssh -O exit "$host" 2>/dev/null || true
}
trap cleanup EXIT
# Actors: the credential copy lives only long enough to select from it.
ssh "$host" 'sudo cat /srv/aegis-data/demo/demo-credentials.json' >"$out/credentials.json"
node scripts/capacity-plan.mjs "$out/credentials.json" "$out/actors.json"
rm -f "$out/credentials.json"

revision=$(ssh "$host" 'cat /opt/aegis/current')
window=$((warmup + steady + gap + (uploads ? 900 : 30)))
node -e '
const [run, mode, base, revision, k6, warmup, steady, gap, uploads] = process.argv.slice(1);
require("fs").writeFileSync(process.argv[10], JSON.stringify({
  run, mode, base, deployedRevision: revision,
  toolRevision: require("child_process").execSync("git rev-parse HEAD").toString().trim(),
  k6Image: k6, client: process.argv[11] === "local" ? "operator workstation (" + process.platform + "), outside the provider network, over the public internet" : "co-located on the demo VPS: k6 container (host network, 1 CPU, 1.5 GiB cap) through the public edge (TLS, WAF)",
  dataset: "Simpsons University synthetic demo (#37): 500 accounts; 44 student readers, 6 instructor authors, 5 student uploaders",
  warmupSeconds: +warmup, steadySeconds: +steady, uploadGapSeconds: +gap, uploads: uploads === "1",
  thinkTime: "students uniform 3-7 s, instructors uniform 1.9-5.9 s",
  startedAt: new Date().toISOString(),
}, null, 2));
' "$run" "$mode" "$base" "$revision" "$k6_image" "$warmup" "$steady" "$gap" "$uploads" "$out/meta.json" "$k6_on"

# Read-only host sampling for the whole window, every 5 s.
ssh "$host" "sudo bash -s -- $window 5" <infra/capacity/host-sample.sh >"$out/host.ndjson" &
sampler=$!
sleep 5

status=0
if [ "$k6_on" = local ]; then
  docker run --rm -u "$(id -u):$(id -g)" \
    -v "$PWD/infra/capacity:/capacity:ro" -v "$PWD/$out:/out" \
    -e BASE_URL="$base" -e ACTORS=/out/actors.json -e RUN_ID="$run" \
    -e WARMUP_S="$warmup" -e STEADY_S="$steady" -e UPLOAD_GAP_S="$gap" -e UPLOADS="$uploads" \
    "$k6_image" run --quiet --out json=/out/k6.ndjson --summary-export /out/k6-summary.json \
    /capacity/aegis-capacity.k6.js >"$out/k6.log" 2>&1 || status=$?
else
  # Co-located load generator: a bounded k6 container on the host network,
  # still entering through the public edge (TLS, WAF). Its staging directory is
  # root-only on the encrypted volume and is removed after the copy-back.
  ssh "$host" "sudo install -d -m 700 $stage $stage/out && sudo tee $stage/out/actors.json >/dev/null" <"$out/actors.json"
  COPYFILE_DISABLE=1 tar -C infra/capacity -cf - totp.mjs aegis-capacity.k6.js | ssh "$host" "sudo tar -C $stage -xf -"
  ssh "$host" "sudo docker run --rm --name aegis-capacity-k6 --network host --memory 1536m --cpus 1 \
    -v $stage:/capacity:ro -v $stage/out:/out -u 0 \
    -e BASE_URL=$base -e ACTORS=/out/actors.json -e RUN_ID=$run \
    -e WARMUP_S=$warmup -e STEADY_S=$steady -e UPLOAD_GAP_S=$gap -e UPLOADS=$uploads \
    $k6_image run --quiet --out json=/out/k6.ndjson --summary-export /out/k6-summary.json \
    /capacity/aegis-capacity.k6.js" >"$out/k6.log" 2>&1 || status=$?
  ssh "$host" "sudo gzip -c $stage/out/k6.ndjson" | gunzip >"$out/k6.ndjson" || true
  ssh "$host" "sudo cat $stage/out/k6-summary.json" >"$out/k6-summary.json" || true
  ssh "$host" "sudo rm -rf $stage"
fi
echo "k6 exit $status" >>"$out/k6.log"

# Scan verdicts settle after receipt; wait (bounded) for the five uploads.
sql() { ssh "$host" "sudo aegis compose exec -T postgres psql -U aegis_bootstrap -d aegis_local -qAtX -v run_id=$run" <infra/capacity/scan-timings.sql; }
for _ in $(seq 1 60); do
  sql >"$out/scans.json" || { sleep 10; continue; }
  grep -q '"PENDING"' "$out/scans.json" || break
  sleep 10
done
kill "$sampler" 2>/dev/null || true
wait "$sampler" 2>/dev/null || true
sampler=

ssh "$host" 'sudo aegis backup status' >"$out/backup-status.txt" 2>&1 || true
node -e '
const f = process.argv[1]; const m = JSON.parse(require("fs").readFileSync(f));
m.finishedAt = new Date().toISOString(); m.k6Exit = +process.argv[2];
require("fs").writeFileSync(f, JSON.stringify(m, null, 2));
' "$out/meta.json" "$status"
node scripts/capacity-report.mjs "$out" >/dev/null
echo "run $run: $out/summary.json (k6 exit $status)"
