import { exclusiveEndBound } from '@alga-psa/reporting/actions/reportRange';

import { surveyConn, surveyDb, type SurveyQuerySource } from './surveyScope';

import { type BasicFormSchema } from '@alga-psa/forms';

import type {
  SurveyAnswerSummary,
  SurveyQuestionDistribution,
  SurveyDashboardFilters,
  SurveyDashboardMetrics,
  SurveyDistributionBucket,
  SurveyIssueSummary,
  SurveyResponseListItem,
  SurveyTrendPoint,
  SurveyClientSatisfactionSummary,
  SurveyClientPeriodSummary,
  SurveyTicketSatisfactionSummary,
  SurveyResponsePage,
} from '@alga-psa/types';

import { readSurveyFormSchema } from '../lib/surveyFormSchema';
import {
  collectSurveyQuestionDistributions,
  describeSurveyAnswers,
  readSurveyAnswers,
} from '../lib/surveyAnswers';

const RESPONSES_TABLE = 'survey_responses';
const FORM_VERSIONS_TABLE = 'survey_form_versions';
const INVITATIONS_TABLE = 'survey_invitations';
const TICKETS_TABLE = 'tickets';
const CLIENTS_TABLE = 'clients';
const CONTACTS_TABLE = 'contacts';
const USERS_TABLE = 'users';

/**
 * The negative rule, as SQL. Integer division on both operands, so it lands on
 * exactly the same boundary as negativeRatingThreshold() in JS: 1 of 3,
 * 1-2 of 5, 1-4 of 10.
 */
const NEGATIVE_RATING_SQL = 'sr.rating <= (sr.rating_scale * 2) / 5';

type SurveyTrendRow = {
  date: Date | string | null;
  average_rating: string | number | null;
  response_count: string | number | null;
};

const SurveyAnalyticsService = {
  async getDashboardMetrics(
    knex: SurveyQuerySource,
    tenantId: string,
    filters?: SurveyDashboardFilters
  ): Promise<SurveyDashboardMetrics> {
    const invitationsQuery = surveyDb(knex, tenantId).table<any>(`${INVITATIONS_TABLE} as si`);
    if (filters?.startDate) {
      invitationsQuery.andWhere('si.sent_at', '>=', filters.startDate);
    }
    if (filters?.endDate) {
      // The reports hub hands over the window's last calendar day, inclusive. `sent_at` is a timestamptz,
      // so comparing `<=` against a bare day reads it as that day's midnight and drops every invitation
      // sent on it — which, on a window that ends today, also moves the response-rate denominator.
      invitationsQuery.andWhere('si.sent_at', '<', exclusiveEndBound(filters.endDate));
    }

    const outstandingInvitationsQuery = invitationsQuery.clone().where('si.responded', false);

    const [
      totalInvitationsRow,
      totalResponsesRow,
      outstandingInvitationsRow,
      averageRatingRow,
      recentNegativeResponsesRow,
    ] = await Promise.all([
      invitationsQuery.clone().count<{ count: string }>('si.invitation_id as count').first(),
      baseResponseQuery(knex, tenantId, filters)
        .clone()
        .count<{ count: string }>('sr.response_id as count')
        .first(),
      outstandingInvitationsQuery
        .clone()
        .count<{ count: string }>('si.invitation_id as count')
        .first(),
      baseResponseQuery(knex, tenantId, filters)
        .clone()
        .avg<{ avg: string }>('sr.rating as avg')
        .first(),
      baseResponseQuery(knex, tenantId, filters)
        .clone()
        .whereRaw(NEGATIVE_RATING_SQL)
        .count<{ count: string }>('sr.response_id as count')
        .first(),
    ]);

    const totalInvitations = toNumber(totalInvitationsRow?.count);
    const totalResponses = toNumber(totalResponsesRow?.count);
    const outstandingInvitations = toNumber(outstandingInvitationsRow?.count);
    const averageRating = toNullableNumber(averageRatingRow?.avg);
    const recentNegativeResponses = toNumber(recentNegativeResponsesRow?.count);
    const responseRate =
      totalInvitations > 0 ? Number(((totalResponses / totalInvitations) * 100).toFixed(2)) : 0;

    return {
      totalInvitations,
      totalResponses,
      responseRate,
      averageRating,
      outstandingInvitations,
      recentNegativeResponses,
    };
  },

  async getResponseTrend(
    knex: SurveyQuerySource,
    tenantId: string,
    filters?: SurveyDashboardFilters
  ): Promise<SurveyTrendPoint[]> {
    const rows = (await baseResponseQuery(knex, tenantId, filters)
      .select(
        surveyConn(knex).raw("date_trunc('day', sr.submitted_at)::date as date"),
        surveyConn(knex).raw('AVG(sr.rating)::numeric as average_rating'),
        surveyConn(knex).raw('COUNT(sr.response_id) as response_count')
      )
      .groupBy('date')
      .orderBy('date', 'asc')) as unknown as SurveyTrendRow[];

    return rows.map((row) => ({
      date: formatDate(row.date),
      averageRating: toNullableNumber(row.average_rating),
      responseCount: toNumber(row.response_count),
    }));
  },

  async getRatingDistribution(
    knex: SurveyQuerySource,
    tenantId: string,
    totalResponses: number,
    filters?: SurveyDashboardFilters
  ): Promise<SurveyDistributionBucket[]> {
    if (totalResponses === 0) {
      return [];
    }

    const rows = await baseResponseQuery(knex, tenantId, filters)
      .select('sr.rating')
      .count<{ count: string }>('sr.response_id as count')
      .groupBy('sr.rating')
      .orderBy('sr.rating', 'asc') as unknown as Array<{ rating: number; count: string }>;

    return rows.map((row) => {
      const count = toNumber(row.count);
      const percentage = totalResponses > 0 ? Number(((count / totalResponses) * 100).toFixed(2)) : 0;
      const rating =
        typeof row.rating === 'number'
          ? row.rating
          : Number(row.rating ?? 0);

      return {
        rating,
        count,
        percentage,
      };
    });
  },

  async getTopNegativeResponses(
    knex: SurveyQuerySource,
    tenantId: string,
    filters?: SurveyDashboardFilters,
    limit = 5
  ): Promise<SurveyIssueSummary[]> {
    const db = surveyDb(knex, tenantId);
    const query = baseResponseQuery(knex, tenantId, filters);

    db.tenantJoin(query, `${TICKETS_TABLE} as t`, 'sr.ticket_id', 't.ticket_id', {
      type: 'left',
      rootTenantColumn: 'sr.tenant',
    });
    db.tenantJoin(query, 'projects as p', 'sr.project_id', 'p.project_id', {
      type: 'left', rootTenantColumn: 'sr.tenant',
    });
    db.tenantJoin(query, `${CLIENTS_TABLE} as c`, 'sr.client_id', 'c.client_id', {
      type: 'left',
      rootTenantColumn: 'sr.tenant',
    });
    db.tenantJoin(query, `${USERS_TABLE} as u`, 'sr.tenant', 'u.tenant', {
      on: join => { join.andOn(function () {
        this.on('t.assigned_to', '=', 'u.user_id').orOn('p.assigned_to', '=', 'u.user_id');
      }); },
      type: 'left',
      rootTenantColumn: 'sr.tenant',
    });

    const rows = await query
      .whereRaw(NEGATIVE_RATING_SQL)
      .select(
        'sr.response_id as response_id',
        'sr.rating as rating',
        'sr.comment as comment',
        'sr.submitted_at as submitted_at',
        'sr.ticket_id as ticket_id',
        't.ticket_number as ticket_number',
        'sr.project_id as project_id',
        'p.project_number as project_number',
        'c.client_name as client_name',
        surveyConn(knex).raw("COALESCE(CONCAT(u.first_name, ' ', u.last_name), '') as technician_name")
      )
      .orderBy('sr.rating', 'asc')
      .orderBy('sr.submitted_at', 'desc')
      .limit(limit);

    return rows.map((row) => ({
      responseId: row.response_id,
      ticketId: row.ticket_id ?? null,
      ticketNumber: row.ticket_number ?? null,
      projectId: row.project_id ?? null,
      projectNumber: row.project_number ?? null,
      clientName: row.client_name ?? null,
      comment: row.comment ?? null,
      rating: typeof row.rating === 'number' ? row.rating : Number(row.rating ?? 0),
      submittedAt: formatDateTime(row.submitted_at),
      assignedAgentName: row.technician_name ? row.technician_name.trim() || null : null,
    }));
  },

  async getRecentResponses(
    knex: SurveyQuerySource,
    tenantId: string,
    filters?: SurveyDashboardFilters,
    limit = 10
  ): Promise<SurveyResponseListItem[]> {
    const { items } = await this.getResponsesPage(knex, tenantId, {
      filters,
      pageSize: limit,
    });
    return items;
  },

  async getResponsesPage(
    knex: SurveyQuerySource,
    tenantId: string,
    options?: {
      filters?: SurveyDashboardFilters;
      page?: number;
      pageSize?: number;
    }
  ): Promise<SurveyResponsePage> {
    const page = Math.max(1, options?.page ?? 1);
    const pageSize = Math.min(100, Math.max(1, options?.pageSize ?? 25));
    const filters = options?.filters;

    const baseQuery = baseResponseQuery(knex, tenantId, filters);

    const db = surveyDb(knex, tenantId);
    const responsesQuery = baseQuery.clone();

    db.tenantJoin(responsesQuery, `${TICKETS_TABLE} as t`, 'sr.ticket_id', 't.ticket_id', {
      type: 'left',
      rootTenantColumn: 'sr.tenant',
    });
    db.tenantJoin(responsesQuery, 'projects as p', 'sr.project_id', 'p.project_id', {
      type: 'left', rootTenantColumn: 'sr.tenant',
    });
    db.tenantJoin(responsesQuery, `${CLIENTS_TABLE} as c`, 'sr.client_id', 'c.client_id', {
      type: 'left',
      rootTenantColumn: 'sr.tenant',
    });
    db.tenantJoin(responsesQuery, `${CONTACTS_TABLE} as ct`, 'sr.contact_id', 'ct.contact_name_id', {
      type: 'left',
      rootTenantColumn: 'sr.tenant',
    });
    db.tenantJoin(responsesQuery, `${USERS_TABLE} as u`, 'sr.tenant', 'u.tenant', {
      on: join => { join.andOn(function () {
        this.on('t.assigned_to', '=', 'u.user_id').orOn('p.assigned_to', '=', 'u.user_id');
      }); },
      type: 'left',
      rootTenantColumn: 'sr.tenant',
    });

    responsesQuery
      .select(
        'sr.response_id as response_id',
        'sr.rating as rating',
        'sr.comment as comment',
        'sr.answers as answers',
        'sr.form_version_id as form_version_id',
        'sr.submitted_at as submitted_at',
        'sr.ticket_id as ticket_id',
        't.ticket_number as ticket_number',
        'sr.project_id as project_id',
        'p.project_number as project_number',
        'c.client_name as client_name',
        'ct.full_name as contact_name',
        surveyConn(knex).raw("COALESCE(CONCAT(u.first_name, ' ', u.last_name), '') as technician_name")
      )
      .orderBy('sr.submitted_at', 'desc')
      .limit(pageSize)
      .offset((page - 1) * pageSize);

    const countQuery = baseQuery
      .clone()
      .countDistinct<{ count: string }>('sr.response_id as count')
      .first();

    const [rows, totalCountRow] = await Promise.all([responsesQuery, countQuery]);
    const totalCount = toNumber(totalCountRow?.count);

    // Answers are described against the version each response answered, so a
    // later publish never relabels an answer somebody already gave.
    const schemas = await loadAnsweredSchemas(knex, tenantId, rows);

    const items = rows.map((row) => {
      const answers = describeSurveyAnswers(
        row.form_version_id ? schemas.get(row.form_version_id) : undefined,
        readSurveyAnswers(row.answers)
      );
      return {
        responseId: row.response_id,
        ticketId: row.ticket_id ?? null,
        ticketNumber: row.ticket_number ?? null,
        projectId: row.project_id ?? null,
        projectNumber: row.project_number ?? null,
        clientName: row.client_name ?? null,
        contactName: row.contact_name ?? null,
        rating: typeof row.rating === 'number' ? row.rating : Number(row.rating ?? 0),
        comment: row.comment ?? null,
        submittedAt: formatDateTime(row.submitted_at),
        technicianName: row.technician_name ? row.technician_name.trim() || null : null,
        ...(answers.length > 0 ? { answers } : {}),
      };
    });

    const hasMore = page * pageSize < totalCount;

    return {
      items,
      totalCount,
      page,
      pageSize,
      hasMore,
    };
  },

  /**
   * How each choice question of a template was answered, across every version
   * of its form. Counted in JS rather than in jsonb SQL: the answer keys are
   * the author's, the option lists live in the versions, and the survey tables
   * are tenant-local, so one read of the recent responses is both simpler and
   * cheaper than a query that has to join a schema to its own answers.
   */
  async getQuestionDistributions(
    knex: SurveyQuerySource,
    tenantId: string,
    filters?: SurveyDashboardFilters,
    limit = QUESTION_DISTRIBUTION_SAMPLE
  ): Promise<SurveyQuestionDistribution[]> {
    const rows = (await baseResponseQuery(knex, tenantId, filters)
      .clone()
      .select('sr.answers as answers', 'sr.form_version_id as form_version_id')
      .whereNotNull('sr.answers')
      .orderBy('sr.submitted_at', 'desc')
      .limit(limit)) as AnsweredRow[];

    if (rows.length === 0) {
      return [];
    }

    const schemas = await loadAnsweredSchemas(knex, tenantId, rows);

    return collectSurveyQuestionDistributions(
      rows.map((row) => ({
        schema: row.form_version_id ? schemas.get(row.form_version_id) : undefined,
        answers: readSurveyAnswers(row.answers),
      }))
    );
  },

  async getClientSummary(
    knex: SurveyQuerySource,
    tenantId: string,
    clientId: string
  ): Promise<SurveyClientSatisfactionSummary | null> {
    const db = surveyDb(knex, tenantId);
    const [clientRow, invitationCounts, responseCounts, averageRatingRow, lastResponseRow, trendRows] =
      await Promise.all([
        db.table<any>(`${CLIENTS_TABLE} as c`)
          .select('c.client_id as client_id', 'c.client_name as client_name')
          .where({ 'c.client_id': clientId })
          .first(),
        db.table<any>(`${INVITATIONS_TABLE} as si`)
          .count<{ count: string }>('si.invitation_id as count')
          .where({ 'si.client_id': clientId })
          .first(),
        db.table<any>(`${RESPONSES_TABLE} as sr`)
          .count<{ count: string }>('sr.response_id as count')
          .where({ 'sr.client_id': clientId })
          .first(),
        db.table<any>(`${RESPONSES_TABLE} as sr`)
          .avg<{ avg: string }>('sr.rating as avg')
          .where({ 'sr.client_id': clientId })
          .first(),
        db.table<any>(`${RESPONSES_TABLE} as sr`)
          .select('sr.submitted_at as submitted_at')
          .where({ 'sr.client_id': clientId })
          .orderBy('sr.submitted_at', 'desc')
          .first(),
        db.table<any>(`${RESPONSES_TABLE} as sr`)
          .select(
            surveyConn(knex).raw("date_trunc('month', sr.submitted_at)::date as date"),
            surveyConn(knex).raw('AVG(sr.rating)::numeric as average_rating'),
            surveyConn(knex).raw('COUNT(sr.response_id) as response_count')
          )
          .where({ 'sr.client_id': clientId })
          .groupBy('date')
          .orderBy('date', 'asc'),
      ]);

    if (!clientRow) {
      return null;
    }

    const invitations = toNumber(invitationCounts?.count);
    const responses = toNumber(responseCounts?.count);
    const responseRate = invitations > 0 ? Number(((responses / invitations) * 100).toFixed(2)) : null;

    return {
      clientId: clientRow.client_id,
      clientName: clientRow.client_name ?? null,
      totalResponses: responses,
      averageRating: toNullableNumber(averageRatingRow?.avg),
      lastResponseAt: lastResponseRow ? formatDateTime(lastResponseRow.submitted_at) : null,
      responseRate,
      trend: (trendRows as unknown as SurveyTrendRow[]).map((row) => ({
        date: formatDate(row.date),
        averageRating: toNullableNumber(row.average_rating),
        responseCount: toNumber(row.response_count),
      })),
    };
  },

  /**
   * One client's satisfaction over a window, plus the all-time average for
   * context. Unlike {@link getClientSummary} this is period-bounded, which is
   * what a service summary report for a quarter needs; the all-time figure
   * rides along so a single quiet quarter is readable against the history.
   *
   * `submitted_at` bounds the responses (when the client answered), while the
   * response rate counts the invitations *sent* in the same window, matching
   * the dashboard's invitation-based rate.
   *
   * `boardIds` narrows every figure to ratings given on tickets of those
   * boards. The client portal passes the boards a contact's visibility group
   * exposes, so the satisfaction number a client reads covers exactly the
   * tickets they may see; omit it (or pass null) for the MSP's client-wide view.
   */
  async getClientPeriodSummary(
    knex: Knex,
    tenantId: string,
    clientId: string,
    period: { from: Date; to: Date },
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
        db.table<any>(`${TICKETS_TABLE} as bt`).select('bt.ticket_id').whereIn('bt.board_id', boardIds)
      );
    };
    const [periodAverageRow, periodInvitationsRow, allTimeAverageRow] = await Promise.all([
      onVisibleBoards(
        db.table<any>(`${RESPONSES_TABLE} as sr`)
          .where({ 'sr.client_id': clientId })
          .andWhere('sr.submitted_at', '>=', period.from)
          .andWhere('sr.submitted_at', '<=', period.to),
        'sr.ticket_id'
      )
        .select(
          knex.raw('AVG(sr.rating)::numeric as average_rating'),
          knex.raw('COUNT(sr.response_id) as response_count')
        )
        .first(),
      onVisibleBoards(
        db.table<any>(`${INVITATIONS_TABLE} as si`)
          .where({ 'si.client_id': clientId })
          .andWhere('si.sent_at', '>=', period.from)
          .andWhere('si.sent_at', '<=', period.to),
        'si.ticket_id'
      )
        .count<{ count: string }>('si.invitation_id as count')
        .first(),
      onVisibleBoards(
        db.table<any>(`${RESPONSES_TABLE} as sr`).where({ 'sr.client_id': clientId }),
        'sr.ticket_id'
      )
        .select(
          knex.raw('AVG(sr.rating)::numeric as average_rating'),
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
  },

  async getTicketSummary(
    knex: SurveyQuerySource,
    tenantId: string,
    ticketId: string
  ): Promise<SurveyTicketSatisfactionSummary | null> {
    const db = surveyDb(knex, tenantId);
    const ticketRow = await db.table<any>(`${TICKETS_TABLE} as t`)
      .select('t.ticket_id as ticket_id', 't.ticket_number as ticket_number')
      .where({ 't.ticket_id': ticketId })
      .first();

    if (!ticketRow) {
      return null;
    }

    const [latestResponseRow, responseCountRow] = await Promise.all([
      db.table<any>(`${RESPONSES_TABLE} as sr`)
        .select('sr.rating as rating', 'sr.comment as comment', 'sr.submitted_at as submitted_at')
        .where({ 'sr.ticket_id': ticketId })
        .orderBy('sr.submitted_at', 'desc')
        .first(),
      db.table<any>(`${RESPONSES_TABLE} as sr`)
        .count<{ count: string }>('sr.response_id as count')
        .where({ 'sr.ticket_id': ticketId })
        .first(),
    ]);

    return {
      ticketId: ticketRow.ticket_id,
      ticketNumber: ticketRow.ticket_number ?? null,
      latestResponseRating: latestResponseRow?.rating ?? null,
      latestResponseComment: latestResponseRow?.comment ?? null,
      latestResponseAt: latestResponseRow ? formatDateTime(latestResponseRow.submitted_at) : null,
      totalResponses: toNumber(responseCountRow?.count),
    };
  }

};

export default SurveyAnalyticsService;

/** How many recent responses a distribution reads; a dashboard panel, not an export. */
const QUESTION_DISTRIBUTION_SAMPLE = 2000;

type AnsweredRow = { answers: unknown; form_version_id?: string | null };

/** The schemas the given responses were answered against, by version id. */
async function loadAnsweredSchemas(
  knex: SurveyQuerySource,
  tenantId: string,
  rows: ReadonlyArray<AnsweredRow>
): Promise<Map<string, BasicFormSchema>> {
  const versionIds = [
    ...new Set(
      rows
        .filter((row) => readSurveyAnswers(row.answers) !== null)
        .map((row) => row.form_version_id)
        .filter((versionId): versionId is string => Boolean(versionId))
    ),
  ];
  if (versionIds.length === 0) {
    return new Map();
  }

  const versionRows = (await surveyDb(knex, tenantId)
    .table<any>(FORM_VERSIONS_TABLE)
    .select('version_id', 'form_schema_snapshot')
    .whereIn('version_id', versionIds)) as Array<{
    version_id: string;
    form_schema_snapshot: unknown;
  }>;

  return new Map(
    versionRows.map((row) => [
      row.version_id,
      readSurveyFormSchema(
        typeof row.form_schema_snapshot === 'string'
          ? readSurveyAnswers(row.form_schema_snapshot)
          : row.form_schema_snapshot
      ),
    ])
  );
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

function formatDate(value: unknown): string {
  if (value instanceof Date) {
    return value.toISOString().split('T')[0];
  }
  if (typeof value === 'string') {
    return value.split('T')[0];
  }
  return '';
}

function formatDateTime(value: unknown): string {
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (typeof value === 'string') {
    return value;
  }
  return '';
}

function baseResponseQuery(knex: SurveyQuerySource, tenantId: string, filters?: SurveyDashboardFilters) {
  const query = surveyDb(knex, tenantId).table<any>(`${RESPONSES_TABLE} as sr`);

  if (filters?.startDate) {
    query.andWhere('sr.submitted_at', '>=', filters.startDate);
  }
  if (filters?.endDate) {
    // Same inclusive last day as the invitations above: without the step to the following midnight,
    // today's responses are missing from the ratings, the trend and "Recent responses".
    query.andWhere('sr.submitted_at', '<', exclusiveEndBound(filters.endDate));
  }
  if (filters?.clientId) {
    query.andWhere('sr.client_id', filters.clientId);
  }
  if (filters?.templateId) {
    query.andWhere('sr.template_id', filters.templateId);
  }
  if (filters?.technicianId) {
    surveyDb(knex, tenantId).tenantJoin(
      query,
      `${TICKETS_TABLE} as t_filter`,
      'sr.ticket_id',
      't_filter.ticket_id',
      {
        type: 'left',
        rootTenantColumn: 'sr.tenant',
      }
    );
    surveyDb(knex, tenantId).tenantJoin(query, 'projects as p_filter', 'sr.project_id', 'p_filter.project_id', {
      type: 'left', rootTenantColumn: 'sr.tenant',
    });
    query.andWhere(function () {
      this.where('t_filter.assigned_to', filters.technicianId!).orWhere('p_filter.assigned_to', filters.technicianId!);
    });
  }

  return query;
}
