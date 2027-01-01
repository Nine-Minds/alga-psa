import logger from '@alga-psa/core/logger';
import { getSystemEmailIntentWarning } from './systemEmailState';

// Once-per-process latch. Every process that builds the system provider (server,
// workflow-worker, temporal-worker) passes through the factory, which calls this;
// the workers also call it at boot because they would otherwise only reach the
// factory on the first email. Warn-only: never throws, never changes startup.
let warned = false;

/** Logs the intended-but-missing warning at warn level the first time; returns whether it logged. */
export function warnOnceIfSystemEmailIntendedButMissing(env: NodeJS.ProcessEnv = process.env): boolean {
  if (warned) return false;
  try {
    const message = getSystemEmailIntentWarning(env);
    if (!message) return false;
    warned = true;
    logger.warn(`[SystemEmail] ${message}`);
    return true;
  } catch {
    return false;
  }
}

/** For callers that already logged the same warning through another channel (server startup validation). */
export function markSystemEmailIntentWarned(): void {
  warned = true;
}

/** Test helper. */
export function resetSystemEmailIntentWarningLatch(): void {
  warned = false;
}
