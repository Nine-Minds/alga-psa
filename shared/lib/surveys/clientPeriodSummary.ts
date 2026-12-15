/** Shared CSAT aggregates; callers own authorization and visibility filtering. */
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import type { SurveyClientPeriodSummary } from '@alga-psa/types';

export async function queryClientSurveyPeriodSummary(
    knex: Knex,
    tenantId: string,
    clientId: string,
    period: { from: Date; to: Date; endExclusive?: boolean },
    options: { boardIds?: string[] | null } = {}
  ): Promise<SurveyClientPeriodSummary> {
    const db = tenantDb(knex, tenantId);
    const { boardIds } = options;
    // Every rating and invitation hangs off a ticket (both columns are NOT
    // NULL), so restricting the ticket is enough to restrict the rating.
    const onVisibleBoards = (query: Knex.QueryBuilder, ticketColumn: string): Knex.QueryBuilder => {
      if (!boardIds) return query;
      return query.whereIn(
        ticketColumn,
        db.table<any>(`tickets as bt`).select('bt.ticket_id').whereIn('bt.board_id', boardIds)
      );
    };
    const [periodAverageRow, periodInvitationsRow, allTimeAverageRow] = await Promise.all([
      onVisibleBoards(
        db.table<any>(`survey_responses as sr`)
          .where({ 'sr.client_id': clientId })
          .andWhere('sr.submitted_at', '>=', period.from)
          .andWhere('sr.submitted_at', period.endExclusive ? '<' : '<=', period.to),
        'sr.ticket_id'
      )
        .select(
          knex.raw('AVG(sr.rating * 5.0 / NULLIF(sr.rating_scale, 0))::numeric as average_rating'),
          knex.raw('COUNT(sr.response_id) as response_count')
        )
        .first(),
      onVisibleBoards(
        db.table<any>(`survey_invitations as si`)
          .where({ 'si.client_id': clientId })
          .andWhere('si.sent_at', '>=', period.from)
          .andWhere('si.sent_at', period.endExclusive ? '<' : '<=', period.to),
        'si.ticket_id'
      )
        .count<{ count: string }>('si.invitation_id as count')
        .first(),
      onVisibleBoards(
        db.table<any>(`survey_responses as sr`).where({ 'sr.client_id': clientId }),
        'sr.ticket_id'
      )
        .select(
          knex.raw('AVG(sr.rating * 5.0 / NULLIF(sr.rating_scale, 0))::numeric as average_rating'),
          knex.raw('COUNT(sr.response_id) as response_count')
        )
        .first(),
    ]);

    const periodResponseCount = toNumber(periodAverageRow?.response_count);
    const periodInvitationCount = toNumber(periodInvitationsRow?.count);

    return {
      clientId,
      periodAverageRating: toNullableNumber(periodAverageRow?.average_rating),
      periodResponseCount,
      periodInvitationCount,
      periodResponseRate:
        periodInvitationCount > 0
          ? Number(((periodResponseCount / periodInvitationCount) * 100).toFixed(2))
          : null,
      allTimeAverageRating: toNullableNumber(allTimeAverageRow?.average_rating),
      allTimeResponseCount: toNumber(allTimeAverageRow?.response_count),
    };
}

function toNumber(value: string | number | null | undefined): number {
  if (value === null || value === undefined) {
    return 0;
  }
  if (typeof value === 'number') {
    return value;
  }
  const parsed = Number(value);
  return Number.isNaN(parsed) ? 0 : parsed;
}
function toNullableNumber(value: string | number | null | undefined): number | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === 'number') {
    return value;
  }
  const parsed = Number(value);
  return Number.isNaN(parsed) ? null : parsed;
}
