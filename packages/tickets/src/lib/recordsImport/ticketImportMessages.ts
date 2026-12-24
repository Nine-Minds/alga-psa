import { isBoardFieldRuleError } from '@alga-psa/shared/lib/tickets/boardFieldRules';
import { HISTORICAL_TICKET_ERROR_PREFIX } from '@alga-psa/shared/lib/tickets/historicalTicket';
import { TeamAssignmentError } from '@alga-psa/shared/services/tickets/teamAssignmentCore';
import { ROW_NOT_PERMITTED, isPermissionDenied } from '@alga-psa/shared/lib/recordsImport/rowAccess';
import { RecordsImportRowError, type RecordsImportMessage } from '@alga-psa/shared/lib/recordsImport/types';

export const ticketMessage = (key: string, text: string, params?: RecordsImportMessage['params']): RecordsImportMessage => ({
  text,
  key: `features/tickets:errors.${key}`,
  ...(params ? { params } : {}),
});

export const failRow = (key: string, text: string, params?: RecordsImportMessage['params']): never => {
  throw new RecordsImportRowError(ticketMessage(`import.${key}`, text, params));
};

/** The model names the field in its English sentence, and nowhere else. */
function dateProblem(text: string): RecordsImportMessage {
  if (text.endsWith('must not be before entered_at')) return ticketMessage('import.closedBeforeEntered', 'The closed date is before the created date.');
  if (text.endsWith('must not be in the future')) return ticketMessage('import.dateInFuture', 'The created date or the closed date is in the future.');
  return ticketMessage('import.invalidForField', 'One of the imported values is invalid for this field.');
}

/** What the results list says about an error a ticket row failed with. Null for one that is not about the row. */
export function describeTicketRowError(error: unknown): RecordsImportMessage | null {
  if (error instanceof RecordsImportRowError) return error.detail;
  if (isBoardFieldRuleError(error)) {
    return { text: error.message, key: error.messageKey, ...(error.messageParams ? { params: error.messageParams } : {}) };
  }
  if (isPermissionDenied(error)) return ROW_NOT_PERMITTED;
  if (error instanceof TeamAssignmentError) {
    return error.kind === 'team_lead_missing'
      ? ticketMessage('action.teamLeadNotFound', 'The selected team does not have a team lead. Choose another team or assign a lead first.')
      : ticketMessage('action.teamNotFound', 'Team not found. It may have been deleted. Please refresh and try again.');
  }

  const { code, column, reason } = (error ?? {}) as { code?: string; column?: string; reason?: string };
  if (code === 'HUMAN_WORK_ASSIGNEE_INVALID') {
    return reason === 'seat_out_of_scope'
      ? ticketMessage('action.assigneeOutOfScope', "This would leave a client IT technician on work outside their scope. Client IT technicians work only on their own client's tickets, on boards shared with them.")
      : ticketMessage('action.assigneeInvalid', 'One or more selected agents cannot be assigned. Choose active internal agents and try again.');
  }
  if (code === '23505') {
    return ticketMessage('import.conflict', 'A ticket import record conflicts with an existing record. Review duplicate clients, contacts, statuses, priorities, categories, or tags.');
  }
  if (code === '23503') {
    return ticketMessage('import.referenceMissing', 'A referenced client, contact, board, status, priority, category, team, or user was not found. Refresh reference data and try again.');
  }
  if (code === '23502' && column) {
    return ticketMessage('import.missingValueNamed', `Missing required import value: ${column}.`, { field: column });
  }
  if (code === '22P02') {
    return ticketMessage('import.invalidValue', 'One of the imported ticket values is invalid. Please refresh reference data and try again.');
  }
  // The database's own text would quote the SQL.
  if (code?.startsWith('22') || code?.startsWith('23')) {
    return ticketMessage('import.invalidForField', 'One of the imported values is invalid for this field.');
  }

  const text = error instanceof Error ? error.message : '';
  if (text.startsWith(HISTORICAL_TICKET_ERROR_PREFIX)) return dateProblem(text);
  // The models' own sentences are English only.
  if (/^(VALIDATION_ERROR:|Input validation failed|Validation failed|Invalid status)/.test(text)) {
    return ticketMessage('import.saveRowFailed', 'Unable to save this import row. Check required fields and mapped references.');
  }
  return null;
}
