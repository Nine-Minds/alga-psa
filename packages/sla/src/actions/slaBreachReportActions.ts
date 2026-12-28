'use server';

import { findReport } from '@alga-psa/reporting/catalog/reportCatalog';

import { CodedError } from '@alga-psa/ui/lib/errorHandling';
import { z } from 'zod';
import type { Knex } from 'knex';
import { withAuth } from '@alga-psa/auth';
import {
  createTenantKnex,
  localDateForInstant,
  resolveEffectiveTimeZone,
  withTransaction,
} from '@alga-psa/db';
import { type IUserWithRoles } from '@alga-psa/types';
import {
  createTicketReadScope,
  narrowTicketQueryToReadable,
} from '@alga-psa/authorization/ticketReadAuthorization';
import { projectReadableTicketRows, TICKET_AUTHORIZATION_COLUMNS, type TicketRecordRow } from '@alga-psa/authorization/ticketRecordAuthorization';
import { RequestLocalAuthorizationCache } from '@alga-psa/authorization/kernel';
import { assertReportAccess } from '@alga-psa/reporting/catalog/assertReportAccess';
import { clientScopedTenantDb } from '@alga-psa/reporting/lib/reports/clientScope';
import {
  reportingActionErrorFrom,
  type ReportingActionError,
} from '@alga-psa/reporting/actions/report-actions/reportingActionErrors';
import {
  clampReportRangeToToday,
  rangeConditionSql,
  resolveReportRange,
  type ReportDateRange,
  type ReportRangeInput,
  type ResolvedReportRange,
} from '@alga-psa/reporting/actions/reportRange';

/**
 * SLA breach rate by technician and by client, for a window the reader picks.
 *
 * Two things the SLA dashboard's existing widgets get wrong and this does not.
 * Response and resolution are reported separately, each against its own
 * denominator: a ticket whose response clock never started has no response
 * outcome, and counting it as "met" flatters the rate. And the rows are not
 * truncated to ten — a breach-rate table a manager reads to find the person or
 * the client that needs help cannot silently omit rows eleven onward.
 *
 * Ticket visibility is applied to the aggregate query and to the drill, through
 * the same narrowing the ticket list uses, so the count behind a rate and the
 * tickets listed under it are the same set of tickets.
 */

export type SlaBreachDimension = 'technician' | 'client';

/** Whose tickets a row may count. 'own' is one extra predicate; the hub's per-employee rule decides when it is used. */
export type SlaBreachRowScope = 'all' | 'own';

export interface SlaBreachOutcome {
  /** Tickets with an outcome recorded for this clock — the denominator of the rate. */
  total: number;
  met: number;
  breached: number;
  /** Percentage points to one decimal; null when nothing was measured. */
  breachRate: number | null;
}

export interface SlaBreachRateRow {
  dimensionId: string | null;
  dimensionName: string;
  /** Tickets in the window with at least one SLA outcome. */
  ticketCount: number;
  response: SlaBreachOutcome;
  resolution: SlaBreachOutcome;
}

export interface SlaBreachRateReport {
  dimension: SlaBreachDimension;
  rangeDays: number;
  range: ReportDateRange | null;
  rows: SlaBreachRateRow[];
  totals: {
    ticketCount: number;
    response: SlaBreachOutcome;
    resolution: SlaBreachOutcome;
  };
}

export interface SlaBreachedTicketRow {
  ticketId: string;
  ticketNumber: string | null;
  title: string | null;
  clientName: string | null;
  priorityName: string | null;
  assigneeName: string | null;
  responseBreached?: boolean;
  resolutionBreached?: boolean;
  breachedAt: string | null;
}

export interface SlaBreachedTickets {
  rows: SlaBreachedTicketRow[];
  /**
   * True when the row cap cut the list short. Said out loud on the screen: the
   * count beside the rate is the real one, and a reader who sees 100 rows under
   * a count of 412 with nothing explaining the gap has to assume one of the two
   * numbers is a bug.
   */
  truncated: boolean;
}

const DimensionSchema = z.enum(['technician', 'client']);

const RangeSchema = z.union([
  z.number(),
  z.object({ from: z.string(), to: z.string() }),
]);

const ReportInputSchema = z.object({
  dimension: DimensionSchema,
  range: RangeSchema.optional(),
});

const DrillInputSchema = ReportInputSchema.extend({
  /** Null is the "unassigned"/"no client" row. */
  dimensionId: z.string().nullable(),
  limit: z.number().int().positive().max(500).optional(),
});

export type GetSlaBreachRateReportInput = z.infer<typeof ReportInputSchema>;
export type GetSlaBreachedTicketsInput = z.infer<typeof DrillInputSchema>;

/**
 * The access rule is the `sla-breach` catalog entry, asserted here as well as on the route: internal
 * users holding BOTH `reports:read` and `ticket:read` on a tenant at or above the entry's plan floor.
 *
 * `ticket:read` rather than `sla_policy:read`: that permission governs who may configure policies,
 * while these numbers are derived from tickets, and a manager who may read tickets is exactly who may
 * read how those tickets did. The `sla` entry this sits beside carries the same pair.
 */
const SLA_BREACH_REPORT_ID = 'sla-breach' as const;

// The catalog currently allows all readable tickets. Only server policy may narrow this to 'own'.
async function restrictVisibleTickets(
  trx: Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  query: Knex.QueryBuilder,
  rowScope: SlaBreachRowScope = 'all',
): Promise<void> {
  if (rowScope === 'own') query.where('t.assigned_to', user.user_id);
  const readScope = await createTicketReadScope(trx, tenant, user);
  // ID filtering cannot project redactions onto joined fields or aggregate outcomes.
  if (readScope.rules.some(rule => rule.redactedFields?.length)) {
    throw new CodedError(
      'Permission denied: SLA reporting cannot project restricted ticket fields',
      'PERMISSION_DENIED',
      'msp/reports:errors.report.access.notPermitted',
    );
  }
  await narrowTicketQueryToReadable(trx, readScope, query, 't');
}

async function windowForViewer(
  knex: Knex,
  tenant: string,
  user: IUserWithRoles,
  requested: ResolvedReportRange,
): Promise<{ reportWindow: ResolvedReportRange; timeZone: string }> {
  if (!requested.range) return { reportWindow: requested, timeZone: 'UTC' };
  const timeZone = await resolveEffectiveTimeZone(knex, tenant, user.user_id);
  const today = localDateForInstant(new Date(), timeZone).toString();
  return { reportWindow: clampReportRangeToToday(requested, today), timeZone };
}

const toCount = (value: unknown): number => Number(value ?? 0) || 0;

/** A rate to one decimal place, or null when nothing was measured — never 0% for "no data". */
function outcome(total: unknown, breached: unknown): SlaBreachOutcome {
  const measured = toCount(total);
  const failed = toCount(breached);
  return {
    total: measured,
    met: measured - failed,
    breached: failed,
    breachRate: measured > 0 ? Math.round((failed / measured) * 1000) / 10 : null,
  };
}

function addOutcome(target: SlaBreachOutcome, source: SlaBreachOutcome): SlaBreachOutcome {
  const total = target.total + source.total;
  const breached = target.breached + source.breached;
  return {
    total,
    met: total - breached,
    breached,
    breachRate: total > 0 ? Math.round((breached / total) * 1000) / 10 : null,
  };
}

const EMPTY_OUTCOME: SlaBreachOutcome = { total: 0, met: 0, breached: 0, breachRate: null };

/**
 * The window predicate plus the SLA-outcome predicate every query here shares.
 * `rangeConditionSql` ends a custom window at midnight after its last day, so
 * the final day is included whole and tomorrow is not.
 */
function applyWindow(
  query: Knex.QueryBuilder,
  window: ResolvedReportRange,
  timeZone: string,
): Knex.QueryBuilder {
  const condition = rangeConditionSql('t.entered_at', window, timeZone);
  return query.whereRaw(condition.sql, condition.bindings);
}

export const getSlaBreachRateReport = withAuth(
  async (
    user,
    { tenant },
    input: GetSlaBreachRateReportInput,
  ): Promise<SlaBreachRateReport | ReportingActionError> => {
    const parsed = ReportInputSchema.safeParse(input);
    if (!parsed.success) return reportingActionErrorFrom(parsed.error)!;
    const { dimension } = parsed.data;

    try {
      const requestedWindow = resolveReportRange(parsed.data.range as ReportRangeInput | undefined);
      const { knex } = await createTenantKnex();
      await assertReportAccess(user as IUserWithRoles, tenant, SLA_BREACH_REPORT_ID, knex);
      const { reportWindow, timeZone } = await windowForViewer(knex, tenant, user, requestedWindow);

      return await withTransaction(knex, async (trx: Knex.Transaction) => {
        const scopedDb = await clientScopedTenantDb(trx, tenant, user, {
          reportId: 'sla.breach_rate', dataResources: findReport('sla-breach')?.dataResources ?? {}
        });

        const query = scopedDb.table('tickets as t').whereNotNull('t.sla_policy_id');
        applyWindow(query, reportWindow, timeZone);
        query.where(function withOutcome(this: Knex.QueryBuilder) {
          this.whereNotNull('t.sla_response_met').orWhereNotNull('t.sla_resolution_met');
        });

        if (dimension === 'technician') {
          scopedDb.tenantJoin(query, 'users as u', 't.assigned_to', 'u.user_id', { type: 'left' });
        } else {
          scopedDb.tenantJoin(query, 'clients as c', 't.client_id', 'c.client_id', { type: 'left' });
        }

        // Ticket visibility before the aggregate: the count behind a rate and the
        // tickets the drill lists are then the same set.
        await restrictVisibleTickets(trx, tenant, user, query);

        const rows = (await query
          .select(
            dimension === 'technician'
              ? trx.raw('t.assigned_to as dimension_id')
              : trx.raw('t.client_id as dimension_id'),
            dimension === 'technician'
              ? trx.raw("NULLIF(TRIM(CONCAT(u.first_name, ' ', u.last_name)), '') as dimension_name")
              : trx.raw('c.client_name as dimension_name'),
            trx.raw('COUNT(*) as ticket_count'),
            trx.raw('SUM(CASE WHEN t.sla_response_met IS NOT NULL THEN 1 ELSE 0 END) as response_total'),
            trx.raw('SUM(CASE WHEN t.sla_response_met = false THEN 1 ELSE 0 END) as response_breached'),
            trx.raw('SUM(CASE WHEN t.sla_resolution_met IS NOT NULL THEN 1 ELSE 0 END) as resolution_total'),
            trx.raw('SUM(CASE WHEN t.sla_resolution_met = false THEN 1 ELSE 0 END) as resolution_breached'),
          )
          .groupByRaw(
            dimension === 'technician'
              ? 't.assigned_to, u.first_name, u.last_name'
              : 't.client_id, c.client_name',
          )) as Array<Record<string, unknown>>;

        const mapped: SlaBreachRateRow[] = rows.map((row) => ({
          dimensionId: (row.dimension_id as string | null) ?? null,
          dimensionName: (row.dimension_name as string | null) ?? '',
          ticketCount: toCount(row.ticket_count),
          response: outcome(row.response_total, row.response_breached),
          resolution: outcome(row.resolution_total, row.resolution_breached),
        }));

        // Worst first, then by volume: the row a manager acts on is at the top,
        // and a 100% rate over one ticket does not outrank 40% over fifty.
        mapped.sort((left, right) => {
          const leftWorst = Math.max(left.response.breached, 0) + Math.max(left.resolution.breached, 0);
          const rightWorst = Math.max(right.response.breached, 0) + Math.max(right.resolution.breached, 0);
          if (rightWorst !== leftWorst) return rightWorst - leftWorst;
          return right.ticketCount - left.ticketCount;
        });

        const totals = mapped.reduce(
          (accumulator, row) => ({
            ticketCount: accumulator.ticketCount + row.ticketCount,
            response: addOutcome(accumulator.response, row.response),
            resolution: addOutcome(accumulator.resolution, row.resolution),
          }),
          { ticketCount: 0, response: EMPTY_OUTCOME, resolution: EMPTY_OUTCOME },
        );

        return {
          dimension,
          rangeDays: reportWindow.rangeDays,
          range: reportWindow.range,
          rows: mapped,
          totals,
        };
      });
    } catch (error) {
      const expected = reportingActionErrorFrom(error);
      if (expected) return expected;
      throw error;
    }
  },
);

/**
 * The breached tickets behind one row of the report: the same window, the same
 * dimension value, the same visibility narrowing. Every ticket listed is one
 * the reader can open.
 */
export const getSlaBreachedTickets = withAuth(
  async (
    user,
    { tenant },
    input: GetSlaBreachedTicketsInput,
  ): Promise<SlaBreachedTickets | ReportingActionError> => {
    const parsed = DrillInputSchema.safeParse(input);
    if (!parsed.success) return reportingActionErrorFrom(parsed.error)!;
    const { dimension, dimensionId, limit = 100 } = parsed.data;

    try {
      const requestedWindow = resolveReportRange(parsed.data.range as ReportRangeInput | undefined);
      const { knex } = await createTenantKnex();
      await assertReportAccess(user as IUserWithRoles, tenant, SLA_BREACH_REPORT_ID, knex);
      const { reportWindow, timeZone } = await windowForViewer(knex, tenant, user, requestedWindow);

      return await withTransaction(knex, async (trx: Knex.Transaction) => {
        const requestCache = new RequestLocalAuthorizationCache();
        const scopedDb = await clientScopedTenantDb(trx, tenant, user, {
          reportId: 'sla.breach_rate', dataResources: findReport('sla-breach')?.dataResources ?? {}, requestCache,
        });

        const query = scopedDb.table('tickets as t').whereNotNull('t.sla_policy_id');
        applyWindow(query, reportWindow, timeZone);
        query.where(function breachedOnly(this: Knex.QueryBuilder) {
          this.where('t.sla_response_met', false).orWhere('t.sla_resolution_met', false);
        });

        const dimensionColumn = dimension === 'technician' ? 't.assigned_to' : 't.client_id';
        if (dimensionId === null) query.whereNull(dimensionColumn);
        else query.where(dimensionColumn, dimensionId);

        scopedDb.tenantJoin(query, 'clients as c', 't.client_id', 'c.client_id', { type: 'left' });
        scopedDb.tenantJoin(query, 'priorities as p', 't.priority_id', 'p.priority_id', { type: 'left' });
        scopedDb.tenantJoin(query, 'users as u', 't.assigned_to', 'u.user_id', { type: 'left' });

        const rows = (await query
          .select(
            ...TICKET_AUTHORIZATION_COLUMNS.map((column) => `t.${column}`),
            't.ticket_number',
            't.title',
            'c.client_name',
            'p.priority_name',
            trx.raw("NULLIF(TRIM(CONCAT(u.first_name, ' ', u.last_name)), '') as assigned_to_name"),
            't.sla_response_met',
            't.sla_resolution_met',
            't.sla_resolution_at',
            't.sla_response_at',
            't.updated_at',
          )
          .orderByRaw('COALESCE(t.sla_resolution_at, t.sla_response_at, t.updated_at) DESC')
          // One more than the cap, so "there are more" is a fact rather than a
          // guess from a full page.
          .limit(limit + 1)) as Array<TicketRecordRow & Record<string, unknown>>;

        const truncated = rows.length > limit;
        const readable = await projectReadableTicketRows(trx, tenant, user, rows.slice(0, limit), requestCache);
        const mapped = readable.map((row): SlaBreachedTicketRow => {
          const breachedAt = 'sla_resolution_at' in row && 'sla_response_at' in row && 'updated_at' in row
            ? row.sla_resolution_at ?? row.sla_response_at ?? row.updated_at
            : null;
          return {
            ticketId: String(row.ticket_id),
            ticketNumber: (row.ticket_number as string | null) ?? null,
            title: (row.title as string | null) ?? null,
            clientName: (row.client_name as string | null) ?? null,
            priorityName: (row.priority_name as string | null) ?? null,
            assigneeName: (row.assigned_to_name as string | null) ?? null,
            ...('sla_response_met' in row ? { responseBreached: row.sla_response_met === false } : {}),
            ...('sla_resolution_met' in row ? { resolutionBreached: row.sla_resolution_met === false } : {}),
            breachedAt: breachedAt instanceof Date ? breachedAt.toISOString() : (breachedAt as string | null),
          };
        });

        return { rows: mapped, truncated };
      });
    } catch (error) {
      const expected = reportingActionErrorFrom(error);
      if (expected) return expected;
      throw error;
    }
  },
);
