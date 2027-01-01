#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/../.."
fixture_dir=$(mktemp -d)
trap 'unlink "$fixture_dir/controller.key"; unlink "$fixture_dir/controller.crt"; rmdir "$fixture_dir"' EXIT
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj '/CN=controller.example.test' \
  -addext 'subjectAltName=DNS:controller.example.test' \
  -keyout "$fixture_dir/controller.key" -out "$fixture_dir/controller.crt" 2>/dev/null

# Give the transport cases real, reachable fixture addresses without placing
# public or prohibited destination addresses on the runner's network.
sudo -n unshare --net bash -euc '
  fixture_dir=$1
  runner_user=$2
  node_binary=$3
  shard_index=$4
  shard_total=$5
  node_options=$6
  shift 6
  ip link set lo up
  for address in 8.8.4.4 10.0.0.5 10.1.2.3 172.16.2.4 192.168.1.2 169.254.2.2 169.254.169.254; do
    ip addr add "$address/32" dev lo
  done
  ip -6 addr add fc00::1/128 dev lo nodad
  ip -6 addr add fe80::1/128 dev lo nodad
  exec runuser -u "$runner_user" -- env \
    ALGA_OUTBOUND_PUBLIC_FIXTURE_IP=8.8.4.4 \
    ALGA_OUTBOUND_FIXTURE_CERT="$fixture_dir/controller.crt" \
    ALGA_OUTBOUND_FIXTURE_KEY="$fixture_dir/controller.key" \
    NODE_EXTRA_CA_CERTS="$fixture_dir/controller.crt" \
    WORKSPACE_SHARD_INDEX="$shard_index" WORKSPACE_SHARD_TOTAL="$shard_total" \
    NODE_OPTIONS="$node_options" \
    "$node_binary" scripts/run-additional-workspace-tests.mjs enterprise-unit "$@"
' _ "$fixture_dir" "$(id -un)" "$(command -v node)" \
  "${WORKSPACE_SHARD_INDEX:-1}" "${WORKSPACE_SHARD_TOTAL:-1}" "${NODE_OPTIONS:---max-old-space-size=8192}" "$@"
