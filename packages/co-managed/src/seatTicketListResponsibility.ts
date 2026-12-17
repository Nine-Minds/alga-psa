/**
 * The MSP ticket list's responsibility column and filter for seat arrangements.
 *
 * Offered to MSP staff (any reader the seat resolver does not govern) in a tenant that holds a seat
 * subject, while the seat shape is released for the tenant (`co-managed-seat` served). A seat
 * technician is offered named views instead (./seatTicketListViews). Everyone else resolves to "not
 * offered" from facts already loaded with the subject: a reader of a tenant with no seat technician
 * carries no seat facts, so the gate is never asked and no statement is issued for it.
 *
 * The value is read for the page's tickets only, in one statement, from the ticket query schema's
 * `seat_responsibility` predicate, the same definition the filter compiles through. A ticket whose
 * client has no live arrangement matches neither value and has none.
 *
 * Registration is a side effect of importing this module; `./capability` imports it.
 */
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { compilePredicateFragment } from '@alga-psa/predicates/sql';
import { createTicketQuerySchema } from '@alga-psa/shared/lib/ticketQuery/ticketQuerySchema';
import {
  registerTicketResponsibilityProvider,
  TicketResponsibilityError,
  type TicketResponsibility,
  type TicketResponsibilityProvider,
} from '@alga-psa/tickets/lib/ticketResponsibility';
import { coManagedSeatAuthority, coManagedSeatSubjectsPresent } from './seatAuthority';
import { coManagedSeatReleased } from './seatRelease';
import {
  CoManagedSeatHandoffError, handCoManagedSeatTicketToClientIt, handCoManagedSeatTicketToMsp, readCoManagedSeatTicketWork,
} from './seatTicketHandoff';

export const CO_MANAGED_SEAT_LIST_RESPONSIBILITY_PROVIDER_ID = 'co-managed-seat';

const RESPONSIBILITIES: readonly TicketResponsibility[] = ['client_it', 'msp'];

/**
 * Responsibility and revision of each ticket that has one, in one statement. The responsibility is the ticket query
 * schema's `seat_responsibility` predicate, the same definition the filter compiles through; the revision is the work
 * row's, zero for a ticket with no row (the MSP's until its first handoff).
 */
async function readStates(trx: Knex.Transaction, tenant: string, ticketIds: readonly string[]) {
  const result = new Map<string, { responsibility: TicketResponsibility; revision: number }>();
  if (ticketIds.length === 0) return result;
  const schema = createTicketQuerySchema();
  const [clientIt, msp] = RESPONSIBILITIES.map((value) =>
    compilePredicateFragment(schema, { join: 'and', clauses: [{ path: 'seat_responsibility', operator: 'equals', value }] }, { rootAlias: 't', tenant }));
  const rows: Array<{ ticket_id: string; responsibility: TicketResponsibility | null; revision: number | string | null }> = (await trx.raw(
    `SELECT t.ticket_id,
            CASE WHEN ${clientIt.sql} THEN 'client_it' WHEN ${msp.sql} THEN 'msp' END AS responsibility,
            (SELECT w.revision FROM co_managed_seat_ticket_work AS w WHERE w.tenant = t.tenant AND w.ticket_id = t.ticket_id) AS revision
       FROM tickets AS t
      WHERE t.tenant = ? AND t.ticket_id IN (${ticketIds.map(() => '?').join(', ')})`,
    [...clientIt.bindings, ...msp.bindings, tenant, ...ticketIds] as Knex.RawBinding[],
  )).rows;
  for (const row of rows) if (row.responsibility) result.set(row.ticket_id, { responsibility: row.responsibility, revision: Number(row.revision ?? 0) });
  return result;
}

export const coManagedSeatListResponsibilityProvider: TicketResponsibilityProvider = {
  async offered({ tenant, subject }) {
    if (coManagedSeatAuthority(subject)) return false;
    // No seat subject in the tenant: there is no responsibility to show, and the gate is not asked,
    // so a plain PSA tenant's list pays nothing for the column.
    if (!coManagedSeatSubjectsPresent(subject)) return false;
    return coManagedSeatReleased(tenant);
  },

  async handoffDirection({ tenant, subject }) {
    // MSP staff hand to client IT; a seat technician with a live scope hands to the MSP. Everyone else, and every
    // tenant the seat shape is not released for, is offered nothing.
    const authority = coManagedSeatAuthority(subject);
    if (authority && !authority.scope) return null;
    // A live scope implies seat facts, so this only spares the MSP reader of a tenant without seats.
    if (!coManagedSeatSubjectsPresent(subject)) return null;
    if (!await coManagedSeatReleased(tenant)) return null;
    return authority ? 'msp' : 'client_it';
  },

  async read(trx: Knex.Transaction, tenant: string, ticketIds: readonly string[]) {
    const result = new Map<string, TicketResponsibility>();
    for (const [ticketId, state] of await readStates(trx, tenant, ticketIds)) result.set(ticketId, state.responsibility);
    return result;
  },

  readStates,

  async load(trx, tenant, ticketId) {
    const work = await readCoManagedSeatTicketWork(trx, { sponsorTenant: tenant, ticketId });
    if (!work) return null;
    return { responsibility: work.responsibility, revision: work.revision, technicians: await seatTechnicians(trx, tenant, work.arrangementId) };
  },

  async handToClientIt(db, input) {
    try {
      const receipt = await handCoManagedSeatTicketToClientIt(db, {
        sponsorTenant: input.tenant, ticketId: input.ticketId, actorUserId: input.actorUserId, operationId: input.operationId,
        expectedRevision: input.expectedRevision, note: input.note, technicianUserId: input.technicianUserId ?? null,
      }, input.admitWrite);
      return { responsibility: receipt.to, revision: receipt.revision, technicians: [] };
    } catch (error) {
      if (error instanceof CoManagedSeatHandoffError) throw new TicketResponsibilityError(error.code);
      throw error;
    }
  },

  async handToMsp(db, input) {
    try {
      const receipt = await handCoManagedSeatTicketToMsp(db, {
        sponsorTenant: input.tenant, ticketId: input.ticketId, actorUserId: input.actorUserId, operationId: input.operationId,
        expectedRevision: input.expectedRevision, note: input.note,
      }, input.admitWrite);
      return { responsibility: receipt.to, revision: receipt.revision, technicians: [] };
    } catch (error) {
      if (error instanceof CoManagedSeatHandoffError) throw new TicketResponsibilityError(error.code);
      throw error;
    }
  },
};

/** The arrangement's active seat technicians, by display name, for the ticket screen's picker. */
async function seatTechnicians(trx: Knex.Transaction, tenant: string, arrangementId: string) {
  const sponsor = tenantDb(trx, tenant);
  const query = sponsor.table('co_managed_seat_assignments as sa').where({ 'sa.arrangement_id': arrangementId, 'sa.state': 'active' });
  sponsor.tenantJoin(query, 'users as u', 'sa.user_id', 'u.user_id');
  const rows: Array<{ user_id: string; first_name: string | null; last_name: string | null; username: string | null }> = await query
    .where({ 'u.user_type': 'internal', 'u.is_inactive': false })
    .select('u.user_id', 'u.first_name', 'u.last_name', 'u.username')
    .orderBy(['u.first_name', 'u.last_name']);
  return rows.map((row) => ({
    user_id: row.user_id,
    display_name: [row.first_name, row.last_name].filter(Boolean).join(' ').trim() || row.username || '',
  }));
}

/** Idempotent: registering again replaces the earlier registration. */
export function registerCoManagedSeatListResponsibility(): void {
  registerTicketResponsibilityProvider(CO_MANAGED_SEAT_LIST_RESPONSIBILITY_PROVIDER_ID, coManagedSeatListResponsibilityProvider);
}

registerCoManagedSeatListResponsibility();
