#!/usr/bin/env bash
# Runs in the separately locked e2e-tests project alongside candidate pulls.
set -euo pipefail

# Keep the entire apt retry loop inside its own deadline. Each attempt can
# resume a partial download from a slow Ubuntu mirror.
if [[ ${1:-} == --install ]]; then
  set -x
  attempt=1
  max_attempts=4
  until timeout 240 npx playwright install-deps chromium; do
    code=$?
    if [ "$attempt" -ge "$max_attempts" ]; then
      echo "playwright install-deps failed after $attempt attempts (last exit $code)."
      exit "$code"
    fi
    echo "Attempt $attempt failed/stalled (exit $code); clearing apt locks and retrying..."
    # A timed-out attempt can leave apt/dpkg holding a lock; clear it so
    # the retry is not guaranteed to stall the same way. The pattern is
    # anchored so pkill does not match its own `sudo pkill ... apt-get`
    # command line and kill itself before reaching apt.
    sudo pkill -9 -f '^(/usr/bin/)?(apt-get|dpkg)( |$)' 2>/dev/null || true
    sudo rm -f /var/lib/apt/lists/lock /var/cache/apt/archives/lock \
      /var/lib/dpkg/lock /var/lib/dpkg/lock-frontend 2>/dev/null || true
    sudo dpkg --configure -a 2>/dev/null || true
    attempt=$((attempt+1))
    sleep 10
  done
  exit 0
fi

export DEBIAN_FRONTEND=noninteractive
SECONDS=0
timeout --kill-after=10s 1080 bash "$0" --install
timeout --kill-after=10s 120 node --input-type=module -e 'import { chromium } from "@playwright/test"; const browser = await chromium.launch({ headless: true }); await browser.close();'
# The diagnostic probes are independent of the candidate services. Retain
# the launch verdict even if the probes fail so journeys still collect.
echo "Chromium launched after ${SECONDS}s"
echo "browser_ready=true" >> "$GITHUB_OUTPUT"
timeout --kill-after=10s 420 xvfb-run --auto-servernum npm run test:harness
echo "Browser diagnostics complete after ${SECONDS}s"
