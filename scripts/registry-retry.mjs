import { spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

// GHCR can answer "not found" for a digest for minutes after accepting its
// push. Ten attempts, 292 seconds of waiting in total.
export const RETRY_DELAYS_MS = [2, 5, 10, 20, 30, 45, 60, 60, 60].map(seconds => seconds * 1000);
const COMMAND_TIMEOUT_MS = 60_000;

// Checked first: a message that also mentions one of these never retries.
const permanent = /unauthorized|denied|forbidden|authentication required|insufficient_scope|no basic auth|mismatch|unexpected digest|\b40[13] /i;
const notFound = /\bnot found\b|manifest unknown/i;
const transient = /timeout|timed out|deadline exceeded|connection re(?:set|fused)|broken pipe|\bEOF\b|no such host|temporary failure in name resolution|too ?many ?requests|internal server error|bad gateway|service unavailable|\bHTTP (?:429|50[0234])\b/i;

export function isRetryable(result) {
  if (result.error) return result.error.code === 'ETIMEDOUT';
  const message = String(result.stderr ?? '');
  return !permanent.test(message) && (notFound.test(message) || transient.test(message));
}

// Only the push itself. A failed build step or base image pull is not retried.
export function isRetryablePush(message) {
  return /failed to push/i.test(message) && !permanent.test(message) &&
    (/blob unknown/i.test(message) || transient.test(message));
}

export async function retryRegistry(label, attempt, { sleep = delay } = {}) {
  for (let tries = 0; ; tries += 1) {
    const result = attempt();
    if (!result.error && result.status === 0) return result.stdout;
    if (tries === RETRY_DELAYS_MS.length || !isRetryable(result)) {
      throw new Error(`${label} failed after ${tries + 1} attempt(s): ${result.stderr || result.error?.message || `exit ${result.status}`}`);
    }
    const wait = RETRY_DELAYS_MS[tries];
    process.stderr.write(`${label}: registry not ready (attempt ${tries + 1}/${RETRY_DELAYS_MS.length + 1}), retrying in ${wait / 1000}s: ${String(result.stderr || result.error?.message).trim()}\n`);
    await sleep(wait);
  }
}

export function docker(args) {
  return spawnSync('docker', args, { encoding: 'utf8', timeout: COMMAND_TIMEOUT_MS });
}

// Succeeds, after a pause, only if the builder's last build failed in a push
// that is worth repeating. BuildKit still holds the layers for the next one.
export async function checkFailedPush(seconds, { inspect = docker, sleep = delay } = {}) {
  const result = inspect(['buildx', 'history', 'inspect', '--format', '{{json .}}']);
  if (result.error || result.status !== 0) {
    throw new Error(`Cannot read the failed build: ${result.stderr || result.error?.message}`);
  }
  const message = JSON.parse(result.stdout).Error?.Message ?? '';
  if (!isRetryablePush(message)) throw new Error(`Not a temporary push failure: ${message || 'no error recorded'}`);
  process.stderr.write(`Pushing again in ${seconds}s after a temporary registry failure: ${message}\n`);
  await sleep(seconds * 1000);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , operation, ...args] = process.argv;
  try {
    if (operation === 'docker' && args.length) {
      process.stdout.write(await retryRegistry(`docker ${args.slice(0, 3).join(' ')}`, () => docker(args)));
    } else if (operation === 'check-failed-push' && Number(args[0]) > 0) {
      await checkFailedPush(Number(args[0]));
    } else {
      throw new Error('Usage: registry-retry.mjs docker <args...> | check-failed-push <seconds>');
    }
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
