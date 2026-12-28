import type { Knex } from 'knex';
import type { IQuote } from '@alga-psa/types';
import type { QuoteAction } from '@alga-psa/authorization/quoteActionAuthorization';
import { tenantDb, withTransaction } from '@alga-psa/db';
import { assertQuoteLifecycleTransition, expireQuoteIfNeeded, type QuoteLifecycleOptions } from './quoteLifecycleEvents';

type Command = 'submit' | 'approve' | 'requestChanges' | 'send' | 'resend' | 'remind' | 'cancel' | 'archive';

export type QuoteCommandAuthorization = (
  trx: Knex.Transaction, action: Exclude<QuoteAction, 'read'>, quote: IQuote,
) => Promise<{ allowed: boolean; selfApproved?: boolean }>;

type WriteTransition = (
  trx: Knex.Transaction, tenant: string, quoteId: string, patch: Partial<IQuote>,
  options?: QuoteLifecycleOptions,
) => Promise<IQuote>;

export const QUOTE_LIFECYCLE_COMMANDS = {
  submit: { status: 'pending_approval', action: 'update' },
  approve: { status: 'approved', action: 'approve' },
  requestChanges: { status: 'draft', action: 'requestChanges' },
  send: { status: 'sent', action: 'update' },
  resend: { status: 'sent', action: 'update' },
  remind: { status: 'sent', action: 'update' },
  cancel: { status: 'cancelled', action: 'update' },
  archive: { status: 'archived', action: 'update' },
} as const satisfies Record<Command, { status: IQuote['status']; action: QuoteAction }>;

export class QuoteLifecycleCommandError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'QuoteLifecycleCommandError';
  }
}

export function assertQuoteDecisionCommand(
  command: 'markAccepted' | 'convert',
  quote: Pick<IQuote, 'is_template' | 'status'>,
): void {
  if (command === 'markAccepted') {
    if (quote.is_template) throw new QuoteLifecycleCommandError('Quote templates cannot be marked as accepted');
    if (quote.status !== 'sent') throw new QuoteLifecycleCommandError('Only sent quotes can be marked as accepted');
  } else {
    if (quote.is_template) throw new QuoteLifecycleCommandError('Quote templates cannot be converted');
    if (quote.status !== 'accepted' && quote.status !== 'converted') {
      throw new QuoteLifecycleCommandError('Only accepted quotes can be converted');
    }
  }
}

export async function lockQuoteCommand<Action extends QuoteAction, Decision extends { allowed: boolean }>(
  trx: Knex.Transaction,
  tenant: string,
  quoteId: string,
  action: Action,
  authorize: (trx: Knex.Transaction, action: Action, quote: IQuote) => Promise<Decision>,
) {
  const quote = await tenantDb(trx, tenant).table<IQuote>('quotes').where({ quote_id: quoteId }).forUpdate().first();
  if (!quote) throw new Error(`Quote ${quoteId} not found in tenant ${tenant}`);
  const authorization = await authorize(trx, action, quote);
  if (!authorization.allowed) throw new Error('Permission denied for quote action');
  return { quote, authorization };
}

export async function runQuoteLifecycleCommand(
  conn: Knex | Knex.Transaction,
  input: {
    tenant: string;
    quoteId: string;
    actorUserId: string | null;
    command: Command;
    authorize: QuoteCommandAuthorization;
    write: WriteTransition;
    beforeTransition?: (trx: Knex.Transaction) => Promise<void>;
    approvalRequired?: (trx: Knex.Transaction) => Promise<boolean>;
    recordEffects?: (trx: Knex.Transaction, before: IQuote, after: IQuote, selfApproved: boolean) => Promise<void>;
    options?: QuoteLifecycleOptions;
  },
): Promise<{ quote: IQuote; transitioned: boolean }> {
  const { tenant, quoteId, command } = input;
  const { status, action } = QUOTE_LIFECYCLE_COMMANDS[command];
  const requiresLiveQuote = command === 'resend' || command === 'remind';
  if (requiresLiveQuote && conn.isTransaction) {
    throw new Error('Quote delivery commands must own their transaction');
  }
  const result = await withTransaction(conn, async (trx) => {
    const { quote, authorization } = await lockQuoteCommand(trx, tenant, quoteId, action, input.authorize);
    try {
      assertQuoteLifecycleTransition(quote, status, input.options);
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      throw new QuoteLifecycleCommandError(error.message);
    }
    if (requiresLiveQuote) {
      if (quote.status !== 'sent') throw new QuoteLifecycleCommandError(`Invalid quote status transition from ${quote.status} for ${command}`);
      const current = await expireQuoteIfNeeded(trx, tenant, quote);
      if (current?.status === 'expired') return null;
      await input.recordEffects?.(trx, quote, quote, false);
      return { quote, transitioned: false };
    }
    if (command === 'requestChanges' && quote.status !== 'pending_approval') {
      throw new QuoteLifecycleCommandError('Only quotes pending approval can be sent back for changes');
    }
    if (command === 'approve' && quote.status !== 'pending_approval') {
      throw new QuoteLifecycleCommandError('Only quotes pending approval can be approved');
    }
    if (quote.status === status) return { quote, transitioned: false };
    if (command === 'send' && quote.status !== 'approved'
        && (input.approvalRequired ? await input.approvalRequired(trx) : true)) {
      throw new QuoteLifecycleCommandError('Only approved quotes can be sent when quote approval is required');
    }

    await input.beforeTransition?.(trx);
    const now = new Date().toISOString();
    const patch: Partial<IQuote> = { status, updated_by: input.actorUserId };
    if (command === 'send') patch.sent_at = now;
    if (command === 'cancel') patch.cancelled_at = now;
    if (command === 'archive') patch.archived_at = now;
    const updated = input.options
      ? await input.write(trx, tenant, quoteId, patch, input.options)
      : await input.write(trx, tenant, quoteId, patch);
    await input.recordEffects?.(trx, quote, updated, authorization.selfApproved === true);
    return { quote: updated, transitioned: true };
  });
  // Refuse delivery only after committing the expiry, link revocation and audit.
  if (!result) throw new QuoteLifecycleCommandError(`Invalid quote status transition from expired for ${command}`);
  return result;
}
