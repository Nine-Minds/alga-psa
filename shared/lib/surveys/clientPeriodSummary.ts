/** Shared CSAT aggregates; callers own authorization and visibility filtering. */
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import type { SurveyClientPeriodSummary } from '@alga-psa/types';

// Normalize each response before averaging so all survey scales have equal weight.
export const AVERAGE_RATING_SQL = 'AVG(sr.rating * 5.0 / NULLIF(sr.rating_scale, 0))::numeric as average_rating';

export async function queryClientSurveyPeriodSummary(
    knex: Knex,
    tenantId: string,
    clientId: string,
    period: { from: Date; to: Date; endExclusive?: boolean },
    options: { boardIds?: string[] | null; ticketSubjectsOnly?: boolean } = {}
  ): Promise<SurveyClientPeriodSummary> {
    const db = tenantDb(knex, tenantId);
    const { boardIds, ticketSubjectsOnly } = options;
    // Portal satisfaction is authorized through tickets. Project surveys have
    // a null ticket_id and must stay excluded even when every board is visible.
    const onVisibleBoards = (query: Knex.QueryBuilder, ticketColumn: string): Knex.QueryBuilder => {
      if (!ticketSubjectsOnly && !boardIds) return query;
      // Invitations retain the original client even when the ticket moves.
      const tickets = db.table('tickets as bt').select('bt.ticket_id').where('bt.client_id', clientId);
      if (boardIds) tickets.whereIn('bt.board_id', boardIds);
      return query.whereIn(ticketColumn, tickets);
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
          knex.raw(AVERAGE_RATING_SQL),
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
        .select(
          knex.raw('COUNT(si.invitation_id) as count'),
          // The submission writer stamps these fields atomically with the
          // response. Count answers to this invitation cohort as of period end,
          // independently of the submitted-in-period response count above.
          knex.raw(
            `COUNT(*) FILTER (WHERE si.responded = true AND si.responded_at ${period.endExclusive ? '<' : '<='} ?) as responded_count`,
            [period.to],
          ),
        )
        .first(),
      onVisibleBoards(
        db.table<any>(`survey_responses as sr`).where({ 'sr.client_id': clientId }),
        'sr.ticket_id'
      )
        .select(
          knex.raw(AVERAGE_RATING_SQL),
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
          ? Number(((toNumber(periodInvitationsRow?.responded_count) / periodInvitationCount) * 100).toFixed(2))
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
