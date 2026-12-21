import type { Knex } from 'knex';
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
  amount_minor: MinorUnits;
  posted_at: Date;
}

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

  function ledgerTable<Row extends { tenant: string }>(table: string) {
    return {
      async insert(input: LedgerInsert<Row> | LedgerInsert<Row>[]) {
        const rows = Array.isArray(input) ? input : [input];
        const values = rows.map((row) => {
          if (row.tenant !== undefined && row.tenant !== db.tenant) {
            throw new Error('AlgaPay ledger insert tenant does not match the bound tenant');
          }
          return { ...row, tenant: db.tenant };
        });
        return db.table(table).insert(values).returning<Row[]>('*');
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

  function fulfillmentTable<Row extends FulfillmentRecord, Fields extends keyof Row>(table: string) {
    return {
      ...ledgerTable<Row>(table),
      async update(match: Partial<Row>, patch: Partial<Pick<Row, Fields>>) {
        if (Object.hasOwn(patch, 'tenant')) {
          throw new Error('AlgaPay ledger updates cannot change the bound tenant');
        }
        return db.table(table).where(match).update(patch);
      },
    };
  }

  type StateFields = 'state' | 'updated_at' | 'resolved_at';
  type AttemptFields = StateFields | 'command_id' | 'remote_ref' | 'outcome_evidence' | 'failure_code';

  return {
    tenant: db.tenant,
    adjustments: () => ledgerTable<AlgapayAdjustmentRow>(ALGAPAY_ADJUSTMENT_TABLES.adjustments),
    components: () => ledgerTable<AlgapayAdjustmentComponentRow>(ALGAPAY_ADJUSTMENT_TABLES.components),
    componentAllocations: () =>
      ledgerTable<AlgapayAdjustmentComponentAllocationRow>(ALGAPAY_ADJUSTMENT_TABLES.componentAllocations),
    legs: () => fulfillmentTable<AlgapayAdjustmentLegRow, StateFields>(ALGAPAY_ADJUSTMENT_TABLES.legs),
    attempts: () => fulfillmentTable<AlgapayAdjustmentAttemptRow, AttemptFields>(ALGAPAY_ADJUSTMENT_TABLES.attempts),
    effects: () => ledgerTable<AlgapayAdjustmentEffectRow>(ALGAPAY_ADJUSTMENT_TABLES.effects),
    creditOrigins: () => ledgerTable<AlgapayRefundCreditOriginRow>(ALGAPAY_ADJUSTMENT_TABLES.creditOrigins),
  };
}
