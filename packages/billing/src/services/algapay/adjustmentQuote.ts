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

function addRefundId(byConnection: Map<string, string[]>, connectionId: string, refundId: string) {
  const ids = byConnection.get(connectionId) ?? [];
  ids.push(refundId);
  byConnection.set(connectionId, ids);
}

type SettlementEvidence = {
  connection_id: string;
  paymentIds: string[];
  localPaymentIds: string[];
  transactionIds: string[];
  allocationIds: string[];
  refundIds: string[];
  disputeIds: string[];
};

// Legacy reverseExternalPayment writes a billing transaction without a cash
// effect. Use the same exact posting pair for local and cross-invoice reads.
function billingReversalPostings(db: ReturnType<typeof tenantDb>) {
  const query = db.table('transactions as billing')
    .where({ 'billing.type': 'payment_reversal', 'billing.status': 'completed' })
    .whereIn('posting.transaction_kind', [...REVERSALS])
    .whereNotNull('posting.applied_at').whereNotNull('allocation.applied_at')
    .whereRaw("billing.metadata->>'algapay_connection_id' = posting.connection_id::text")
    .whereRaw("billing.metadata->>'algapay_transaction_id' = posting.transaction_id")
    .whereRaw("billing.metadata->>'algapay_allocation_id' = allocation.allocation_id")
    .whereRaw('billing.client_id = invoice.client_id AND billing.currency_code = invoice.currency_code')
    .whereRaw('billing.currency_code = posting.currency_code AND billing.currency_code = allocation.currency_code')
    .whereRaw('billing.amount = -posting.amount_minor AND billing.amount = -allocation.amount_minor')
    .whereRaw('billing.amount = payment.amount AND payment.invoice_id = billing.invoice_id')
    .where({ 'payment.payment_method': ALGAPAY_PROVIDER, 'payment.status': 'reversed' });
  db.tenantJoin(query, 'invoices as invoice', 'billing.invoice_id', 'invoice.invoice_id');
  db.tenantJoin(query, 'algapay_allocation_identities as allocation', 'billing.invoice_id', 'allocation.invoice_id');
  db.tenantJoin(query, 'algapay_transaction_identities as posting', 'allocation.transaction_id', 'posting.transaction_id', {
    on: join => join.andOn('allocation.connection_id', '=', 'posting.connection_id'),
  });
  db.tenantJoin(query, 'invoice_payments as payment', 'allocation.alga_payment_id', 'payment.payment_id');
  return query;
}

// Billing claims can contradict ownership without qualifying as financial
// postings. Only billingReversalPostings can supply legacy refund evidence.
async function requireConsistentBillingClaims(
  db: ReturnType<typeof tenantDb>,
  invoiceId: string,
  evidence: readonly SettlementEvidence[],
  sources: readonly SettlementSource[],
  reversals: readonly PostedReversal[],
) {
  const billing = db.table('transactions as billing')
    .where('billing.status', 'completed').whereIn('billing.type', ['payment', 'payment_reversal']);

  // A different invoice may claim both IDs at once, leaving no matching
  // transaction or allocation on that invoice to join through.
  const conflict = await billing.clone().whereNot('billing.invoice_id', invoiceId).andWhere(query => {
    for (const { connection_id, transactionIds, allocationIds, paymentIds } of evidence) {
      query.orWhere(match => match.whereRaw("billing.metadata->>'algapay_connection_id' = ?", [connection_id])
        .andWhere(ids => ids
          .whereRaw("billing.metadata->>'algapay_transaction_id' = ANY(?::text[])", [transactionIds])
          .orWhereRaw("billing.metadata->>'algapay_allocation_id' = ANY(?::text[])", [allocationIds])
          .orWhere(payment => payment.where('billing.type', 'payment')
            .whereRaw("billing.metadata->>'algapay_payment_id' = ANY(?::text[])", [paymentIds]))));
    }
  }).first('billing.transaction_id');
  requireEvidence(!conflict, 'Reconcile conflicting identifiers on a completed AlgaPay billing posting.');

  // In the other direction, check local claims against the same external
  // command, dispute and posting owners as the verified settlement IDs.
  // Keep these extra IDs out of reconciliation, inbox and capacity reads.
  const rows = await billing.where('billing.invoice_id', invoiceId).select('billing.type', 'billing.metadata');
  const billingAllocations: [string, string][] = [];
  const ownership = evidence.map(owner => {
    const transactionIds = new Set(owner.transactionIds);
    const allocationIds = new Set(owner.allocationIds);
    const paymentIds = new Set(owner.paymentIds);
    for (const { type, metadata } of rows) {
      if (metadata?.algapay_connection_id !== owner.connection_id) continue;
      const transaction = metadata.algapay_transaction_id;
      const allocation = metadata.algapay_allocation_id;
      const payment = type === 'payment' ? metadata.algapay_payment_id : undefined;

      // Known local identifiers must describe a single posting. Unknown
      // historical references alone do not establish another owner.
      if (owner.transactionIds.includes(transaction) || owner.allocationIds.includes(allocation)
        || owner.paymentIds.includes(payment)) {
        const matches = (posting: SettlementSource | PostedReversal) =>
          (!owner.transactionIds.includes(transaction) || posting.transactionId === transaction)
          && (!owner.allocationIds.includes(allocation) || posting.allocationId === allocation);
        requireEvidence(type === 'payment'
          ? sources.some(source => source.connectionId === owner.connection_id && matches(source)
            && (!owner.paymentIds.includes(payment) || source.remotePaymentId === payment))
          : reversals.some(row => row.source.connectionId === owner.connection_id && matches(row)),
        'Reconcile conflicting identifiers on a completed AlgaPay billing posting.');
      }
      if (typeof transaction === 'string' && transaction.trim()) transactionIds.add(transaction);
      if (typeof allocation === 'string' && allocation.trim() && !allocationIds.has(allocation)) {
        billingAllocations.push([owner.connection_id, allocation]);
        allocationIds.add(allocation);
      }
      if (typeof payment === 'string' && payment.trim()) paymentIds.add(payment);
    }
    return { ...owner, transactionIds: [...transactionIds], allocationIds: [...allocationIds], paymentIds: [...paymentIds] };
  });
  return { ownership, billingAllocations };
}

async function requireUniqueOwnership(
  db: ReturnType<typeof tenantDb>,
  evidence: readonly SettlementEvidence[],
  verifiedTransactions: readonly string[][],
  localCommands: readonly AlgapayCommandOutboxRow[],
) {
  // Local commands already passed source, amount and outcome checks. Every
  // other active command claims each returned ID independently, even when its
  // payload cannot be reconciled to a settlement on the other invoice.
  const command = await db.table('algapay_command_outbox')
    .where({ operation: ALGAPAY_OPERATION_REFUND_CREATE }).whereIn('status', REFUND_COMMAND_STATES)
    .whereNotIn(['connection_id', 'command_id'], localCommands.map(row => [row.connection_id, row.command_id]))
    .andWhere(query => {
      for (const { connection_id, transactionIds, refundIds } of evidence) {
        query.orWhere(match => match.where({ connection_id }).andWhere(ids => {
          ids.whereRaw("payload->>'original_transaction_id' = ANY(?::text[])", [transactionIds]);
          addRefundReferenceMatches(ids, 'payload', transactionIds, ['remote_transaction_id']);
          addRefundReferenceMatches(ids, 'payload', refundIds, ['remote_refund_id']);
        }));
      }
    }).first('command_id');
  requireEvidence(!command, 'Reconcile conflicting ownership of an AlgaPay refund command.');

  // A billing reversal can claim another settlement independently of
  // whether either settlement has a provider refund ID.
  const billingConflict = await billingReversalPostings(db)
    .whereNotIn(['posting.connection_id', 'posting.transaction_id'], verifiedTransactions)
    .andWhere(query => {
      for (const { connection_id, localPaymentIds, transactionIds, paymentIds, refundIds, disputeIds } of evidence) {
        query.orWhere(match => match.where('posting.connection_id', connection_id).andWhere(ids => {
          ids.whereRaw("billing.metadata->>'algapay_original_payment_id' = ANY(?::text[])", [localPaymentIds])
            .orWhereRaw("billing.metadata->>'algapay_original_transaction_id' = ANY(?::text[])", [transactionIds])
            .orWhereRaw("billing.metadata->>'algapay_payment_id' = ANY(?::text[])", [paymentIds])
            .orWhereRaw("billing.metadata->>'algapay_dispute_id' = ANY(?::text[])", [disputeIds]);
          addRefundReferenceMatches(ids, 'billing.metadata', refundIds, ['algapay_refund_id']);
        }));
      }
    }).first('billing.transaction_id');
  requireEvidence(!billingConflict, 'Reconcile conflicting ownership of a billing reversal.');

  // Openings and wins can claim remote IDs without a negative payment or
  // allocation posting. Exclude only the disputes verified on this connection.
  const dispute = await db.table('algapay_disputes').where(query => {
    for (const { connection_id, transactionIds, allocationIds, disputeIds } of evidence) {
      query.orWhere(match => match.where({ connection_id }).whereNotIn('dispute_id', disputeIds)
        .andWhere(ids => ids.whereIn('transaction_id', transactionIds)
          .orWhereIn('original_transaction_id', transactionIds)
          .orWhereIn('resolution_transaction_id', transactionIds)
          .orWhereIn('allocation_id', allocationIds)
          .orWhereIn('resolution_allocation_id', allocationIds)));
    }
  }).first('dispute_id');
  requireEvidence(!dispute, 'Reconcile conflicting ownership of an AlgaPay dispute.');

  // An applied transaction can claim an identity even without an allocation
  // (for example a dispute win), or when its linked payment disagrees.
  const claims = db.table('algapay_transaction_identities as posting')
    .whereNotNull('posting.applied_at')
    .whereIn('posting.transaction_kind', ['payment', ...REVERSALS, ...DISPUTE_LIFECYCLE, 'refund_failed'])
    .whereNotIn(['posting.connection_id', 'posting.transaction_id'], verifiedTransactions);
  db.tenantJoin(claims, 'algapay_allocation_identities as allocation', 'posting.transaction_id', 'allocation.transaction_id', {
    type: 'left', on: join => join.andOn('posting.connection_id', '=', 'allocation.connection_id'),
  });
  db.tenantJoin(claims, 'invoice_payments as payment', 'allocation.alga_payment_id', 'payment.payment_id', { type: 'left' });
  db.tenantJoin(claims, 'algapay_adjustment_effects as effect', 'payment.payment_id', 'effect.reversal_payment_id', {
    type: 'left',
  });
  db.tenantJoin(claims, 'transactions as billing', 'effect.transaction_id', 'billing.transaction_id', { type: 'left' });

  const conflict = await claims.andWhere(query => {
    for (const { connection_id, paymentIds, localPaymentIds, transactionIds, allocationIds, refundIds, disputeIds } of evidence) {
      query.orWhere(match => match.where('posting.connection_id', connection_id).andWhere(ids => {
        ids.whereIn('posting.transaction_id', transactionIds)
          .orWhereIn('posting.original_transaction_id', transactionIds);
        addRefundReferenceMatches(ids, 'posting.metadata', refundIds);
        ids.orWhere(posting => posting.whereNot('posting.transaction_kind', 'refund_failed').andWhere(remote => {
          remote.whereIn('allocation.allocation_id', allocationIds)
            .orWhereRaw("posting.metadata->>'alga_payment_id' = ANY(?::text[])", [localPaymentIds])
            .orWhereRaw("posting.metadata->>'payment_id' = ANY(?::text[])", [paymentIds])
            .orWhereRaw("payment.metadata->>'algapay_payment_id' = ANY(?::text[])", [paymentIds])
            .orWhereRaw("payment.metadata->>'algapay_transaction_id' = ANY(?::text[])", [transactionIds])
            .orWhereRaw("payment.metadata->>'algapay_original_transaction_id' = ANY(?::text[])", [transactionIds])
            .orWhereRaw("payment.metadata->>'algapay_allocation_id' = ANY(?::text[])", [allocationIds])
            .orWhereRaw("posting.metadata->>'dispute_id' = ANY(?::text[])", [disputeIds])
            .orWhereRaw("posting.metadata->>'algapay_dispute_id' = ANY(?::text[])", [disputeIds])
            .orWhereRaw("payment.metadata->>'algapay_dispute_id' = ANY(?::text[])", [disputeIds]);
          remote.orWhere(reversal => reversal.whereIn('posting.transaction_kind', [...REVERSALS])
            .andWhere(local => local
              .whereRaw("posting.metadata->>'original_alga_payment_id' = ANY(?::text[])", [localPaymentIds])
              .orWhereRaw("payment.metadata->>'algapay_original_payment_id' = ANY(?::text[])", [localPaymentIds])));
          addRefundReferenceMatches(remote, 'payment.metadata', refundIds);
          remote.orWhere(billing => billing.where('posting.transaction_kind', 'refund')
            .where('effect.effect_kind', 'cash_reversal')
            .where('billing.type', 'payment_reversal').where('billing.status', 'completed')
            .whereRaw('billing.invoice_id = allocation.invoice_id')
            .whereRaw('billing.currency_code = posting.currency_code')
            .whereRaw('billing.amount = payment.amount')
            .whereRaw("billing.metadata->>'algapay_connection_id' = posting.connection_id::text")
            .andWhere(id => {
              id.whereRaw("billing.metadata->>'algapay_transaction_id' = ANY(?::text[])", [transactionIds])
                .orWhereRaw("billing.metadata->>'algapay_allocation_id' = ANY(?::text[])", [allocationIds])
                .orWhereRaw("billing.metadata->>'algapay_original_transaction_id' = ANY(?::text[])", [transactionIds])
                .orWhereRaw("billing.metadata->>'algapay_payment_id' = ANY(?::text[])", [paymentIds]);
              addRefundReferenceMatches(id, 'billing.metadata', refundIds, ['algapay_refund_id']);
            }));
        }));
      }));
    }
  }).first('posting.transaction_id');
  requireEvidence(!conflict, 'Reconcile conflicting ownership of an AlgaPay posting.');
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
  const commandTransactionKeys: [string, string][] = [];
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
    if (remoteTxn) commandTransactionKeys.push([source.connectionId, remoteTxn]);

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
  return { commitments, reconciledTransactions, commandTransactionKeys, pendingRefundIds, verifiedRefundIds, commandRefundIdsByFailure };
}

// Resolve settlement and dispute identities without following billing claims.
// Both sides of an ownership collision must use the same opening verification.
async function readPostingEvidence(
  db: ReturnType<typeof tenantDb>, pay: ReturnType<typeof algapayTables>, ids: AdjustmentQuoteSourceIds, currency: string,
) {
  const { invoiceId } = ids;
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

  const settlementConnections = [...new Set(sources.map(row => row.connectionId))];
  const settlementsByConnection = new Map(settlementConnections.map(connectionId => [
    connectionId, sources.filter(row => row.connectionId === connectionId),
  ]));
  const paymentKeys = sources.map(row => [row.connectionId, row.remotePaymentId]);
  const disputes = await pay.disputes().whereIn('connection_id', settlementConnections)
    .andWhere(query => query.where({ invoice_id: invoiceId })
      .orWhereIn(['connection_id', 'delegation_id'], delegationKeys)
      .orWhereIn(['connection_id', 'payment_id'], paymentKeys)
      .orWhereIn(['connection_id', 'original_transaction_id'], transactionKeys));
  // The wider query excludes local disputes. Within this tenant, an opening
  // and resolution may share a remote identity only for the same dispute.
  const disputeOwners = new Map<string, string>();
  const disputeAllocationKeys: [string, string][] = [];
  const disputeIdentityKey = (connectionId: string, kind: 'transaction' | 'allocation', id: string) =>
    JSON.stringify([connectionId, kind, id]);
  function claimDisputeIdentity(
    kind: 'transaction' | 'allocation', connectionId: string, id: string, disputeKey: string,
  ) {
    const key = disputeIdentityKey(connectionId, kind, id);
    const owner = disputeOwners.get(key);
    requireEvidence(owner === undefined || owner === disputeKey,
      `Reconcile multiple AlgaPay disputes claiming the same ${kind}.`);
    if (owner === undefined) {
      disputeOwners.set(key, disputeKey);
      if (kind === 'allocation') disputeAllocationKeys.push([connectionId, id]);
    }
  }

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
    // A late opening can exist only in the applied transactions while the
    // dispute row retains the resolution transaction in both fields.
    claimDisputeIdentity('transaction', txn.connection_id, txn.transaction_id, `dispute:${dispute.dispute_id}`);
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
  for (const row of disputes) {
    const disputeKey = `dispute:${row.dispute_id}`;
    // The verified resolution transaction was claimed above. The recorded
    // opening can name a different transaction from the applied opening.
    claimDisputeIdentity('transaction', row.connection_id, row.transaction_id, disputeKey);
    claimDisputeIdentity('allocation', row.connection_id, row.allocation_id, disputeKey);
    if (row.resolution_allocation_id) {
      claimDisputeIdentity('allocation', row.connection_id, row.resolution_allocation_id, disputeKey);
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
        claimDisputeIdentity('allocation', row.connection_id, row.allocation_id, row.dedupe_key);
      }
    }
  }
  // Include late opening claims before excluding local postings. Only a
  // verified loss can share its own exact reversal transaction and allocation.
  for (const allocation of invoiceAllocations) {
    if (!allocation.applied_at) continue;
    const { connection_id, transaction_id, allocation_id } = allocation;
    const transactionOwner = disputeOwners.get(disputeIdentityKey(connection_id, 'transaction', transaction_id));
    const allocationOwner = disputeOwners.get(disputeIdentityKey(connection_id, 'allocation', allocation_id));
    if (!transactionOwner && !allocationOwner) continue;
    requireEvidence(transactionOwner === allocationOwner && disputes.some(row =>
      row.connection_id === connection_id && row.status === 'lost' && `dispute:${row.dispute_id}` === transactionOwner
      && row.resolution_transaction_id === transaction_id && row.resolution_allocation_id === allocation_id),
    'Reconcile a dispute that claims another posting on this invoice.');
  }
  return {
    payments, invoiceAllocations, delegations, delegationKeys, transactionKeys, allocationKeys, transactions,
    sources, source, sourceByTxn, matchingTxn, reversals, reversalReferences, refundPostings, settlementConnections,
    settlementsByConnection, disputes, disputeOwners, disputeIdentityKey, disputeTransactionKeys, disputeAllocationKeys,
    matchesVerifiedOpening,
  };
}

async function requireNoForeignOpening(
  db: ReturnType<typeof tenantDb>, pay: ReturnType<typeof algapayTables>, invoiceId: string, claims: [string, string][],
) {
  if (!claims.length) return;
  // The discrepancy can omit its invoice. Follow the dispute to the original
  // settlement, then verify the opening even if staff have resolved the review.
  const candidates = db.table('algapay_reconciliation_discrepancies as opening')
    .where('opening.conflict_kind', 'dispute_opened')
    .whereIn(['opening.connection_id', 'opening.allocation_id'], claims)
    .whereRaw("opening.dedupe_key = 'dispute:' || dispute.dispute_id")
    .whereNull('dispute.opened_at')
    .whereNot('original.invoice_id', invoiceId)
    .whereNotNull('original.applied_at');
  db.tenantJoin(candidates, 'algapay_disputes as dispute', 'opening.connection_id', 'dispute.connection_id');
  db.tenantJoin(candidates, 'algapay_allocation_identities as original', 'dispute.original_transaction_id', 'original.transaction_id', {
    on: join => join.andOn('dispute.connection_id', '=', 'original.connection_id'),
  });
  db.tenantJoin(candidates, 'invoices as invoice', 'original.invoice_id', 'invoice.invoice_id');
  const owners = await candidates.distinct('original.invoice_id', 'original.connection_id', 'original.allocation_id',
    'original.alga_payment_id', 'invoice.currency_code');
  for (const owner of owners) {
    let posting;
    try {
      posting = await readPostingEvidence(db, pay, {
        invoiceId: owner.invoice_id, connectionId: owner.connection_id,
        paymentId: owner.alga_payment_id, allocationId: owner.allocation_id,
      }, owner.currency_code);
    } catch (error) {
      // A discrepancy alone cannot establish another invoice's ownership.
      if (error instanceof AdjustmentQuoteError) continue;
      throw error;
    }
    requireEvidence(!posting.disputeAllocationKeys.some(([connection, allocation]) =>
      claims.some(([id, claim]) => id === connection && claim === allocation)),
    'Reconcile a billing allocation claimed by a verified dispute opening.');
  }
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
  const {
    payments, invoiceAllocations, delegations, delegationKeys, transactionKeys, allocationKeys, transactions,
    sources, source, sourceByTxn, matchingTxn, reversals, reversalReferences, refundPostings, settlementConnections,
    settlementsByConnection, disputes, disputeOwners, disputeIdentityKey, disputeTransactionKeys, disputeAllocationKeys,
    matchesVerifiedOpening,
  } = await readPostingEvidence(db, pay, { ...ids, invoiceId }, currency);
  const [commands, ledger, lines, policy] = await Promise.all([
    pay.commandOutbox().whereIn('connection_id', settlementConnections)
      .where({ operation: ALGAPAY_OPERATION_REFUND_CREATE }).whereIn('status', REFUND_COMMAND_STATES)
      .andWhere(query => {
        query.whereIn(['connection_id', 'delegation_id'], delegationKeys).orWhereRaw("lower(payload->>'invoice_id') = ?", [invoiceId]);
        for (const [connection_id, settlements] of settlementsByConnection) {
          query.orWhere(match => match.where({ connection_id }).andWhere(remote => remote
            .whereRaw("payload->>'original_transaction_id' = ANY(?::text[])", [settlements.map(row => row.transactionId)])
            .orWhereRaw("payload->>'payment_id' = ANY(?::text[])", [settlements.map(row => row.remotePaymentId)])));
        }
      }),
    readAdjustmentCommitments(trx, tenant, invoiceId, clientId, profileId, currency, sources, reversals),
    readFinalizedAdjustmentLines(trx, tenant, { ...invoice, gross: invoiceGross, tax: minor(invoice.tax, 'invoice tax') }),
    resolveCreditDrawdownPolicy(trx, tenant, clientId),
  ]);
  if (reversals.size) {
    const billingRows = await billingReversalPostings(db).where('billing.invoice_id', invoiceId)
      .select('billing.metadata', 'allocation.alga_payment_id');
    for (const { metadata, alga_payment_id } of billingRows) {
      const reversal = reversals.get(alga_payment_id);
      if (!reversal) continue;
      const { source } = reversal;
      const txn = matchingTxn(source.connectionId, reversal.transactionId);
      requireEvidence(txn && metadata.algapay_connection_id === source.connectionId
        && metadata.algapay_transaction_id === reversal.transactionId && metadata.algapay_allocation_id === reversal.allocationId
        && (metadata.algapay_original_transaction_id == null || metadata.algapay_original_transaction_id === source.transactionId)
        && (metadata.algapay_original_payment_id == null || metadata.algapay_original_payment_id === source.paymentId)
        && (metadata.algapay_payment_id == null || metadata.algapay_payment_id === source.remotePaymentId)
        && (metadata.algapay_delegation_id == null || metadata.algapay_delegation_id === source.delegationId)
        && (metadata.correction_kind == null || metadata.correction_kind === reversal.kind)
        && (metadata.algapay_dispute_id == null || metadata.algapay_dispute_id === txn.metadata?.algapay_dispute_id)
        && (reversal.kind !== 'dispute_lost' || metadata.dispute_outcome == null || metadata.dispute_outcome === 'lost'),
      'Reconcile the billing reversal with its original settlement.');
      if (reversal.kind === 'refund') {
        const posting = refundPostings.get(txn);
        requireEvidence(posting, 'Reconcile the billing refund with its applied posting.');
        posting.references.push(...refundReferences({ algapay_refund_id: metadata.algapay_refund_id }));
      }
    }
  }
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
  for (const [txn, refundId] of legacy.verifiedRefundIds) {
    requireEvidence(!refundIdsByConnection.get(txn.connection_id)?.includes(refundId),
      'Reconcile multiple postings of the same AlgaPay reversal.');
    addRefundId(refundIdsByConnection, txn.connection_id, refundId);
  }
  // The failure is evidence once applied to a verified source, even when no
  // local command created it. Include any additional aliases learned from commands.
  const failureKeys: [string, string][] = [];
  const failureIdsByConnection = new Map<string, string[]>();
  for (const failure of transactions) {
    if (failure.transaction_kind !== 'refund_failed' || !failure.applied_at) continue;
    const original = sourceByTxn(failure.connection_id, failure.original_transaction_id);
    if (!original) continue;
    requireEvidence(failure.currency_code === currency
      && (failure.delegation_id == null || failure.delegation_id === original.delegationId)
      && (failure.metadata?.payment_id == null || failure.metadata.payment_id === original.remotePaymentId)
      && (failure.metadata?.status === undefined || failure.metadata.status === 'failed'),
    'Reconcile an applied refund failure with its original settlement.');
    failureKeys.push([failure.connection_id, failure.transaction_id]);
    // Collapse aliases on this failure only. Another local failure may claim the same ID.
    const ids = new Set(refundReferences(failure.metadata).filter(isRefundReference));
    const commandRefundId = legacy.commandRefundIdsByFailure.get(failure);
    if (commandRefundId) ids.add(commandRefundId);
    for (const refundId of ids) {
      requireEvidence(!failureIdsByConnection.get(failure.connection_id)?.includes(refundId)
        && !refundIdsByConnection.get(failure.connection_id)?.includes(refundId)
        && !legacy.pendingRefundIds.get(failure.connection_id)?.includes(refundId),
        'Reconcile conflicting ownership of an AlgaPay refund failure.');
      addRefundId(failureIdsByConnection, failure.connection_id, refundId);
    }
  }

  // A recorded opening may have no separate posting to match during refund correlation.
  for (const [connectionId, transactionId] of [...failureKeys, ...legacy.commandTransactionKeys]) {
    requireEvidence(!disputeOwners.has(disputeIdentityKey(connectionId, 'transaction', transactionId)),
      'Reconcile a dispute that claims a refund transaction on this invoice.');
  }

  // Share the same provider identities across stores. Exclude only verified
  // local rows from the ownership check, never a pending command's claimed transaction.
  const verifiedTransactions = [
    ...invoiceAllocations.filter(row => row.applied_at).map(row => [row.connection_id, row.transaction_id]),
    ...disputeTransactionKeys,
    ...failureKeys,
  ];
  const evidenceTransactionKeys = [
    ...transactionKeys, ...disputeTransactionKeys,
    // A dispute can name another settlement even when its applied opening
    // carries a different ID. Only the applied posting is verified above.
    ...disputes.map(row => [row.connection_id, row.transaction_id]),
    ...failureKeys.filter(([, id]) => id.trim()), ...legacy.commandTransactionKeys,
  ];
  const evidenceAllocationKeys = [...allocationKeys, ...disputeAllocationKeys];
  const reversalPaymentKeys = [...reversals.values()].map(row => [row.source.connectionId, row.paymentId]);
  const evidenceByConnection: SettlementEvidence[] = [];
  for (const [connection_id, settlements] of settlementsByConnection) {
    const onConnection = (keys: string[][]) => keys.filter(([id]) => id === connection_id).map(([, value]) => value);
    evidenceByConnection.push({
      connection_id,
      paymentIds: settlements.map(row => row.remotePaymentId),
      localPaymentIds: [...settlements.map(row => row.paymentId), ...onConnection(reversalPaymentKeys)],
      transactionIds: onConnection(evidenceTransactionKeys),
      allocationIds: onConnection(evidenceAllocationKeys),
      refundIds: [
        ...(refundIdsByConnection.get(connection_id) ?? []),
        ...(legacy.pendingRefundIds.get(connection_id) ?? []),
        ...(failureIdsByConnection.get(connection_id) ?? []),
      ],
      disputeIds: disputes.filter(row => row.connection_id === connection_id).map(row => row.dispute_id),
    });
  }
  const { ownership, billingAllocations } = await requireConsistentBillingClaims(
    db, invoiceId, evidenceByConnection, sources, [...reversals.values()],
  );
  await requireUniqueOwnership(db, ownership, verifiedTransactions, commands);
  await requireNoForeignOpening(db, pay, invoiceId, billingAllocations);

  // Snapshot discrepancies may have no inbox event or known original transaction.
  const discrepancies = await pay.reconciliationDiscrepancies().whereIn('connection_id', settlementConnections)
    .andWhere(query => {
      query.where({ invoice_id: invoiceId })
        .orWhereIn(['connection_id', 'delegation_id'], delegationKeys)
        .orWhereIn(['connection_id', 'transaction_id'], evidenceTransactionKeys)
        .orWhereIn(['connection_id', 'original_transaction_id'], evidenceTransactionKeys)
        .orWhereIn(['connection_id', 'allocation_id'], evidenceAllocationKeys);
      for (const { connection_id, paymentIds, localPaymentIds, refundIds, disputeIds } of evidenceByConnection) {
        query.orWhere(match => match.where({ connection_id }).whereRaw(`EXISTS (
          SELECT 1 FROM jsonb_array_elements(
            CASE WHEN jsonb_typeof(history) = 'array' THEN history ELSE '[]'::jsonb END
          ) AS entry
          WHERE (jsonb_typeof(entry->'metadata'->'payment_id') = 'string'
            AND entry->'metadata'->>'payment_id' = ANY(?::text[]))
          OR (jsonb_typeof(entry->'metadata'->'alga_payment_id') = 'string'
            AND entry->'metadata'->>'alga_payment_id' = ANY(?::text[]))
          OR (jsonb_typeof(entry->'metadata'->'refund_id') = 'string'
            AND btrim(entry->'metadata'->>'refund_id', ?) = ANY(?::text[]))
          OR (jsonb_typeof(entry->'metadata'->'dispute_id') = 'string'
            AND entry->'metadata'->>'dispute_id' = ANY(?::text[]))
        )`, [paymentIds, localPaymentIds, REFUND_REFERENCE_WHITESPACE, refundIds, disputeIds]));
      }
    });
  requireEvidence(discrepancies.every(row => row.status === 'resolved' || row.conflict_kind === 'payout_failed'
    || matchesVerifiedOpening(row)), 'Resolve the outstanding AlgaPay financial discrepancy before quoting.');

  // Processing can own first_event_id. Staff resolves the later quarantined
  // success, leaving the delegation blocked and the inbox row unchanged.
  const resolvedPayments = discrepancies.filter(issue => issue.status === 'resolved' && issue.invoice_id === invoiceId
    && issue.transaction_id && issue.allocation_id && ['currency', 'balance', 'overpayment'].includes(issue.conflict_kind));
  const currencyEventKeys = resolvedPayments.filter(issue => issue.conflict_kind === 'currency' && issue.event_id)
    .map(issue => [issue.connection_id, issue.event_id]);
  const currencyEvents = currencyEventKeys.length ? await pay.eventInbox()
    .where({ event_type: 'payment.succeeded', status: 'quarantined' })
    .whereIn(['connection_id', 'event_id'], currencyEventKeys) : [];

  function matchesResolvedCurrency(issue: AlgapayReconciliationDiscrepancyRow) {
    const txn = issue.transaction_id && matchingTxn(issue.connection_id, issue.transaction_id);
    if (!txn || txn.applied_at || txn.transaction_kind !== 'payment_quarantined'
      || txn.delegation_id !== issue.delegation_id || txn.metadata?.quarantine_reason !== 'currency_mismatch') return false;
    const amount = minor(txn.amount_minor, 'quarantined payment', 1);
    const paymentId = txn.metadata.payment_id;
    if (!invoiceAllocations.some(row => row.connection_id === issue.connection_id && !row.applied_at && !row.alga_payment_id
      && row.transaction_id === txn.transaction_id && row.allocation_id === issue.allocation_id
      && row.currency_code === txn.currency_code && minor(row.amount_minor, 'quarantined allocation', 1) === amount)) return false;
    if (issue.event_id == null) {
      // Snapshot repair records the provider payment in detection history instead of the inbox.
      return typeof paymentId === 'string' && paymentId.trim() !== '' && txn.currency_code !== currency
        && issue.expected_currency === currency && issue.actual_currency === txn.currency_code
        && Number(issue.actual_amount_minor) === amount && Array.isArray(issue.history)
        && issue.history.some(entry => entry?.action === 'detected' && entry.metadata?.event_id === null
          && entry.metadata.payment_id === paymentId);
    }
    const event = currencyEvents.find(row => row.connection_id === issue.connection_id && row.event_id === issue.event_id);
    return event && event.payload.transaction_id === txn.transaction_id
      && event.payload.payment_id === paymentId && event.payload.allocation_id === issue.allocation_id
      && event.payload.currency === txn.currency_code && event.payload.amount === amount;
  }

  function matchesResolvedBalance(issue: AlgapayReconciliationDiscrepancyRow) {
    const payment = sourceByTxn(issue.connection_id, issue.transaction_id);
    if (!payment || payment.delegationId !== issue.delegation_id || payment.allocationId !== issue.allocation_id
      || issue.expected_currency !== currency || issue.actual_currency !== currency
      || Number(issue.actual_amount_minor) !== payment.settled || issue.expected_amount_minor == null) return false;
    const due = Number(issue.expected_amount_minor);
    return (issue.conflict_kind === 'balance' ? due === 0 : due > 0 && due < payment.settled)
      && Array.isArray(issue.history) && issue.history.some(entry => entry?.action === 'detected'
        && entry.metadata?.payment_id === payment.remotePaymentId && entry.metadata.alga_payment_id === payment.paymentId);
  }

  requireEvidence(delegations.every(row => {
    const state = row.coordination_state;
    if (!state?.reconciliation_required) return true;
    if (state.outside_settlement_mismatches?.length) return false;
    const reason = state.blocked_reason;
    if (reason === 'currency_mismatch' || reason === 'balance' || reason === 'overpayment') {
      return resolvedPayments.some(issue => issue.connection_id === row.connection_id && issue.delegation_id === row.delegation_id
        && (reason === 'currency_mismatch' ? issue.conflict_kind === 'currency' && matchesResolvedCurrency(issue)
          : issue.conflict_kind === reason && matchesResolvedBalance(issue)));
    }
    return !state.blocked_reason
      && (disputes.some(dispute => dispute.status !== 'opened' && dispute.delegation_id === row.delegation_id)
        || [...reversals.values()].some(reversal => reversal.kind === 'payment_return'
          && matchingTxn(reversal.source.connectionId, reversal.transactionId)?.delegation_id === row.delegation_id));
  }), 'Reconcile conflicting settlement or reversal evidence on the invoice.');

  const opaqueInvoiceRef = currentInvoiceReference(tenant, invoiceId);
  const publishedReferences = pay.commandOutbox()
    .where({ operation: ALGAPAY_OPERATION_PAYMENT_REQUEST_PUBLISH, status: 'succeeded' })
    .whereIn('connection_id', settlementConnections)
    .whereRaw("payload->>'invoice_id' = ?", [invoiceId])
    .whereRaw("payload->>'external_reference' IS NOT NULL")
    .select('connection_id', trx.raw("payload->>'external_reference'"));
  const inboxReferenceKey = ['connection_id', 'external_reference'];
  const inboxUuid = "lower(regexp_replace(external_reference, '^[[:space:]]+|[[:space:]]+$', '', 'g'))";
  // An event resolution may omit the settlement identifiers used to find financial discrepancies.
  const resolvedEvents = pay.reconciliationDiscrepancies()
    .whereIn('connection_id', settlementConnections).where({ status: 'resolved' })
    .whereNotNull('event_id').select('connection_id', 'event_id');
  const unresolvedEvent = await pay.eventInbox().whereIn('connection_id', settlementConnections)
      .whereIn('status', ['received', 'quarantined'])
      .whereIn('event_type', FINANCIAL_EVENTS)
      .whereNotIn(['connection_id', 'event_id'], resolvedEvents)
      .andWhere(query => {
        query.whereRaw(`${inboxUuid} = ?`, [invoiceId])
          .orWhereIn(inboxReferenceKey, publishedReferences);
        for (const { connection_id, transactionIds, allocationIds, paymentIds, refundIds, disputeIds } of evidenceByConnection) {
          const requestIds = delegations.filter(row => row.connection_id === connection_id)
            .flatMap(row => row.remote_request_id ?? []);
          query.orWhere(onConnection => onConnection.where({ connection_id }).andWhere(match => match
            .whereIn('request_id', requestIds)
            .orWhereRaw("payload->>'original_transaction_id' = ANY(?::text[])", [transactionIds])
            .orWhereRaw("payload->>'payment_id' = ANY(?::text[])", [paymentIds])
            .orWhereRaw("btrim(payload->>'refund_id', ?) = ANY(?::text[])", [REFUND_REFERENCE_WHITESPACE, refundIds])
            .orWhereRaw("payload->>'dispute_id' = ANY(?::text[])", [disputeIds])
            .orWhereRaw("payload->>'allocation_id' = ANY(?::text[])", [allocationIds])
            .orWhereRaw("payload->>'transaction_id' = ANY(?::text[])", [transactionIds])));
        }
        for (const { connection_id, delegation_id } of delegations) {
          query.orWhere(match => match.where({ connection_id }).whereRaw(`${inboxUuid} = ?`, [delegation_id]));
        }
        if (opaqueInvoiceRef) {
          query.orWhere('external_reference', opaqueInvoiceRef);
        }
      })
      .first('event_id');
  requireEvidence(!unresolvedEvent,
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
