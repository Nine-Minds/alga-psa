'use server';

import { canSearchTicketOrigins } from '@alga-psa/authorization/ticketSearchAuthorization';
import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import type { Knex } from 'knex';
import { withAuth, hasPermission } from '@alga-psa/auth';
import type { IUserWithRoles, PaginatedResult } from '@alga-psa/types';
import { authorizeTicketRecordAccess } from '@alga-psa/authorization/ticketRecordAuthorization';

// MSP-only: email sending logs expose tenant-wide correspondence (subjects,
// addresses, ticket numbers, entity ids), so client-portal callers
// (user_type 'client') are always rejected.
function assertInternalEmailLogAccess(user: IUserWithRoles): void {
  if (user.user_type !== 'internal') {
    throw new Error('Permission denied: email log actions are internal-only');
  }
}

export interface EmailSendingLogRecord {
  id: number;
  tenant: string;
  message_id: string | null;
  provider_message_id: string | null;
  rfc_message_id: string | null;
  provider_id: string;
  provider_type: string;
  from_address: string;
  to_addresses: string[];
  cc_addresses: string[] | null;
  bcc_addresses: string[] | null;
  subject: string | null;
  status: 'sent' | 'failed' | 'bounced' | 'delivered' | 'opened' | 'clicked';
  error_message: string | null;
  metadata: Record<string, any> | null;
  sent_at: Date;
  delivered_at: Date | null;
  opened_at: Date | null;
  clicked_at: Date | null;
  entity_type: string | null;
  entity_id: string | null;
  contact_id: string | null;
  notification_subtype_id: number | null;
  thread_id: string | null;
  comment_id: string | null;
  reply_token_hash: string | null;
  reply_token_suffix: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface TicketEmailLogRecord {
  id: number;
  recipient: string | null;
  subject: string | null;
  status: EmailSendingLogRecord['status'];
  error_message: string | null;
  sent_at: Date;
}

function firstRecipient(value: unknown): string | null {
  if (Array.isArray(value)) {
    return value.find((item) => typeof item === 'string' && item.length > 0) ?? null;
  }
  if (typeof value !== 'string' || value.length === 0) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    if (Array.isArray(parsed)) {
      return parsed.find((item) => typeof item === 'string' && item.length > 0) ?? null;
    }
  } catch {
    // Legacy rows may store a single address as plain text.
  }
  return value;
}

export const getEmailLogsForTicket = withAuth(
  async (
    user,
    { tenant },
    ticketId: string,
    options?: { limit?: number }
  ): Promise<TicketEmailLogRecord[]> => {
    assertInternalEmailLogAccess(user);
    // Surfaced from the MSP ticket details UI, so mirror the ticket read check.
    if (!await hasPermission(user, 'ticket', 'read')) {
      throw new Error('Permission denied: cannot read ticket');
    }
    const { knex } = await createTenantKnex();
    const limit = Math.min(Math.max(options?.limit ?? 20, 1), 200);

    return withTransaction(knex, async (trx: Knex.Transaction) => {
      await authorizeTicketRecordAccess({ trx, tenant, user, ticketId, action: 'read' });

      const rows = await tenantDb(trx, tenant).table('email_sending_logs')
        .select(
          'id',
          'to_addresses',
          'subject',
          'status',
          'error_message',
          'sent_at'
        )
        .where({
          entity_type: 'ticket',
          entity_id: ticketId
        })
        .orderBy('sent_at', 'desc')
        .limit(limit);

      return rows.map((row) => ({
        id: row.id,
        recipient: firstRecipient(row.to_addresses),
        subject: row.subject,
        status: row.status,
        error_message: row.error_message,
        sent_at: row.sent_at,
      }));
    });
  }
);

export interface EmailLogFilters {
  page?: number;
  pageSize?: number;
  /**
   * Filter by sent_at >= startDate (ISO string).
   */
  startDate?: string;
  /**
   * Filter by sent_at <= endDate (ISO string).
   */
  endDate?: string;
  status?: EmailSendingLogRecord['status'];
  /**
   * Case-insensitive substring match against recipient(s).
   * (matches against to_addresses JSON payload)
   */
  recipientEmail?: string;
  /**
   * Case-insensitive substring match against ticket number.
   * Only applies for entity_type='ticket'.
   */
  ticketNumber?: string;
  sortBy?: 'sent_at';
  sortDirection?: 'asc' | 'desc';
}

export type EmailSendingLogListRecord = EmailSendingLogRecord & {
  ticket_number: string | null;
};

function parseDateFilter(input: string): Date | null {
  const parsed = new Date(input);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function parseDateOnlyEndExclusive(input: string): Date | null {
  const dateOnlyPattern = /^\d{4}-\d{2}-\d{2}$/;
  if (!dateOnlyPattern.test(input)) return null;

  const parsed = new Date(`${input}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime())) return null;
  parsed.setUTCDate(parsed.getUTCDate() + 1);
  return parsed;
}

export const getEmailLogs = withAuth(
  async (
    user,
    { tenant },
    filters: EmailLogFilters = {}
  ): Promise<PaginatedResult<EmailSendingLogListRecord>> => {
    // No dedicated email-log permission resource exists; the MSP system
    // monitoring page is the only consumer, so internal-only is the guard.
    assertInternalEmailLogAccess(user);
    const { knex } = await createTenantKnex();

    const page = Math.max(1, filters.page ?? 1);
    const pageSize = Math.min(Math.max(filters.pageSize ?? 50, 1), 200);
    const sortDirection = filters.sortDirection === 'asc' ? 'asc' : 'desc';
    const offset = (page - 1) * pageSize;

    return withTransaction(knex, async (trx: Knex.Transaction) => {
      const db = tenantDb(trx, tenant);
      let baseQuery = db.table('email_sending_logs as esl');
      db.tenantJoin(baseQuery, 'tickets as t', 'esl.entity_id', 't.ticket_id', {
        type: 'left',
        on(join) {
          join.andOn('esl.entity_type', '=', trx.raw('?', ['ticket']));
        },
      });

      if (filters.status) {
        baseQuery = baseQuery.where('esl.status', filters.status);
      }

      if (filters.startDate) {
        const parsedStartDate = parseDateFilter(filters.startDate);
        if (parsedStartDate) {
          baseQuery = baseQuery.where('esl.sent_at', '>=', parsedStartDate);
        }
      }

      if (filters.endDate) {
        const dateOnlyEndExclusive = parseDateOnlyEndExclusive(filters.endDate);
        if (dateOnlyEndExclusive) {
          baseQuery = baseQuery.where('esl.sent_at', '<', dateOnlyEndExclusive);
        } else {
          const parsedEndDate = parseDateFilter(filters.endDate);
          if (parsedEndDate) {
            baseQuery = baseQuery.where('esl.sent_at', '<=', parsedEndDate);
          }
        }
      }

      if (filters.recipientEmail) {
        const pattern = `%${filters.recipientEmail.trim()}%`;
        baseQuery = baseQuery.whereRaw('esl.to_addresses::text ILIKE ?', [pattern]);
      }

      if (filters.ticketNumber) {
        const pattern = `%${filters.ticketNumber.trim()}%`;
        const searchOrigins = await canSearchTicketOrigins(trx, tenant, user);
        baseQuery = baseQuery.where((builder) => {
          builder.whereRaw('t.ticket_number::text ILIKE ?', [pattern]);
          if (searchOrigins) builder.orWhereExists(
            db.table('external_entity_links as origin')
              .select('origin.link_id')
              .whereRaw('origin.tenant = t.tenant')
              .whereRaw('origin.entity_id = t.ticket_id')
              .whereRaw('origin.ticket_id = t.ticket_id')
              .where({ 'origin.entity_type': 'ticket', 'origin.relationship': 'origin', 'origin.portal_visible': true })
              .whereILike('origin.external_id', pattern)
          );
        });
      }

      const totalRow = await baseQuery
        .clone()
        .clearSelect()
        .clearOrder()
        .countDistinct<{ total: string }>({ total: 'esl.id' })
        .first();

      const total = parseInt(String(totalRow?.total ?? '0'), 10);
      const totalPages = total === 0 ? 0 : Math.ceil(total / pageSize);

      const data = await baseQuery
        .clone()
        .select<EmailSendingLogListRecord[]>(
          'esl.id',
          'esl.tenant',
          'esl.message_id',
          'esl.provider_message_id',
          'esl.rfc_message_id',
          'esl.provider_id',
          'esl.provider_type',
          'esl.from_address',
          'esl.to_addresses',
          'esl.cc_addresses',
          'esl.bcc_addresses',
          'esl.subject',
          'esl.status',
          'esl.error_message',
          'esl.metadata',
          'esl.sent_at',
          'esl.delivered_at',
          'esl.opened_at',
          'esl.clicked_at',
          'esl.entity_type',
          'esl.entity_id',
          'esl.contact_id',
          'esl.notification_subtype_id',
          'esl.thread_id',
          'esl.comment_id',
          'esl.reply_token_hash',
          'esl.reply_token_suffix',
          'esl.created_at',
          'esl.updated_at',
          trx.raw('t.ticket_number as ticket_number')
        )
        .orderBy('esl.sent_at', sortDirection)
        .limit(pageSize)
        .offset(offset);

      return {
        data,
        total,
        page,
        pageSize,
        totalPages
      };
    });
  }
);

export interface EmailLogMetrics {
  total: number;
  failed: number;
  today: number;
  failedRate: number;
}

export const getEmailLogMetrics = withAuth(
  async (user, { tenant }): Promise<EmailLogMetrics> => {
    assertInternalEmailLogAccess(user);
    const { knex } = await createTenantKnex();

    return withTransaction(knex, async (trx: Knex.Transaction) => {
      const startOfToday = new Date();
      startOfToday.setHours(0, 0, 0, 0);

      const result = (await tenantDb(trx, tenant).table('email_sending_logs')
        .select(
          trx.raw('COUNT(*)::int as total'),
          trx.raw(`COUNT(*) FILTER (WHERE status = 'failed')::int as failed`),
          trx.raw('COUNT(*) FILTER (WHERE sent_at >= ?)::int as today', [startOfToday])
        )
        .first()) as unknown as { total: number; failed: number; today: number } | undefined;

      const total = Number(result?.total ?? 0);
      const failed = Number(result?.failed ?? 0);
      const today = Number(result?.today ?? 0);

      return {
        total,
        failed,
        today,
        failedRate: total > 0 ? failed / total : 0
      };
    });
  }
);
