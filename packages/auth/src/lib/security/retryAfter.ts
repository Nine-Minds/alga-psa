/** Wait advertised when the limiter reports no remaining time. Matches the 15 minute window. */
export const RESET_BUDGET_FALLBACK_RETRY_MINUTES = 15;

/** Whole minutes to wait, rounded up, at least 1. Single rounding rule for every rate-limit message. */
export function retryAfterMinutes(
  msBeforeNext?: number,
  fallbackMinutes: number = RESET_BUDGET_FALLBACK_RETRY_MINUTES,
): number {
  if (typeof msBeforeNext !== 'number' || !Number.isFinite(msBeforeNext) || msBeforeNext <= 0) {
    return fallbackMinutes;
  }
  return Math.max(1, Math.ceil(msBeforeNext / 1000 / 60));
}

