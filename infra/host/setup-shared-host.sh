#!/usr/bin/env bash
# Additive preparation of the SHARED demo VPS (Ubuntu 24.04). Run as root.
#
# The owner also uses this host for personal work, so this script only adds:
# Docker, WireGuard and their firewall rules. It does not touch SSH, existing
# UFW rules, other users or other services, and never adds anyone to the
# root-equivalent `docker` group. Re-running it is safe.
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo 'refused: run as root' >&2; exit 1; }
. /etc/os-release
[ "$ID:$VERSION_ID" = ubuntu:24.04 ] || { echo 'refused: Ubuntu 24.04 only' >&2; exit 1; }

apt-get update -q
DEBIAN_FRONTEND=noninteractive apt-get install -yq --no-install-recommends \
  docker.io docker-compose-v2 docker-buildx wireguard-tools cryptsetup-bin

install -d -m 0700 /etc/wireguard
if [ ! -e /etc/wireguard/wg0.conf ]; then
  umask 077
  server_key=$(wg genkey)
  client_key=$(wg genkey)
  psk=$(wg genpsk)
  # The raw-table rules stop a neighbour on the provider network from reaching
  # VPN-only published ports by addressing 10.77.0.1 on the public interface.
  cat >/etc/wireguard/wg0.conf <<CONF
[Interface]
Address = 10.77.0.1/24
ListenPort = 51820
PrivateKey = $server_key
PostUp = iptables -t raw -I PREROUTING ! -i wg0 -d 10.77.0.0/24 ! -s 10.77.0.1 -j DROP; iptables -t raw -I PREROUTING -i lo -d 10.77.0.1 -j ACCEPT
PostDown = iptables -t raw -D PREROUTING ! -i wg0 -d 10.77.0.0/24 ! -s 10.77.0.1 -j DROP; iptables -t raw -D PREROUTING -i lo -d 10.77.0.1 -j ACCEPT

[Peer]
# owner laptop
PublicKey = $(printf %s "$client_key" | wg pubkey)
PresharedKey = $psk
AllowedIPs = 10.77.0.2/32
CONF
  endpoint=$(ip -4 route get 1.1.1.1 | sed -n 's/.* src \([0-9.]*\).*/\1/p')
  # Split tunnel: only VPN addresses travel through it. Collected once by the
  # operator and then deleted from this host.
  cat >/root/aegis-client.conf <<CONF
[Interface]
Address = 10.77.0.2/32
PrivateKey = $client_key

[Peer]
PublicKey = $(printf %s "$server_key" | wg pubkey)
PresharedKey = $psk
Endpoint = $endpoint:51820
AllowedIPs = 10.77.0.1/32
PersistentKeepalive = 25
CONF
fi
systemctl enable --now wg-quick@wg0
ufw allow 51820/udp comment 'WireGuard'
ufw allow in on wg0 to any port 22 proto tcp comment 'SSH over WireGuard'
echo 'host prepared'
