#!/usr/bin/env bash
# Read-only host sampler for the #32 capacity run. It changes nothing: it reads
# docker stats for the aegis-release project (and the co-located k6
# container, when present), /proc and df, and prints one JSON
# line every INTERVAL seconds for DURATION seconds. Run as root over SSH:
#
#   ssh contabo 'sudo bash -s -- 1200 5' < infra/capacity/host-sample.sh
set -euo pipefail
duration=${1:?duration seconds}
interval=${2:-5}
end=$(( $(date +%s) + duration ))
while [ "$(date +%s)" -lt "$end" ]; do
  ids=$(docker ps -q --filter label=com.docker.compose.project=aegis-release; docker ps -q --filter name=aegis-capacity-k6)
  stats=$( [ -n "$ids" ] && docker stats --no-stream --format '{{json .}}' $ids || true)
  disks=$(df -P -m / /srv/aegis-data 2>/dev/null | tail -n +2 || true)
  STATS=$stats DISKS=$disks python3 - <<'PY'
import json, os, re, datetime
units = {'B': 1 / 1048576, 'KiB': 1 / 1024, 'kB': 1 / 1024, 'MiB': 1, 'MB': 1, 'GiB': 1024, 'GB': 1024}
def mib(text):
    match = re.match(r'([\d.]+)\s*([A-Za-z]+)', text.strip())
    return round(float(match.group(1)) * units.get(match.group(2), 1), 1) if match else None
containers = []
for line in filter(None, os.environ['STATS'].splitlines()):
    row = json.loads(line)
    used, _, limit = row['MemUsage'].partition('/')
    containers.append({'name': row['Name'], 'cpuPct': float(row['CPUPerc'].rstrip('%') or 0),
                       'memMiB': mib(used), 'memLimitMiB': mib(limit)})
meminfo = {k: int(v.split()[0]) for k, v in (l.split(':', 1) for l in open('/proc/meminfo'))}
disk = []
for line in filter(None, os.environ['DISKS'].splitlines()):
    fields = line.split()
    disk.append({'mount': fields[5], 'usedPct': int(fields[4].rstrip('%'))})
print(json.dumps({
    'time': datetime.datetime.now(datetime.timezone.utc).isoformat(),
    'load1': float(open('/proc/loadavg').read().split()[0]),
    'cpus': os.cpu_count(),
    'memUsedMiB': (meminfo['MemTotal'] - meminfo['MemAvailable']) // 1024,
    'memTotalMiB': meminfo['MemTotal'] // 1024,
    'disk': disk,
    'containers': containers,
}), flush=True)
PY
  sleep "$interval"
done
