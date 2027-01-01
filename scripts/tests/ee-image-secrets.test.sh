#!/usr/bin/env bash
set -eu

if [ "${1:-}" = --check-filesystem ]; then
  if [ -e /app/secrets ] || [ -L /app/secrets ]; then
    echo "EE image contains /app/secrets. Supply secrets at runtime under /run/secrets." >&2
    exit 1
  fi
  echo 'EE image has no /app/secrets'
  exit 0
fi

image="${1:?usage: ee-image-secrets.test.sh IMAGE}"
exec docker run --rm -i --pull=never --network none --read-only --entrypoint /bin/sh \
  "$image" -s -- --check-filesystem < "$0"
