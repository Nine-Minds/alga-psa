'use server';

import type { Knex } from 'knex';

import { withAuth } from '@alga-psa/auth';
import { hasPermission } from '@alga-psa/auth/rbac';
import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import { workedMinutes } from '@alga-psa/core';
import { isCommercialTimeEntry } from '@alga-psa/types';
import type { IUserWithRoles } from '@alga-psa/types';
import { hasClientTimeCoverage } from '@alga-psa/shared/billingClients/hourBlockService';
import {
  buildSlaDeadlineExplanation,
  type SlaDeadlineExplanation,
  type SlaExplanationAuditRow,
  type SlaExplanationTicketState,
} from '@alga-psa/shared/lib/sla/slaDeadlineExplanation';
import { SLA_CORRECTION_EVENT_TYPE } from '@alga-psa/shared/lib/sla/slaCorrections';
import { authorizeTicketRecordAccess, type TicketRecordRow } from '../lib/ticketRecordAuthorization';
import { canReadTicketSlaRecord } from '../lib/slaRecordVisibility';
import { ticketActionErrorFrom, type TicketActionError } from './ticketActionErrors';

function tenantScopedTable(
  conn: Knex | Knex.Transaction,
  table: string,
  tenant: string
): Knex.QueryBuilder {
  return tenantDb(conn, tenant).table(table);
}

export interface TicketScheduleEntrySummary {
  entryId: string;
  title: string | null;
  scheduledStart: string;
  scheduledEnd: string;
  status: string | null;
  assignedUserNames: string[];
  isUpcoming: boolean;
}

export interface TicketInteractionSummary {
  interactionId: string;
  title: string | null;
  typeName: string | null;
  interactionDate: string;
  durationMinutes: number | null;
  actorDisplayName: string | null;
}

export interface TicketBillingRollup {
  totalMinutes: number;
  billableMinutes: number;
  entryCount: number;
  uninvoicedBillableMinutes: number;
  contractName: string | null;
  hasTimeCoverage: boolean;
}

type TicketBillingRollupTotals = Omit<TicketBillingRollup, 'contractName' | 'hasTimeCoverage'>;

interface TicketTimeEntryDurationRow {
  entry_id: string;
  start_time: string | Date | null;
  end_time: string | Date | null;
  billable_duration: number | string | null;
  invoiced: unknown;
  billing_mode?: string | null;
}

function assertInternalUser(user: { user_type?: string }): void {
  if (user.user_type === 'client') {
    throw new Error('Permission denied: ticket bento data is internal-only in v1');
  }
}

async function assertCanReadTicket(
  user: Parameters<typeof hasPermission>[0],
  trx: Knex.Transaction,
  tenant: string,
  ticketId: string,
): Promise<TicketRecordRow> {
  if (!(await hasPermission(user, 'ticket', 'read', trx))) {
    throw new Error('Permission denied: cannot read ticket');
  }

  try {
    return await authorizeTicketRecordAccess({
      trx,
      tenant,
      user: user as IUserWithRoles,
      ticketId,
      action: 'read',
    });
  } catch (error) {
    if (error instanceof Error && error.message === 'Ticket not found') {
      throw new Error('Permission denied: Cannot access ticket');
    }
    throw error;
  }
}

function normalizeRequiredIso(value: unknown, fieldName: string): string {
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (typeof value === 'string' && value.length > 0) {
    return value;
  }
  throw new Error(`${fieldName} is required`);
}

function normalizeNullableNumber(value: unknown, fieldName: string): number | null {
  if (value === null || value === undefined) {
    return null;
  }
  const numericValue = Number(value);
  if (!Number.isFinite(numericValue)) {
    throw new Error(`${fieldName} must be numeric`);
  }
  return numericValue;
}

function normalizeNumberOrZero(value: unknown, fieldName: string): number {
  if (value === null || value === undefined) {
    return 0;
  }
  const numericValue = Number(value);
  if (!Number.isFinite(numericValue)) {
    throw new Error(`${fieldName} must be numeric`);
  }
  return numericValue;
}

function toDate(value: unknown, fieldName: string): Date {
  if (value instanceof Date) {
    return value;
  }
  if (typeof value === 'string' && value.length > 0) {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) {
      return parsed;
    }
  }
  throw new Error(`${fieldName} must be a valid date`);
}

function toStringArray(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0);
  }
  return [];
}

function isInvoiced(value: unknown): boolean {
  return value === true || value === 'true' || value === 't';
}

function validateLimit(limit: number | undefined): number {
  if (limit === undefined) {
    return 10;
  }
  if (!Number.isInteger(limit) || limit <= 0) {
    throw new Error('limit must be a positive integer');
  }
  return limit;
}

export const getTicketScheduleEntries = withAuth(
  async (
    user,
    { tenant },
    ticketId: string,
  ): Promise<TicketScheduleEntrySummary[] | TicketActionError> => {
    try {
    if (!tenant) {
      throw new Error('Tenant required');
    }
    if (!ticketId) {
      throw new Error('ticketId required');
    }

    assertInternalUser(user as { user_type?: string });

    const { knex } = await createTenantKnex();

    return await withTransaction(knex, async (trx: Knex.Transaction) => {
      await assertCanReadTicket(user, trx, tenant, ticketId);

      const now = new Date();
      const query = tenantScopedTable(trx, 'schedule_entries as se', tenant)
        .where({
          'se.work_item_id': ticketId,
          'se.work_item_type': 'ticket',
        })
        .select(
          'se.entry_id',
          'se.title',
          'se.scheduled_start',
          'se.scheduled_end',
          'se.status',
          trx.raw(
            "COALESCE(array_remove(array_agg(DISTINCT COALESCE(NULLIF(TRIM(CONCAT_WS(' ', NULLIF(u.first_name, ''), NULLIF(u.last_name, ''))), ''), NULLIF(u.username, ''))), NULL), ARRAY[]::text[]) AS assigned_user_names",
          ),
        )
        .groupBy('se.entry_id', 'se.title', 'se.scheduled_start', 'se.scheduled_end', 'se.status')
        .orderByRaw('CASE WHEN se.scheduled_end >= ? THEN 0 ELSE 1 END ASC', [now])
        .orderByRaw('CASE WHEN se.scheduled_end >= ? THEN se.scheduled_start END ASC', [now])
        .orderByRaw('CASE WHEN se.scheduled_end < ? THEN se.scheduled_start END DESC', [now])
        .limit(10);

      const facade = tenantDb(trx, tenant);
      facade.tenantJoin(query, 'schedule_entry_assignees as sea', 'se.entry_id', 'sea.entry_id', { type: 'left' });
      facade.tenantJoin(query, 'users as u', 'sea.user_id', 'u.user_id', { type: 'left' });

      const rows = (await query) as Array<Record<string, unknown>>;
      return rows.map((row) => {
        const scheduledStart = normalizeRequiredIso(row.scheduled_start, 'schedule_entries.scheduled_start');
        const scheduledEnd = normalizeRequiredIso(row.scheduled_end, 'schedule_entries.scheduled_end');

        return {
          entryId: row.entry_id as string,
          title: (row.title as string | null) ?? null,
          scheduledStart,
          scheduledEnd,
          status: (row.status as string | null) ?? null,
          assignedUserNames: toStringArray(row.assigned_user_names),
          isUpcoming: toDate(scheduledEnd, 'schedule_entries.scheduled_end').getTime() >= now.getTime(),
        };
      });
    });
    } catch (error) {
      const expected = ticketActionErrorFrom(error);
      if (expected) return expected;
      throw error;
    }
  },
);

export const getTicketInteractions = withAuth(
  async (
    user,
    { tenant },
    ticketId: string,
    opts?: { limit?: number },
  ): Promise<TicketInteractionSummary[] | TicketActionError> => {
    try {
    if (!tenant) {
      throw new Error('Tenant required');
    }
    if (!ticketId) {
      throw new Error('ticketId required');
    }

    assertInternalUser(user as { user_type?: string });
    const limit = validateLimit(opts?.limit);

    const { knex } = await createTenantKnex();

    return await withTransaction(knex, async (trx: Knex.Transaction) => {
      await assertCanReadTicket(user, trx, tenant, ticketId);

      const query = tenantScopedTable(trx, 'interactions as i', tenant)
        .where('i.ticket_id', ticketId)
        .orderBy('i.interaction_date', 'desc')
        .limit(limit)
        .select(
          'i.interaction_id',
          'i.title',
          'i.interaction_date',
          'i.duration',
          trx.raw('COALESCE(it.type_name, sit.type_name) AS type_name'),
          trx.raw(
            "COALESCE(NULLIF(TRIM(CONCAT_WS(' ', NULLIF(u.first_name, ''), NULLIF(u.last_name, ''))), ''), NULLIF(u.username, ''), NULLIF(c.full_name, '')) AS actor_display_name",
          ),
        );

      const facade = tenantDb(trx, tenant);
      // A phone call keeps its caller's client when the ticket moves, so
      // hide it from the new client. Everything else follows the ticket.
      facade.tenantJoin(query, 'tickets as linked', 'i.ticket_id', 'linked.ticket_id');
      query.whereNotExists(
        facade.table('telephony_call_records as moved_call')
          .select(trx.raw('1'))
          .whereRaw('moved_call.interaction_id = i.interaction_id')
          .whereRaw('i.client_id IS DISTINCT FROM linked.client_id'),
      );
      facade.tenantJoin(query, 'interaction_types as it', 'i.type_id', 'it.type_id', { type: 'left' });
      facade.tenantJoin(query, 'system_interaction_types as sit', 'i.type_id', 'sit.type_id', { type: 'left' });
      facade.tenantJoin(query, 'users as u', 'i.user_id', 'u.user_id', { type: 'left' });
      facade.tenantJoin(query, 'contacts as c', 'i.contact_name_id', 'c.contact_name_id', { type: 'left' });

      const rows = (await query) as Array<Record<string, unknown>>;
      return rows.map((row) => ({
        interactionId: row.interaction_id as string,
        title: (row.title as string | null) ?? null,
        typeName: (row.type_name as string | null) ?? null,
        interactionDate: normalizeRequiredIso(row.interaction_date, 'interactions.interaction_date'),
        durationMinutes: normalizeNullableNumber(row.duration, 'interactions.duration'),
        actorDisplayName: (row.actor_display_name as string | null) ?? null,
      }));
    });
    } catch (error) {
      const expected = ticketActionErrorFrom(error);
      if (expected) return expected;
      throw error;
    }
  },
);

export const getTicketBillingRollup = withAuth(
  async (
    user,
    { tenant },
    ticketId: string,
  ): Promise<TicketBillingRollup | TicketActionError> => {
    try {
    if (!tenant) {
      throw new Error('Tenant required');
    }
    if (!ticketId) {
      throw new Error('ticketId required');
    }

    assertInternalUser(user as { user_type?: string });

    const { knex } = await createTenantKnex();

    return await withTransaction(knex, async (trx: Knex.Transaction) => {
      const ticket = await assertCanReadTicket(user, trx, tenant, ticketId);

      const timeEntryRows = (await tenantScopedTable(trx, 'time_entries', tenant)
        .where({
          work_item_id: ticketId,
          work_item_type: 'ticket',
        })
        .select('entry_id', 'start_time', 'end_time', 'billable_duration', 'invoiced', 'billing_mode')) as TicketTimeEntryDurationRow[];

      const rollup = timeEntryRows.reduce<TicketBillingRollupTotals>(
        (acc, row) => {
          // Logged time counts every entry; billable and not-invoiced time count commercial entries only, so an
          // operational (seat technician) entry never reads as billable on the ticket (S28 / F068, `isCommercialTimeEntry`).
          const billableDuration = isCommercialTimeEntry(row)
            ? normalizeNumberOrZero(row.billable_duration, 'time_entries.billable_duration')
            : 0;
          acc.totalMinutes += workedMinutes(row);
          acc.billableMinutes += billableDuration;
          acc.entryCount += 1;
          if (!isInvoiced(row.invoiced)) {
            acc.uninvoicedBillableMinutes += billableDuration;
          }
          return acc;
        },
        {
          totalMinutes: 0,
          billableMinutes: 0,
          entryCount: 0,
          uninvoicedBillableMinutes: 0,
        },
      );

      let contractName: string | null = null;
      let hasTimeCoverage = false;
      if (ticket.client_id) {
        const contractQuery = tenantScopedTable(trx, 'client_contracts as cc', tenant)
          .where({
            'cc.client_id': ticket.client_id,
            'cc.is_active': true,
          })
          .andWhere('c.status', 'active')
          .select('c.contract_name')
          // Multiple active contracts can exist; v1 uses the newest contract row.
          .orderBy('c.created_at', 'desc')
          .orderBy('c.contract_id', 'desc')
          .first();
        tenantDb(trx, tenant).tenantJoin(contractQuery, 'contracts as c', 'cc.contract_id', 'c.contract_id');

        const activeContract = await contractQuery as { contract_name?: string | null } | undefined;
        contractName = activeContract?.contract_name ?? null;
        if (rollup.entryCount > 0) {
          hasTimeCoverage = await hasClientTimeCoverage(trx, tenant, ticket.client_id);
        }
      }

      return {
        ...rollup,
        contractName,
        hasTimeCoverage,
      };
    });
    } catch (error) {
      const expected = ticketActionErrorFrom(error);
      if (expected) return expected;
      throw error;
    }
  },
);

export interface TicketAppointmentRequestSummary {
  appointmentRequestId: string;
  serviceName: string | null;
  status: string;
  /** YYYY-MM-DD (client-requested calendar date). */
  requestedDate: string | null;
  /** HH:MM (client-requested start time, in requesterTimezone). */
  requestedTime: string | null;
  requestedDurationMinutes: number | null;
  requesterTimezone: string | null;
}

function normalizeDateOnly(value: unknown): string | null {
  if (value instanceof Date) {
    return value.toISOString().slice(0, 10);
  }
  if (typeof value === 'string' && value.length >= 10) {
    return value.slice(0, 10);
  }
  return null;
}

function normalizeTimeOnly(value: unknown): string | null {
  if (value instanceof Date) {
    return value.toISOString().slice(11, 16);
  }
  if (typeof value === 'string' && value.length >= 5) {
    return value.slice(0, 5);
  }
  return null;
}

/**
 * Client-requested appointment slots linked to a ticket, for the "Appointment
 * requests" tile. Distinct from booked schedule entries ("Next visit"): these
 * are pending/approved/declined requests awaiting or reflecting a dispatch
 * decision. Query mirrors the legacy getTicketAppointmentRequests in
 * ticketActions but returns a typed, internal-only summary.
 */
export const getTicketAppointmentRequests = withAuth(
  async (
    user,
    { tenant },
    ticketId: string,
  ): Promise<TicketAppointmentRequestSummary[] | TicketActionError> => {
    try {
    if (!tenant) {
      throw new Error('Tenant required');
    }
    if (!ticketId) {
      throw new Error('ticketId required');
    }

    assertInternalUser(user as { user_type?: string });

    const { knex } = await createTenantKnex();

    return await withTransaction(knex, async (trx: Knex.Transaction) => {
      await assertCanReadTicket(user, trx, tenant, ticketId);

      const query = tenantScopedTable(trx, 'appointment_requests as ar', tenant)
        .where('ar.ticket_id', ticketId)
        .orderBy('ar.created_at', 'desc')
        .select(
          'ar.appointment_request_id',
          'ar.status',
          'ar.requested_date',
          'ar.requested_time',
          'ar.requested_duration',
          'ar.requester_timezone',
          'sc.service_name',
        );

      tenantDb(trx, tenant).tenantJoin(query, 'service_catalog as sc', 'ar.service_id', 'sc.service_id', { type: 'left' });

      const rows = (await query) as Array<Record<string, unknown>>;
      return rows.map((row) => ({
        appointmentRequestId: row.appointment_request_id as string,
        serviceName: (row.service_name as string | null) ?? null,
        status: (row.status as string | null) ?? 'pending',
        requestedDate: normalizeDateOnly(row.requested_date),
        requestedTime: normalizeTimeOnly(row.requested_time),
        requestedDurationMinutes: normalizeNullableNumber(row.requested_duration, 'appointment_requests.requested_duration'),
        requesterTimezone: (row.requester_timezone as string | null) ?? null,
      }));
    });
    } catch (error) {
      const expected = ticketActionErrorFrom(error);
      if (expected) return expected;
      throw error;
    }
  },
);

/**
 * Name of the SLA policy applied to a ticket, for the "SLA clocks" tile
 * header. Returns null when no policy applies.
 */
export const getTicketSlaPolicyName = withAuth(
  async (
    user,
    { tenant },
    ticketId: string,
  ): Promise<{ policyName: string | null } | TicketActionError> => {
    try {
    if (!tenant) {
      throw new Error('Tenant required');
    }
    if (!ticketId) {
      throw new Error('ticketId required');
    }

    assertInternalUser(user as { user_type?: string });

    const { knex } = await createTenantKnex();

    return await withTransaction(knex, async (trx: Knex.Transaction) => {
      await assertCanReadTicket(user, trx, tenant, ticketId);

      const row = await tenantScopedTable(trx, 'tickets as t', tenant)
        .where({ 't.ticket_id': ticketId })
        .whereNotNull('t.sla_policy_id')
        .join('sla_policies as sp', function joinPolicies() {
          this.on('sp.sla_policy_id', 't.sla_policy_id').andOn('sp.tenant', 't.tenant');
        })
        .first(['sp.policy_name']) as { policy_name: string | null } | undefined;

      return { policyName: row?.policy_name ?? null };
    });
    } catch (error) {
      const expected = ticketActionErrorFrom(error);
      if (expected) return expected;
      throw error;
    }
  },
);

/**
 * Evidence behind a ticket's response and resolution deadlines, for the SLA
 * clock detail view: the inputs each clock ran on, its pauses and outcome, and
 * the source events in order. Built only from the ticket's persisted SLA
 * fields and its audit events — never recomputed from the policy as it is
 * configured today — with missing historical evidence and disagreements
 * reported explicitly.
 *
 * Internal users with ticket read access only. The account names the policy,
 * targets and business hours, which stay private to the tenant that owns them.
 */
export const getTicketSlaDeadlineExplanation = withAuth(
  async (
    user,
    { tenant },
    ticketId: string,
  ): Promise<SlaDeadlineExplanation | TicketActionError> => {
    try {
    if (!tenant) {
      throw new Error('Tenant required');
    }
    if (!ticketId) {
      throw new Error('ticketId required');
    }

    assertInternalUser(user as { user_type?: string });

    const { knex } = await createTenantKnex();

    // Awaited so a denial inside the transaction is returned as an action error.
    return await withTransaction(knex, async (trx: Knex.Transaction) => {
      await assertCanReadTicket(user, trx, tenant, ticketId);
      const ticket = await tenantScopedTable(trx, 'tickets', tenant)
        .where({ ticket_id: ticketId })
        .first([
          'ticket_id',
          'sla_policy_id',
          'sla_started_at',
          'sla_response_due_at',
          'sla_response_at',
          'sla_response_met',
          'sla_resolution_due_at',
          'sla_resolution_at',
          'sla_resolution_met',
          'sla_paused_at',
          'sla_total_pause_minutes',
        ]) as SlaExplanationTicketState | undefined;
      if (!ticket) {
        throw new Error('Ticket not found');
      }

      const auditQuery = tenantScopedTable(trx, 'sla_audit_log as sal', tenant)
        .where('sal.ticket_id', ticketId)
        .orderBy('sal.created_at', 'asc')
        .orderBy('sal.log_id', 'asc')
        .select(
          'sal.log_id',
          'sal.event_type',
          'sal.event_data',
          'sal.created_at',
          'sal.triggered_by',
          trx.raw(
            "COALESCE(NULLIF(TRIM(CONCAT_WS(' ', NULLIF(u.first_name, ''), NULLIF(u.last_name, ''))), ''), NULLIF(u.username, '')) AS triggered_by_name",
          ),
        );
      tenantDb(trx, tenant).tenantJoin(auditQuery, 'users as u', 'sal.triggered_by', 'u.user_id', { type: 'left' });
      // Same rule as ticket history: a correction, with its reason and author, is the MSP's own record and is
      // not read for a seat technician. The clocks themselves are explained from the remaining events.
      if (!(await canReadTicketSlaRecord(trx, tenant, user))) {
        auditQuery.whereNot('sal.event_type', SLA_CORRECTION_EVENT_TYPE);
      }
      const auditRows = (await auditQuery) as SlaExplanationAuditRow[];

      const currentPolicy = ticket.sla_policy_id
        ? await tenantScopedTable(trx, 'sla_policies', tenant)
            .where({ sla_policy_id: ticket.sla_policy_id })
            .first(['sla_policy_id', 'policy_name']) as { sla_policy_id: string; policy_name: string | null } | undefined
        : undefined;

      return buildSlaDeadlineExplanation({
        ticket,
        auditRows,
        currentPolicy: currentPolicy
          ? { policyId: currentPolicy.sla_policy_id, policyName: currentPolicy.policy_name ?? null }
          : null,
      });
    });
    } catch (error) {
      const expected = ticketActionErrorFrom(error);
      if (expected) return expected;
      throw error;
    }
  },
);
