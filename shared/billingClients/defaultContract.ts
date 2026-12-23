import type { Knex } from 'knex';
// Subpath import, not the package barrel: the barrel re-exports the Knex
// turbopack shim (`import.meta.url`-based CJS patch), which blows up with
// "exports is not defined in ES module scope" under loaders that don't
// transpile that file as CommonJS (e.g. Playwright's TS loader).
import { tenantDb } from '@alga-psa/db/tenantDb';
import { v4 as uuidv4 } from 'uuid';
import { lockTenantBilling } from './billingMutationLock';
import { deriveClientContractStatus, toLocalDateInTimeZone } from './clientContractStatus';

export const SYSTEM_MANAGED_DEFAULT_CONTRACT_NAME = 'System-managed default contract';
export const SYSTEM_MANAGED_DEFAULT_CONTRACT_DESCRIPTION =
  'Created automatically for uncontracted work';

export const VOIDED_INVOICE_STATUSES = ['cancelled', 'canceled', 'void', 'voided'] as const;

const VOIDED_INVOICE_STATUS_SET = new Set<string>(VOIDED_INVOICE_STATUSES);

export function normalizeBillingCurrencyCode(value: string | null | undefined): string {
  return typeof value === 'string' && value.trim().length > 0
    ? value.trim().toUpperCase()
    : 'USD';
}

export function isVoidedInvoiceStatus(status: unknown): boolean {
  return typeof status === 'string' && VOIDED_INVOICE_STATUS_SET.has(status.trim().toLowerCase());
}

export type DefaultContractCurrencySyncBlockedReason =
  | 'conflicting_non_default_contract'
  | 'has_contract_lines'
  | 'has_non_voided_invoice'
  | 'has_unbilled_or_billable_activity';

export type SyncSystemManagedDefaultContractCurrencyParams = {
  tenant: string;
  clientId: string;
  targetCurrencyCode: string | null | undefined;
  /**
   * 'skip' (default) returns `{ status: 'blocked', ... }` without throwing.
   * 'throw' raises `SystemManagedDefaultContractCurrencyConflictError` on block.
   */
  onBlocked?: 'skip' | 'throw';
  /**
   * Set true when the caller already holds `lockTenantBilling(trx, tenant)` in
   * the current transaction.
   */
  billingLockHeld?: boolean;
};

export type SyncSystemManagedDefaultContractCurrencyResult =
  | {
      status: 'updated';
      contractId: string;
      previousCurrencyCode: string;
      currencyCode: string;
    }
  | {
      status: 'unchanged';
      contractId: string;
      currencyCode: string;
    }
  | {
      status: 'no_default_contract';
      currencyCode: string;
    }
  | {
      status: 'blocked';
      contractId?: string;
      currentCurrencyCode?: string;
      targetCurrencyCode: string;
      reason: DefaultContractCurrencySyncBlockedReason;
      message: string;
    };

export class SystemManagedDefaultContractCurrencyConflictError extends Error {
  readonly code = 'SYSTEM_MANAGED_DEFAULT_CONTRACT_CURRENCY_CONFLICT' as const;
  readonly reason: DefaultContractCurrencySyncBlockedReason;
  readonly clientId: string;
  readonly contractId?: string;
  readonly currentCurrencyCode?: string;
  readonly targetCurrencyCode: string;

  constructor(params: {
    message: string;
    reason: DefaultContractCurrencySyncBlockedReason;
    clientId: string;
    contractId?: string;
    currentCurrencyCode?: string;
    targetCurrencyCode: string;
  }) {
    super(params.message);
    this.name = 'SystemManagedDefaultContractCurrencyConflictError';
    this.reason = params.reason;
    this.clientId = params.clientId;
    this.contractId = params.contractId;
    this.currentCurrencyCode = params.currentCurrencyCode;
    this.targetCurrencyCode = params.targetCurrencyCode;
  }
}

export type EnsureDefaultContractForClientParams = {
  tenant: string;
  clientId: string;
};

export type EnsureDefaultContractForClientResult = {
  contractId: string;
  clientContractId: string;
  createdContract: boolean;
  createdAssignment: boolean;
};

export type EnsureDefaultContractFallbackResult = {
  ensured: boolean;
  result?: EnsureDefaultContractForClientResult;
};

type DefaultContractEnsureLogOutcome = 'created' | 'reused' | 'skipped_no_billing_configuration';

const logDefaultContractEnsure = (
  outcome: DefaultContractEnsureLogOutcome,
  payload: {
    tenant: string;
    clientId: string;
    contractId?: string;
    clientContractId?: string;
    createdContract?: boolean;
    createdAssignment?: boolean;
  },
): void => {
  console.info('[default_contract.ensure]', {
    event: 'default_contract.ensure',
    outcome,
    tenant: payload.tenant,
    clientId: payload.clientId,
    contractId: payload.contractId,
    clientContractId: payload.clientContractId,
    createdContract: payload.createdContract ?? false,
    createdAssignment: payload.createdAssignment ?? false,
    metric: {
      name:
        outcome === 'created'
          ? 'default_contract_created'
          : outcome === 'reused'
            ? 'default_contract_reused'
            : 'default_contract_skipped_no_billing_configuration',
      value: 1,
    },
  });
};

const isUniqueViolation = (error: unknown): boolean => {
  const code = (error as { code?: string } | undefined)?.code;
  return code === '23505';
};

const isKnexTransaction = (
  knexOrTrx: Knex | Knex.Transaction
): knexOrTrx is Knex.Transaction => {
  return (
    typeof (knexOrTrx as any).commit === 'function' &&
    typeof (knexOrTrx as any).rollback === 'function'
  );
};

async function loadTenantLocalTodayForDefaultContract(
  trx: Knex.Transaction,
  tenant: string
): Promise<string> {
  try {
    const row = await tenantDb(trx, tenant)
      .table('tenant_settings')
      .select('settings')
      .first();
    let settings: unknown = row?.settings;
    if (typeof settings === 'string') {
      settings = JSON.parse(settings);
    }
    const timezone = (settings as { timezone?: unknown } | null | undefined)?.timezone;
    const validTimezone = typeof timezone === 'string' && timezone.length > 0 ? timezone : null;
    return toLocalDateInTimeZone(new Date(), validTimezone);
  } catch {
    return toLocalDateInTimeZone(new Date(), null);
  }
}

async function findExistingDefaultContract(
  trx: Knex.Transaction,
  params: EnsureDefaultContractForClientParams,
  options: { forUpdate?: boolean } = {}
): Promise<{
  contract_id: string;
  contract_name?: string | null;
  contract_description?: string | null;
  currency_code?: string | null;
} | null> {
  const query = tenantDb(trx, params.tenant).table('contracts')
    .where({
      owner_client_id: params.clientId,
      is_system_managed_default: true,
    })
    .select('contract_id', 'contract_name', 'contract_description', 'currency_code', 'is_template');

  if (options.forUpdate) {
    query.forUpdate();
  }

  const rows = await query;

  const row = rows.find((candidate: { is_template?: boolean | null }) => candidate.is_template !== true);
  return row
    ? {
        contract_id: row.contract_id as string,
        contract_name: row.contract_name ?? null,
        contract_description: row.contract_description ?? null,
        currency_code: row.currency_code ?? null,
      }
    : null;
}

async function findConflictingNonDefaultContractAssignment(
  trx: Knex.Transaction,
  tenant: string,
  clientId: string,
  targetCurrencyCode: string
): Promise<{ currency_code: string; contract_name: string | null } | null> {
  const db = tenantDb(trx, tenant);
  const query = db.table('client_contracts as cc');
  db.tenantJoin(query, 'contracts as c', 'cc.contract_id', 'c.contract_id');
  const rows = await query
    .where({
      'cc.client_id': clientId,
      'cc.is_active': true,
      'c.is_active': true,
    })
    .andWhere((qb: Knex.QueryBuilder) => {
      qb.whereNull('c.is_system_managed_default').orWhere('c.is_system_managed_default', false);
    })
    .select({
      start_date: 'cc.start_date',
      end_date: 'cc.end_date',
      currency_code: 'c.currency_code',
      contract_name: 'c.contract_name',
      contract_status: 'c.status',
    });

  const mismatchedCurrencyRows = rows.filter((row: { currency_code?: string | null }) =>
    normalizeBillingCurrencyCode(row.currency_code) !== targetCurrencyCode
  );
  if (mismatchedCurrencyRows.length === 0) {
    return null;
  }

  const today = await loadTenantLocalTodayForDefaultContract(trx, tenant);

  const conflict = mismatchedCurrencyRows.find((row: {
    start_date: string | Date | null;
    end_date: string | Date | null;
    contract_status?: string | null;
  }) => {
    const status = deriveClientContractStatus({
      isActive: true,
      startDate: row.start_date,
      endDate: row.end_date,
      now: today,
    });
    return status === 'active' || (status === 'scheduled' && row.contract_status !== 'draft');
  });

  if (!conflict) {
    return null;
  }

  return {
    currency_code: normalizeBillingCurrencyCode(conflict.currency_code),
    contract_name: typeof conflict.contract_name === 'string' && conflict.contract_name.trim().length > 0
      ? conflict.contract_name.trim()
      : null,
  };
}

async function hasUnbilledOrNonVoidedLineActivity(
  trx: Knex.Transaction,
  tenant: string,
  contractLineIds: string[]
): Promise<boolean> {
  if (contractLineIds.length === 0) {
    return false;
  }

  const db = tenantDb(trx, tenant);

  const timeEntriesQuery = db.table('time_entries as te');
  db.tenantJoin(timeEntriesQuery, 'invoice_time_entries as ite', 'te.entry_id', 'ite.entry_id', {
    type: 'left',
  });
  db.tenantJoin(timeEntriesQuery, 'invoices as i', 'ite.invoice_id', 'i.invoice_id', {
    type: 'left',
    rootTenantColumn: 'te.tenant',
  });
  const timeEntryRows = await timeEntriesQuery
    .whereIn('te.contract_line_id', contractLineIds)
    .select({
      entry_id: 'te.entry_id',
      invoiced: 'te.invoiced',
      invoice_id: 'ite.invoice_id',
      invoice_status: 'i.status',
    });

  const hasBlockingTimeEntry = timeEntryRows.some((row: {
    invoiced?: boolean | null;
    invoice_id?: string | null;
    invoice_status?: string | null;
  }) => {
    if (row.invoiced !== true) {
      return true;
    }
    if (!row.invoice_id) {
      return true;
    }
    return !isVoidedInvoiceStatus(row.invoice_status);
  });

  if (hasBlockingTimeEntry) {
    return true;
  }

  const usageQuery = db.table('usage_tracking as ut');
  db.tenantJoin(usageQuery, 'invoice_usage_records as iur', 'ut.usage_id', 'iur.usage_id', {
    type: 'left',
  });
  db.tenantJoin(usageQuery, 'invoices as i', 'iur.invoice_id', 'i.invoice_id', {
    type: 'left',
    rootTenantColumn: 'ut.tenant',
  });
  const usageRows = await usageQuery
    .whereIn('ut.contract_line_id', contractLineIds)
    .select({
      usage_id: 'ut.usage_id',
      invoiced: 'ut.invoiced',
      invoice_id: 'iur.invoice_id',
      invoice_status: 'i.status',
    });

  return usageRows.some((row: {
    invoiced?: boolean | null;
    invoice_id?: string | null;
    invoice_status?: string | null;
  }) => {
    if (row.invoiced !== true) {
      return true;
    }
    if (!row.invoice_id) {
      return true;
    }
    return !isVoidedInvoiceStatus(row.invoice_status);
  });
}

async function syncSystemManagedDefaultContractCurrencyInTransaction(
  trx: Knex.Transaction,
  params: SyncSystemManagedDefaultContractCurrencyParams
): Promise<SyncSystemManagedDefaultContractCurrencyResult> {
  const targetCurrencyCode = normalizeBillingCurrencyCode(params.targetCurrencyCode);
  const onBlocked = params.onBlocked ?? 'skip';

  if (!params.billingLockHeld) {
    await lockTenantBilling(trx, params.tenant);
  }

  const rejectOrReturnBlocked = (
    reason: DefaultContractCurrencySyncBlockedReason,
    message: string,
    contractId?: string,
    currentCurrencyCode?: string
  ): SyncSystemManagedDefaultContractCurrencyResult => {
    if (onBlocked === 'throw') {
      throw new SystemManagedDefaultContractCurrencyConflictError({
        message,
        reason,
        clientId: params.clientId,
        contractId,
        currentCurrencyCode,
        targetCurrencyCode,
      });
    }
    return {
      status: 'blocked',
      contractId,
      currentCurrencyCode,
      targetCurrencyCode,
      reason,
      message,
    };
  };

  const conflictingContract = await findConflictingNonDefaultContractAssignment(
    trx,
    params.tenant,
    params.clientId,
    targetCurrencyCode
  );
  if (conflictingContract) {
    const label = conflictingContract.contract_name
      ? ` ("${conflictingContract.contract_name}")`
      : '';
    return rejectOrReturnBlocked(
      'conflicting_non_default_contract',
      `Cannot update currency to ${targetCurrencyCode} because an active or scheduled contract${label} is billed in ${conflictingContract.currency_code}.`
    );
  }

  const defaultContract = await findExistingDefaultContract(trx, params, { forUpdate: true });
  if (!defaultContract) {
    return {
      status: 'no_default_contract',
      currencyCode: targetCurrencyCode,
    };
  }

  const currentCurrencyCode = normalizeBillingCurrencyCode(defaultContract.currency_code);
  if (currentCurrencyCode === targetCurrencyCode) {
    return {
      status: 'unchanged',
      contractId: defaultContract.contract_id,
      currencyCode: targetCurrencyCode,
    };
  }

  const db = tenantDb(trx, params.tenant);

  const contractLineRows = await db.table('contract_lines')
    .where({ contract_id: defaultContract.contract_id })
    .select('contract_line_id');
  const contractLineIds = contractLineRows
    .map((row: { contract_line_id?: string | null }) => row.contract_line_id)
    .filter((id: string | null | undefined): id is string => typeof id === 'string' && id.length > 0);

  if (contractLineIds.length > 0) {
    if (await hasUnbilledOrNonVoidedLineActivity(trx, params.tenant, contractLineIds)) {
      return rejectOrReturnBlocked(
        'has_unbilled_or_billable_activity',
        `Cannot update the system-managed default contract currency from ${currentCurrencyCode} to ${targetCurrencyCode} because time or usage activity is linked to it.`,
        defaultContract.contract_id,
        currentCurrencyCode
      );
    }
    return rejectOrReturnBlocked(
      'has_contract_lines',
      `Cannot update the system-managed default contract currency from ${currentCurrencyCode} to ${targetCurrencyCode} because contract lines exist on the system-managed default contract.`,
      defaultContract.contract_id,
      currentCurrencyCode
    );
  }

  const assignmentRows = await db.table('client_contracts')
    .where({ contract_id: defaultContract.contract_id })
    .select('client_contract_id');
  const clientContractIds = assignmentRows
    .map((row: { client_contract_id?: string | null }) => row.client_contract_id)
    .filter((id: string | null | undefined): id is string => typeof id === 'string' && id.length > 0);

  if (clientContractIds.length > 0) {
    const directInvoices = await db.table('invoices')
      .whereIn('client_contract_id', clientContractIds)
      .select('invoice_id', 'status');

    if (directInvoices.some((invoice: { status?: string | null }) => !isVoidedInvoiceStatus(invoice.status))) {
      return rejectOrReturnBlocked(
        'has_non_voided_invoice',
        `Cannot update the system-managed default contract currency from ${currentCurrencyCode} to ${targetCurrencyCode} because non-voided invoices reference it.`,
        defaultContract.contract_id,
        currentCurrencyCode
      );
    }

    // invoice_items is a view over invoice_charges, so inspecting invoice_charges covers both.
    const chargeQuery = db.table('invoice_charges as ic');
    db.tenantJoin(chargeQuery, 'invoices as i', 'ic.invoice_id', 'i.invoice_id', { type: 'left' });
    const chargeRows = await chargeQuery
      .whereIn('ic.client_contract_id', clientContractIds)
      .select({
        item_id: 'ic.item_id',
        invoice_id: 'ic.invoice_id',
        joined_invoice_id: 'i.invoice_id',
        invoice_status: 'i.status',
      });

    if (chargeRows.some((row: { invoice_id?: string | null }) => !row.invoice_id)) {
      return rejectOrReturnBlocked(
        'has_unbilled_or_billable_activity',
        `Cannot update the system-managed default contract currency from ${currentCurrencyCode} to ${targetCurrencyCode} because unbilled charges reference it.`,
        defaultContract.contract_id,
        currentCurrencyCode
      );
    }

    if (
      chargeRows.some((row: { joined_invoice_id?: string | null; invoice_status?: string | null }) =>
        !row.joined_invoice_id || !isVoidedInvoiceStatus(row.invoice_status)
      )
    ) {
      return rejectOrReturnBlocked(
        'has_non_voided_invoice',
        `Cannot update the system-managed default contract currency from ${currentCurrencyCode} to ${targetCurrencyCode} because non-voided invoice charges reference it.`,
        defaultContract.contract_id,
        currentCurrencyCode
      );
    }
  }

  const materialQuery = db.table('ticket_materials as tm');
  db.tenantJoin(materialQuery, 'invoices as i', 'tm.billed_invoice_id', 'i.invoice_id', { type: 'left' });
  const materialRows = await materialQuery
    .where('tm.contract_id', defaultContract.contract_id)
    .select({
      ticket_material_id: 'tm.ticket_material_id',
      is_billed: 'tm.is_billed',
      billed_invoice_id: 'tm.billed_invoice_id',
      joined_invoice_id: 'i.invoice_id',
      invoice_status: 'i.status',
    });

  if (materialRows.some((row: { is_billed?: boolean | null; billed_invoice_id?: string | null }) =>
    row.is_billed !== true || !row.billed_invoice_id
  )) {
    return rejectOrReturnBlocked(
      'has_unbilled_or_billable_activity',
      `Cannot update the system-managed default contract currency from ${currentCurrencyCode} to ${targetCurrencyCode} because unbilled ticket materials reference it.`,
      defaultContract.contract_id,
      currentCurrencyCode
    );
  }

  if (
    materialRows.some((row: { joined_invoice_id?: string | null; invoice_status?: string | null }) =>
      !row.joined_invoice_id || !isVoidedInvoiceStatus(row.invoice_status)
    )
  ) {
    return rejectOrReturnBlocked(
      'has_non_voided_invoice',
      `Cannot update the system-managed default contract currency from ${currentCurrencyCode} to ${targetCurrencyCode} because non-voided billed ticket materials reference it.`,
      defaultContract.contract_id,
      currentCurrencyCode
    );
  }

  await db.table('contracts')
    .where({ contract_id: defaultContract.contract_id })
    .update({
      currency_code: targetCurrencyCode,
      updated_at: new Date().toISOString(),
    });

  return {
    status: 'updated',
    contractId: defaultContract.contract_id,
    previousCurrencyCode: currentCurrencyCode,
    currencyCode: targetCurrencyCode,
  };
}

export async function syncSystemManagedDefaultContractCurrency(
  knexOrTrx: Knex | Knex.Transaction,
  params: SyncSystemManagedDefaultContractCurrencyParams
): Promise<SyncSystemManagedDefaultContractCurrencyResult> {
  if (isKnexTransaction(knexOrTrx)) {
    return syncSystemManagedDefaultContractCurrencyInTransaction(knexOrTrx, params);
  }

  return (knexOrTrx as Knex).transaction((trx) =>
    syncSystemManagedDefaultContractCurrencyInTransaction(trx, params)
  );
}

async function ensureClientContractAssignment(
  trx: Knex.Transaction,
  params: EnsureDefaultContractForClientParams & { contractId: string }
): Promise<{ clientContractId: string; createdAssignment: boolean }> {
  const db = tenantDb(trx, params.tenant);
  const existing = await db.table('client_contracts')
    .where({
      client_id: params.clientId,
      contract_id: params.contractId,
    })
    .select('client_contract_id')
    .first();

  if (existing?.client_contract_id) {
    return { clientContractId: existing.client_contract_id, createdAssignment: false };
  }

  const now = new Date().toISOString();
  const clientContractId = uuidv4();

  await db.table('client_contracts').insert({
    tenant: params.tenant,
    client_contract_id: clientContractId,
    client_id: params.clientId,
    contract_id: params.contractId,
    start_date: now,
    end_date: null,
    is_active: true,
    created_at: now,
    updated_at: now,
  });

  return { clientContractId, createdAssignment: true };
}

async function ensureDefaultContractForClientInTransaction(
  trx: Knex.Transaction,
  params: EnsureDefaultContractForClientParams
): Promise<EnsureDefaultContractForClientResult> {
  const db = tenantDb(trx, params.tenant);
  let billingLockHeld = false;

  // Preserve a consistent lock order (`lockTenantBilling` -> `clients FOR UPDATE` ->
  // `contracts FOR UPDATE`) when reconciling a mismatched default contract on reuse,
  // avoiding an AB-BA deadlock with currency writers that lock billing before `clients`.
  if (typeof (trx as { raw?: unknown }).raw === 'function') {
    const previewClient = await db.table('clients')
      .where({ client_id: params.clientId })
      .select('client_id', 'default_currency_code')
      .first();
    if (previewClient?.client_id) {
      const previewDefault = await findExistingDefaultContract(trx, params);
      if (
        previewDefault &&
        normalizeBillingCurrencyCode(previewDefault.currency_code) !==
          normalizeBillingCurrencyCode(previewClient.default_currency_code)
      ) {
        await lockTenantBilling(trx, params.tenant);
        billingLockHeld = true;
      }
    }
  }

  const client = await db.table('clients')
    .where({ client_id: params.clientId })
    .select('client_id', 'default_currency_code')
    .forUpdate()
    .first();
  if (!client?.client_id) {
    throw new Error(`Client ${params.clientId} not found`);
  }

  const targetCurrencyCode = normalizeBillingCurrencyCode(client.default_currency_code);

  let existing = await findExistingDefaultContract(trx, params);
  let createdContract = false;
  let contractId = existing?.contract_id;

  if (!contractId) {
    const now = new Date().toISOString();
    const nextContractId = uuidv4();

    try {
      await db.table('contracts').insert({
        tenant: params.tenant,
        contract_id: nextContractId,
        contract_name: SYSTEM_MANAGED_DEFAULT_CONTRACT_NAME,
        contract_description: SYSTEM_MANAGED_DEFAULT_CONTRACT_DESCRIPTION,
        billing_frequency: 'monthly',
        currency_code: targetCurrencyCode,
        is_active: true,
        status: 'active',
        is_template: false,
        owner_client_id: params.clientId,
        is_system_managed_default: true,
        created_at: now,
        updated_at: now,
      });
      contractId = nextContractId;
      createdContract = true;
    } catch (error) {
      if (!isUniqueViolation(error)) {
        throw error;
      }

      existing = await findExistingDefaultContract(trx, params);
      if (!existing?.contract_id) {
        throw error;
      }
      contractId = existing.contract_id;
    }
  }

  if (!contractId) {
    throw new Error(`Unable to ensure default contract for client ${params.clientId}`);
  }

  if (
    existing?.contract_id === contractId &&
    (
      existing.contract_name !== SYSTEM_MANAGED_DEFAULT_CONTRACT_NAME ||
      (existing.contract_description ?? null) !== SYSTEM_MANAGED_DEFAULT_CONTRACT_DESCRIPTION
    )
  ) {
    await db.table('contracts')
      .where({
        contract_id: contractId,
      })
      .update({
        contract_name: SYSTEM_MANAGED_DEFAULT_CONTRACT_NAME,
        contract_description: SYSTEM_MANAGED_DEFAULT_CONTRACT_DESCRIPTION,
        updated_at: new Date().toISOString(),
      });
  }

  if (
    existing?.contract_id === contractId &&
    normalizeBillingCurrencyCode(existing.currency_code) !== targetCurrencyCode
  ) {
    await syncSystemManagedDefaultContractCurrencyInTransaction(trx, {
      tenant: params.tenant,
      clientId: params.clientId,
      targetCurrencyCode,
      onBlocked: 'skip',
      billingLockHeld,
    });
  }

  const { clientContractId, createdAssignment } = await ensureClientContractAssignment(trx, {
    ...params,
    contractId,
  });

  return {
    contractId,
    clientContractId,
    createdContract,
    createdAssignment,
  };
}

export async function ensureDefaultContractForClient(
  knexOrTrx: Knex | Knex.Transaction,
  params: EnsureDefaultContractForClientParams
): Promise<EnsureDefaultContractForClientResult> {
  if (isKnexTransaction(knexOrTrx)) {
    const result = await ensureDefaultContractForClientInTransaction(knexOrTrx, params);
    logDefaultContractEnsure(
      result.createdContract || result.createdAssignment ? 'created' : 'reused',
      {
        tenant: params.tenant,
        clientId: params.clientId,
        contractId: result.contractId,
        clientContractId: result.clientContractId,
        createdContract: result.createdContract,
        createdAssignment: result.createdAssignment,
      },
    );
    return result;
  }

  return (knexOrTrx as Knex).transaction(async (trx) => {
    const result = await ensureDefaultContractForClientInTransaction(trx, params);
    logDefaultContractEnsure(
      result.createdContract || result.createdAssignment ? 'created' : 'reused',
      {
        tenant: params.tenant,
        clientId: params.clientId,
        contractId: result.contractId,
        clientContractId: result.clientContractId,
        createdContract: result.createdContract,
        createdAssignment: result.createdAssignment,
      },
    );
    return result;
  });
}

export async function ensureDefaultContractForClientIfBillingConfigured(
  knexOrTrx: Knex | Knex.Transaction,
  params: EnsureDefaultContractForClientParams
): Promise<EnsureDefaultContractFallbackResult> {
  const billingSettings = await tenantDb(knexOrTrx, params.tenant).table('client_billing_settings')
    .where({ client_id: params.clientId })
    .select('client_id')
    .first();

  if (!billingSettings?.client_id) {
    logDefaultContractEnsure('skipped_no_billing_configuration', {
      tenant: params.tenant,
      clientId: params.clientId,
    });
    return { ensured: false };
  }

  const result = await ensureDefaultContractForClient(knexOrTrx, params);
  return { ensured: true, result };
}
