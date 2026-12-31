import type { Knex } from 'knex';
import {
  algapayTables, tenantDb, type AlgapayCommandOutboxRow, type AlgapayDisputeRow, type AlgapayReconciliationDiscrepancyRow,
  type AlgapayAdjustmentMode, type AlgapayTransactionIdentityRow,
} from '@alga-psa/db';
import { isSupportedCurrency } from '@alga-psa/core/formatters';
import { AlgaPayConfigurationError } from '@alga-psa/shared/lib/algapay';
import { resolveCreditDrawdownPolicy } from '@shared/billingClients/billingSettings';
import { getInvoiceAdjustmentLineLimits } from '../../lib/invoiceAdjustmentAllocation';
import {
  AdjustmentQuoteError, calculateAdjustmentQuote, calculateSettlementCapacity, minor, quoteError, requireEvidence, sumMinor,
  type AdjustmentQuoteRequest, type AdjustmentQuoteResult, type AdjustmentQuoteSourceIds,
  type AdjustmentQuoteState, type SettlementCommitment, type SettlementSource,
} from './adjustmentQuoteCalculation';
import {
  readAdjustmentCommitments, type PostedReversal, type RefundCommandEntitlement,
} from './adjustmentQuoteLedger';
import {
  holdPolicy, identityFields, metadataReferences, staffReviewedPayment, type IdentityFields, type Namespace,
} from './adjustmentQuoteEvidence';
import { hasUnresolvedOutsideSettlementMismatch } from './delegationMutationGuard';
import { isNonPayableInvoiceStatus } from '../accountingSync/recordExternalPayment';
import { readFinalizedAdjustmentLines } from './adjustmentQuoteLines';
import { isAlgaPayConfigured, loadAlgaPayServerConfig } from './connectionConfig';
import { ALGAPAY_OPERATION_PAYMENT_REQUEST_PUBLISH } from './publishHandlers';
import { deriveAlgaPayInvoiceExternalRef } from './publishPolicy';
import {
  CONTRADICTORY_REFUND, DEFERRED_REFUND_KIND, DEFERRED_REFUND_SUCCESS, REFUND_IDENTITY_PREFIX, REFUND_IDENTITY_VERIFIED,
  hasUnresolvedRefundIdentity, isRefundIdentityDedupeKey,
} from './adjustmentRefundConflict';
import { ALGAPAY_OPERATION_REFUND_CREATE } from './refundHandlers';
import { ALGAPAY_PROVIDER } from './types';

export type { AdjustmentQuoteSourceIds, AdjustmentQuoteRequest, AdjustmentQuoteResult } from './adjustmentQuoteCalculation';
export { calculateSettlementCapacity } from './adjustmentQuoteCalculation';

const REVERSALS = new Set(['refund', 'payment_return', 'dispute_lost']);
const DISPUTE_LIFECYCLE = new Set(['dispute_opened', 'dispute_won']);
const REFUND_REFERENCE_FIELDS = identityFields('failure').map(([key]) => key);
const TRANSACTION_IDENTITIES = identityFields('posting');
const PAYMENT_IDENTITIES = identityFields('payment');
const BILLING_IDENTITIES = identityFields('billing');
const HISTORY_IDENTITIES = identityFields('history');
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

type SettlementEvidence = { connection_id: string } & Record<Namespace, string[]>;

function emptyEvidence(connectionId: string): SettlementEvidence {
  return {
    connection_id: connectionId, paymentIds: [], localPaymentIds: [],
    transactionIds: [], allocationIds: [], refundIds: [], disputeIds: [],
  };
}

// One index per tenant snapshot. Keep the settlement even when multiple
// payments on this invoice share a connection and delegation.
function settlementOwnership(sources: readonly SettlementSource[]) {
  type Owner = SettlementEvidence & { source: SettlementSource };
  type Claim = { owner: Owner; dispute?: AlgapayDisputeRow };
  const bySource = new Map<SettlementSource, Owner>();
  const owners = new Map<string, Claim>();
  const key = (connection: string, namespace: Namespace, id: string) => JSON.stringify([connection, namespace, id]);
  const lookup = (connection: string, namespace: Namespace, id: string) => owners.get(key(connection, namespace, id));
  function claim(source: SettlementSource, namespace: Namespace, id: string, dispute?: AlgapayDisputeRow) {
    const owner = bySource.get(source);
    requireEvidence(owner, 'Reconcile the original AlgaPay settlement.');
    const existing = lookup(source.connectionId, namespace, id);
    requireEvidence(!existing || existing.owner === owner, 'Reconcile conflicting AlgaPay settlement identities.');
    // An opening and resolution may share an ID only within the same dispute.
    requireEvidence(!dispute || !existing?.dispute || existing.dispute === dispute,
      'Reconcile multiple AlgaPay disputes claiming the same identity.');
    if (!existing) owner[namespace].push(id);
    owners.set(key(source.connectionId, namespace, id), { owner, dispute: dispute ?? existing?.dispute });
  }
  function claimRefundTransaction(source: SettlementSource, id: string) {
    requireEvidence(!lookup(source.connectionId, 'transactionIds', id)?.dispute,
      'Reconcile a dispute that claims a refund transaction on this invoice.');
    claim(source, 'transactionIds', id);
  }
  for (const source of sources) {
    bySource.set(source, { source, ...emptyEvidence(source.connectionId) });
    claim(source, 'paymentIds', source.remotePaymentId);
    claim(source, 'localPaymentIds', source.paymentId);
    claim(source, 'transactionIds', source.transactionId);
    claim(source, 'allocationIds', source.allocationId);
  }
  const evidence: SettlementEvidence[] = [...bySource.values()];
  const keys = (namespace: Namespace) => evidence.flatMap(owner =>
    owner[namespace].map(id => [owner.connection_id, id]));
  return { evidence, claim, claimRefundTransaction, lookup, keys };
}

type Ownership = ReturnType<typeof settlementOwnership>;

function addMetadataMatches(
  query: Knex.QueryBuilder, column: string, fields: IdentityFields, owner: SettlementEvidence,
) {
  for (const [field, namespace] of fields) {
    if (!owner[namespace].length) continue;
    if (namespace === 'localPaymentIds') {
      query.orWhereRaw("jsonb_typeof(??->?) = 'string' AND lower(??->>?) = ANY(?::text[])",
        [column, field, column, field, owner[namespace]]);
    } else if (namespace === 'refundIds') {
      addRefundReferenceMatches(query, column, owner[namespace], [field]);
    } else {
      query.orWhereRaw("jsonb_typeof(??->?) = 'string' AND ??->>? = ANY(?::text[])",
        [column, field, column, field, owner[namespace]]);
    }
  }
}

interface BillingRecord {
  tenant: string;
  transaction_id: string;
  invoice_id: string;
  client_id: string;
  billing_profile_id: string | null;
  currency_code: string;
  type: string;
  status: string;
  amount: unknown;
  metadata: Record<string, unknown> | null;
}

interface BillingPosting {
  source: SettlementSource;
  transaction: AlgapayTransactionIdentityRow;
  reversal?: PostedReversal;
  refundIds: readonly unknown[];
}

// Select by location or direct effect link only. A changed invoice must not
// hide a cash posting. Other invoices are checked by identity below.
async function billingCandidates(
  db: ReturnType<typeof tenantDb>, invoiceId: string, cashTransactions: ReadonlyMap<string, PostedReversal>,
): Promise<BillingRecord[]> {
  const rows = await db.table('transactions')
    .where(query => query.where({ invoice_id: invoiceId }).orWhereIn('transaction_id', [...cashTransactions.keys()]))
    .select('tenant', 'transaction_id', 'invoice_id', 'client_id', 'billing_profile_id', 'currency_code', 'type', 'status', 'amount', 'metadata');
  requireEvidence([...cashTransactions.keys()].every(id => rows.some(row => row.transaction_id === id)),
    'Reconcile a missing cash reversal transaction.');
  return rows;
}

function validateBillingPosting(
  row: BillingRecord, posting: BillingPosting, clientId: string, profileId: string, currency: string, direct: boolean,
) {
  const { source, reversal, transaction, refundIds } = posting;
  const metadata = row.metadata;
  const applied = reversal ?? source;
  // recordExternalPayment posts the invoice payment to AR. Its allocated
  // amount may be smaller than the provider transaction's settlement gross.
  const amount = reversal ? -reversal.amount : source.allocated;
  const loss = reversal?.kind === 'dispute_lost';
  const expected: Record<string, unknown> = {
    currency, payment_provider: ALGAPAY_PROVIDER, origin: ALGAPAY_PROVIDER,
    algapay_delegation_id: source.delegationId, algapay_payment_id: source.remotePaymentId,
    algapay_transaction_id: applied.transactionId, algapay_allocation_id: applied.allocationId,
    algapay_original_transaction_id: reversal && source.transactionId,
    algapay_original_payment_id: reversal && source.paymentId,
    original_alga_payment_id: reversal && source.paymentId,
    correction_kind: reversal?.kind,
    algapay_dispute_id: loss ? transaction.metadata?.algapay_dispute_id : undefined,
    dispute_outcome: loss ? 'lost' : undefined,
    reversal_id: transaction.metadata?.reversal_id,
  };
  const exactPair = metadata?.algapay_transaction_id === applied.transactionId
    && metadata.algapay_allocation_id === applied.allocationId;
  requireEvidence(row.tenant === transaction.tenant && row.invoice_id === source.invoiceId && row.client_id === clientId
    && (row.billing_profile_id === null || row.billing_profile_id === profileId)
    && row.currency_code === currency && row.type === (reversal ? 'payment_reversal' : 'payment')
    && row.status === 'completed' && minor(row.amount, 'billing posting', amount) === amount
    && metadata?.algapay_connection_id === source.connectionId && (!direct || exactPair)
    && Object.entries(expected).every(([field, value]) => metadata[field] == null || metadata[field] === value)
    && (metadata.gross_amount_minor == null || minor(metadata.gross_amount_minor, 'settlement gross', 1) === source.settled),
  'Reconcile the billing transaction with its applied AlgaPay posting.');

  const refundId = metadata.algapay_refund_id;
  if (refundId != null) {
    const id = typeof refundId === 'string' ? refundId.trim() : refundId;
    requireEvidence(reversal?.kind === 'refund' && isRefundReference(id) && refundIds.every(other => other === id),
      'Reconcile the billing refund identity with the applied reversal.');
    return { id, exactPair };
  }
}

function reconcileBillingPostings(
  rows: readonly BillingRecord[], postings: readonly BillingPosting[], cashTransactions: ReadonlyMap<string, PostedReversal>,
  ownership: Ownership, clientId: string, profileId: string, currency: string,
) {
  const unmatched: SettlementEvidence[] = [];
  const refundClaims = new Map<AlgapayTransactionIdentityRow, { id: string; exactPair: boolean }>();
  for (const row of rows) {
    const direct = cashTransactions.get(row.transaction_id);
    const connection = direct?.source.connectionId ?? row.metadata?.algapay_connection_id;
    if (typeof connection !== 'string' || !ownership.evidence.some(owner => owner.connection_id === connection)) continue;
    const references = metadataReferences(row.metadata, BILLING_IDENTITIES);
    const owners = references.map(({ namespace, id }) => ownership.lookup(connection, namespace, id)?.owner)
      .filter(owner => owner !== undefined);
    const original = direct?.source ?? owners[0]?.source;
    const refundId = references.find(ref => ref.namespace === 'refundIds')?.id;
    const linked = postings.filter(posting => posting.source.connectionId === connection
      && (original ? posting.source === original : refundId && posting.refundIds.includes(refundId)));
    if (!linked.length) {
      // All IDs may have been replaced. Keep these direct claims for the
      // foreign scan without letting a second row follow them to a source.
      const claim = emptyEvidence(connection);
      for (const { namespace, id } of references) claim[namespace].push(id);
      if (references.length) unmatched.push(claim);
      continue;
    }
    const matches = linked.filter(({ source, reversal }) => {
      if (direct) return reversal === direct;
      const applied = reversal ?? source;
      if (row.metadata?.algapay_transaction_id != null) return row.metadata.algapay_transaction_id === applied.transactionId;
      if (row.metadata?.algapay_allocation_id != null) return row.metadata.algapay_allocation_id === applied.allocationId;
      return row.type === 'payment' ? !reversal : !!reversal;
    });
    requireEvidence(owners.every(owner => owner.source === original) && matches.length === 1,
      'Reconcile conflicting or ambiguous billing posting identities.');
    const [posting] = matches;
    const claim = validateBillingPosting(row, posting, clientId, profileId, currency, !!direct);
    if (claim) {
      const prior = refundClaims.get(posting.transaction);
      requireEvidence(!prior || prior.id === claim.id, 'Reconcile conflicting billing refund identities.');
      if (!prior || claim.exactPair) refundClaims.set(posting.transaction, claim);
    }
  }
  return { unmatched, refundClaims };
}

async function requireConsistentBillingClaims(
  db: ReturnType<typeof tenantDb>, invoiceId: string, ownership: Ownership, unmatched: SettlementEvidence[],
) {
  const message = 'Reconcile conflicting identifiers on an AlgaPay billing posting.';
  // Check unresolved claims against later command and failure evidence without
  // promoting the claims into trusted aliases or assigning money to them.
  for (const claim of unmatched) {
    for (const [, namespace] of BILLING_IDENTITIES) {
      requireEvidence(!claim[namespace].some(id => ownership.lookup(claim.connection_id, namespace, id)), message);
    }
  }
  ownership.evidence.push(...unmatched);
  const conflict = await db.table('transactions as billing')
    .whereRaw('billing.invoice_id IS DISTINCT FROM ?', [invoiceId]).andWhere(query => {
      for (const owner of ownership.evidence) {
        query.orWhere(match => match.whereRaw("billing.metadata->>'algapay_connection_id' = ?", [owner.connection_id])
          .andWhere(ids => addMetadataMatches(ids, 'billing.metadata', BILLING_IDENTITIES, owner)));
      }
    }).first('billing.transaction_id');
  requireEvidence(!conflict, message);
}

async function requireUniqueOwnership(
  db: ReturnType<typeof tenantDb>,
  evidence: readonly SettlementEvidence[],
  verifiedTransactions: readonly string[][],
  verifiedDisputes: readonly string[][],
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

  // Openings and wins can claim remote IDs without a negative payment or
  // allocation posting. Exclude only the disputes verified on this connection.
  const dispute = await db.table('algapay_disputes')
    .whereNotIn(['connection_id', 'dispute_id'], verifiedDisputes)
    .andWhere(query => {
      for (const { connection_id, transactionIds, allocationIds, disputeIds, paymentIds } of evidence) {
        query.orWhere(match => match.where({ connection_id }).andWhere(ids => ids
          .whereIn('dispute_id', disputeIds)
          .orWhereIn('payment_id', paymentIds)
          .orWhereIn('transaction_id', transactionIds)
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
  const conflict = await claims.andWhere(query => {
    for (const owner of evidence) {
      const { connection_id, localPaymentIds, transactionIds, allocationIds, refundIds } = owner;
      query.orWhere(match => match.where('posting.connection_id', connection_id).andWhere(ids => {
        ids.whereIn('posting.transaction_id', transactionIds)
          .orWhereIn('posting.original_transaction_id', transactionIds);
        ids.orWhere(failure => failure.where('posting.transaction_kind', 'refund_failed')
          .andWhere(refs => addRefundReferenceMatches(refs, 'posting.metadata', refundIds)));
        ids.orWhere(posting => posting.whereNot('posting.transaction_kind', 'refund_failed').andWhere(remote => {
          remote.whereIn('allocation.allocation_id', allocationIds)
            .orWhereRaw('allocation.alga_payment_id::text = ANY(?::text[])', [localPaymentIds]);
          addMetadataMatches(remote, 'posting.metadata', TRANSACTION_IDENTITIES, owner);
          addMetadataMatches(remote, 'payment.metadata', PAYMENT_IDENTITIES, owner);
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
  ownership: Ownership,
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
    if (remoteTxn) ownership.claimRefundTransaction(source, remoteTxn);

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
    const commitment: SettlementCommitment = { id: commandAlias, source, kind: 'legacy_command', amount, restoresReceivable: false };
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
      if (commandRefundId) ownership.claim(source, 'refundIds', commandRefundId);
      // Live commands without an outcome still reserve capacity, including
      // successful acknowledgments that omitted both remote identifiers.
      if (!entitlements.length) commitments.push(commitment);
    }
  }
  return { commitments, reconciledTransactions, verifiedRefundIds, commandRefundIdsByFailure };
}

// Resolve settlement and dispute identities without following billing claims.
// Both sides of an ownership collision must use the same opening verification.
async function readPostingEvidence(
  db: ReturnType<typeof tenantDb>, pay: ReturnType<typeof algapayTables>, invoiceId: string, currency: string,
  selector?: SettlementSelector,
) {
  const [payments, invoiceAllocations, delegations] = await Promise.all([
    db.table('invoice_payments').where({ invoice_id: invoiceId }),
    pay.allocationIdentities().where({ invoice_id: invoiceId }),
    pay.invoiceDelegations().where({ invoice_id: invoiceId }),
  ]);
  const selected = selector && invoiceAllocations.filter(row => row.applied_at && (
    'transactionReference' in selector ? row.transaction_id === selector.transactionReference
      : row.connection_id === selector.connectionId && row.allocation_id === selector.allocationId
        && row.alga_payment_id === selector.paymentId
  ));
  if (selected && selected.length !== 1) {
    throw new AdjustmentQuoteError('ineligible_settlement', 'Choose a settled AlgaPay payment allocation on this invoice.');
  }

  const delegationKeys = delegations.map(row => [row.connection_id, row.delegation_id]);
  const transactionKeys = invoiceAllocations.map(row => [row.connection_id, row.transaction_id]);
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
  const billingPostings: BillingPosting[] = [];
  const verifiedPostings = new Map<AlgapayTransactionIdentityRow, SettlementSource>();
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
    const settlement = {
      invoiceId, connectionId: txn.connection_id, paymentId: payment.payment_id, transactionId: txn.transaction_id,
      allocationId: allocation.allocation_id, delegationId: delegation.delegation_id, remotePaymentId, settled, allocated,
    };
    sources.push(settlement);
    billingPostings.push({ source: settlement, transaction: txn, refundIds: [] });
    verifiedPostings.set(txn, settlement);
  }
  const selectedSources = selected ? sources.filter(row => row.connectionId === selected[0].connection_id
    && row.allocationId === selected[0].allocation_id) : sources;
  if (!selectedSources.length) {
    throw new AdjustmentQuoteError('ineligible_settlement', 'Choose a settled AlgaPay payment allocation on this invoice.');
  }

  const ownership = settlementOwnership(sources);
  const reversals = new Map<string, PostedReversal>();
  const reversalReferences = new Set<string>();
  for (const txn of transactions.filter(row => REVERSALS.has(row.transaction_kind)
      || row.original_transaction_id && row.transaction_kind !== 'refund_failed'
        && !DISPUTE_LIFECYCLE.has(row.transaction_kind))) {
    // Archived observations retain their audit row. The reconciliation
    // journal owns any remaining hold until definitive evidence covers it.
    if (txn.transaction_kind === DEFERRED_REFUND_KIND && !txn.applied_at && !txn.metadata?.deferred_refund &&
      Array.isArray(txn.metadata?.archived_deferred_refunds) && txn.metadata.archived_deferred_refunds.length) continue;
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
    if (txn.transaction_kind === 'dispute_lost') {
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
    verifiedPostings.set(txn, original);
    ownership.claim(original, 'localPaymentIds', reversalPayment.payment_id);
    ownership.claim(original, 'transactionIds', txn.transaction_id);
    ownership.claim(original, 'allocationIds', allocation.allocation_id);
    const reversal = {
      source: original, paymentId: reversalPayment.payment_id, transactionId: txn.transaction_id,
      allocationId: allocation.allocation_id, kind: txn.transaction_kind, amount,
    };
    reversals.set(reversal.paymentId, reversal);
    billingPostings.push({
      source: original, transaction: txn, reversal,
      refundIds: reversal.kind === 'refund' ? [...refundReferences(txn.metadata), ...refundReferences(reversalPayment.metadata)] : [],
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
  function claimDisputeIdentity(
    namespace: 'transactionIds' | 'allocationIds', dispute: AlgapayDisputeRow, id: string,
  ) {
    const original = sourceByTxn(dispute.connection_id, dispute.original_transaction_id);
    requireEvidence(original, 'Reconcile the original settlement of an AlgaPay dispute.');
    ownership.claim(original, namespace, id, dispute);
  }

  // Openings and wins have no negative payment. Losses have already been
  // validated as financial reversals and must also have a recorded outcome.
  const verifiedResolutions = new Map<typeof disputes[number], {
    original: SettlementSource;
    transaction: AlgapayTransactionIdentityRow;
  }>();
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
    claimDisputeIdentity('transactionIds', dispute, txn.transaction_id);
    verifiedPostings.set(txn, original);
    if (opened) continue;

    const paymentId = txn.metadata?.alga_payment_id;
    const reversal = typeof paymentId === 'string' ? reversals.get(paymentId) : undefined;
    requireEvidence(dispute.status === outcome && dispute.resolution_transaction_id === txn.transaction_id
      && (!lost || reversal && dispute.resolution_allocation_id === reversal.allocationId),
    'Reconcile the recorded dispute resolution transaction and allocation.');
    ownership.claim(original, 'disputeIds', dispute.dispute_id);
    verifiedResolutions.set(dispute, { original, transaction: txn });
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
  for (const row of disputes) {
    // The verified resolution transaction was claimed above. The recorded
    // opening can name a different transaction from the applied opening.
    claimDisputeIdentity('transactionIds', row, row.transaction_id);
    claimDisputeIdentity('allocationIds', row, row.allocation_id);
    if (row.resolution_allocation_id) {
      claimDisputeIdentity('allocationIds', row, row.resolution_allocation_id);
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
        const dispute = disputes.find(item => item.connection_id === row.connection_id
          && row.dedupe_key === `dispute:${item.dispute_id}`);
        requireEvidence(dispute, 'Reconcile the late AlgaPay dispute opening.');
        claimDisputeIdentity('allocationIds', dispute, row.allocation_id);
      }
    }
  }
  // Include late opening claims before excluding local postings. Only a
  // verified loss can share its own exact reversal transaction and allocation.
  for (const allocation of invoiceAllocations) {
    if (!allocation.applied_at) continue;
    const { connection_id, transaction_id, allocation_id } = allocation;
    const dispute = ownership.lookup(connection_id, 'transactionIds', transaction_id)?.dispute;
    const allocationDispute = ownership.lookup(connection_id, 'allocationIds', allocation_id)?.dispute;
    if (!dispute && !allocationDispute) continue;
    requireEvidence(dispute && dispute === allocationDispute && dispute.status === 'lost'
      && dispute.resolution_transaction_id === transaction_id && dispute.resolution_allocation_id === allocation_id,
    'Reconcile a dispute that claims another posting on this invoice.');
  }
  return {
    payments, invoiceAllocations, delegations, delegationKeys, ownership, transactions,
    sources, selectedSources, sourceByTxn, matchingTxn, reversals, reversalReferences, billingPostings, settlementConnections,
    settlementsByConnection, disputes, verifiedPostings,
    matchesVerifiedOpening,
  };
}

async function requireNoForeignOpening(
  db: ReturnType<typeof tenantDb>, pay: ReturnType<typeof algapayTables>, invoiceId: string, ownership: Ownership,
) {
  const claims = ownership.keys('allocationIds');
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
      posting = await readPostingEvidence(db, pay, owner.invoice_id, owner.currency_code, {
        invoiceId: owner.invoice_id, connectionId: owner.connection_id,
        paymentId: owner.alga_payment_id, allocationId: owner.allocation_id,
      });
    } catch (error) {
      // A discrepancy alone cannot establish another invoice's ownership.
      if (error instanceof AdjustmentQuoteError) continue;
      throw error;
    }
    requireEvidence(!claims.some(([connection, allocation]) =>
      posting.ownership.lookup(connection, 'allocationIds', allocation)),
    'Reconcile an allocation claimed by a verified dispute opening.');
  }
}

type SettlementSelector = AdjustmentQuoteSourceIds | { transactionReference: string };

async function loadQuoteStates(
  trx: Knex.Transaction, tenant: string, invoiceId: string, selector?: SettlementSelector, checkRecordedAllocationLimits = true,
) {
  const db = tenantDb(trx, tenant);
  const pay = algapayTables(trx, tenant);
  const invoice = await db.table('invoices').where({ invoice_id: invoiceId }).first();
  if (!invoice?.finalized_at || isNonPayableInvoiceStatus(invoice.status)
      || invoice.invoice_type !== 'standard' || invoice.is_prepayment || Number(invoice.total_amount) <= 0) {
    throw new AdjustmentQuoteError('ineligible_invoice', 'Choose a finalized positive standard invoice.');
  }
  const currency = invoice.currency_code;
  requireEvidence(typeof currency === 'string' && isSupportedCurrency(currency), 'Resolve the original invoice currency.');
  const invoiceGross = minor(invoice.total_amount, 'invoice gross', 1);
  const profile = invoice.billing_profile_id && await db.table('client_billing_profiles').where({
    billing_profile_id: invoice.billing_profile_id, client_id: invoice.client_id,
  }).first('billing_profile_id', 'is_active', 'name');
  if (!profile) {
    throw new AdjustmentQuoteError('unresolved_profile', 'Resolve the original invoice billing profile before quoting.');
  }
  requireEvidence(invoice.tax_source !== 'pending_external', 'Resolve pending external invoice tax before quoting.');
  const clientId: string = invoice.client_id;
  const profileId: string = profile.billing_profile_id;
  const {
    payments, invoiceAllocations, delegations, delegationKeys, ownership, transactions,
    sources, selectedSources, sourceByTxn, matchingTxn, reversals, reversalReferences, billingPostings, settlementConnections,
    settlementsByConnection, disputes, verifiedPostings,
    matchesVerifiedOpening,
  } = await readPostingEvidence(db, pay, invoiceId, currency, selector);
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
  const billing = await billingCandidates(db, invoiceId, ledger.cashTransactions);
  const { unmatched, refundClaims } = reconcileBillingPostings(
    billing, billingPostings, ledger.cashTransactions, ownership, clientId, profileId, currency,
  );
  const postedRefundIds = new Map<AlgapayTransactionIdentityRow, string>();
  for (const { transaction: txn, refundIds: ids } of billingPostings) {
    // Partial metadata can contradict a posting, but only the exact pair
    // may supply a missing refund ID for financial reconciliation.
    const claim = refundClaims.get(txn);
    if (!ids.length && !claim?.exactPair) continue;
    const refundId = ids.length ? ids[0] : claim?.id;
    requireEvidence(isRefundReference(refundId) && ids.every(id => id === refundId),
      'Reconcile conflicting refund identities on the posting records.');
    const key = JSON.stringify([txn.connection_id, txn.transaction_kind, refundId]);
    requireEvidence(!reversalReferences.has(key), 'Reconcile multiple postings of the same AlgaPay reversal.');
    reversalReferences.add(key);
    postedRefundIds.set(txn, refundId);
  }

  // A refund acknowledgment can supply remote IDs before a reversal posts.
  const legacy = readPendingRefunds(commands, transactions, postedRefundIds, sources, ledger.commands, ownership, invoiceId, currency);
  for (const [txn, claim] of refundClaims) {
    const verified = legacy.verifiedRefundIds.get(txn);
    requireEvidence(!verified || verified === claim.id, 'Reconcile the billing refund with its command.');
    if (!verified) {
      // A refund-only acknowledgment still reserves capacity. A partial
      // billing claim cannot bridge it to a transaction-only command.
      const pending = ownership.lookup(txn.connection_id, 'refundIds', claim.id);
      if (pending) {
        requireEvidence(pending.owner.source === verifiedPostings.get(txn), 'Reconcile conflicting refund ownership.');
        continue;
      }
      const evidence = emptyEvidence(txn.connection_id);
      evidence.refundIds.push(claim.id);
      unmatched.push(evidence);
    }
  }
  for (const [txn, refundId] of legacy.verifiedRefundIds) {
    const original = sourceByTxn(txn.connection_id, txn.original_transaction_id);
    requireEvidence(original && !ownership.lookup(txn.connection_id, 'refundIds', refundId),
      'Reconcile multiple postings of the same AlgaPay reversal.');
    ownership.claim(original, 'refundIds', refundId);
  }
  // The failure is evidence once applied to a verified source, even when no
  // local command created it. Include any additional aliases learned from commands.
  const verifiedTransactions: [string, string][] = [];
  for (const failure of transactions) {
    if (failure.transaction_kind !== 'refund_failed' || !failure.applied_at) continue;
    const original = sourceByTxn(failure.connection_id, failure.original_transaction_id);
    if (!original) continue;
    requireEvidence(!failure.metadata?.[DEFERRED_REFUND_SUCCESS], 'Reconcile pending AlgaPay refund success evidence.');
    requireEvidence(failure.currency_code === currency
      && (failure.delegation_id == null || failure.delegation_id === original.delegationId)
      && (failure.metadata?.payment_id == null || failure.metadata.payment_id === original.remotePaymentId)
      && (failure.metadata?.status === undefined || failure.metadata.status === 'failed'),
    'Reconcile an applied refund failure with its original settlement.');
    verifiedTransactions.push([failure.connection_id, failure.transaction_id]);
    if (failure.transaction_id.trim()) ownership.claimRefundTransaction(original, failure.transaction_id);
    // Collapse aliases on this failure only. Another local failure may claim the same ID.
    const ids = new Set(refundReferences(failure.metadata).filter(isRefundReference));
    const commandRefundId = legacy.commandRefundIdsByFailure.get(failure);
    if (commandRefundId) ids.add(commandRefundId);
    for (const refundId of ids) {
      requireEvidence(!ownership.lookup(failure.connection_id, 'refundIds', refundId),
        'Reconcile conflicting ownership of an AlgaPay refund failure.');
      ownership.claim(original, 'refundIds', refundId);
    }
  }
  for (const source of selectedSources) {
    requireEvidence(!await hasUnresolvedRefundIdentity(trx, tenant, source.connectionId, source.transactionId),
      'Reconcile the conflicting AlgaPay refund identity before quoting.');
  }

  // A verified payment can still name another settlement in its metadata.
  // Anchor each claim to the applied local payment, never to the claimed ID.
  for (const payment of payments) {
    if (payment.payment_method !== ALGAPAY_PROVIDER) continue;
    const source = ownership.lookup(payment.metadata.algapay_connection_id, 'localPaymentIds', payment.payment_id)?.owner.source;
    requireEvidence(source, 'Reconcile an AlgaPay payment with its applied settlement.');
    for (const { namespace, id } of metadataReferences(payment.metadata, PAYMENT_IDENTITIES)) {
      ownership.claim(source, namespace, id);
    }
  }

  // Exclude a posting from the foreign scan only after checking its claims
  // against the settlement verified from its allocation or dispute lifecycle.
  // These aliases establish ownership only, never a financial refund match.
  for (const [posting, original] of verifiedPostings) {
    for (const { namespace, id } of metadataReferences(posting.metadata, TRANSACTION_IDENTITIES)) {
      ownership.claim(original, namespace, id);
    }
    verifiedTransactions.push([posting.connection_id, posting.transaction_id]);
  }
  await requireConsistentBillingClaims(db, invoiceId, ownership, unmatched);
  await requireUniqueOwnership(db, ownership.evidence, verifiedTransactions,
    disputes.map(row => [row.connection_id, row.dispute_id]), commands);
  await requireNoForeignOpening(db, pay, invoiceId, ownership);
  const evidenceTransactionKeys = ownership.keys('transactionIds');
  const evidenceAllocationKeys = ownership.keys('allocationIds');

  // Snapshot discrepancies may have no inbox event or known original transaction.
  const discrepancies = await pay.reconciliationDiscrepancies().whereIn('connection_id', settlementConnections)
    .andWhere(query => {
      query.where({ invoice_id: invoiceId })
        .orWhereIn(['connection_id', 'delegation_id'], delegationKeys)
        .orWhereIn(['connection_id', 'transaction_id'], evidenceTransactionKeys)
        .orWhereIn(['connection_id', 'original_transaction_id'], evidenceTransactionKeys)
        .orWhereIn(['connection_id', 'allocation_id'], evidenceAllocationKeys);
      for (const owner of ownership.evidence) {
        if (!HISTORY_IDENTITIES.some(([, namespace]) => owner[namespace].length)) continue;
        query.orWhere(match => match.where({ connection_id: owner.connection_id }).whereExists(
          trx.select(trx.raw('1')).from(trx.raw(`LATERAL (
            SELECT entry->'metadata' AS metadata FROM jsonb_array_elements(
              CASE WHEN jsonb_typeof(history) = 'array' THEN history ELSE '[]'::jsonb END
            ) AS entry
          ) AS detection`)).where(ids => addMetadataMatches(ids, 'detection.metadata', HISTORY_IDENTITIES, owner)),
        ));
      }
    });
  requireEvidence(discrepancies.every(row => row.status === 'resolved' || row.conflict_kind === 'payout_failed'
    || matchesVerifiedOpening(row)), 'Resolve the outstanding AlgaPay financial discrepancy before quoting.');

  // Processing can own first_event_id. Staff resolves the later quarantined
  // success, leaving the delegation blocked and the inbox row unchanged.
  const resolvedPayments = discrepancies.filter(issue => staffReviewedPayment(issue, invoiceId));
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
    if (typeof paymentId !== 'string' || !paymentId.trim() || txn.currency_code === currency
      || issue.expected_currency !== currency || issue.actual_currency !== txn.currency_code
      || Number(issue.actual_amount_minor) !== amount || !issue.history.some(entry => entry?.action === 'detected'
        && entry.metadata?.event_id === issue.event_id && entry.metadata.payment_id === paymentId)) return false;
    // Snapshots have no inbox event. Processing can own first_event_id.
    if (issue.event_id == null) return true;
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
    return issue.history.some(entry => {
      const metadata = entry?.metadata;
      if (entry?.action !== 'detected' || metadata?.event_id !== issue.event_id
        || metadata.payment_id !== payment.remotePaymentId || metadata.alga_payment_id !== payment.paymentId
        || typeof metadata.invoice_status !== 'string' || typeof metadata.balance_due_before !== 'number'
        || Math.max(0, metadata.balance_due_before) !== due) return false;
      const nonPayable = isNonPayableInvoiceStatus(metadata.invoice_status);
      switch (issue.conflict_kind) {
        case 'non_payable_invoice': return nonPayable;
        case 'balance': return !nonPayable && due === 0;
        case 'overpayment': return !nonPayable && due > 0 && due < payment.settled;
        default: return false;
      }
    });
  }

  requireEvidence(delegations.every(row => {
    const state = row.coordination_state;
    const policy = holdPolicy(state?.blocked_reason);
    if (hasUnresolvedOutsideSettlementMismatch(state)) return false;
    if (state?.blocked_reason === CONTRADICTORY_REFUND) {
      return discrepancies.some(issue => issue.conflict_kind === 'reversal_mismatch'
        && issue.connection_id === row.connection_id && issue.delegation_id === row.delegation_id
        && staffReviewedPayment(issue, invoiceId) && [...ledger.contradictoryRefunds].some(([attemptId, reversal]) =>
          issue.dedupe_key === `${CONTRADICTORY_REFUND}:${attemptId}`
          && issue.transaction_id === reversal.transactionId && issue.allocation_id === reversal.allocationId
          && issue.original_transaction_id === reversal.source.transactionId
          && Number(issue.actual_amount_minor) === reversal.amount));
    }
    if (policy === 'blocked') return false;
    if (!state?.reconciliation_required) return policy === 'unnamed' && state?.pending_action !== 'reconciliation_required';
    if (policy !== 'unnamed') {
      return resolvedPayments.some(issue => issue.connection_id === row.connection_id && issue.delegation_id === row.delegation_id
        && issue.conflict_kind === policy && (policy === 'currency' ? matchesResolvedCurrency(issue) : matchesResolvedBalance(issue)));
    }
    return disputes.some(dispute => dispute.connection_id === row.connection_id && dispute.status !== 'opened'
      && dispute.delegation_id === row.delegation_id)
      || [...reversals.values()].some(reversal => reversal.kind === 'payment_return' && reversal.source.connectionId === row.connection_id
        && matchingTxn(row.connection_id, reversal.transactionId)?.delegation_id === row.delegation_id);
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
  // Different observations of the same failed refund share one discrepancy.
  const verifiedRefundEvents = discrepancies.flatMap(issue =>
    issue.status === 'resolved' && issue.conflict_kind === 'identity' && isRefundIdentityDedupeKey(issue.dedupe_key) &&
      Array.isArray(issue.history) && issue.history.at(-1)?.action === REFUND_IDENTITY_VERIFIED
      ? issue.history.flatMap(entry => entry.action === 'detected' && typeof entry.metadata?.event_id === 'string'
        ? [[issue.connection_id, entry.metadata.event_id]] : [])
      : []);
  // An incoming transaction ID can belong to another invoice. Once the other refund
  // identities bind the event, only its verified owner should inherit the quarantine.
  const foreignRefundEvent = pay.reconciliationDiscrepancies()
    .whereIn('connection_id', settlementConnections)
    .where({ conflict_kind: 'identity' }).whereNot('invoice_id', invoiceId)
    .whereRaw('starts_with(dedupe_key, ?)', [REFUND_IDENTITY_PREFIX])
    .whereRaw('?? = ??', ['algapay_reconciliation_discrepancies.connection_id', 'algapay_event_inbox.connection_id'])
    .whereRaw(`history @> jsonb_build_array(jsonb_build_object('action', 'detected', 'metadata',
      jsonb_build_object('event_id', algapay_event_inbox.event_id, 'bound_to_failed_refund', true)))`)
    .select(trx.raw('1'));
  const unresolvedEvent = await pay.eventInbox().whereIn('connection_id', settlementConnections)
      .whereIn('status', ['received', 'quarantined'])
      .whereIn('event_type', FINANCIAL_EVENTS)
      .whereNotIn(['connection_id', 'event_id'], resolvedEvents)
      .whereNotIn(['connection_id', 'event_id'], verifiedRefundEvents)
      .whereNotExists(foreignRefundEvent)
      .andWhere(query => {
        query.whereRaw(`${inboxUuid} = ?`, [invoiceId])
          .orWhereIn(inboxReferenceKey, publishedReferences);
        for (const { connection_id, transactionIds, allocationIds, paymentIds, refundIds, disputeIds } of ownership.evidence) {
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
  // Retry checks the original entitlement against all other obligations below.
  // The caller has locked the failed leg and established that it has no effect.
  if (checkRecordedAllocationLimits) {
    for (const original of sources) {
      requireEvidence(sumMinor(commitments.filter(row => row.source === original).map(row => row.amount)) <= original.allocated,
        'Reconcile compensation that exceeds its original invoice allocation.');
    }
  }
  const creditApplied = minor(invoice.credit_applied ?? 0, 'applied invoice credits');
  requireEvidence(creditApplied >= ledger.consumedCredit, 'Reconcile the invoice balance with its consumed corrections.');
  const common = {
    tenant, invoiceGross, creditApplied,
    netPaid: sumMinor(payments.map(row => minor(row.amount, 'recorded invoice payment', Number.MIN_SAFE_INTEGER))),
    availableFutureCredit: ledger.availableFutureCredit,
    lines, priorCorrections: ledger.corrections, commitments, policy,
  };
  return selectedSources.map(source => {
    const posting = matchingTxn(source.connectionId, source.transactionId);
    requireEvidence(posting?.applied_at, 'Reconcile the original AlgaPay posting.');
    const method = posting.metadata?.method;
    const state: AdjustmentQuoteState = {
      ...common, source: { ...source, clientId, billingProfileId: profileId, billingProfileActive: Boolean(profile.is_active), currency },
    };
    return {
      state,
      billingProfileName: profile.name as string,
      paymentDate: payments.find(payment => payment.payment_id === source.paymentId)?.payment_date as Date | null,
      method: method === 'card' || method === 'ach_debit' ? method : null,
    };
  });
}

/** Recheck a locked failed leg without releasing any of its persisted reservations. */
export async function inspectAlgaPayRetryCapacity(
  trx: Knex.Transaction, tenant: string, ids: AdjustmentQuoteSourceIds,
  legId: string, amount: number, mode: AlgapayAdjustmentMode,
) {
  const [{ state }] = await loadQuoteStates(trx, tenant, ids.invoiceId, ids, false);
  const reservation = state.commitments.find(row => row.kind === 'reservation' && row.id === legId);
  requireEvidence(reservation?.amount === amount && reservation.source.allocationId === ids.allocationId
    && reservation.source.connectionId === ids.connectionId && reservation.source.paymentId === ids.paymentId,
  'Reconcile the failed entitlement with the original settlement.');

  // The unchanged component allocation is already included in priorCorrections.
  // Validate it together with every other allocation, including the sibling.
  const limits = getInvoiceAdjustmentLineLimits(state.lines, state.priorCorrections, state.source.currency);
  if (limits.kind !== 'limits') return null;
  const commitments = state.commitments.filter(row => row !== reservation);
  const totals = new Map<SettlementSource, number>();
  for (const { source, amount: committed } of commitments) {
    const allocated = sumMinor([totals.get(source) ?? 0, committed]);
    totals.set(source, allocated);
    if (allocated > source.allocated) return null;
  }
  try {
    const capacity = calculateSettlementCapacity({
      ...state,
      commitments,
    }, mode);
    return amount <= capacity.maximumGross ? state.source : null;
  } catch (error) {
    if (error instanceof AdjustmentQuoteError && error.code === 'unresolved_evidence') return null;
    throw error;
  }
}

/** Read capacity after locking the settlement. Legacy refunds leave the original sale lines intact. */
export async function readAlgaPayLegacyRefundCapacity(
  trx: Knex.Transaction, tenant: string, ids: AdjustmentQuoteSourceIds,
) {
  const [{ state }] = await loadQuoteStates(trx, tenant, ids.invoiceId, ids);
  const capacity = calculateSettlementCapacity(state, 'refund');
  const limits = getInvoiceAdjustmentLineLimits(state.lines, state.priorCorrections, state.source.currency);
  requireEvidence(limits.kind === 'limits', 'Reconcile the remaining original invoice lines.');
  return {
    source: state.source,
    remaining: Math.min(capacity.maximumGross, sumMinor(limits.lines.map(line => line.gross))),
  };
}

/** Read verified settlement evidence without choosing a trial amount. Caller checks invoice access. */
export async function inspectAlgaPayAdjustmentSettlements(
  trx: Knex.Transaction, tenant: string, invoiceId: string, transactionReference?: string,
) {
  const settlements = await loadQuoteStates(
    trx, tenant, invoiceId, transactionReference === undefined ? undefined : { transactionReference },
  );
  return settlements.map(({ paymentDate, ...settlement }) => ({
    ...settlement,
    settledAt: paymentDate?.toISOString() ?? null,
  }));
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
    const canonicalIds: AdjustmentQuoteSourceIds = {
      invoiceId: ids.invoiceId.toLowerCase(),
      paymentId: ids.paymentId.toLowerCase(),
      connectionId: ids.connectionId.toLowerCase(),
      allocationId: ids.allocationId,
    };
    const quote = async (trx: Knex.Transaction) => {
      const [settlement] = await loadQuoteStates(trx, tenant, canonicalIds.invoiceId, canonicalIds);
      return calculateAdjustmentQuote(settlement.state, request);
    };
    if (connection.isTransaction) return await quote(connection as Knex.Transaction);
    return await connection.transaction(quote, { isolationLevel: 'repeatable read', readOnly: true });
  } catch (error) {
    return quoteError(error);
  }
}
