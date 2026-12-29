import { hasPermission, withAuth } from '@alga-psa/auth';
import type { Knex } from 'knex';
import { createTenantKnex } from '@alga-psa/db';
import { positiveInteger } from './limits';

export class BundleHttpError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly details?: unknown) {
    super(message);
  }
}

export type Publisher = { tenant: string; principalId: string; knex: Knex };
const windows = new Map<string, { expires: number; count: number }>();
const MAX_ACTORS = 10_000;
const WINDOW_MS = positiveInteger('EXT_BUNDLES_RATELIMIT_WINDOW_MS', 60_000);
const MAX_OPERATIONS = positiveInteger('EXT_BUNDLES_RATELIMIT_MAX', 30);

function consumeBudget(tenant: string, principalId: string) {
  const key = `${tenant}:${principalId}`;
  const now = Date.now();
  let window = windows.get(key);
  if (!window || window.expires <= now) {
    for (const [actor, current] of windows) {
      if (current.expires > now) break;
      windows.delete(actor);
    }
    if (windows.size >= MAX_ACTORS) {
      throw new BundleHttpError(429, 'RATE_LIMIT', 'Too many publishing requests');
    }
    window = { expires: now + WINDOW_MS, count: 0 };
    windows.set(key, window);
  }
  if (++window.count > MAX_OPERATIONS) {
    throw new BundleHttpError(429, 'RATE_LIMIT', 'Too many publishing requests');
  }
}

export function withPublisher<Args extends unknown[], Result>(
  handler: (publisher: Publisher, ...args: Args) => Promise<Result>,
) {
  const guarded = withAuth(async (user, { tenant }, ...args: Args) => {
    if (user.user_type !== 'internal') throw new BundleHttpError(403, 'FORBIDDEN', 'Insufficient permissions');
    const { knex } = await createTenantKnex();
    if (!await hasPermission(user, 'extension', 'write', knex)) {
      throw new BundleHttpError(403, 'FORBIDDEN', 'Insufficient permissions');
    }
    consumeBudget(tenant, user.user_id);
    return handler({ tenant, principalId: user.user_id, knex }, ...args);
  });
  return async (...args: Args): Promise<Result> => {
    const result = await guarded(...args);
    // withAuth returns, rather than throws, a refused write in a co-managed workspace.
    const refusal = (result as { actionError?: unknown } | null)?.actionError;
    if (typeof refusal === 'string') throw new BundleHttpError(403, 'FORBIDDEN', refusal);
    return result as Result;
  };
}
