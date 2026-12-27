import { isActiveInternalMspPrincipal } from '../ticketRecordAuthorization';
import { tenantDb } from '@alga-psa/db';
import { auditCloseRulesBypassIfGated } from '@alga-psa/shared/lib/ticketCloseRules';
import { TICKET_ACTIVITY_ACTOR, TICKET_ACTIVITY_SOURCE } from '@alga-psa/shared/lib/ticketActivity';
import { defaultPriorityForBoard } from '@alga-psa/shared/lib/tickets/boardFieldRules';
import { silentTicketCreation } from '@alga-psa/shared/lib/tickets/ticketLifecycleEvents';
import { TicketModel } from '@alga-psa/shared/models/ticketModel';
import type { RecordsImportRowContext, RecordsImportRowImporter } from '@alga-psa/shared/lib/recordsImport/definition';
import { TAGS_NOT_PERMITTED, TAGS_NOT_SAVED, createRowAccess, isPermissionDenied, type RowAccess } from '@alga-psa/shared/lib/recordsImport/rowAccess';
import { RecordsImportRowError, type RecordsImportMessage } from '@alga-psa/shared/lib/recordsImport/types';
import { writeTagCell } from '@alga-psa/tags/lib/tagWriteCore';
import { assertTicketCreateAllowed } from '../ticketCreateAuthorization';
import type { TicketImportFileRow, TicketImportOptions } from './fields';
import { describeTicketRowError, failRow, ticketMessage } from './ticketImportMessages';
import { findOrCreateNamed, listBoardTicketStatuses, resolveTicketClient, resolveTicketContact } from './ticketImportReferences';

async function assertTeamHasLead({ trx, tenant }: RecordsImportRowContext, teamId: string): Promise<void> {
  const team = await tenantDb(trx, tenant).table('teams').where({ team_id: teamId }).first('team_name', 'manager_id');
  if (team && !team.manager_id) failRow('teamLeadMissing', `Team "${team.team_name}" has no team lead`, { team: team.team_name });
}

/** The row's status, or the board's default. A closed ticket gets a closed status of the board. */
async function resolveStatus(
  context: RecordsImportRowContext, access: RowAccess, options: TicketImportOptions, row: TicketImportFileRow,
): Promise<{ statusId: string; isClosed: boolean }> {
  const statusId = row.new_status ? await findOrCreateNamed(context, access, options, 'status', row.new_status) : row.status_id;
  const statuses = await listBoardTicketStatuses(context.trx, context.tenant, options.boardId);
  const status = statusId
    ? statuses.find(({ status_id }) => status_id === statusId)
      ?? failRow('statusNotOnBoard', 'The selected status does not belong to the board of this import')
    : statuses.find(({ is_default }) => is_default) ?? statuses[0]
      ?? failRow('noStatuses', 'The board of this import has no ticket statuses. Add one to the board first.');
  if (!row.is_closed && !status.is_closed) return { statusId: status.status_id, isClosed: false };
  if (status.is_closed) return { statusId: status.status_id, isClosed: true };
  const closed = statuses.filter(({ is_closed }) => is_closed);
  const closedStatus = closed.find(({ is_default }) => is_default) ?? closed[0]
    ?? failRow('noClosedStatus', 'This ticket is closed, but the board of this import has no closed status. Add one to the board, or choose another board.');
  return { statusId: closedStatus.status_id, isClosed: true };
}

async function writeTags({ trx, tenant, user }: RecordsImportRowContext, ticketId: string, tags: string[]): Promise<RecordsImportMessage[]> {
  try {
    const target = { tenant, user, entityId: ticketId, entityType: 'ticket' as const };
    return await writeTagCell(trx, target, tags.join(','), 'add') ? [] : [TAGS_NOT_SAVED];
  } catch (error) {
    if (isPermissionDenied(error)) throw new RecordsImportRowError(TAGS_NOT_PERMITTED);
    throw error;
  }
}

/** Tickets have nothing to recognise an existing one by, so every row creates one. */
export function createTicketRowImporter(options: TicketImportOptions): RecordsImportRowImporter {
  const { boardId } = options;
  return {
    async importRow(context, values) {
      const { trx, tenant, user } = context;
      if (!isActiveInternalMspPrincipal(user)) {
        throw new Error('Permission denied: Cannot import tickets');
      }
      const row = values as TicketImportFileRow;
      const title = row.title?.trim() || failRow('titleMissing', 'Title is required');

      const access = await createRowAccess(context);
      const candidate = {
        board_id: boardId,
        contact_name_id: row.contact_id || undefined,
        assigned_to: row.assigned_to || undefined,
        assigned_team_id: row.assigned_team_id || undefined,
        entered_by: user.user_id,
      };
      const authorizeClient = (clientId: string) => assertTicketCreateAllowed(trx, tenant, user, {
        ...candidate, client_id: clientId,
      });
      if (row.client_id) await authorizeClient(row.client_id);
      if (!await access.can('ticket', 'create')) {
        throw new Error('Permission denied: Cannot import tickets');
      }
      if (row.contact_id && !await access.scope.permits('contact', row.contact_id)) {
        throw new Error('Permission denied: Cannot import tickets for this contact');
      }
      const { clientId, warnings: clientWarnings } = await resolveTicketClient(context, access, row, authorizeClient);
      const { contactId, warnings: contactWarnings } = await resolveTicketContact(context, access, row, clientId);
      await assertTicketCreateAllowed(trx, tenant, user, {
        ...candidate, client_id: clientId, contact_name_id: contactId,
      });
      if (row.assigned_team_id) await assertTeamHasLead(context, row.assigned_team_id);

      const { statusId, isClosed } = await resolveStatus(context, access, options, row);
      const priorityId = row.new_priority
        ? await findOrCreateNamed(context, access, options, 'priority', row.new_priority)
        : row.priority_id || await defaultPriorityForBoard(trx, tenant, boardId)
          || failRow('noBoardPriority', 'No priority fits the board of this import');
      const categoryId = row.new_category
        ? await findOrCreateNamed(context, access, options, 'category', row.new_category)
        : row.category_id || undefined;
      const warnings = [...clientWarnings, ...contactWarnings];

      const now = new Date().toISOString();
      // A closed ticket without an open date was opened no later than it was closed.
      const historical = isClosed
        ? { entered_at: row.entered_at || row.closed_at || now, closed_at: row.closed_at || now, closed_by: user.user_id }
        : row.entered_at ? { entered_at: row.entered_at } : undefined;
      // Applies the board field rules, and refuses a priority or category that does not fit the board.
      const ticket = await TicketModel.createTicket({
        title,
        description: row.description || undefined,
        client_id: clientId,
        contact_id: contactId,
        status_id: statusId,
        priority_id: priorityId,
        board_id: boardId,
        category_id: categoryId,
        assigned_to: row.assigned_to || undefined,
        assigned_team_id: row.assigned_team_id || undefined,
        due_date: row.due_date || undefined,
        entered_by: user.user_id,
        source: 'csv_import',
        ticket_origin: 'INTERNAL',
        historical,
      }, tenant, trx,
      { skipLocationValidation: true, skipCategoryValidation: true, skipSubcategoryValidation: true, boardFieldPolicy: 'refuse' },
      silentTicketCreation('bulk import of existing tickets'), undefined, user.user_id, {
        authorizeAssignee: (assigned_to, teamId) => assertTicketCreateAllowed(trx, tenant, user, {
          ...candidate, client_id: clientId, contact_name_id: contactId,
          assigned_to, assigned_team_id: teamId ?? candidate.assigned_team_id,
        }),
      });

      if (isClosed) {
        await auditCloseRulesBypassIfGated(trx, tenant, ticket.ticket_id, boardId, 'import',
          { actorType: TICKET_ACTIVITY_ACTOR.USER, userId: user.user_id }, TICKET_ACTIVITY_SOURCE.UI);
      }
      if (row.tags?.length) warnings.push(...await writeTags(context, ticket.ticket_id, row.tags));
      return {
        outcome: 'created',
        message: {
          text: `Ticket ${ticket.ticket_number} created`,
          key: 'features/tickets:importDialog.rowCreated',
          params: { number: ticket.ticket_number },
        },
        warnings,
        recordId: ticket.ticket_id,
      };
    },
    describeError: describeTicketRowError,
  };
}
