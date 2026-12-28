'use server'

import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import { withAuth } from '@alga-psa/auth';
import { assertMspPermission, hasMspPermission, hasMspPermissions } from '../../lib/authHelpers';
import type { Knex } from 'knex';
import type { IUserWithRoles } from '@alga-psa/types';
import { createClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import { createTicketReadScope } from '@alga-psa/authorization/ticketScopeAuthorization';
import { invitationRefusedAtUseTime } from '@alga-psa/portal-shared/lib/portalInvitationStateQuery';

export interface ContactTicketSummaryRow {
  ticket_id: string;
  ticket_number: string | number | null;
  title: string | null;
  entered_at: string | null;
  status_name: string | null;
  is_closed: boolean;
  priority_name: string | null;
  urgency: string | null;
  itil_urgency: number | null;
}

export interface ContactTicketsSummary {
  rows: ContactTicketSummaryRow[];
  openCount: number;
  urgentCount: number;
  totalCount: number;
}

export interface ContactStatsSummary {
  openTickets: number;
  urgentTickets: number;
  totalTickets: number;
  lastInteraction: {
    title: string | null;
    type: string | null;
    date: string | null;
  } | null;
  satisfaction: {
    average: number | null;
    count: number;
  };
}

export interface ContactPortalSummary {
  hasAccount: boolean;
  accountInactive: boolean;
  lastSignIn: string | null;
  /**
   * When the contact's latest invitation last went out — the resend date once it
   * was chased up, not the day the row was first written.
   */
  invitedAt: string | null;
  /**
   * The standing of that latest invitation. Lapsed invitations are retained, so
   * "there is a row" no longer means "an invitation is outstanding"; `expired`
   * also covers a link the setup page refuses (deactivated contact, or an
   * address the contact no longer has), by the same rule the client's contact
   * list classifies on.
   */
  invitationState: 'none' | 'pending' | 'expired';
}

export interface ContactRelatedWorkSummary {
  projects: Array<{
    project_id: string;
    project_name: string | null;
    project_number: string | number | null;
    status_name: string | null;
  }>;
  quotes: Array<{
    quote_id: string;
    quote_number: string | null;
    title: string | null;
    total_amount: number | string | null;
    status: string | null;
    currency_code: string | null;
  }>;
}

function scopedTable(trx: Knex | Knex.Transaction, tenant: string, table: string) {
  return tenantDb(trx, tenant).table(table);
}

// Tenants name urgencies freely; ITIL urgency (1=High … 5=Low) is the stable signal.
const URGENT_TICKET_CONDITION =
  "(LOWER(COALESCE(u.urgency_name, '')) IN ('critical', 'high', 'urgent') OR COALESCE(t.itil_urgency, 5) <= 2)";

async function assertContactReadable(
  trx: Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  contactId: string,
): Promise<void> {
  const scope = await createClientScopeContext(trx, tenant, user);
  if (!await scope.permits('contact', contactId)) throw new Error('Contact not found');
}

function asCount(value: unknown): number {
  if (typeof value === 'number') return value;
  if (typeof value === 'string') return Number.parseInt(value, 10) || 0;
  return 0;
}

/**
 * The contact's ticket rows and counts, all over the tickets the caller may read: the ticket list's read
 * narrowing is applied to each query, so a client-restricted caller's counts equal what their list returns.
 */
async function fetchTicketSummary(
  trx: Knex.Transaction,
  tenant: string,
  contactId: string,
  user: IUserWithRoles,
): Promise<ContactTicketsSummary> {
  const readable = await createTicketReadScope(trx, tenant, user);
  const rowsQuery = scopedTable(trx, tenant, 'tickets as t')
    .leftJoin('statuses as s', function joinStatus() {
      this.on('s.status_id', '=', 't.status_id').andOn('s.tenant', '=', 't.tenant');
    })
    .leftJoin('priorities as p', function joinPriority() {
      this.on('p.priority_id', '=', 't.priority_id').andOn('p.tenant', '=', 't.tenant');
    })
    .leftJoin('urgencies as u', function joinUrgency() {
      this.on('u.urgency_id', '=', 't.urgency_id').andOn('u.tenant', '=', 't.tenant');
    })
    .where('t.contact_name_id', contactId)
    .select(
      't.ticket_id',
      't.ticket_number',
      't.title',
      't.entered_at',
      't.is_closed',
      't.itil_urgency',
      'u.urgency_name as urgency',
      's.name as status_name',
      'p.priority_name',
    )
    .orderByRaw('COALESCE(t.is_closed, false) ASC')
    .orderByRaw(`CASE WHEN ${URGENT_TICKET_CONDITION} THEN 0 ELSE 1 END`)
    .orderBy('t.entered_at', 'desc')
    .limit(5);
  const rows = await readable.apply(rowsQuery, 't');

  const [openResult, urgentResult, totalResult] = await Promise.all([
    // Status-backed, not the denormalized tickets.is_closed column: that column
    // is stale on ~24% of production tickets (all claiming "open" while their
    // status says closed), which inflated this contact's open count. Same
    // predicate as getBoardListStats and the client pulse.
    readable.apply(scopedTable(trx, tenant, 'tickets as t')
      .leftJoin('statuses as s', function joinOpenStatuses() {
        this.on('t.status_id', '=', 's.status_id').andOn('t.tenant', '=', 's.tenant');
      })
      .where('t.contact_name_id', contactId)
      .whereRaw('s.is_closed IS NOT TRUE')
      .count<{ count: string | number }[]>('t.ticket_id as count'), 't'),
    readable.apply(scopedTable(trx, tenant, 'tickets as t')
      .leftJoin('urgencies as u', function joinUrgency() {
        this.on('u.urgency_id', '=', 't.urgency_id').andOn('u.tenant', '=', 't.tenant');
      })
      .leftJoin('statuses as s', function joinUrgentStatuses() {
        this.on('t.status_id', '=', 's.status_id').andOn('t.tenant', '=', 's.tenant');
      })
      .where('t.contact_name_id', contactId)
      .whereRaw('s.is_closed IS NOT TRUE')
      .whereRaw(URGENT_TICKET_CONDITION)
      .count<{ count: string | number }[]>('t.ticket_id as count'), 't'),
    readable.apply(scopedTable(trx, tenant, 'tickets as t')
      .where({ 't.contact_name_id': contactId })
      .count<{ count: string | number }[]>('t.ticket_id as count'), 't'),
  ]);

  return {
    rows: rows.map((row: any) => ({
      ticket_id: row.ticket_id,
      ticket_number: row.ticket_number ?? null,
      title: row.title ?? null,
      entered_at: row.entered_at ? new Date(row.entered_at).toISOString() : null,
      status_name: row.status_name ?? null,
      is_closed: Boolean(row.is_closed),
      priority_name: row.priority_name ?? null,
      urgency: row.urgency ?? null,
      itil_urgency: row.itil_urgency ?? null,
    })),
    openCount: asCount(openResult[0]?.count),
    urgentCount: asCount(urgentResult[0]?.count),
    totalCount: asCount(totalResult[0]?.count),
  };
}

export const getContactTicketsSummary = withAuth(async (
  user,
  { tenant },
  contactId: string,
): Promise<ContactTicketsSummary> => {
  await assertMspPermission(user, 'ticket', 'read', 'Permission denied: Cannot read tickets');
  const { knex } = await createTenantKnex();
  return withTransaction(knex, async (trx) => {
    await assertContactReadable(trx, tenant, user as IUserWithRoles, contactId);
    return fetchTicketSummary(trx, tenant, contactId, user as IUserWithRoles);
  });
});

export const getContactStats = withAuth(async (
  user,
  { tenant },
  contactId: string,
): Promise<ContactStatsSummary> => {
  await assertMspPermission(user, 'contact', 'read', 'Permission denied: Cannot read contacts');
  const { knex } = await createTenantKnex();

  return withTransaction(knex, async (trx) => {
    await assertContactReadable(trx, tenant, user as IUserWithRoles, contactId);
    if (!await tenantDb(trx, tenant).table('contacts').where({ contact_name_id: contactId }).first('contact_name_id')) {
      throw new Error('Contact not found');
    }
    const canReadTickets = await hasMspPermission(user, 'ticket', 'read', trx);
    const [tickets, lastInteraction, surveyRows] = await Promise.all([
      canReadTickets
        ? fetchTicketSummary(trx, tenant, contactId, user as IUserWithRoles)
        : { openCount: 0, urgentCount: 0, totalCount: 0 },
      scopedTable(trx, tenant, 'interactions as i')
        .leftJoin('interaction_types as it', function joinInteractionType() {
          this.on('it.type_id', '=', 'i.type_id').andOn('it.tenant', '=', 'i.tenant');
        })
        // system_interaction_types is a system-wide table with no tenant column.
        .leftJoin('system_interaction_types as sit', function joinSystemInteractionType() {
          this.on('sit.type_id', '=', 'i.type_id');
        })
        .where('i.contact_name_id', contactId)
        .select('i.title', trx.raw('COALESCE(it.type_name, sit.type_name) as type_name'), 'i.interaction_date')
        .orderBy('i.interaction_date', 'desc')
        .first(),
      scopedTable(trx, tenant, 'survey_responses')
        .where({ contact_id: contactId })
        .avg<{ average: string | number | null }[]>('rating as average')
        .count<{ count: string | number }[]>('response_id as count'),
    ]);

    const survey = surveyRows[0] as any;

    return {
      openTickets: tickets.openCount,
      urgentTickets: tickets.urgentCount,
      totalTickets: tickets.totalCount,
      lastInteraction: lastInteraction
        ? {
            title: lastInteraction.title ?? null,
            type: lastInteraction.type_name ?? null,
            date: lastInteraction.interaction_date ? new Date(lastInteraction.interaction_date).toISOString() : null,
          }
        : null,
      satisfaction: {
        average: survey?.average == null ? null : Number(survey.average),
        count: asCount(survey?.count),
      },
    };
  });
});

export const getContactPortalSummary = withAuth(async (
  user,
  { tenant },
  contactId: string,
): Promise<ContactPortalSummary> => {
  await assertMspPermission(user, 'contact', 'read', 'Permission denied: Cannot read contacts');
  const { knex } = await createTenantKnex();

  return withTransaction(knex, async (trx) => {
    await assertContactReadable(trx, tenant, user as IUserWithRoles, contactId);
    const [portalUser, latestInvitation, contactRow, additionalAddresses] = await Promise.all([
      scopedTable(trx, tenant, 'users')
        .where({ contact_id: contactId, user_type: 'client' })
        .select('is_inactive', 'last_login_at')
        .first(),
      scopedTable(trx, tenant, 'portal_invitations')
        .where({ contact_id: contactId })
        .orderBy('created_at', 'desc')
        .orderBy('invitation_id', 'desc')
        .select('created_at', 'expires_at', 'used_at', 'email', 'metadata')
        .first(),
      scopedTable(trx, tenant, 'contacts')
        .where({ contact_name_id: contactId })
        .select('email', 'is_inactive')
        .first(),
      // An invitation mailed to an address the MSP later kept as an additional
      // one still reaches this contact, so the tile judges the link against
      // every address they can receive at — the rule verifyToken applies.
      scopedTable(trx, tenant, 'contact_additional_email_addresses')
        .where({ contact_name_id: contactId })
        .select('email_address'),
    ]);

    // Lapsed invitations are kept for the MSP's "who never used theirs?" view,
    // so the tile has to say which of them is still outstanding instead of
    // reading "Invitation sent" for ever. A used or revoked latest row means
    // there is nothing outstanding (revoking stamps used_at).
    const invitationState: ContactPortalSummary['invitationState'] = !latestInvitation
      ? 'none'
      : latestInvitation.used_at
        ? 'none'
        : new Date(latestInvitation.expires_at) < new Date()
          ? 'expired'
          : invitationRefusedAtUseTime({
            contactInactive: contactRow?.is_inactive,
            contactEmails: [
              contactRow?.email,
              ...(additionalAddresses ?? []).map((row: { email_address: string | null }) => row.email_address),
            ],
            invitationEmail: latestInvitation.email,
          })
            ? 'expired'
            : 'pending';

    // A resend renews the row it reuses, so created_at alone would keep
    // reporting the first attempt long after the contact was chased up.
    const lastSentAt = latestInvitation?.metadata?.last_sent_at;
    const invitedAt = (typeof lastSentAt === 'string' ? lastSentAt : null)
      ?? (latestInvitation?.created_at ? new Date(latestInvitation.created_at).toISOString() : null);

    return {
      hasAccount: Boolean(portalUser),
      accountInactive: Boolean(portalUser?.is_inactive),
      lastSignIn: portalUser?.last_login_at ? new Date(portalUser.last_login_at).toISOString() : null,
      invitedAt,
      invitationState,
    };
  });
});

export const getContactRelatedWork = withAuth(async (
  user,
  { tenant },
  contactId: string,
): Promise<ContactRelatedWorkSummary> => {
  await assertMspPermission(user, 'contact', 'read', 'Permission denied: Cannot read contacts');
  const { knex } = await createTenantKnex();

  return withTransaction(knex, async (trx) => {
    await assertContactReadable(trx, tenant, user as IUserWithRoles, contactId);
    // Quotes are read under billing:read, as in the quote actions.
    const [canReadProjects, canReadQuotes] = await hasMspPermissions(user, [
      { resource: 'project', action: 'read' },
      { resource: 'billing', action: 'read' },
    ], trx);
    const [projects, quotes] = await Promise.all([
      canReadProjects ? scopedTable(trx, tenant, 'projects as p')
        .leftJoin('statuses as s', function joinStatus() {
          this.on('s.status_id', '=', 'p.status').andOn('s.tenant', '=', 'p.tenant');
        })
        .where('p.contact_name_id', contactId)
        .select('p.project_id', 'p.project_name', 'p.project_number', 's.name as status_name')
        .orderBy('p.updated_at', 'desc')
        .limit(3) : [],
      canReadQuotes ? scopedTable(trx, tenant, 'quotes')
        .where({ contact_id: contactId })
        .select('quote_id', 'quote_number', 'title', 'total_amount', 'status', 'currency_code')
        .orderBy('updated_at', 'desc')
        .limit(3) : [],
    ]);

    return {
      projects: projects.map((project: any) => ({
        project_id: project.project_id,
        project_name: project.project_name ?? null,
        project_number: project.project_number ?? null,
        status_name: project.status_name ?? null,
      })),
      quotes: quotes.map((quote: any) => ({
        quote_id: quote.quote_id,
        quote_number: quote.quote_number ?? null,
        title: quote.title ?? null,
        total_amount: quote.total_amount ?? null,
        status: quote.status ?? null,
        currency_code: quote.currency_code ?? null,
      })),
    };
  });
});
