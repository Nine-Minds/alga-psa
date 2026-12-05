import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { REVISABLE_QUOTE_STATUSES, type IQuote, type IQuoteActivity, type QuoteStatus } from '@alga-psa/types';
import { transitionQuoteStatus } from '@alga-psa/shared/lib/quotes/quoteLifecycleEvents';
import { restoreSuperseded as restoreSupersededAccessLinks } from './quoteAccessLinks';

/**
 * Decision timestamps in the order a quote can reach them. Supersession rows
 * written before quote lifecycle events (2026-10-27) carry no previous_status,
 * so the status a version was revised from is read back from these instead.
 */
const DECISION_TIMESTAMPS: ReadonlyArray<[keyof IQuote, QuoteStatus]> = [
  ['sent_at', 'sent'],
  ['expired_at', 'expired'],
  ['rejected_at', 'rejected'],
  ['accepted_at', 'accepted'],
  ['cancelled_at', 'cancelled'],
];

function isRevisable(status: unknown): status is QuoteStatus {
  return typeof status === 'string' && REVISABLE_QUOTE_STATUSES.includes(status as QuoteStatus);
}

export function statusBeforeSupersession(
  supersession: Pick<IQuoteActivity, 'metadata'>,
  quote: IQuote
): QuoteStatus | null {
  const recorded = (supersession.metadata as Record<string, unknown> | null)?.previous_status;
  if (isRevisable(recorded)) return recorded;

  let latest: { status: QuoteStatus; at: number } | null = null;
  for (const [column, status] of DECISION_TIMESTAMPS) {
    const value = quote[column];
    if (!value) continue;
    const at = new Date(value as string).getTime();
    if (Number.isNaN(at)) continue;
    if (!latest || at >= latest.at) latest = { status, at };
  }
  return latest?.status ?? null;
}

/**
 * Deleting a draft revision discards it: the version it superseded becomes the
 * current version again, in the status it was revised from, and the client
 * links the supersession revoked work again. Without this the quote family is
 * left with no current version and the old one can never be revised again.
 *
 * Returns the reinstated quote id, or null when the deleted draft was not a
 * revision or its predecessor is no longer superseded by it.
 */
export async function reinstateVersionSupersededBy(
  trx: Knex.Transaction,
  tenant: string,
  revision: Pick<IQuote, 'quote_id' | 'version'>,
  performedBy?: string | null
): Promise<string | null> {
  const db = tenantDb(trx, tenant);
  const supersession = await db
    .table<IQuoteActivity>('quote_activities')
    .where({ activity_type: 'superseded' })
    .whereRaw("quote_activities.metadata->>'revised_quote_id' = ?", [revision.quote_id])
    .orderBy('created_at', 'desc')
    .first();
  if (!supersession) return null;

  const predecessor = await db
    .table<IQuote>('quotes')
    .where({ quote_id: supersession.quote_id })
    .forUpdate()
    .first();
  if (!predecessor || predecessor.status !== 'superseded') return null;

  const restoredStatus = statusBeforeSupersession(supersession, predecessor);
  if (!restoredStatus) return null;

  await transitionQuoteStatus(trx, tenant, predecessor.quote_id, restoredStatus, {
    system: true,
    reason: `Version ${predecessor.version} reinstated: revision v${revision.version} was deleted`,
    activity: { activity_type: 'revision_discarded', metadata: { discarded_version: revision.version } },
    details: { discardedRevisionQuoteId: revision.quote_id },
    actor: performedBy ? { actorType: 'USER', actorUserId: performedBy } : { actorType: 'SYSTEM' },
    patch: { updated_by: performedBy ?? predecessor.updated_by ?? null },
  });
  await restoreSupersededAccessLinks(trx, tenant, predecessor.quote_id);
  return predecessor.quote_id;
}
