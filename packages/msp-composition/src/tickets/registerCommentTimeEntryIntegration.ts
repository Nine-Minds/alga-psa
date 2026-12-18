/**
 * Lets a ticket comment log time through scheduling's write path, and show it under scheduling's read rules, without a tickets→scheduling
 * dependency. Called at app startup; subpath imports only (the barrels pull in client code).
 */
import { runWithApiKeyUser } from '@alga-psa/auth';
import { timeSheetActionErrorFrom } from '@alga-psa/scheduling/actions/timeSheetActionErrors';
import { logTimeForTicketComment } from '@alga-psa/scheduling/lib/commentTimeEntry';
import { readCommentTimeEntries } from '@alga-psa/scheduling/lib/commentTimeEntryReads';
import {
  CommentTimeEntryError,
  registerCommentTimeEntryReader,
  registerCommentTimeEntryWriter,
} from '@alga-psa/tickets/lib/commentTimeEntryHooks';

export function registerCommentTimeEntryIntegration(): void {
  registerCommentTimeEntryReader(readCommentTimeEntries);
  registerCommentTimeEntryWriter(async (trx, params) => {
    try {
      // The contract-line resolver asks getCurrentUser() and, on any failure, bills the entry to no line.
      // Bind the actor the action already authenticated instead of reading the session again from here.
      return await runWithApiKeyUser(params.actor, () => logTimeForTicketComment(trx, params));
    } catch (error) {
      const expected = timeSheetActionErrorFrom(error);
      if (expected) throw new CommentTimeEntryError(expected, error);
      throw error;
    }
  });
}
