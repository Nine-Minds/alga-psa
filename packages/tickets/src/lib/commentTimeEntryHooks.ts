import { globalSlot } from '@alga-psa/core/globalSlot';
import type { ActionMessageError, ActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import type { IUser, IUserWithRoles, TicketCommentTimeEntryInput } from '@alga-psa/types';
import type { Knex } from 'knex';

/**
 * Writes the time entry a ticket comment carries, on the comment's transaction. The tickets package
 * depends on it without depending on `@alga-psa/scheduling`; held on `globalThis` for the reason
 * `slaIntegrationHooks` gives.
 *
 * The writer RETURNS its event publisher instead of queueing it: the after-commit queue is module
 * state, and a writer registered at startup would queue on a different instance than the one the
 * server action's transaction flushes.
 */
export type CommentTimeEntryWriter = (
  trx: Knex.Transaction,
  params: {
    tenant: string;
    actor: IUserWithRoles;
    ticketId: string;
    commentId: string;
    input: TicketCommentTimeEntryInput;
    notes: string | null;
  },
) => Promise<{ entryIds: string[]; publishEvents: () => Promise<void> }>;

/** Reads the time linked to a ticket's comments, limited to the entries this user may see one by one. */
export type CommentTimeEntryReader = (
  db: Knex | Knex.Transaction,
  params: { tenant: string; user: IUser; ticketId: string },
) => Promise<Array<{ comment_id: string; entry_id: string; minutes: number }>>;

const COMMENT_TIME_ENTRY_REFUSED = 'COMMENT_TIME_ENTRY_REFUSED';

/** An expected refusal from the writer, carrying the message the user should see. */
export class CommentTimeEntryError extends Error {
  readonly code = COMMENT_TIME_ENTRY_REFUSED;

  constructor(readonly expected: ActionMessageError | ActionPermissionError, cause?: unknown) {
    super('The time entry for this comment could not be created', { cause });
    this.name = 'CommentTimeEntryError';
  }
}

/** Recognised by code: startup and server actions hold different copies of the class. */
export function isCommentTimeEntryError(error: unknown): error is CommentTimeEntryError {
  return (error as { code?: unknown } | null)?.code === COMMENT_TIME_ENTRY_REFUSED;
}

const slot = globalSlot<{ writer: CommentTimeEntryWriter | null }>('alga.tickets.commentTimeEntryWriter', () => ({
  writer: null,
}));

export function registerCommentTimeEntryWriter(writer: CommentTimeEntryWriter): void {
  slot().writer = writer;
}

export function getCommentTimeEntryWriter(): CommentTimeEntryWriter | null {
  return slot().writer;
}

const readerSlot = globalSlot<{ reader: CommentTimeEntryReader | null }>('alga.tickets.commentTimeEntryReader', () => ({
  reader: null,
}));

export function registerCommentTimeEntryReader(reader: CommentTimeEntryReader): void {
  readerSlot().reader = reader;
}

export function getCommentTimeEntryReader(): CommentTimeEntryReader | null {
  return readerSlot().reader;
}

/** Startup guard: log loudly, do not throw. Without a writer a comment carrying time is refused. */
export function assertCommentTimeEntryWriterRegistered(entrypoint: string): boolean {
  if (slot().writer) return true;
  console.error('[CommentTimeEntry] NO time entry writer registered; comments that log time will be refused', {
    event: 'comment_time_entry_writer_missing',
    entrypoint,
    remediation: 'Call registerCommentTimeEntryIntegration() at startup of every runtime that serves ticket actions.',
  });
  return false;
}

/** Test seam: forget the writer and the reader. Never called by product code. */
export function clearCommentTimeEntryWriterForTest(): void {
  slot().writer = null;
  readerSlot().reader = null;
}
