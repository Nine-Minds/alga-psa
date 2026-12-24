import { checkPasswordResetLimit } from './rateLimiting';
import { retryAfterMinutes } from './retryAfter';

/**
 * The public "budget spent" outcome shared by password reset and tenant
 * discovery. It carries a coarse retry-after only: never remaining points,
 * request counts, or which flow spent the budget.
 */
export interface MailboxBudgetLimited {
  status: 'rate_limited';
  retryAfterMinutes: number;
}

/**
 * Charges the mailbox's shared reset/discovery budget. Must be called before any
 * user lookup: the outcome depends only on the budget for this address, never on
 * whether an account exists, which is what makes the limited result safe to show
 * to an unauthenticated requester. Returns null when the request may proceed.
 */
export async function consumeMailboxBudget(email: string): Promise<MailboxBudgetLimited | null> {
  const limit = await checkPasswordResetLimit(email);
  if (limit.success) return null;
  return { status: 'rate_limited', retryAfterMinutes: retryAfterMinutes(limit.msBeforeNext) };
}
