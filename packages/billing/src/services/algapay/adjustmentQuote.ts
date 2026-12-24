import type { Knex } from 'knex';
import {
  algapayTables, tenantDb, type AlgapayCommandOutboxRow, type AlgapayReconciliationDiscrepancyRow,
  type AlgapayTransactionIdentityRow,
} from '@alga-psa/db';
import { isSupportedCurrency } from '@alga-psa/core/formatters';
import { AlgaPayConfigurationError } from '@alga-psa/shared/lib/algapay';
import { resolveCreditDrawdownPolicy } from '@shared/billingClients/billingSettings';
import {
  AdjustmentQuoteError, calculateAdjustmentQuote, minor, quoteError, requireEvidence, sumMinor,
  type AdjustmentQuoteRequest, type AdjustmentQuoteResult, type AdjustmentQuoteSourceIds,
  type SettlementCommitment, type SettlementSource,
} from './adjustmentQuoteCalculation';
import {
  readAdjustmentCommitments, type PostedReversal, type RefundCommandEntitlement,
} from './adjustmentQuoteLedger';
import { readFinalizedAdjustmentLines } from './adjustmentQuoteLines';
import { isAlgaPayConfigured, loadAlgaPayServerConfig } from './connectionConfig';
import { ALGAPAY_OPERATION_PAYMENT_REQUEST_PUBLISH } from './publishHandlers';
import { deriveAlgaPayInvoiceExternalRef } from './publishPolicy';
import { ALGAPAY_OPERATION_REFUND_CREATE } from './refundHandlers';
import { ALGAPAY_PROVIDER } from './types';

export type { AdjustmentQuoteSourceIds, AdjustmentQuoteRequest, AdjustmentQuoteResult } from './adjustmentQuoteCalculation';
export { calculateSettlementCapacity } from './adjustmentQuoteCalculation';

const REVERSALS = new Set(['refund', 'payment_return', 'dispute_lost']);
const DISPUTE_LIFECYCLE = new Set(['dispute_opened', 'dispute_won']);
const REFUND_REFERENCE_FIELDS = ['algapay_refund_id', 'refund_id'] as const;
const REFUND_COMMAND_STATES = ['pending', 'in_flight', 'succeeded'];
// Match String.trim() when selecting refund evidence in PostgreSQL.
const REFUND_REFERENCE_WHITESPACE = '\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005'
  + '\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff';
const FINANCIAL_EVENTS = [
  'payment.succeeded', 'payment.failed', 'payment.returned', 'refund.succeeded', 'refund.failed',
  'dispute.opened', 'dispute.resolved',
];

function currentInvoiceReference(tenant: string, invoiceId: string): string | undefined {
  if (!isAlgaPayConfigured()) return undefined;
  try {
    return deriveAlgaPayInvoiceExternalRef(loadAlgaPayServerConfig(), tenant, invoiceId);
  } catch (error) {
    if (!(error instanceof AlgaPayConfigurationError)) throw error;
    return undefined;
  }
}

function refundReferences(metadata: AlgapayTransactionIdentityRow['metadata']) {
  return REFUND_REFERENCE_FIELDS.map(field => metadata?.[field])
    .filter(reference => reference != null)
    .map(reference => typeof reference === 'string' ? reference.trim() : reference);
}

function isRefundReference(reference: unknown): reference is string {
  return typeof reference === 'string' && reference.length > 0;
}

function addRefundReferenceMatches(
  query: Knex.QueryBuilder,
  column: string,
  refundIds: readonly string[],
  fields: readonly string[] = REFUND_REFERENCE_FIELDS,
) {
  for (const field of fields) {
    query.orWhereRaw(
      "jsonb_typeof(??->?) = 'string' AND btrim(??->>?, ?) = ANY(?::text[])",
      [column, field, column, field, REFUND_REFERENCE_WHITESPACE, refundIds],
    );
  }
}

function requireAbsentRefundReferences(
  query: Knex.QueryBuilder,
  column: string,
  fields: readonly string[] = REFUND_REFERENCE_FIELDS,
) {
  for (const field of fields) {
    // ->> yields SQL NULL for missing keys and JSON null. Non-string JSON values retain nonblank text.
    query.whereRaw("NULLIF(btrim(??->>?, ?), '') IS NULL", [column, field, REFUND_REFERENCE_WHITESPACE]);
  }
}

function addRefundId(byConnection: Map<string, string[]>, connectionId: string, refundId: string) {
  const ids = byConnection.get(connectionId) ?? [];
  ids.push(refundId);
  byConnection.set(connectionId, ids);
}

function matchRefundSettlement(db: ReturnType<typeof tenantDb>, query: Knex.QueryBuilder) {
  db.tenantJoin(query, 'algapay_allocation_identities as settled', 'original.transaction_id', 'settled.transaction_id', {
    on: join => join.andOn('original.connection_id', '=', 'settled.connection_id'),
  });

  return query
    .where('original.transaction_kind', 'payment').whereNotNull('original.applied_at')
    .whereNull('original.original_transaction_id').whereNotNull('settled.applied_at')
    .whereRaw("original.metadata->>'status' = 'succeeded'")
    .whereRaw("original.metadata->>'alga_payment_id' = settled.alga_payment_id::text")
    .whereRaw("settled.currency_code = original.currency_code");
}

function matchRefundCommandSettlement(db: ReturnType<typeof tenantDb>, commands: Knex.QueryBuilder) {
  return matchRefundSettlement(db, commands)
    .where('command.operation', ALGAPAY_OPERATION_REFUND_CREATE)
    .whereIn('command.status', REFUND_COMMAND_STATES)
    .whereRaw("lower(command.payload->>'invoice_id') = settled.invoice_id::text")
    .whereRaw("command.payload->>'currency' = original.currency_code")
    .whereRaw("(command.delegation_id IS NULL OR command.delegation_id = original.delegation_id)")
    .whereRaw("command.payload->>'amount' ~ ?", ['^[0-9]+([.]0+)?$'])
    .whereRaw(`(
      command.payload->>'payment_id' = original.metadata->>'payment_id'
      OR command.payload->>'original_transaction_id' = original.transaction_id
    )`)
    .whereRaw("COALESCE(NULLIF(command.payload->>'payment_id', ''), original.metadata->>'payment_id') = original.metadata->>'payment_id'")
    .whereRaw("COALESCE(NULLIF(command.payload->>'original_transaction_id', ''), original.transaction_id) = original.transaction_id");
}

function matchRefundOutcomeCommands(
  db: ReturnType<typeof tenantDb>,
  outcomes: Knex.QueryBuilder,
  idsByConnection: ReadonlyMap<string, string[]>,
) {
  // Both refund outcomes use the same command-to-settlement checks.
  db.tenantJoin(outcomes, 'algapay_command_outbox as command', 'refund.connection_id', 'command.connection_id');
  db.tenantJoin(outcomes, 'algapay_transaction_identities as original', 'refund.original_transaction_id', 'original.transaction_id', {
    on: join => join.andOn('refund.connection_id', '=', 'original.connection_id'),
  });

  return matchRefundCommandSettlement(db, outcomes)
    .whereRaw("refund.currency_code = original.currency_code")
    .whereRaw("jsonb_typeof(command.payload->'remote_transaction_id') = 'string'")
    .whereRaw("btrim(command.payload->>'remote_transaction_id', ?) = refund.transaction_id", [REFUND_REFERENCE_WHITESPACE])
    .whereRaw("(refund.delegation_id IS NULL OR refund.delegation_id = original.delegation_id)")
    .where('refund.amount_minor', '>', 0)
    .whereRaw("ltrim(split_part(command.payload->>'amount', '.', 1), '0') = refund.amount_minor::text")
    .andWhere(query => {
      for (const [connectionId, refundIds] of idsByConnection) {
        query.orWhere(match => match.where('refund.connection_id', connectionId)
          .andWhere(reference => addRefundReferenceMatches(reference, 'command.payload', refundIds, ['remote_refund_id'])));
      }
    });
}

// Check ownership even before a reversal posts. A transaction collision alone
// contradicts ownership, but never establishes monetary reconciliation.
// A refund ID may come from a posting, its billing record or a verified command alias.
async function hasForeignRefundCommand(
  db: ReturnType<typeof tenantDb>,
  invoiceId: string,
  postedRefundIds: ReadonlyMap<string, string[]>,
  pendingRefundIds: ReadonlyMap<string, string[]>,
  failureRefundIds: ReadonlyMap<string, string[]>,
  transactionKeys: readonly [string, string][],
) {
  if (!postedRefundIds.size && !pendingRefundIds.size && !failureRefundIds.size && !transactionKeys.length) return false;
  const transactionIds = new Map<string, string[]>();
  for (const [connectionId, transactionId] of transactionKeys) addRefundId(transactionIds, connectionId, transactionId);

  const commands = db.table('algapay_command_outbox as command');
  db.tenantJoin(commands, 'algapay_transaction_identities as original', 'command.connection_id', 'original.connection_id');
  // Commands naming an exact outcome without a stored refund ID must pass
  // the financial alias checks in hasRefundPostingConflict or hasRefundFailureConflict.
  const matchingOutcome = db.table('algapay_transaction_identities as outcome')
    .whereRaw('outcome.tenant = original.tenant')
    .whereRaw('outcome.connection_id = original.connection_id')
    .whereRaw('outcome.original_transaction_id = original.transaction_id')
    .whereNotNull('outcome.applied_at')
    .whereRaw('outcome.currency_code = original.currency_code')
    .whereRaw('(outcome.delegation_id IS NULL OR outcome.delegation_id = original.delegation_id)')
    .whereRaw("COALESCE(NULLIF(outcome.metadata->>'payment_id', ''), original.metadata->>'payment_id') = original.metadata->>'payment_id'")
    .andWhere(query => requireAbsentRefundReferences(query, 'outcome.metadata'))
    .whereRaw("jsonb_typeof(command.payload->'remote_transaction_id') = 'string'")
    .whereRaw("btrim(command.payload->>'remote_transaction_id', ?) = outcome.transaction_id", [REFUND_REFERENCE_WHITESPACE]);
  const matchingFailure = matchingOutcome.clone().where('outcome.transaction_kind', 'refund_failed')
    .whereRaw("(outcome.metadata->'status' IS NULL OR outcome.metadata->>'status' = 'failed')");
  const matchingPosting = matchingOutcome.clone().where('outcome.transaction_kind', 'refund');
  const conflict = await matchRefundCommandSettlement(db, commands)
    .whereNot('settled.invoice_id', invoiceId)
    .andWhere(query => {
      for (const [connectionId, ids] of transactionIds) {
        query.orWhere(match => match.where('command.connection_id', connectionId)
          .andWhere(id => addRefundReferenceMatches(id, 'command.payload', ids, ['remote_transaction_id'])));
      }
      for (const [connectionId, ids] of pendingRefundIds) {
        query.orWhere(match => match.where('command.connection_id', connectionId)
          .andWhere(id => addRefundReferenceMatches(id, 'command.payload', ids, ['remote_refund_id'])));
      }
      for (const [connectionId, ids] of failureRefundIds) {
        query.orWhere(match => match.where('command.connection_id', connectionId)
          .andWhere(id => addRefundReferenceMatches(id, 'command.payload', ids, ['remote_refund_id']))
          .whereNotExists(matchingPosting));
      }
      for (const [connectionId, ids] of postedRefundIds) {
        query.orWhere(match => match.where('command.connection_id', connectionId)
          .andWhere(id => addRefundReferenceMatches(id, 'command.payload', ids, ['remote_refund_id']))
          .whereNotExists(matchingFailure));
      }
    }).first('command.command_id');
  return Boolean(conflict);
}

async function hasRefundPostingConflict(
  db: ReturnType<typeof tenantDb>,
  idsByConnection: ReadonlyMap<string, string[]>,
  excludedPostings: readonly [string, string][] = [],
  transactionKeys: readonly [string, string][] = [],
) {
  if (!idsByConnection.size && !transactionKeys.length) return false;

  // Follow the posted allocation to its negative payment and any linked billing
  // transaction. Correlate each remote ID only on its owning connection.
  const refunds = db.table('algapay_transaction_identities as refund')
    .where('refund.transaction_kind', 'refund').whereNotNull('refund.applied_at')
    .whereNotNull('allocation.applied_at')
    .where('payment.payment_method', ALGAPAY_PROVIDER).where('payment.status', 'reversed')
    .whereRaw('payment.invoice_id = allocation.invoice_id')
    .whereRaw("refund.metadata->>'alga_payment_id' = payment.payment_id::text");
  db.tenantJoin(refunds, 'algapay_allocation_identities as allocation', 'refund.transaction_id', 'allocation.transaction_id', {
    on: join => join.andOn('refund.connection_id', '=', 'allocation.connection_id'),
  });
  db.tenantJoin(refunds, 'invoice_payments as payment', 'allocation.alga_payment_id', 'payment.payment_id');
  db.tenantJoin(refunds, 'algapay_adjustment_effects as effect', 'payment.payment_id', 'effect.reversal_payment_id', {
    type: 'left',
  });
  db.tenantJoin(refunds, 'transactions as billing', 'effect.transaction_id', 'billing.transaction_id', { type: 'left' });
  if (excludedPostings.length) {
    refunds.whereNotIn(['refund.connection_id', 'refund.transaction_id'], excludedPostings);
  }

  const conflict = await refunds.clone().andWhere(query => {
    if (transactionKeys.length) query.whereIn(['refund.connection_id', 'refund.transaction_id'], transactionKeys);
    for (const [connectionId, refundIds] of idsByConnection) {
      query.orWhere(match => match.where('refund.connection_id', connectionId).andWhere(reference => {
        addRefundReferenceMatches(reference, 'refund.metadata', refundIds);
        addRefundReferenceMatches(reference, 'payment.metadata', refundIds);
        reference.orWhere(billing => billing.where('effect.effect_kind', 'cash_reversal')
          .where('billing.type', 'payment_reversal').where('billing.status', 'completed')
          .whereRaw('billing.invoice_id = allocation.invoice_id')
          .whereRaw('billing.currency_code = refund.currency_code')
          .whereRaw('billing.amount = payment.amount')
          .whereRaw("billing.metadata->>'algapay_connection_id' = refund.connection_id::text")
          .whereRaw("billing.metadata->>'algapay_transaction_id' = refund.transaction_id")
          .whereRaw("billing.metadata->>'algapay_allocation_id' = allocation.allocation_id")
          .andWhere(id => addRefundReferenceMatches(id, 'billing.metadata', refundIds, ['algapay_refund_id'])));
      }));
    }
  }).first('refund.transaction_id');
  if (conflict || !idsByConnection.size) return Boolean(conflict);

  const commandAlias = await matchRefundOutcomeCommands(db, refunds, idsByConnection)
    .whereRaw('allocation.invoice_id = settled.invoice_id AND allocation.currency_code = refund.currency_code')
    .whereRaw("refund.metadata->>'payment_id' = original.metadata->>'payment_id'")
    .whereRaw("payment.metadata->>'algapay_payment_id' = original.metadata->>'payment_id'")
    .whereRaw("payment.metadata->>'algapay_original_transaction_id' = original.transaction_id")
    .whereRaw("payment.metadata->>'algapay_connection_id' = refund.connection_id::text")
    .whereRaw("payment.metadata->>'algapay_transaction_id' = refund.transaction_id")
    .whereRaw("payment.metadata->>'algapay_allocation_id' = allocation.allocation_id")
    .whereRaw("allocation.amount_minor = refund.amount_minor AND payment.amount = -refund.amount_minor")
    // A matching stored identity was already checked above. A command cannot replace one.
    .andWhere(query => {
      requireAbsentRefundReferences(query, 'refund.metadata');
      requireAbsentRefundReferences(query, 'payment.metadata');
      requireAbsentRefundReferences(query, 'billing.metadata', ['algapay_refund_id']);
    })
    .first('refund.transaction_id');
  return Boolean(commandAlias);
}

async function hasRefundFailureConflict(
  db: ReturnType<typeof tenantDb>,
  idsByConnection: ReadonlyMap<string, string[]>,
  pendingTransactions: readonly [string, string][],
  excludedFailures: readonly [string, string][] = [],
) {
  if (!idsByConnection.size && !pendingTransactions.length) return false;

  const failures = db.table('algapay_transaction_identities as refund')
    .where('refund.transaction_kind', 'refund_failed').whereNotNull('refund.applied_at');
  if (excludedFailures.length) {
    failures.whereNotIn(['refund.connection_id', 'refund.transaction_id'], excludedFailures);
  }
  if (pendingTransactions.length) {
    const claimed = failures.clone().whereIn(['refund.connection_id', 'refund.transaction_id'], pendingTransactions);
    db.tenantJoin(claimed, 'algapay_transaction_identities as original', 'refund.original_transaction_id', 'original.transaction_id', {
      on: join => join.andOn('refund.connection_id', '=', 'original.connection_id'),
    });
    if (await matchRefundSettlement(db, claimed).first('refund.transaction_id')) return true;
  }
  if (!idsByConnection.size) return false;
  const storedConflict = await failures.clone().andWhere(query => {
    for (const [connectionId, refundIds] of idsByConnection) {
      query.orWhere(match => match.where('refund.connection_id', connectionId)
        .andWhere(reference => addRefundReferenceMatches(reference, 'refund.metadata', refundIds)));
    }
  }).first('refund.transaction_id');
  if (storedConflict) return true;

  const commandConflict = await matchRefundOutcomeCommands(db, failures, idsByConnection)
    .whereRaw("(refund.metadata->'status' IS NULL OR refund.metadata->>'status' = 'failed')")
    .whereRaw("COALESCE(NULLIF(refund.metadata->>'payment_id', ''), original.metadata->>'payment_id') = original.metadata->>'payment_id'")
    .andWhere(query => requireAbsentRefundReferences(query, 'refund.metadata'))
    .first('refund.transaction_id');
  return Boolean(commandConflict);
}

function readPendingRefunds(
  commands: readonly AlgapayCommandOutboxRow[],
  transactions: readonly AlgapayTransactionIdentityRow[],
  postedRefundIds: ReadonlyMap<AlgapayTransactionIdentityRow, string>,
  sources: readonly SettlementSource[],
  entitlements: ReadonlyMap<string, RefundCommandEntitlement>,
  invoiceId: string,
  currency: string,
) {
  type RefundGroup = {
    commitment: SettlementCommitment;
    aliases: string[];
    entitlements: RefundCommandEntitlement[];
    outcome?: AlgapayTransactionIdentityRow;
    commandRefundId?: string;
  };
  const aliasPrefix = (connectionId: string, kind: string) => `${JSON.stringify([connectionId, kind]).slice(0, -1)},`;
  const referencesFor = (txn: AlgapayTransactionIdentityRow) => {
    const postedId = postedRefundIds.get(txn);
    return postedId === undefined ? refundReferences(txn.metadata).filter(Boolean) : [postedId];
  };
  const groups = new Set<RefundGroup>();
  const byAlias = new Map<string, RefundGroup>();
  const commandReferences: { connectionId: string; refundId?: string; transactionId?: string }[] = [];
  for (const command of commands) {
    const entitlement = entitlements.get(command.command_id);
    const payload = command.payload as Record<string, unknown> | null;
    requireEvidence(payload, 'Resolve a refund command with missing financial evidence.');
    const matches = sources.filter(source => source.connectionId === command.connection_id
      && (source.remotePaymentId === payload.payment_id || source.transactionId === payload.original_transaction_id));
    requireEvidence(matches.length === 1, 'Resolve the original settlement for an outstanding refund command.');
    const [source] = matches;
    requireEvidence(typeof payload.invoice_id === 'string' && payload.invoice_id.toLowerCase() === invoiceId
      && payload.currency === currency
      && (!command.delegation_id || command.delegation_id === source.delegationId)
      && (!payload.payment_id || payload.payment_id === source.remotePaymentId)
      && (!payload.original_transaction_id || payload.original_transaction_id === source.transactionId)
      && (!entitlement || entitlement.source === source),
    'Reconcile a refund command whose payment, invoice or currency conflicts with its source.');
    const amount = minor(payload.amount, 'refund command', 1);
    requireEvidence(!entitlement || entitlement.amount === amount, 'Reconcile the refund command with its reserved entitlement.');
    const transactionReference = payload.remote_transaction_id;
    const refundReference = payload.remote_refund_id;
    requireEvidence((transactionReference == null || typeof transactionReference === 'string' && transactionReference.trim())
      && (refundReference == null || typeof refundReference === 'string' && refundReference.trim()),
    'Resolve malformed remote references on an outstanding refund command.');
    const remoteTxn = transactionReference?.trim();
    const remoteRefund = refundReference?.trim();
    if (remoteRefund || remoteTxn) {
      commandReferences.push({ connectionId: source.connectionId, refundId: remoteRefund, transactionId: remoteTxn });
    }

    const outcomes = transactions.filter(txn => txn.connection_id === source.connectionId
      && (remoteTxn && txn.transaction_id === remoteTxn || remoteRefund && referencesFor(txn).includes(remoteRefund)));
    requireEvidence(outcomes.length <= 1, 'Reconcile conflicting refund command and posting evidence.');
    const [outcome] = outcomes;
    const outcomeRefundIds = outcome ? referencesFor(outcome) : [];
    // A transaction-only command can learn its refund ID from the posting.
    // Check that identity before treating either outcome as definitive.
    const discoveredRefundIds = outcomeRefundIds.filter(reference => reference !== remoteRefund);
    requireEvidence(!discoveredRefundIds.length || !transactions.some(txn => txn !== outcome
      && txn.connection_id === source.connectionId
      && referencesFor(txn).some(reference => discoveredRefundIds.includes(reference))),
    'Reconcile conflicting refund command and posting evidence.');

    // Retain aliases from both the command and any matching posting. A command
    // that already matched a posting can still connect another command to it.
    const alias = (kind: string, identity: unknown) => JSON.stringify([source.connectionId, kind, identity]);
    const commandAlias = alias('command', command.idempotency_key);
    const aliases = [commandAlias];
    if (remoteRefund) aliases.push(alias('refund', remoteRefund));
    if (remoteTxn) aliases.push(alias('transaction', remoteTxn));
    if (outcome) {
      aliases.push(alias('transaction', outcome.transaction_id));
      aliases.push(...outcomeRefundIds.map(reference => alias('refund', reference)));
    }
    const commitment: SettlementCommitment = { id: commandAlias, source, kind: 'legacy_command', amount, repayment: false };
    const entry: RefundGroup = {
      commitment, aliases, outcome, commandRefundId: remoteRefund, entitlements: entitlement ? [entitlement] : [],
    };
    const matched = new Set(aliases.map(key => byAlias.get(key)).filter(group => group !== undefined));
    for (const group of matched) {
      requireEvidence(group.commitment.amount === amount && group.commitment.source === source,
        'Reconcile duplicate refund commands with conflicting financial evidence.');
      entry.outcome ??= group.outcome;
      entry.commandRefundId ??= group.commandRefundId;
      entry.entitlements.push(...group.entitlements);
      entry.aliases.push(...group.aliases);
      groups.delete(group);
    }
    requireEvidence(new Set(entry.entitlements.map(item => item.legId)).size <= 1,
      'Reconcile the same remote refund linked to two reservations.');
    entry.aliases = [...new Set(entry.aliases)].sort();
    for (const kind of ['refund', 'transaction']) {
      const prefix = aliasPrefix(source.connectionId, kind);
      requireEvidence(entry.aliases.filter(key => key.startsWith(prefix)).length <= 1,
        'Reconcile conflicting remote identities on duplicate refund commands.');
    }
    for (const key of entry.aliases) byAlias.set(key, entry);
    commitment.id = JSON.stringify(entry.aliases);
    groups.add(entry);
  }
  const commitments: SettlementCommitment[] = [];
  const reconciledTransactions = new Set<string>();
  const pendingRefundIds = new Map<string, string[]>();
  const verifiedRefundIds = new Map(postedRefundIds);
  const commandRefundIdsByFailure = new Map<AlgapayTransactionIdentityRow, string>();
  for (const { commitment, outcome, entitlements, aliases, commandRefundId } of groups) {
    const { source, amount } = commitment;
    if (outcome) {
      requireEvidence(outcome.original_transaction_id === source.transactionId
        && (outcome.delegation_id == null || outcome.delegation_id === source.delegationId)
        && (!outcome.metadata?.payment_id || outcome.metadata.payment_id === source.remotePaymentId)
        && outcome.currency_code === currency && outcome.applied_at
        && minor(outcome.amount_minor, 'ingested refund', 1) === amount
        && (outcome.transaction_kind === 'refund_failed' || outcome.transaction_kind === 'refund')
        && (outcome.transaction_kind !== 'refund_failed'
          || outcome.metadata?.status === undefined || outcome.metadata.status === 'failed')
        && entitlements.every(item => outcome.transaction_kind === 'refund_failed'
          ? !item.postedReversal : item.postedReversal?.transactionId === outcome.transaction_id),
      'Reconcile conflicting refund command and posting evidence.');
      reconciledTransactions.add(JSON.stringify([outcome.connection_id, outcome.transaction_id]));
      if (outcome.transaction_kind === 'refund' && commandRefundId) {
        verifiedRefundIds.set(outcome, commandRefundId);
      } else if (outcome.transaction_kind === 'refund_failed' && commandRefundId) {
        commandRefundIdsByFailure.set(outcome, commandRefundId);
      }
    } else if (entitlements.some(item => item.postedReversal)) {
      requireEvidence(aliases.every(key => key.startsWith(aliasPrefix(source.connectionId, 'command'))),
        'Reconcile refund command references with its posted reversal.');
    } else {
      requireEvidence(entitlements.every(item => item.canAwaitIngestion),
        'Resolve an outstanding refund command on a fulfilled or replaced entitlement.');
      // Only unresolved groups claim a refund ID directly. Reconciled aliases
      // follow their posting or failure, including aliases learned from retries.
      if (commandRefundId) addRefundId(pendingRefundIds, source.connectionId, commandRefundId);
      // Live commands without an outcome still reserve capacity, including
      // successful acknowledgments that omitted both remote identifiers.
      if (!entitlements.length) commitments.push(commitment);
    }
  }
  return { commitments, reconciledTransactions, commandReferences, pendingRefundIds, verifiedRefundIds, commandRefundIdsByFailure };
}

async function requireUniquePaymentOwnership(
  db: ReturnType<typeof tenantDb>,
  settlementsByConnection: ReadonlyMap<string, SettlementSource[]>,
  reversals: ReadonlyMap<string, PostedReversal>,
  verifiedDisputes: readonly AlgapayTransactionIdentityRow[],
) {
  // Verified openings and wins also claim the payment, without a financial allocation.
  const verified = [
    ...Array.from(settlementsByConnection.values()).flat().map(row => [row.connectionId, row.transactionId]),
    ...Array.from(reversals.values(), row => [row.source.connectionId, row.transactionId]),
    ...verifiedDisputes.map(row => [row.connection_id, row.transaction_id]),
  ];
  const claims = db.table('algapay_transaction_identities as posting')
    .whereNotNull('posting.applied_at')
    .whereIn('posting.transaction_kind', ['payment', ...REVERSALS, ...DISPUTE_LIFECYCLE])
    .whereNotIn(['posting.connection_id', 'posting.transaction_id'], verified);
  db.tenantJoin(claims, 'algapay_allocation_identities as allocation', 'posting.transaction_id', 'allocation.transaction_id', {
    type: 'left', on: join => join.andOn('posting.connection_id', '=', 'allocation.connection_id'),
  });
  db.tenantJoin(claims, 'invoice_payments as payment', 'allocation.alga_payment_id', 'payment.payment_id', { type: 'left' });

  const conflict = await claims.andWhere(query => {
    for (const [connectionId, settlements] of settlementsByConnection) {
      if (!settlements.length) continue;
      const ids = settlements.map(row => row.remotePaymentId);
      query.orWhere(match => match.where('posting.connection_id', connectionId).andWhere(remote => remote
        .whereRaw("posting.metadata->>'payment_id' = ANY(?::text[])", [ids])
        .orWhereRaw("payment.metadata->>'algapay_payment_id' = ANY(?::text[])", [ids])));
    }
  }).first('posting.transaction_id');
  requireEvidence(!conflict, 'Reconcile conflicting ownership of an AlgaPay payment across invoices.');
}

async function loadQuoteState(trx: Knex.Transaction, tenant: string, ids: AdjustmentQuoteSourceIds) {
  const db = tenantDb(trx, tenant);
  const pay = algapayTables(trx, tenant);
  const invoice = await db.table('invoices').where({ invoice_id: ids.invoiceId }).first();
  if (!invoice?.finalized_at || ['draft', 'cancelled', 'void'].includes(invoice.status)
      || invoice.invoice_type !== 'standard' || invoice.is_prepayment || Number(invoice.total_amount) <= 0) {
    throw new AdjustmentQuoteError('ineligible_invoice', 'Choose a finalized positive standard invoice.');
  }
  const invoiceId: string = invoice.invoice_id;
  const currency = invoice.currency_code;
  requireEvidence(typeof currency === 'string' && isSupportedCurrency(currency), 'Resolve the original invoice currency.');
  const invoiceGross = minor(invoice.total_amount, 'invoice gross', 1);
  const profile = invoice.billing_profile_id && await db.table('client_billing_profiles').where({
    billing_profile_id: invoice.billing_profile_id, client_id: invoice.client_id,
  }).first('billing_profile_id', 'is_active');
  if (!profile) {
    throw new AdjustmentQuoteError('unresolved_profile', 'Resolve the original invoice billing profile before quoting.');
  }
  requireEvidence(invoice.tax_source !== 'pending_external', 'Resolve pending external invoice tax before quoting.');
  const clientId: string = invoice.client_id;
  const profileId: string = profile.billing_profile_id;
  const [payments, invoiceAllocations, delegations] = await Promise.all([
    db.table('invoice_payments').where({ invoice_id: invoiceId }),
    pay.allocationIdentities().where({ invoice_id: invoiceId }),
    pay.invoiceDelegations().where({ invoice_id: invoiceId }),
  ]);
  const selected = invoiceAllocations.find(row => row.connection_id === ids.connectionId
    && row.allocation_id === ids.allocationId && row.alga_payment_id === ids.paymentId);
  if (!selected?.applied_at) {
    throw new AdjustmentQuoteError('ineligible_settlement', 'Choose a settled AlgaPay payment allocation on this invoice.');
  }

  const delegationKeys = delegations.map(row => [row.connection_id, row.delegation_id]);
  const transactionKeys = invoiceAllocations.map(row => [row.connection_id, row.transaction_id]);
  const allocationKeys = invoiceAllocations.map(row => [row.connection_id, row.allocation_id]);
  const connectionIds = [...new Set(invoiceAllocations.map(row => row.connection_id))];
  const [transactions, connections, relatedAllocations] = await Promise.all([
    pay.transactionIdentities().whereIn('connection_id', connectionIds).andWhere(query => query
      .whereIn(['connection_id', 'delegation_id'], delegationKeys)
      .orWhereIn(['connection_id', 'transaction_id'], transactionKeys)
      .orWhereIn(['connection_id', 'original_transaction_id'], transactionKeys)),
    pay.connections().whereIn('connection_id', connectionIds).select('connection_id'),
    pay.allocationIdentities().whereIn(['connection_id', 'transaction_id'], transactionKeys),
  ]);
  const paymentRows = new Map(payments.map(row => [row.payment_id, row]));
  const sources: SettlementSource[] = [];
  const sourceByTxn = (connection: string, transaction: string | null) => sources.find(row =>
    row.connectionId === connection && row.transactionId === transaction);
  const matchingTxn = (connection: string, transaction: string) => transactions.find(row =>
    row.connection_id === connection && row.transaction_id === transaction);

  for (const allocation of invoiceAllocations.filter(row => row.applied_at)) {
    const txn = matchingTxn(allocation.connection_id, allocation.transaction_id);
    requireEvidence(txn?.applied_at, 'Reconcile an applied allocation with its settlement transaction.');
    if (REVERSALS.has(txn.transaction_kind)) continue;
    requireEvidence(txn.transaction_kind === 'payment' && !txn.original_transaction_id,
      'Reconcile an applied allocation with an unknown financial transaction type.');
    const payment = paymentRows.get(allocation.alga_payment_id);
    const delegation = delegations.find(row => row.connection_id === txn.connection_id && row.delegation_id === txn.delegation_id);
    const settled = minor(txn.amount_minor, 'settled payment', 1);
    const allocated = minor(allocation.amount_minor, 'settled allocation', 1);
    const remotePaymentId = txn.metadata?.payment_id;
    requireEvidence(delegation && connections.some(row => row.connection_id === txn.connection_id)
      && payment?.payment_method === ALGAPAY_PROVIDER && payment.status === 'completed'
      && payment.metadata?.algapay_connection_id === txn.connection_id
      && payment.metadata?.algapay_delegation_id === delegation.delegation_id
      && payment.metadata?.algapay_transaction_id === txn.transaction_id
      && payment.metadata?.algapay_allocation_id === allocation.allocation_id
      && payment.metadata?.algapay_payment_id === remotePaymentId
      && txn.metadata?.alga_payment_id === payment.payment_id && txn.metadata?.status === 'succeeded'
      && typeof remotePaymentId === 'string' && remotePaymentId.trim()
      && txn.currency_code === currency && allocation.currency_code === currency
      && minor(payment.amount, 'invoice payment', 1) === allocated && allocated <= settled,
    'Reconcile the payment, connection, currency and applied allocation identities.');
    // Posting supplies one original allocation and invoice_payments row per
    // transaction. The reversal contract names only that original transaction.
    requireEvidence(relatedAllocations.filter(row => row.connection_id === txn.connection_id
      && row.transaction_id === txn.transaction_id).length === 1
      && !sources.some(row => row.paymentId === payment.payment_id
        || (row.connectionId === txn.connection_id && row.remotePaymentId === remotePaymentId)),
    'Resolve multiple allocations or conflicting identities for an original settlement.');
    sources.push({
      invoiceId, connectionId: txn.connection_id, paymentId: payment.payment_id, transactionId: txn.transaction_id,
      allocationId: allocation.allocation_id, delegationId: delegation.delegation_id, remotePaymentId, settled, allocated,
    });
  }
  const source = sources.find(row => row.connectionId === selected.connection_id && row.allocationId === selected.allocation_id);
  if (!source) throw new AdjustmentQuoteError('ineligible_settlement', 'Choose a settled AlgaPay payment allocation on this invoice.');

  const reversals = new Map<string, PostedReversal>();
  const reversalReferences = new Set<string>();
  const refundPostings = new Map<AlgapayTransactionIdentityRow, { paymentId: string; references: unknown[] }>();
  for (const txn of transactions.filter(row => REVERSALS.has(row.transaction_kind)
      || row.original_transaction_id && row.transaction_kind !== 'refund_failed'
        && !DISPUTE_LIFECYCLE.has(row.transaction_kind))) {
    const original = sourceByTxn(txn.connection_id, txn.original_transaction_id);
    const allocation = invoiceAllocations.find(row => row.connection_id === txn.connection_id && row.transaction_id === txn.transaction_id);
    const reversalPayment = paymentRows.get(allocation?.alga_payment_id);
    const amount = minor(txn.amount_minor, 'reversal', 1);
    const originalLocalPaymentId = txn.metadata?.original_alga_payment_id;
    const paymentDelegationId = reversalPayment?.metadata?.algapay_delegation_id;
    const correctionKind = reversalPayment?.metadata?.correction_kind;
    requireEvidence(original && REVERSALS.has(txn.transaction_kind) && txn.applied_at && allocation?.applied_at
      && (txn.delegation_id == null || txn.delegation_id === original.delegationId)
      && (paymentDelegationId == null || paymentDelegationId === original.delegationId)
      && txn.currency_code === currency && allocation.currency_code === currency
      && minor(allocation.amount_minor, 'reversal allocation', 1) === amount
      && reversalPayment?.payment_method === ALGAPAY_PROVIDER && reversalPayment.status === 'reversed'
      && (correctionKind === undefined || correctionKind === txn.transaction_kind)
      && minor(reversalPayment.amount, 'negative payment', -amount) === -amount
      && txn.metadata?.alga_payment_id === reversalPayment.payment_id
      && (originalLocalPaymentId == null || originalLocalPaymentId === original.paymentId)
      && reversalPayment.metadata?.algapay_original_transaction_id === original.transactionId
      && (!reversalPayment.metadata.algapay_original_payment_id
        || reversalPayment.metadata.algapay_original_payment_id === original.paymentId)
      && reversalPayment.metadata?.algapay_connection_id === txn.connection_id
      && reversalPayment.metadata?.algapay_transaction_id === txn.transaction_id
      && reversalPayment.metadata?.algapay_allocation_id === allocation.allocation_id
      && txn.metadata?.payment_id === original.remotePaymentId
      && reversalPayment.metadata?.algapay_payment_id === original.remotePaymentId
      && !reversals.has(reversalPayment.payment_id),
    'Reconcile a reversal that lacks a matching original settlement and applied negative payment.');
    if (txn.transaction_kind === 'refund') {
      refundPostings.set(txn, {
        paymentId: reversalPayment.payment_id,
        references: [...refundReferences(txn.metadata), ...refundReferences(reversalPayment.metadata)],
      });
    } else if (txn.transaction_kind === 'dispute_lost') {
      const { algapay_dispute_id: paymentDisputeId, dispute_outcome: paymentOutcome } = reversalPayment.metadata;
      requireEvidence((paymentDisputeId == null || paymentDisputeId === txn.metadata?.algapay_dispute_id)
        && (paymentOutcome == null || paymentOutcome === 'lost'),
      'Reconcile the dispute identity and outcome on the negative payment.');
    }
    const remoteRef = txn.transaction_kind === 'dispute_lost' ? txn.metadata?.algapay_dispute_id : txn.metadata?.reversal_id;
    if (txn.transaction_kind !== 'refund' && remoteRef) {
      const key = JSON.stringify([txn.connection_id, txn.transaction_kind, remoteRef]);
      requireEvidence(!reversalReferences.has(key), 'Reconcile multiple postings of the same AlgaPay reversal.');
      reversalReferences.add(key);
    }
    reversals.set(reversalPayment.payment_id, {
      source: original, paymentId: reversalPayment.payment_id, transactionId: txn.transaction_id,
      allocationId: allocation.allocation_id, kind: txn.transaction_kind, amount,
    });
  }
  requireEvidence(payments.every(payment => payment.payment_method !== ALGAPAY_PROVIDER
    || sources.some(row => row.paymentId === payment.payment_id) || reversals.has(payment.payment_id)),
  'Reconcile an AlgaPay invoice payment with no verifiable settlement or reversal.');

  const settlementsByConnection = new Map(connectionIds.map(connectionId => [
    connectionId, sources.filter(row => row.connectionId === connectionId),
  ]));
  const paymentKeys = sources.map(row => [row.connectionId, row.remotePaymentId]);
  const [disputes, commands, ledger, lines, policy] = await Promise.all([
    pay.disputes().andWhere(query => query.where({ invoice_id: invoiceId })
      .orWhereIn(['connection_id', 'delegation_id'], delegationKeys)
      .orWhereIn(['connection_id', 'payment_id'], paymentKeys)
      .orWhereIn(['connection_id', 'original_transaction_id'], transactionKeys)),
    pay.commandOutbox().where({ operation: ALGAPAY_OPERATION_REFUND_CREATE }).whereIn('status', REFUND_COMMAND_STATES)
      .andWhere(query => {
        query.whereIn(['connection_id', 'delegation_id'], delegationKeys).orWhereRaw("lower(payload->>'invoice_id') = ?", [invoiceId]);
        for (const [connection_id, settlements] of settlementsByConnection) {
          if (!settlements.length) continue;
          query.orWhere(match => match.where({ connection_id }).andWhere(remote => remote
            .whereRaw("payload->>'original_transaction_id' = ANY(?::text[])", [settlements.map(row => row.transactionId)])
            .orWhereRaw("payload->>'payment_id' = ANY(?::text[])", [settlements.map(row => row.remotePaymentId)])));
        }
      }),
    readAdjustmentCommitments(trx, tenant, invoiceId, clientId, profileId, currency, sources, reversals),
    readFinalizedAdjustmentLines(trx, tenant, { ...invoice, gross: invoiceGross, tax: minor(invoice.tax, 'invoice tax') }),
    resolveCreditDrawdownPolicy(trx, tenant, clientId),
  ]);
  // Openings and wins have no negative payment. Losses have already been
  // validated as financial reversals and must also have a recorded outcome.
  const verifiedResolutions = new Map<typeof disputes[number], {
    original: SettlementSource;
    transaction: AlgapayTransactionIdentityRow;
  }>();
  const verifiedDisputeTransactions: AlgapayTransactionIdentityRow[] = [];
  for (const txn of transactions.filter(row => DISPUTE_LIFECYCLE.has(row.transaction_kind)
    || row.transaction_kind === 'dispute_lost')) {
    const opened = txn.transaction_kind === 'dispute_opened';
    const lost = txn.transaction_kind === 'dispute_lost';
    const outcome = lost ? 'lost' : 'won';
    const eventStatus = lost ? txn.metadata?.dispute_outcome : txn.metadata?.status;
    const disputeId = lost ? txn.metadata?.algapay_dispute_id : txn.metadata?.dispute_id;
    const dispute = disputes.find(row => row.connection_id === txn.connection_id && row.dispute_id === disputeId);
    const original = sourceByTxn(txn.connection_id, txn.original_transaction_id);
    requireEvidence(txn.applied_at && dispute && original
      && dispute.original_transaction_id === original.transactionId
      && dispute.payment_id === original.remotePaymentId && txn.metadata?.payment_id === original.remotePaymentId
      && (!dispute.invoice_id || dispute.invoice_id === invoiceId)
      && (!dispute.delegation_id || dispute.delegation_id === original.delegationId)
      && (txn.delegation_id == null || txn.delegation_id === original.delegationId)
      && txn.currency_code === currency && dispute.currency_code === currency
      && minor(txn.amount_minor, 'dispute transaction', 1) === minor(dispute.amount_minor, 'recorded dispute', 1)
      && eventStatus === (opened ? 'opened' : outcome),
    'Reconcile a dispute transaction with its original settlement and recorded outcome.');
    if (opened) {
      verifiedDisputeTransactions.push(txn);
      continue;
    }

    const paymentId = txn.metadata?.alga_payment_id;
    const reversal = typeof paymentId === 'string' ? reversals.get(paymentId) : undefined;
    requireEvidence(dispute.status === outcome && dispute.resolution_transaction_id === txn.transaction_id
      && (!lost || reversal && dispute.resolution_allocation_id === reversal.allocationId),
    'Reconcile the recorded dispute resolution transaction and allocation.');
    verifiedResolutions.set(dispute, { original, transaction: txn });
    if (!lost) verifiedDisputeTransactions.push(txn);
  }
  await requireUniquePaymentOwnership(db, settlementsByConnection, reversals, verifiedDisputeTransactions);
  if (disputes.some(row => row.status === 'opened') || delegations.some(row => row.coordination_state?.active_dispute)) {
    throw new AdjustmentQuoteError('open_dispute', 'Resolve the open AlgaPay dispute before making an adjustment.');
  }
  requireEvidence(disputes.every(dispute => verifiedResolutions.has(dispute)),
    'Reconcile the missing resolution transaction for a closed dispute.');

  function matchesVerifiedOpening(row: AlgapayReconciliationDiscrepancyRow) {
    if (row.conflict_kind !== 'dispute_opened') return false;
    const dispute = disputes.find(dispute => dispute.connection_id === row.connection_id
      && row.dedupe_key === `dispute:${dispute.dispute_id}`);
    const opening = row.transaction_id && matchingTxn(row.connection_id, row.transaction_id);
    const matchesOpening = opening && opening.transaction_kind === 'dispute_opened'
      && opening.metadata?.dispute_id === dispute?.dispute_id;
    if (dispute?.status === 'lost') {
      const loss = verifiedResolutions.get(dispute);
      // A late opening can reuse the loss transaction ID. Older discrepancy
      // rows can also omit fields supplied by the verified dispute and loss.
      return loss
        && (row.transaction_id == null || row.transaction_id === loss.transaction.transaction_id || matchesOpening)
        && (row.invoice_id == null || row.invoice_id === invoiceId)
        && (row.delegation_id == null || row.delegation_id === loss.original.delegationId)
        && (row.original_transaction_id == null || row.original_transaction_id === loss.original.transactionId)
        && (row.actual_currency == null || row.actual_currency === loss.transaction.currency_code)
        && (row.actual_amount_minor == null || Number(row.actual_amount_minor) === Number(loss.transaction.amount_minor));
    }

    // A resolution-first win can acquire a discrepancy when its opening
    // arrives later. Match the verified settlement and the opening validated above.
    if (dispute?.status !== 'won' || dispute.opened_at) return false;
    const win = verifiedResolutions.get(dispute);
    return win && opening && matchesOpening
      && (row.invoice_id == null || row.invoice_id === invoiceId)
      && (row.delegation_id == null || row.delegation_id === win.original.delegationId)
      && opening.original_transaction_id === row.original_transaction_id
      && row.actual_currency === opening.currency_code
      && Number(row.actual_amount_minor) === Number(opening.amount_minor);
  }

  // Openings and wins need not have invoice allocations. Keep their remote
  // identities paired with the connection for both discrepancy and inbox reads.
  const disputeTransactionKeys = verifiedDisputeTransactions.map(row => [row.connection_id, row.transaction_id]);
  const disputeAllocationKeys: [string, string][] = [];
  for (const row of disputes) {
    disputeAllocationKeys.push([row.connection_id, row.allocation_id]);
    if (row.resolution_allocation_id && row.resolution_allocation_id !== row.allocation_id) {
      disputeAllocationKeys.push([row.connection_id, row.resolution_allocation_id]);
    }
  }
  // A resolution-first dispute retains the resolution IDs. Only its verified
  // opening discrepancy can supply the separate opening allocation. Resolving
  // that discrepancy does not clear other events that reference the allocation.
  const lateOpeningKeys = disputes.filter(row => !row.opened_at)
    .map(row => [row.connection_id, `dispute:${row.dispute_id}`]);
  if (lateOpeningKeys.length) {
    const openings = await pay.reconciliationDiscrepancies()
      .where({ conflict_kind: 'dispute_opened' }).whereNotNull('allocation_id')
      .whereIn(['connection_id', 'dedupe_key'], lateOpeningKeys);
    for (const row of openings) {
      if (row.allocation_id && matchesVerifiedOpening(row)) {
        disputeAllocationKeys.push([row.connection_id, row.allocation_id]);
      }
    }
  }
  requireEvidence(delegations.every(row => !row.coordination_state?.reconciliation_required
    || !row.coordination_state.blocked_reason && !row.coordination_state.outside_settlement_mismatches?.length
      && (disputes.some(dispute => dispute.status !== 'opened' && dispute.delegation_id === row.delegation_id)
        || [...reversals.values()].some(reversal => reversal.kind === 'payment_return'
          && matchingTxn(reversal.source.connectionId, reversal.transactionId)?.delegation_id === row.delegation_id))),
  'Reconcile conflicting settlement or reversal evidence on the invoice.');

  const postedRefundIds = new Map<AlgapayTransactionIdentityRow, string>();
  for (const [txn, { paymentId, references }] of refundPostings) {
    const ids = [...references, ...refundReferences({ algapay_refund_id: ledger.billingRefundIds.get(paymentId) })];
    if (!ids.length) continue;
    const [refundId] = ids;
    requireEvidence(isRefundReference(refundId) && ids.every(id => id === refundId),
      'Reconcile conflicting refund identities on the posting records.');
    const key = JSON.stringify([txn.connection_id, txn.transaction_kind, refundId]);
    requireEvidence(!reversalReferences.has(key), 'Reconcile multiple postings of the same AlgaPay reversal.');
    reversalReferences.add(key);
    postedRefundIds.set(txn, refundId);
  }

  // A refund acknowledgment can supply remote IDs before a reversal posts.
  const legacy = readPendingRefunds(commands, transactions, postedRefundIds, sources, ledger.commands, invoiceId, currency);
  const refundIdsByConnection = new Map<string, string[]>();
  const postings = [...refundPostings.keys()];
  const verifiedPostingKeys: [string, string][] = postings.map(txn => [txn.connection_id, txn.transaction_id]);
  for (const [txn, refundId] of legacy.verifiedRefundIds) {
    requireEvidence(!refundIdsByConnection.get(txn.connection_id)?.includes(refundId),
      'Reconcile multiple postings of the same AlgaPay reversal.');
    addRefundId(refundIdsByConnection, txn.connection_id, refundId);
  }
  // Check both directions, including pending commands with only a transaction ID.
  const claimedIds = new Map<string, string[]>();
  for (const [connection, ids] of refundIdsByConnection) claimedIds.set(connection, [...ids]);
  const claimedTransactions: [string, string][] = [];
  for (const { connectionId, refundId, transactionId } of legacy.commandReferences) {
    if (refundId) addRefundId(claimedIds, connectionId, refundId);
    if (transactionId) claimedTransactions.push([connectionId, transactionId]);
  }
  // The failure is evidence once applied to a verified source, even when no
  // local command created it. Include any additional aliases learned from commands.
  const refundFailures = transactions.filter(row => row.transaction_kind === 'refund_failed' && row.applied_at
    && sourceByTxn(row.connection_id, row.original_transaction_id));
  const refundTransactionKeys: [string, string][] = [...claimedTransactions];
  const failureIdsByConnection = new Map<string, string[]>();
  for (const failure of refundFailures) {
    if (failure.transaction_id.trim()) refundTransactionKeys.push([failure.connection_id, failure.transaction_id]);
    // Collapse aliases on this failure only. Another local failure may claim the same ID.
    const ids = new Set(refundReferences(failure.metadata).filter(isRefundReference));
    const commandRefundId = legacy.commandRefundIdsByFailure.get(failure);
    if (commandRefundId) ids.add(commandRefundId);
    for (const refundId of ids) {
      requireEvidence(!failureIdsByConnection.get(failure.connection_id)?.includes(refundId),
        'Reconcile conflicting ownership of an AlgaPay refund failure.');
      addRefundId(failureIdsByConnection, failure.connection_id, refundId);
    }
  }

  // A command reconciled above already owns its local outcome.
  const pendingTransactions = claimedTransactions.filter(key => !legacy.reconciledTransactions.has(JSON.stringify(key)));
  requireEvidence(!await hasRefundPostingConflict(db, claimedIds, verifiedPostingKeys, claimedTransactions)
    && !await hasForeignRefundCommand(db, invoiceId, refundIdsByConnection,
      legacy.pendingRefundIds, failureIdsByConnection,
      [...verifiedPostingKeys, ...refundTransactionKeys]),
    'Reconcile conflicting ownership of an AlgaPay refund.');
  // A failure releases the reservation but retains ownership of its refund ID.
  // Local failures were compared above. Check the remaining failures in one batch.
  const localFailureKeys: [string, string][] = refundFailures.map(row => [row.connection_id, row.transaction_id]);
  const postedOrPendingIds = new Map(refundIdsByConnection);
  for (const [connection, ids] of legacy.pendingRefundIds) {
    postedOrPendingIds.set(connection, [...(refundIdsByConnection.get(connection) ?? []), ...ids]);
  }
  requireEvidence(!await hasRefundFailureConflict(db, postedOrPendingIds, pendingTransactions)
    && !await hasRefundFailureConflict(db, failureIdsByConnection, [], localFailureKeys)
    && !await hasRefundPostingConflict(db, failureIdsByConnection),
    'Reconcile a refund claim with a conflicting failure.');

  // Snapshot discrepancies may have no inbox event or known original transaction.
  // Match their history against the same connection-scoped identities as inbox events.
  const evidenceByConnection = Array.from(settlementsByConnection, ([connection_id, settlements]) => ({
    connection_id, settlements, paymentIds: settlements.map(row => row.remotePaymentId),
    refundIds: [...new Set([
      ...(claimedIds.get(connection_id) ?? []),
      ...(failureIdsByConnection.get(connection_id) ?? []),
    ])],
    disputeIds: disputes.filter(row => row.connection_id === connection_id).map(row => row.dispute_id),
  }));
  const evidenceTransactionKeys = [...transactionKeys, ...disputeTransactionKeys, ...refundTransactionKeys];
  const discrepancies = await pay.reconciliationDiscrepancies()
    .andWhere(query => {
      query.where({ invoice_id: invoiceId })
        .orWhereIn(['connection_id', 'delegation_id'], delegationKeys)
        .orWhereIn(['connection_id', 'transaction_id'], evidenceTransactionKeys)
        .orWhereIn(['connection_id', 'original_transaction_id'], evidenceTransactionKeys)
        .orWhereIn(['connection_id', 'allocation_id'], [...allocationKeys, ...disputeAllocationKeys]);
      for (const { connection_id, paymentIds, refundIds, disputeIds } of evidenceByConnection) {
        if (!paymentIds.length && !refundIds.length && !disputeIds.length) continue;
        query.orWhere(match => match.where({ connection_id }).whereRaw(`EXISTS (
          SELECT 1 FROM jsonb_array_elements(
            CASE WHEN jsonb_typeof(history) = 'array' THEN history ELSE '[]'::jsonb END
          ) AS entry
          WHERE (jsonb_typeof(entry->'metadata'->'payment_id') = 'string'
            AND entry->'metadata'->>'payment_id' = ANY(?::text[]))
          OR (jsonb_typeof(entry->'metadata'->'refund_id') = 'string'
            AND btrim(entry->'metadata'->>'refund_id', ?) = ANY(?::text[]))
          OR (jsonb_typeof(entry->'metadata'->'dispute_id') = 'string'
            AND entry->'metadata'->>'dispute_id' = ANY(?::text[]))
        )`, [paymentIds, REFUND_REFERENCE_WHITESPACE, refundIds, disputeIds]));
      }
    });
  requireEvidence(discrepancies.every(row => row.status === 'resolved' || row.conflict_kind === 'payout_failed'
    || matchesVerifiedOpening(row)), 'Resolve the outstanding AlgaPay financial discrepancy before quoting.');

  const opaqueInvoiceRef = currentInvoiceReference(tenant, invoiceId);
  const publishedReferences = pay.commandOutbox()
    .where({ operation: ALGAPAY_OPERATION_PAYMENT_REQUEST_PUBLISH, status: 'succeeded' })
    .whereIn('connection_id', connectionIds)
    .whereRaw("payload->>'external_reference' IS NOT NULL")
    .select('connection_id', trx.raw("payload->>'external_reference'"));
  const inboxReferenceKey = ['connection_id', 'external_reference'];
  const inboxUuid = "lower(regexp_replace(external_reference, '^[[:space:]]+|[[:space:]]+$', '', 'g'))";
  const unresolvedEvents = await pay.eventInbox().whereIn('connection_id', connectionIds).whereIn('status', ['received', 'quarantined'])
      .whereIn('event_type', FINANCIAL_EVENTS)
      .andWhere(query => {
        query.whereRaw(`${inboxUuid} = ?`, [invoiceId])
          .orWhereIn(inboxReferenceKey, publishedReferences.clone().whereRaw("payload->>'invoice_id' = ?", [invoiceId]));
        for (const { connection_id, settlements, paymentIds, refundIds, disputeIds } of evidenceByConnection) {
          const requestIds = delegations.filter(row => row.connection_id === connection_id)
            .flatMap(row => row.remote_request_id ?? []);
          const connectionReversals = [...reversals.values()].filter(row => row.source.connectionId === connection_id);
          const allocationIds = [
            ...settlements.map(row => row.allocationId),
            ...connectionReversals.map(row => row.allocationId),
            ...disputeAllocationKeys.filter(([connection]) => connection === connection_id).map(([, id]) => id),
          ];
          const settlementIds = settlements.map(row => row.transactionId);
          const inboxTransactionIds = [
            ...settlementIds,
            ...disputeTransactionKeys.filter(([connection]) => connection === connection_id).map(([, id]) => id),
            ...connectionReversals.map(row => row.transactionId),
            ...refundTransactionKeys.filter(([connection]) => connection === connection_id).map(([, id]) => id),
          ];
          query.orWhere(onConnection => onConnection.where({ connection_id }).andWhere(match => match
            .whereIn('request_id', requestIds)
            .orWhereRaw("payload->>'original_transaction_id' = ANY(?::text[])", [settlementIds])
            .orWhereRaw("payload->>'payment_id' = ANY(?::text[])", [paymentIds])
            .orWhereRaw("btrim(payload->>'refund_id', ?) = ANY(?::text[])", [REFUND_REFERENCE_WHITESPACE, refundIds])
            .orWhereRaw("payload->>'dispute_id' = ANY(?::text[])", [disputeIds])
            .orWhereRaw("payload->>'allocation_id' = ANY(?::text[])", [allocationIds])
            .orWhereRaw("payload->>'transaction_id' = ANY(?::text[])", [inboxTransactionIds])));
        }
        for (const { connection_id, delegation_id } of delegations) {
          query.orWhere(match => match.where({ connection_id }).whereRaw(`${inboxUuid} = ?`, [delegation_id]));
        }
        if (opaqueInvoiceRef) {
          query.orWhere('external_reference', opaqueInvoiceRef);
        } else {
          // With no current reference, hold opaque invoice evidence whose owner
          // cannot be established from a successful publish on this connection.
          query.orWhere(match => match
            .whereRaw('external_reference ~ ?', ['^inv_[0-9a-f]{40}$'])
            .whereNotIn(inboxReferenceKey, publishedReferences.clone()
              .whereRaw("payload->>'invoice_id' ~ ?", ['^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'])));
        }
      })
      .select('connection_id', 'event_id');
  requireEvidence(unresolvedEvents.every(event => discrepancies.some(row => row.status === 'resolved'
    && row.connection_id === event.connection_id && row.event_id === event.event_id)),
  'Reconcile an unprocessed or quarantined AlgaPay financial event on this settlement.');
  for (const reversal of reversals.values()) {
    const { source, transactionId } = reversal;
    requireEvidence(reversal.kind !== 'refund'
      || ledger.linkedReversals.has(reversal.paymentId)
      || legacy.reconciledTransactions.has(JSON.stringify([source.connectionId, transactionId]))
      || discrepancies.some(row => row.status === 'resolved' && row.connection_id === source.connectionId
        && row.transaction_id === transactionId),
    'Classify the unmatched external refund before quoting a new adjustment.');
  }
  const commitments = [...ledger.commitments, ...legacy.commitments];
  for (const original of sources) {
    requireEvidence(sumMinor(commitments.filter(row => row.source === original).map(row => row.amount)) <= original.allocated,
      'Reconcile compensation that exceeds its original invoice allocation.');
  }
  const creditApplied = minor(invoice.credit_applied ?? 0, 'applied invoice credits');
  requireEvidence(creditApplied >= ledger.consumedCredit, 'Reconcile the invoice balance with its consumed corrections.');
  return {
    tenant, source: { ...source, clientId, billingProfileId: profileId, billingProfileActive: Boolean(profile.is_active), currency }, invoiceGross, creditApplied,
    netPaid: sumMinor(payments.map(row => minor(row.amount, 'recorded invoice payment', Number.MIN_SAFE_INTEGER))),
    availableFutureCredit: ledger.availableFutureCredit,
    lines, priorCorrections: ledger.corrections, commitments, policy,
  };
}

/**
 * Quote from one consistent read snapshot. A submitter may supply its own
 * transaction after locking the relevant records and must revalidate the version.
 */
export async function quoteAlgaPayAdjustment(
  connection: Knex | Knex.Transaction,
  tenant: string,
  ids: AdjustmentQuoteSourceIds,
  request: AdjustmentQuoteRequest,
): Promise<AdjustmentQuoteResult> {
  try {
    const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
    if (![ids.invoiceId, ids.paymentId, ids.connectionId].every(id => uuid.test(id)) || !ids.allocationId?.trim()) {
      throw new AdjustmentQuoteError('ineligible_settlement', 'Choose a valid AlgaPay invoice, payment and allocation.');
    }
    const quote = async (trx: Knex.Transaction) => calculateAdjustmentQuote(await loadQuoteState(trx, tenant, ids), request);
    if (connection.isTransaction) return await quote(connection as Knex.Transaction);
    return await connection.transaction(quote, { isolationLevel: 'repeatable read', readOnly: true });
  } catch (error) {
    return quoteError(error);
  }
}
