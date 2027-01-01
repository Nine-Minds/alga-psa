/**
 * Transactional ticket creation for Huntress incidents. Mirrors the NinjaOne
 * ticket creator (ee/server/src/lib/integrations/ninjaone/alerts/ticketCreator.ts)
 * but takes the caller's transaction so the alert-row update commits
 * atomically with the ticket, and writes the post-rename board/category
 * columns.
 */

import { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { findForeignRmmMappingContactId, resolveRmmTicketContactId } from '@alga-psa/shared/rmm/alerts';
import { recordDroppedRequester } from '@alga-psa/shared/lib/tickets/droppedRequesterTrace';
import { SharedNumberingService } from '@alga-psa/shared/services/numberingService';
import { applyBoardDefaultWatchers } from '@alga-psa/shared/lib/tickets/boardDefaultWatchers';
import { TicketWatcherService } from '@alga-psa/shared/services/tickets/ticketWatcherService';
import { prepareTicketCreateFields } from '@alga-psa/shared/lib/tickets/boardFieldRules';
import { recordBoardFieldFallback } from '@alga-psa/shared/lib/tickets/boardFieldFallbackTrace';
import { recordTicketContactGroupChange, resolveTicketContactGroupForCreate } from '@alga-psa/shared/lib/tickets/ticketContactGroup';

export interface CreateHuntressTicketParams {
  clientId: string;
  boardId: string;
  priorityId?: string;
  categoryId?: string | null;
  subcategoryId?: string | null;
  title: string;
  body: string;
  /** Internal audit note added as the first comment. */
  note: string;
  /** Huntress incident id, stringified. */
  sourceReference: string;
  assetId?: string | null;
  defaultContactId?: string | null;
}

export interface CreatedHuntressTicket {
  ticket_id: string;
  ticket_number: string;
}

export async function createHuntressTicket(
  trx: Knex.Transaction,
  tenantId: string,
  params: CreateHuntressTicketParams
): Promise<CreatedHuntressTicket> {
  const db = tenantDb(trx, tenantId);
  // Statuses are board-scoped (status_type/board_id); prefer the target
  // board's default, falling back to any tenant ticket default.
  const defaultStatus = (await db.table('statuses')
    .where({ status_type: 'ticket', is_default: true, board_id: params.boardId })
    .first()) ??
    (await db.table('statuses')
      .where({ status_type: 'ticket', is_default: true })
      .first());
  if (!defaultStatus) {
    throw new Error('No default ticket status configured for tenant');
  }

  // Delegate to the same service the UI/API create path uses so Huntress
  // tickets share the tenant's configured numbering (prefix + optional date
  // format + single sequence), rather than a private max()+default-prefix scheme.
  const ticketNumber = await SharedNumberingService.getNextNumber('TICKET', { knex: trx, tenant: tenantId });
  const contactId = await resolveRmmTicketContactId(trx, tenantId, {
    clientId: params.clientId,
    mappingDefaultContactId: params.defaultContactId,
  });
  // Nobody chooses a group for an incident, so the client's default applies.
  const contactGroupId = await resolveTicketContactGroupForCreate(trx, tenantId, {
    clientId: params.clientId,
    boardId: params.boardId,
  });
  const now = new Date().toISOString();

  // R6: an incident never loses its ticket. The configured priority is used when it fits the board,
  // otherwise the board's default (R7); a category that is not the board's is dropped, and a
  // standard category of another ITIL board is translated to this board's copy (R2).
  const fields = await prepareTicketCreateFields(trx, tenantId, {
    boardId: params.boardId,
    priorityId: params.priorityId ?? null,
    categoryId: params.categoryId ?? null,
    subcategoryId: params.subcategoryId ?? null,
    policy: 'fallback',
  });

  // LEVERAGE: pattern ticket-create-composition — raw ticket insert bypasses TicketModel.createTicket, so board default watchers must be seeded by hand
  const attributes = await applyBoardDefaultWatchers(trx, tenantId, params.boardId, {
    description: params.body,
    source_reference: params.sourceReference,
  });

  const [ticket] = await db.table('tickets')
    .insert({
      tenant: tenantId,
      ticket_number: ticketNumber,
      title: params.title,
      client_id: params.clientId,
      contact_name_id: contactId,
      contact_group_id: contactGroupId,
      status_id: defaultStatus.status_id,
      priority_id: fields.priority_id,
      board_id: params.boardId,
      category_id: fields.category_id,
      subcategory_id: fields.subcategory_id,
      // The live tickets schema has no description/source_reference/created_at
      // columns: the body and provenance live in the attributes JSONB, and
      // entered_at is the creation timestamp.
      attributes: JSON.stringify(attributes),
      source: 'huntress',
      entered_at: now,
      updated_at: now,
    })
    .returning(['ticket_id', 'ticket_number']);

  await TicketWatcherService.seedFromAttributes(trx, tenantId, ticket.ticket_id);

  // R6/D7: this creator inserts its own row, so the fall-back's trace is written here — through the
  // same function the create funnel uses. A Huntress setting that names a priority of the other
  // family, or a category of another board, is what an admin needs to see on the ticket.
  await recordBoardFieldFallback(trx, tenantId, {
    ticketId: ticket.ticket_id,
    configured: {
      priority_id: params.priorityId ?? null,
      category_id: params.categoryId ?? null,
      subcategory_id: params.subcategoryId ?? null,
    },
    used: {
      priority_id: fields.priority_id,
      category_id: fields.category_id,
      subcategory_id: fields.subcategory_id,
    },
  });
  await recordTicketContactGroupChange(trx, tenantId, { ticketId: ticket.ticket_id, from: null, to: contactGroupId });

  const droppedContactId = await findForeignRmmMappingContactId(trx, tenantId, params.clientId, params.defaultContactId);
  if (droppedContactId && droppedContactId !== contactId) {
    await recordDroppedRequester(trx, tenantId, { ticketId: ticket.ticket_id, contactId: droppedContactId });
  }

  if (params.assetId) {
    // LEVERAGE: pattern asset-ticket-association — hand-rolled copy of shared/services/assets/assetTicketAssociation.ts (not idempotent)
    // asset_associations.created_by is NOT NULL with an FK to users, so a
    // system-created link is attributed to the tenant's earliest user.
    const auditUser = await db.table('users')
      .orderBy('created_at', 'asc')
      .first('user_id');
    if (auditUser) {
      await db.table('asset_associations').insert({
        tenant: tenantId,
        asset_id: params.assetId,
        entity_id: ticket.ticket_id,
        entity_type: 'ticket',
        relationship_type: 'related',
        created_by: auditUser.user_id,
        created_at: now,
      });
    }
  }

  await addTicketInternalNote(trx, tenantId, ticket.ticket_id, params.note);

  return ticket as CreatedHuntressTicket;
}

/**
 * System-authored internal note. comments.thread_id is NOT NULL, so the
 * thread row is created first (same pattern as the NinjaOne creator).
 */
export async function addTicketInternalNote(
  trx: Knex.Transaction,
  tenantId: string,
  ticketId: string,
  note: string
): Promise<void> {
  const db = tenantDb(trx, tenantId);
  const now = new Date().toISOString();
  const generated = await trx.raw(
    'SELECT gen_random_uuid() AS comment_id, gen_random_uuid() AS thread_id'
  );
  const ids = generated.rows?.[0] as { comment_id: string; thread_id: string } | undefined;
  if (!ids?.comment_id || !ids?.thread_id) {
    throw new Error('Failed to generate comment/thread identifiers');
  }

  await db.table('comment_threads').insert({
    tenant: tenantId,
    thread_id: ids.thread_id,
    ticket_id: ticketId,
    project_task_id: null,
    root_comment_id: ids.comment_id,
    is_internal: true,
    reply_count: 0,
    last_activity_at: now,
    created_at: now,
    created_by: null,
  });

  // The live comments schema stores the text in `note` (NOT NULL) and flags
  // system authorship with is_system_generated; there is no comment_type.
  await db.table('comments').insert({
    tenant: tenantId,
    comment_id: ids.comment_id,
    thread_id: ids.thread_id,
    ticket_id: ticketId,
    user_id: null,
    note,
    is_internal: true,
    is_resolution: false,
    is_system_generated: true,
    created_at: now,
  });
}
