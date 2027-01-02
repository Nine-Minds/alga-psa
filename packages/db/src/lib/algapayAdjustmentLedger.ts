import type { Knex } from 'knex';
import { withTransaction } from './tenant';
import { tenantDb } from './tenantDb';

type MinorUnits = string | number;

type LedgerInsert<Row> = {
  [Field in keyof Row]?: Field extends 'tenant' ? Row[Field] : Row[Field] | Knex.Raw;
};

export type AlgapayAdjustmentMode = 'refund' | 'credit' | 'split' | 'repayment';
export type AlgapayAdjustmentState = 'reserved' | 'processing' | 'unknown' | 'succeeded' | 'failed' | 'replaced';
export type AlgapayAdjustmentEffectKind = 'cash_reversal' | 'consumed_adjustment' | 'credit_issuance' | 'credit_application';

interface AdjustmentAmounts {
  gross_minor: MinorUnits;
  discounted_base_minor: MinorUnits;
  discount_minor: MinorUnits;
  tax_minor: MinorUnits;
}

export interface AlgapayAdjustmentRow extends AdjustmentAmounts {
  tenant: string;
  adjustment_id: string;
  connection_id: string;
  source_invoice_id: string;
  source_payment_id: string;
  source_transaction_id: string;
  source_allocation_id: string;
  client_id: string;
  billing_profile_id: string;
  currency_code: string;
  mode: AlgapayAdjustmentMode;
  reason: string;
  staff_notes?: string | null;
  client_safe_text?: string | null;
  actor_user_id: string;
  cash_minor: MinorUnits;
  credit_minor: MinorUnits;
  quote_version: string;
  submission_key: string;
  payload_fingerprint: string;
  created_at: Date;
}

interface ComponentBreakdown extends AdjustmentAmounts {
  tenant: string;
  adjustment_id: string;
  component_id: string;
  tax_components: ReadonlyArray<Record<string, unknown>>;
  accounting_dimensions: Record<string, unknown>;
}

export interface AlgapayAdjustmentComponentRow extends ComponentBreakdown {
  source_invoice_id: string;
  source_item_id: string;
  quantity: string | number;
  created_at: Date;
}

export interface AlgapayAdjustmentComponentAllocationRow extends ComponentBreakdown {
  leg_id: string;
}

interface FulfillmentRecord {
  tenant: string;
  adjustment_id: string;
  leg_id: string;
  connection_id: string;
  state: AlgapayAdjustmentState;
  created_at: Date;
  updated_at: Date;
  resolved_at: Date | null;
}

export interface AlgapayAdjustmentLegRow extends FulfillmentRecord {
  billing_profile_id: string;
  kind: 'cash' | 'credit';
  reserved_minor: MinorUnits;
  replaces_leg_id: string | null;
}

export interface AlgapayAdjustmentAttemptRow extends FulfillmentRecord {
  attempt_id: string;
  attempt_number: number;
  supersedes_attempt_number: number | null;
  command_id: string | null;
  remote_ref: string | null;
  outcome_evidence: Record<string, unknown> | null;
  /** Safe machine code. Provider messages belong outside the ledger. */
  failure_code: string | null;
  lease_token: string | null;
  lease_expires_at: Date | null;
}

export interface AlgapayAdjustmentEffectRow {
  tenant: string;
  effect_id: string;
  adjustment_id: string;
  leg_id: string;
  attempt_id: string;
  effect_kind: AlgapayAdjustmentEffectKind;
  source_effect_key: string;
  transaction_id: string;
  reversal_payment_id: string | null;
  credit_note_invoice_id: string | null;
  credit_tracking_id: string | null;
  credit_allocation_id: string | null;
  /** Set only on consumed_adjustment effects; null on rows from older writers. */
  consumed_credit_note_invoice_id?: string | null;
  amount_minor: MinorUnits;
  posted_at: Date;
}

// The allocation check needs the same concrete values that will be inserted.
type EffectInsert = Omit<LedgerInsert<AlgapayAdjustmentEffectRow>, 'effect_kind' | 'credit_allocation_id' | 'transaction_id'>
  & Pick<AlgapayAdjustmentEffectRow, 'effect_kind'>
  & Partial<Pick<AlgapayAdjustmentEffectRow, 'credit_allocation_id' | 'transaction_id'>>;

export interface AlgapayRefundCreditOriginRow {
  tenant: string;
  credit_origin_id: string;
  billing_profile_id: string;
  leg_kind: 'credit';
}

/** Shared by invoice-backed credit notes, credit transactions and tracking rows. */
export interface AlgapayRefundCreditProvenance {
  refund_origin_leg_id: string | null;
  billing_profile_id: string | null;
}

export const ALGAPAY_ADJUSTMENT_TABLES = {
  adjustments: 'algapay_adjustments',
  components: 'algapay_adjustment_components',
  componentAllocations: 'algapay_adjustment_component_allocations',
  legs: 'algapay_adjustment_legs',
  attempts: 'algapay_adjustment_attempts',
  effects: 'algapay_adjustment_effects',
  creditOrigins: 'algapay_refund_credit_origins',
} as const;

/**
 * Tenant-scoped ledger operations using the caller's connection or transaction.
 * Keep the query builder private so writes cannot bypass the tenant check.
 */
export function algapayAdjustmentTables(conn: Knex | Knex.Transaction, tenant: string | null | undefined) {
  const db = tenantDb(conn, tenant);

  function ledgerTable<Row extends { tenant: string }, Insert extends LedgerInsert<Row> = LedgerInsert<Row>>(
    table: string,
    insertRows: (rows: (Insert & { tenant: string })[]) => PromiseLike<Row[]> =
      (rows) => db.table(table).insert(rows).returning('*'),
  ) {
    return {
      async insert(input: Insert | Insert[]) {
        const rows = Array.isArray(input) ? input : [input];
        const values = rows.map((row) => {
          if (row.tenant !== undefined && row.tenant !== db.tenant) {
            throw new Error('AlgaPay ledger insert tenant does not match the bound tenant');
          }
          return { ...row, tenant: db.tenant };
        });
        return insertRows(values);
      },
      async findOne(match: Partial<Row>) {
        return db.table<Row>(table).where(match).first();
      },
      async findMany(
        match: Partial<Row>,
        sort?: { column: Extract<keyof Row, string>; order?: 'asc' | 'desc' },
      ) {
        const query = db.table<Row>(table).where(match);
        if (sort) query.orderBy(sort.column, sort.order);
        return query;
      },
    };
  }

  function componentTable<Row extends ComponentBreakdown>(table: string): ReturnType<typeof ledgerTable<Row>> {
    return ledgerTable<Row, LedgerInsert<Row>>(table, (rows) => {
      // The pg driver treats JS arrays as SQL arrays unless serialized for JSONB.
      const values = rows.map((row) => ({
        ...row,
        tax_components: Array.isArray(row.tax_components) ? JSON.stringify(row.tax_components) : row.tax_components,
      }));
      return db.table(table).insert(values).returning('*');
    });
  }

  function effectsTable() {
    const table = ALGAPAY_ADJUSTMENT_TABLES.effects;
    return ledgerTable<AlgapayAdjustmentEffectRow, EffectInsert>(table, (rows) => withTransaction(conn, async (trx) => {
      const transactionDb = tenantDb(trx, db.tenant);
      // Citus keeps credit_allocations local, so it cannot enforce the composite FK.
      // Keep the matching rows stable through insertion (and any caller-owned commit).
      for (const { effect_kind, credit_allocation_id, transaction_id } of rows) {
        if (typeof effect_kind !== 'string') {
          throw new Error('AlgaPay ledger effect kind must be provided as a string');
        }
        if (effect_kind !== 'consumed_adjustment' && effect_kind !== 'credit_application') continue;
        const allocation = typeof credit_allocation_id === 'string' && typeof transaction_id === 'string'
          && await transactionDb.table('credit_allocations')
            .where({ allocation_id: credit_allocation_id, transaction_id })
            .forShare()
            .first('allocation_id');
        if (!allocation) {
          throw new Error('AlgaPay ledger effect allocation must belong to the bound tenant and transaction');
        }
      }
      return transactionDb.table(table).insert(rows).returning<AlgapayAdjustmentEffectRow[]>('*');
    }));
  }

  function fulfillmentTable<Row extends FulfillmentRecord, Fields extends keyof Row>(table: string) {
    return {
      ...ledgerTable<Row>(table),
      async lockOne(match: Partial<Row>, options: { skipLocked?: boolean } = {}) {
        if (!conn.isTransaction) {
          throw new Error('AlgaPay fulfillment locks require an open transaction');
        }
        const query = db.table<Row>(table).where(match).forUpdate();
        return (options.skipLocked ? query.skipLocked() : query).first();
      },
      async update(match: Partial<Row>, patch: Partial<Pick<Row, Fields>>) {
        if (Object.hasOwn(patch, 'tenant')) {
          throw new Error('AlgaPay ledger updates cannot change the bound tenant');
        }
        return db.table(table).where(match).update(patch);
      },
    };
  }

  type StateFields = 'state' | 'updated_at' | 'resolved_at';
  type AttemptFields = StateFields | 'command_id' | 'remote_ref' | 'outcome_evidence' | 'failure_code'
    | 'lease_token' | 'lease_expires_at';

  const attempts = fulfillmentTable<AlgapayAdjustmentAttemptRow, AttemptFields>(ALGAPAY_ADJUSTMENT_TABLES.attempts);

  return {
    tenant: db.tenant,
    adjustments: () => ledgerTable<AlgapayAdjustmentRow>(ALGAPAY_ADJUSTMENT_TABLES.adjustments),
    components: () => componentTable<AlgapayAdjustmentComponentRow>(ALGAPAY_ADJUSTMENT_TABLES.components),
    componentAllocations: () =>
      componentTable<AlgapayAdjustmentComponentAllocationRow>(ALGAPAY_ADJUSTMENT_TABLES.componentAllocations),
    legs: () => fulfillmentTable<AlgapayAdjustmentLegRow, StateFields>(ALGAPAY_ADJUSTMENT_TABLES.legs),
    attempts: () => ({
      ...attempts,
      async latest(adjustmentId: string, legId: string) {
        return db.table<AlgapayAdjustmentAttemptRow>(ALGAPAY_ADJUSTMENT_TABLES.attempts)
          .where({ adjustment_id: adjustmentId, leg_id: legId }).orderBy('attempt_number', 'desc').first();
      },
      async claimableCreditWork(limit: number, offset = 0) {
        return db.table<AlgapayAdjustmentAttemptRow>(ALGAPAY_ADJUSTMENT_TABLES.attempts)
          .whereNull('command_id').whereIn('state', ['reserved', 'processing'])
          .andWhere(query => query.whereNull('lease_expires_at').orWhere('lease_expires_at', '<=', conn.fn.now()))
          .orderBy(['updated_at', 'attempt_id']).limit(limit).offset(offset);
      },
    }),
    effects: effectsTable,
    creditOrigins: () => ledgerTable<AlgapayRefundCreditOriginRow>(ALGAPAY_ADJUSTMENT_TABLES.creditOrigins),
  };
}
