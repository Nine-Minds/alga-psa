import { tenantDb, withTransaction } from '@alga-psa/db';
import { authorizeQuoteOpportunityChange, type QuoteActionDecision } from '@alga-psa/authorization/quoteActionAuthorization';
import type { IQuote } from '@alga-psa/types';
import type { Knex } from 'knex';
import { correctEvidence } from './stageEngine';
import { onQuoteAccepted, onQuoteSent, recomputeAcceptedQuoteValues } from './quoteLifecycleHooks';

export async function changeQuoteOpportunity(
  conn: Knex | Knex.Transaction,
  input: {
    tenant: string;
    quoteId: string;
    opportunityId: string | null;
    expectedOpportunityId?: string;
    actorUserId: string;
    authorize: (trx: Knex.Transaction, quote: IQuote) => Promise<Pick<QuoteActionDecision, 'allowed' | 'subject'> | null>;
  },
): Promise<IQuote> {
  const { tenant, quoteId, opportunityId, actorUserId } = input;
  return withTransaction(conn, async (trx) => {
    const db = tenantDb(trx, tenant);
    const quote = await db.table<IQuote>('quotes').where({ quote_id: quoteId }).forUpdate().first();
    if (!quote) throw new Error('Quote not found');
    const decision = await input.authorize(trx, quote);
    if (!decision?.allowed) throw new Error('Permission denied: Cannot link quote');
    if (quote.is_template) throw new Error('Quote templates cannot be linked to opportunities');

    const previous = quote.opportunity_id ?? null;
    if (input.expectedOpportunityId !== undefined && input.expectedOpportunityId !== previous) {
      throw new Error('Linked quote not found');
    }
    const opportunityIds = [...new Set([previous, opportunityId].filter((id): id is string => Boolean(id)))];
    const opportunities = opportunityIds.length
      ? await db.table('opportunities').whereIn('opportunity_id', opportunityIds).orderBy('opportunity_id').forUpdate()
      : [];
    if (!await authorizeQuoteOpportunityChange(trx, decision.subject, opportunities)) {
      throw new Error('Permission denied: Cannot update quote opportunity');
    }
    if (opportunityId) {
      const target = opportunities.find((row) => row.opportunity_id === opportunityId);
      if (!target) throw new Error('Opportunity not found');
      if (target.client_id !== quote.client_id) throw new Error('Quote and opportunity must belong to the same client');
    }
    if (previous === opportunityId) return quote;

    const [linked] = await db.table<IQuote>('quotes').where({ quote_id: quoteId })
      .update({ opportunity_id: opportunityId, updated_at: trx.fn.now(), updated_by: actorUserId }).returning('*');

    if (previous) {
      const evidence = await db.table('opportunity_evidence')
        .where({ opportunity_id: previous, ref_type: 'quote', ref_id: quoteId })
        .whereNull('corrected_at').pluck('evidence_id');
      for (const id of evidence) {
        await correctEvidence(trx, tenant, id, `Quote ${quote.quote_number ?? quoteId} unlinked`, actorUserId);
      }
      await recomputeAcceptedQuoteValues(trx, tenant, previous);
    }
    if (opportunityId && linked.status === 'sent') await onQuoteSent(trx, linked);
    if (opportunityId && (linked.status === 'accepted' || linked.status === 'converted')) await onQuoteAccepted(trx, linked);
    return linked;
  });
}
