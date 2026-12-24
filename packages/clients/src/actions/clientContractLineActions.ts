'use server'

import { tenantDb, withTransaction } from '@alga-psa/db';
import { createTenantKnex } from '@alga-psa/db';
import { Knex } from 'knex';
import type { IClientContractLine } from '@alga-psa/types';
import { Temporal } from '@js-temporal/polyfill';
import { toPlainDate, toISODate } from '@alga-psa/core';
import { normalizeLiveRecurringStorage, normalizeRecurringStorageForLineType } from '@alga-psa/shared/billingClients/recurrenceStorageModel';
import {
  DEFAULT_RECURRING_AUTHORING_CADENCE_OWNER,
  resolveRecurringAuthoringPolicy,
} from '@alga-psa/shared/billingClients/recurringAuthoringPolicy';
import {
  clientCadenceFrequencyErrorTranslation,
  isClientCadenceFrequencyNotAllowedError,
  resolveCopiedClientCadenceFrequency,
  type DivergentFrequencyResolution,
} from '@alga-psa/shared/billingClients/clientCadenceFrequencyRule';
import { getOwnerClientBillingCycleForContract } from '@alga-psa/shared/billingClients/clientCadenceLineFrequency';
import { lockTenantBilling } from '@alga-psa/shared/billingClients/billingMutationLock';
import {
  assertContractClientScope,
  assertContractLineClientScope,
} from '@alga-psa/shared/billingClients/contractClientScope';
import {
  getContractLineDeactivationRefusal,
  getLatestInvoicedServicePeriodEnd,
} from '@alga-psa/shared/billingClients/contractLineDeactivationGuard';
import { retireContractLineBilling } from '@alga-psa/shared/billingClients/contractLineBillingRetirement';
import {
  legacyCloneAmountReader,
  resolveTemplateAmountsForContract,
} from '@alga-psa/shared/billingClients/templateAmounts';
import { isContractLineTimingNotAllowedError } from '@alga-psa/shared/billingClients/contractLineTimingRule';
import { cloneTemplateContractLineAsync } from '../lib/billingHelpers';
import { withAuth } from '@alga-psa/auth';
import { assertMspPermission } from '../lib/authHelpers';
import {
  actionError,
  getActionErrorMessageKey,
  permissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';

export type ClientContractLineMutationResult = void | ActionMessageError | ActionPermissionError;

function clientContractLineActionErrorFrom(error: unknown): ActionMessageError | ActionPermissionError | null {
  if (isContractLineTimingNotAllowedError(error)) {
    return actionError(error.message, 'msp/contract-lines:errors.line.advanceTimingNotAllowed');
  }
  // The frequency rule's own sentence names the client's cycle and the way out,
  // so it is surfaced rather than collapsed into "failed to add" — and with the
  // rule's own key, so a translated screen does not show shared English.
  if (isClientCadenceFrequencyNotAllowedError(error)) {
    const { key, params } = clientCadenceFrequencyErrorTranslation(error);
    return actionError(error.message, key, params);
  }
  if (error instanceof Error) {
    const message = error.message;
    if (message.includes('Permission denied:')) {
      return permissionError(message, getActionErrorMessageKey(error));
    }
    if (/unauthorized|not authenticated|must sign in/i.test(message)) {
      return permissionError('You must be signed in to manage client contract lines.', 'msp/clients:errors.contractLine.signInRequired');
    }
    if (message.includes('Assignment-scoped client contract line identity is required')) {
      return actionError('Please refresh the contract assignment and try again.', 'msp/clients:errors.contractLine.refreshAssignment');
    }
    if (
      message.includes('Cannot replace contract line assignment after it has authoritative recurring detail periods') ||
      message.includes('Cannot deactivate contract line assignment before') ||
      message.includes('Cannot deactivate contract line assignment while') ||
      message.includes('Cannot reactivate contract line assignment here') ||
      message.includes('Cannot set end date to')
    ) {
      return actionError(message);
    }
    if (message.includes('Contract line mutation is ambiguous for assignment')) {
      return actionError('This contract line is shared by multiple active assignments. Edit the specific contract assignment before changing its lines.', 'msp/clients:errors.contractLine.sharedByAssignments');
    }
    if (
      message.includes('not found') ||
      message.includes('not associated with client contract') ||
      message.includes('missing template provenance')
    ) {
      return actionError(message);
    }
    if (message.includes('A contract line with the same details already exists for this client')) {
      return actionError(message);
    }
  }

  const dbError = error as { code?: string; constraint?: string; column?: string };
  if (dbError?.code === '23505') {
    return actionError('A contract line with these details already exists for this client.', 'msp/clients:errors.contractLine.duplicate');
  }
  if (dbError?.code === '22P02') {
    return actionError('The selected client or contract line is invalid. Please refresh and try again.', 'msp/clients:errors.contractLine.invalidReference');
  }
  if (dbError?.code === '23502') {
    return dbError.column
      ? actionError(
          `Missing required contract line field: ${dbError.column}.`,
          'msp/clients:errors.contractLine.missingFieldNamed',
          { field: dbError.column },
        )
      : actionError('Missing required contract line field.', 'msp/clients:errors.contractLine.missingField');
  }
  if (dbError?.code === '23503') {
    return actionError('The selected contract line reference is no longer valid. Please refresh and try again.', 'msp/clients:errors.contractLine.referenceInvalid');
  }

  return null;
}

const assertCanReadClientContractLines = (user: any) =>
  assertMspPermission(
    user,
    'client',
    'read',
    'Permission denied: Cannot read client contract lines'
  );

const assertCanUpdateClientContractLines = (user: any) =>
  assertMspPermission(
    user,
    'client',
    'update',
    'Permission denied: Cannot update client contract lines'
  );

// Lines are billing records: the same permission the contract screens and the REST API ask for.
const assertCanChangeBilling = (user: any, action: 'update' | 'delete') =>
  assertMspPermission(
    user,
    'billing',
    action,
    `Permission denied: Cannot ${action} billing`
  );

const parseClientContractLineIdentity = (value: string): { clientContractId?: string; contractLineId: string } => {
  const match = value.match(/^contract-([0-9a-fA-F-]{36})-([0-9a-fA-F-]{36})$/);
  if (!match) {
    return { contractLineId: value };
  }
  return {
    clientContractId: match[1],
    contractLineId: match[2],
  };
};

const ensureAssignmentScopedIdentity = (
  identity: { clientContractId?: string; contractLineId: string },
): { clientContractId: string; contractLineId: string } => {
  if (!identity.clientContractId) {
    throw new Error('Assignment-scoped client contract line identity is required for this mutation.');
  }
  return {
    clientContractId: identity.clientContractId,
    contractLineId: identity.contractLineId,
  };
};

const assertSharedHeaderMutationIsExplicit = async (
  trx: Knex.Transaction,
  tenant: string,
  identity: { clientContractId: string; contractLineId: string },
): Promise<void> => {
  const scopedDb = tenantDb(trx, tenant);

  const selectedAssignment = await scopedDb.table('client_contracts')
    .where({ client_contract_id: identity.clientContractId })
    .first('client_id', 'contract_id');
  if (!selectedAssignment) {
    throw new Error(`Client contract ${identity.clientContractId} not found.`);
  }

  const assignmentCountRow = await scopedDb.table('client_contracts')
    .where({
      client_id: selectedAssignment.client_id,
      contract_id: selectedAssignment.contract_id,
      is_active: true,
    })
    .count<{ count: string }[]>('* as count')
    .first();
  const assignmentCount = Number(assignmentCountRow?.count ?? 0);
  if (assignmentCount > 1) {
    throw new Error(
      `Contract line mutation is ambiguous for assignment ${identity.clientContractId}. ` +
      'This mutation path updates shared contract-header lines. Resolve by editing a contract assignment with unique line scope.'
    );
  }

  const lineExists = await scopedDb.table('contract_lines as cl')
    .where({
      'cl.contract_line_id': identity.contractLineId,
      'cl.contract_id': selectedAssignment.contract_id,
    })
    .first('cl.contract_line_id');
  if (!lineExists) {
    throw new Error(
      `Contract line ${identity.contractLineId} is not associated with client contract ${identity.clientContractId}.`
    );
  }
};

// Historical flat invoices can still lack canonical recurring detail rows during rollout.
// Mutation guards therefore prefer recurring detail periods and fall back only for old flat invoices.
async function getLatestHistoricalInvoicedEndDate(
  db: any,
  tenant: string,
  identity: { clientContractId: string; contractLineId: string },
): Promise<Date | null> {
  const scopedDb = tenantDb(db, tenant);
  const planInfoQuery = scopedDb.table('contract_lines as cl');
  scopedDb.tenantJoin(planInfoQuery, 'client_contracts as cc', 'cl.contract_id', 'cc.contract_id');
  const planInfo = await planInfoQuery
    .select('cc.client_id', 'cl.contract_line_id', 'cc.client_contract_id')
    .where({
      'cl.contract_line_id': identity.contractLineId,
      'cc.client_contract_id': identity.clientContractId,
    })
    .first();

  if (!planInfo) {
    console.warn(`Contract line ${identity.contractLineId} not found for tenant ${tenant}`);
    return null; // No contract line assignment found
  }

  const { client_id, contract_line_id, client_contract_id } = planInfo;

  // Check for invoices with items linked to this specific client_contract via client_contract_id
  // This ensures we only check invoices generated from THIS specific contract assignment
  const latestInvoiceQuery = scopedDb.table('invoices as i');
  scopedDb.tenantJoin(latestInvoiceQuery, 'invoice_charges as ii', 'i.invoice_id', 'ii.invoice_id');
  scopedDb.tenantJoin(latestInvoiceQuery, 'client_contracts as cc', 'ii.client_contract_id', 'cc.client_contract_id');
  const latestInvoice = await latestInvoiceQuery
    .where({
      'cc.client_contract_id': client_contract_id,
    })
    .orderBy('i.invoice_date', 'desc')
    .select({
      billing_period_end: 'i.billing_period_end',
      invoice_date: 'i.invoice_date',
    })
    .first();

  // If we found an invoice, determine the appropriate date to return
  if (latestInvoice) {
    // NOTE: `billing_period_end` is the INVOICE WINDOW end (when the cycle could be cut),
    // not the service period end. For arrears billing this over-reports "billed through" by
    // roughly one cycle. Acceptable here only because this is the legacy-flat-invoice fallback;
    // the canonical path reads `recurring_service_periods`. Column rename to `invoice_window_*` is pending.
    if (latestInvoice.billing_period_end) {
      return new Date(latestInvoice.billing_period_end);
    }
    // Otherwise, fall back to invoice_date
    else if (latestInvoice.invoice_date) {
      console.log(`Using invoice_date as fallback for plan ${contract_line_id} since billing_period_end is null`);
      return new Date(latestInvoice.invoice_date);
    }
  }

  // If no invoices found or no usable dates, return null
  return null;
}

async function getLatestAuthoritativeRecurringPeriodEndDate(
  db: any,
  tenant: string,
  identity: { clientContractId: string; contractLineId: string },
): Promise<Temporal.PlainDate | null> {
  const invoicedThrough = await getLatestInvoicedServicePeriodEnd(db, tenant, identity.contractLineId);
  if (invoicedThrough) {
    return toPlainDate(invoicedThrough);
  }

  const historicalInvoiceEndDate = await getLatestHistoricalInvoicedEndDate(db, tenant, identity);
  return historicalInvoiceEndDate ? toPlainDate(historicalInvoiceEndDate) : null;
}

function assertContractLineMutationAllowed(
  latestInvoicedPeriodEnd: Temporal.PlainDate | null,
  clientContractLineId: string,
  updates: Partial<IClientContractLine>,
): void {
  if (!latestInvoicedPeriodEnd) {
    return;
  }

  const proposedReplacementLineId = updates.contract_line_id?.trim();
  if (
    proposedReplacementLineId &&
    proposedReplacementLineId.length > 0 &&
    proposedReplacementLineId !== clientContractLineId
  ) {
    throw new Error(
      `Cannot replace contract line assignment after it has authoritative recurring detail periods through ${latestInvoicedPeriodEnd.toString()}. End the current line and add a new contract line instead.`
    );
  }

  const proposedEndDate = updates.end_date ? toPlainDate(new Date(updates.end_date)) : null;
  const today = toPlainDate(new Date());

  if (
    updates.is_active === false &&
    !proposedEndDate &&
    Temporal.PlainDate.compare(today, latestInvoicedPeriodEnd) < 0
  ) {
    throw new Error(
      `Cannot deactivate contract line assignment before ${latestInvoicedPeriodEnd.toString()} as it has been invoiced through that date.`
    );
  }

  if (
    proposedEndDate &&
    Temporal.PlainDate.compare(proposedEndDate, latestInvoicedPeriodEnd) < 0
  ) {
    throw new Error(
      `Cannot set end date to ${proposedEndDate.toString()} as the contract line has been invoiced through ${latestInvoicedPeriodEnd.toString()}. The earliest end date allowed is ${latestInvoicedPeriodEnd.toString()}.`
    );
  }
}

/**
 * The removal rule shared with `DELETE /api/v1/client-contract-lines/{id}`: throws when the
 * line may not be deactivated, and answers false when it is inactive already.
 */
async function needsLineDeactivation(
  trx: Knex.Transaction,
  tenant: string,
  identity: { clientContractId: string; contractLineId: string },
): Promise<boolean> {
  const db = tenantDb(trx, tenant);
  const query = db.table('contract_lines as cl');
  db.tenantJoin(query, 'contracts as c', 'cl.contract_id', 'c.contract_id');
  const line = await query
    .where('cl.contract_line_id', identity.contractLineId)
    .first({ contract_id: 'cl.contract_id', is_active: 'cl.is_active', owner_client_id: 'c.owner_client_id' });
  if (!line) {
    throw new Error(`Contract line ${identity.contractLineId} not found.`);
  }
  if (line.is_active === false) return false;

  const now = new Date();
  const refusal = await getContractLineDeactivationRefusal(trx, tenant, {
    contractLineId: identity.contractLineId,
    contractId: line.contract_id,
    ownerClientId: line.owner_client_id,
    today: toPlainDate(now).toString(),
    now,
  });
  switch (refusal?.reason) {
    case undefined:
      return true;
    case 'SHARED_BY_ASSIGNMENTS':
      throw new Error(`Contract line mutation is ambiguous for assignment ${identity.clientContractId}.`);
    case 'INVOICED_THROUGH':
      throw new Error(
        `Cannot deactivate contract line assignment before ${refusal.date} as it has been invoiced through that date.`
      );
    case 'ACTIVE_BUCKET_USAGE':
      throw new Error(
        `Cannot deactivate contract line assignment while its bucket of hours has usage recorded for a period that ends on ${refusal.date}.`
      );
  }
}

/**
 * Deactivating a line cancels its service periods and scheduled prepaid block. Only
 * the billing package can schedule them again, and clients must not depend on it, so a
 * line switched on here would be active and never invoiced.
 */
async function assertNotReactivated(
  trx: Knex.Transaction,
  tenant: string,
  contractLineId: string,
  updates: Partial<IClientContractLine>,
): Promise<void> {
  if (!updates.is_active) return;
  const line = await tenantDb(trx, tenant).table('contract_lines')
    .where({ contract_line_id: contractLineId })
    .first('is_active');
  if (line?.is_active === false) {
    throw new Error(
      'Cannot reactivate contract line assignment here: its invoicing schedule was cancelled when it was deactivated. Add the line to the contract again instead.'
    );
  }
}

/**
 * The owning client's cycle, authorized first. A caller narrowed to a portfolio
 * must not learn a hidden client's schedule from the frequency refusal that
 * quotes it. Callers hold the billing lock, because the contract wizard can
 * change the owner between the two reads.
 */
async function readOwnerCycleInScope(
  trx: Knex.Transaction,
  tenant: string,
  user: Parameters<typeof assertContractClientScope>[2],
  contractId: string | null | undefined,
): Promise<string | null> {
  if (!contractId) return null;
  await assertContractClientScope(trx, tenant, user, contractId);
  return getOwnerClientBillingCycleForContract(trx, tenant, contractId);
}

/**
 * The cadence columns a stored line is updated with.
 *
 * Under client cadence the engine derives service periods from the client's
 * billing cycle and never reads `billing_frequency`, so a requested frequency
 * that is not that cycle is refused rather than stored and ignored. An
 * unchanged value is not a change: a request that repeats the stored frequency
 * of a legacy mismatched line leaves that column byte-identical.
 */
async function resolveStoredLineCadenceColumns(
  trx: Knex.Transaction,
  tenant: string,
  user: Parameters<typeof assertContractClientScope>[2],
  contractLineId: string,
  updates: Partial<IClientContractLine>,
): Promise<{ cadence_owner: IClientContractLine['cadence_owner']; billing_frequency?: string }> {
  const existingLine = await tenantDb(trx, tenant).table('contract_lines')
    .where({ contract_line_id: contractLineId })
    .first('cadence_owner', 'billing_frequency', 'contract_line_type', 'contract_id');
  const touchesCadence = 'cadence_owner' in updates || 'billing_frequency' in updates;
  const policy = resolveRecurringAuthoringPolicy({
    lineType: (updates as { contract_line_type?: string | null }).contract_line_type
      ?? existingLine?.contract_line_type
      ?? null,
    cadenceOwner: updates.cadence_owner ?? null,
    fallbackCadenceOwner: existingLine?.cadence_owner ?? null,
    defaultCadenceOwner: DEFAULT_RECURRING_AUTHORING_CADENCE_OWNER,
    billingFrequency: (updates as { billing_frequency?: string | null }).billing_frequency ?? null,
    fallbackBillingFrequency: existingLine?.billing_frequency ?? null,
    // Only read the owning client's cycle when the request touches cadence:
    // otherwise there is no rule to apply and no reason to pay for the join.
    // The refusal names that cycle, so the owning/assigned clients are
    // authorized before the calendar is read.
    clientBillingCycle: touchesCadence
      ? await readOwnerCycleInScope(trx, tenant, user, existingLine?.contract_id)
      : null,
  });
  return {
    cadence_owner: policy.cadenceOwner,
    ...(policy.billingFrequency !== null && policy.billingFrequency !== existingLine?.billing_frequency
      ? { billing_frequency: policy.billingFrequency }
      : {}),
  };
}


export const getClientContractLine = withAuth(async (
  _user,
  { tenant },
  clientId: string,
  clientContractId?: string
): Promise<IClientContractLine[] | ActionMessageError | ActionPermissionError> => {
  try {
    await assertCanReadClientContractLines(_user);

    const { knex: db } = await createTenantKnex();
    const clientContractLine: IClientContractLine[] = await withTransaction(db, async (trx: Knex.Transaction) => {
      const scopedDb = tenantDb(trx, tenant);
      const query = scopedDb.table('contract_lines as cl');
      scopedDb.tenantJoin(query, 'client_contracts as cc', 'cc.contract_id', 'cl.contract_id');
      scopedDb.tenantJoin(query, 'contracts as co', 'co.contract_id', 'cl.contract_id');
      scopedDb.tenantJoin(query, 'service_categories as sc', 'sc.category_id', 'cl.service_category', { type: 'left' });
      query
        .where({
          'cc.client_id': clientId,
          'cl.is_active': true,
        })
        .select([
          'cl.*',
          trx.raw("concat('contract-', cc.client_contract_id, '-', cl.contract_line_id) as client_contract_line_id"),
          'cc.client_id',
          'cc.client_contract_id',
          'cc.start_date',
          'cc.end_date',
          'cc.template_contract_id',
          'co.contract_name',
          'sc.category_name as service_category_name'
        ])
        .orderBy('cc.start_date', 'desc');

      if (clientContractId) {
        query.andWhere('cc.client_contract_id', clientContractId);
      }

      return await query as unknown as IClientContractLine[];
    });

    return clientContractLine.map((billing: IClientContractLine): IClientContractLine => {
      const recurringStorage = normalizeLiveRecurringStorage(billing);
      return {
        ...recurringStorage,
        // Provenance-only metadata: never used as live runtime lookup identity.
        template_contract_id: billing.template_contract_id ?? null,
        // Convert dates to ISO8601String as expected by the interface
        // Convert dates to ISO8601String: DB -> PlainDate -> ISOString
        start_date: toISODate(toPlainDate(billing.start_date)),
        end_date: billing.end_date ? toISODate(toPlainDate(billing.end_date)) : null,
      };
    });
  } catch (error) {
    const expected = clientContractLineActionErrorFrom(error);
    if (expected) return expected;
    console.error('Error fetching client contract line:', error);
    throw error;
  }
});

export const updateClientContractLine = withAuth(async (
  _user,
  { tenant },
  clientContractLineId: string,
  updates: Partial<IClientContractLine>
): Promise<ClientContractLineMutationResult> => {
  try {
    await assertCanUpdateClientContractLines(_user);
    await assertCanChangeBilling(_user, 'update');

    const { knex: db } = await createTenantKnex();
    const identity = ensureAssignmentScopedIdentity(parseClientContractLineIdentity(clientContractLineId));
    const result = await withTransaction(db, async (trx: Knex.Transaction) => {
      // An invoice run can bill this line until the lock is held.
      await lockTenantBilling(trx, tenant);
      await assertContractLineClientScope(trx, tenant, _user, identity.contractLineId);
      await assertNotReactivated(trx, tenant, identity.contractLineId, updates);
      const latestInvoicedPeriodEnd = await getLatestAuthoritativeRecurringPeriodEndDate(trx, tenant, identity);
      assertContractLineMutationAllowed(latestInvoicedPeriodEnd, identity.contractLineId, updates);
      await assertSharedHeaderMutationIsExplicit(trx, tenant, identity);
      const cadenceColumns = await resolveStoredLineCadenceColumns(
        trx,
        tenant,
        _user,
        identity.contractLineId,
        updates,
      );

      // Filter updates to include only columns that exist on contract_lines
      const {
        client_contract_line_id,
        client_id,
        start_date,
        end_date,
        client_contract_id,
        template_contract_id,
        contract_name,
        service_category_name,
        ...validUpdates
      } = updates as any;

      Object.assign(validUpdates, cadenceColumns);
      if (cadenceColumns.billing_frequency === undefined) {
        // A frequency the request did not change is never rewritten.
        delete validUpdates.billing_frequency;
      }

      const updated = await tenantDb(trx, tenant).table('contract_lines')
        .where({
          contract_line_id: identity.contractLineId,
        })
        .update({ ...validUpdates, updated_at: trx.fn.now() });
      if (updates.is_active === false) {
        await retireContractLineBilling(trx, tenant, identity.contractLineId);
      }
      return updated;
    });

    if (result === 0) {
      throw new Error('Contract Line not found or no changes were made');
    }
  } catch (error) {
    console.error('Error updating client contract line:', error);
    const expected = clientContractLineActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});

export const addClientContractLine = withAuth(async (
  _user,
  { tenant },
  newBilling: Omit<IClientContractLine, 'client_contract_line_id' | 'tenant'>
): Promise<ClientContractLineMutationResult> => {
  try {
    await assertCanUpdateClientContractLines(_user);

    const { knex: db } = await createTenantKnex();

    await withTransaction(db, async (trx: Knex.Transaction) => {
      await lockTenantBilling(trx, tenant);
      // Get the client contract to find the target contract_id
      if (!newBilling.client_contract_id) {
        throw new Error('client_contract_id is required');
      }

      const db = tenantDb(trx, tenant);

      const clientContract = await db.table('client_contracts')
        .where({ client_contract_id: newBilling.client_contract_id })
        .first('template_contract_id', 'contract_id');

      if (!clientContract?.contract_id) {
        throw new Error('Client contract not found or missing contract_id');
      }

      const templateContractId = clientContract.template_contract_id ?? null;
      if (!templateContractId) {
        throw new Error(
          `Client contract ${newBilling.client_contract_id} is missing template provenance (template_contract_id) required to clone template contract lines`
        );
      }

      // Get the template line to copy
      const templateLine = await db.table('contract_lines')
        .where({ contract_line_id: newBilling.contract_line_id })
        .first();

      if (!templateLine) {
        throw new Error(`Template contract line ${newBilling.contract_line_id} not found`);
      }
      // LEVERAGE: pattern recurring-storage-copy — copy sites each re-derive (billing_timing, cadence_owner) from the source row; a shared copy helper would remove the repeated per-site normalization
      const templateRecurringStorage = normalizeRecurringStorageForLineType(templateLine, templateLine.contract_line_type);
      // A template line authored "quarterly, 900.00" on the client schedule
      // would bill 900.00 every CLIENT period here: the engine derives a
      // client-cadence line's periods from `clients.billing_cycle`. The source
      // line's own cadence owner decides, and a divergent client-cadence copy
      // is refused rather than silently normalized.
      const copiedCadence = resolveCopiedClientCadenceFrequency({
        sourceCadenceOwner: newBilling.cadence_owner ?? templateRecurringStorage.cadence_owner,
        sourceBillingFrequency: templateLine.billing_frequency,
        clientBillingCycle: await readOwnerCycleInScope(
          trx,
          tenant,
          _user,
          clientContract.contract_id,
        ),
        resolution: (newBilling as { divergent_frequency_resolution?: DivergentFrequencyResolution })
          .divergent_frequency_resolution,
      });

      // Check if this contract already has a line from the same template
      const existingLine = await db.table('contract_lines')
        .where({
          contract_id: clientContract.contract_id,
          is_active: true
        })
        .whereRaw('contract_line_name = ?', [templateLine.contract_line_name])
        .first();

      if (existingLine) {
        throw new Error('A contract line with the same details already exists for this client');
      }

      // The template's amounts in the TARGET contract's currency. The source line's
      // custom_rate / overtime_rate columns may be in another currency and are never
      // copied onto the new line.
      const templateAmounts = await resolveTemplateAmountsForContract(
        trx,
        tenant,
        templateContractId,
        clientContract.contract_id
      );
      const templateAmountReader = legacyCloneAmountReader(templateAmounts, newBilling.contract_line_id);

      // Replacements must create a fresh line identity so historical recurring detail
      // periods remain attached to the superseded line instead of being mutated in place.
      const newContractLineId = trx.raw('gen_random_uuid()');
      const startDate = newBilling.start_date ? new Date(newBilling.start_date) : new Date();

      const [created] = await db.table('contract_lines')
        .insert({
          contract_line_id: newContractLineId,
          tenant,
          contract_id: clientContract.contract_id,
          contract_line_name: templateLine.contract_line_name,
          description: templateLine.description,
          billing_frequency: copiedCadence.billing_frequency ?? templateLine.billing_frequency,
          contract_line_type: templateLine.contract_line_type,
          service_category: newBilling.service_category ?? templateLine.service_category,
          billing_timing: templateRecurringStorage.billing_timing,
          cadence_owner: copiedCadence.cadence_owner,
          is_active: newBilling.is_active ?? true,
          is_custom: false,
          custom_rate: newBilling.custom_rate ?? templateAmountReader.lineRate(),
          display_order: templateLine.display_order ?? 0,
          enable_proration: templateLine.enable_proration,
          enable_overtime: templateLine.enable_overtime,
          overtime_rate: templateAmountReader.lineOvertimeRate(),
          overtime_threshold: templateLine.overtime_threshold,
          enable_after_hours_rate: templateLine.enable_after_hours_rate,
          after_hours_multiplier: templateLine.after_hours_multiplier,
          created_at: trx.fn.now(),
          updated_at: trx.fn.now()
        })
        .returning('contract_line_id');

      // LEVERAGE: pattern template-clone-substrate — legacy clone path; see cloneTemplateLineToContract (alga-2026-0002371).
      await cloneTemplateContractLineAsync(trx, {
        tenant,
        templateContractLineId: newBilling.contract_line_id,
        contractLineId: created.contract_line_id,
        templateContractId,
        overrideRate: newBilling.custom_rate ?? null,
        effectiveDate: startDate.toISOString(),
        amounts: templateAmounts
      });

      return created;
    });
  } catch (error: any) {
    console.error('Error adding client contract line:', error);
    const expected = clientContractLineActionErrorFrom(error);
    if (expected) return expected;
    if (error.code === 'ER_NO_SUCH_TABLE') {
      return actionError('Client contract line storage is unavailable. Please try again later.', 'msp/clients:errors.contractLine.storageUnavailable');
    } else if (error.code === 'ER_BAD_FIELD_ERROR') {
      return actionError('Client contract line data is invalid. Please refresh and try again.', 'msp/clients:errors.contractLine.invalidData');
    } else {
      return actionError('Failed to add client contract line.', 'msp/clients:errors.contractLine.addFailed');
    }
  }
});

export const removeClientContractLine = withAuth(async (
  _user,
  { tenant },
  clientContractLineId: string
): Promise<ClientContractLineMutationResult> => {
  try {
    await assertCanUpdateClientContractLines(_user);
    await assertCanChangeBilling(_user, 'delete');

    const { knex: db } = await createTenantKnex();
    const identity = ensureAssignmentScopedIdentity(parseClientContractLineIdentity(clientContractLineId));

    const result = await withTransaction(db, async (trx: Knex.Transaction) => {
      // An invoice run can bill this line until the lock is held.
      await lockTenantBilling(trx, tenant);
      await assertContractLineClientScope(trx, tenant, _user, identity.contractLineId);
      if (!await needsLineDeactivation(trx, tenant, identity)) return;
      await assertSharedHeaderMutationIsExplicit(trx, tenant, identity);
      const updated = await tenantDb(trx, tenant).table('contract_lines')
        .where({
          contract_line_id: identity.contractLineId,
        })
        .update({ is_active: false, updated_at: trx.fn.now() }); // end_date removed as it's not on contract_lines
      await retireContractLineBilling(trx, tenant, identity.contractLineId);
      return updated;
    });

    if (result === 0) {
      throw new Error('Contract Line not found or already inactive');
    }
  } catch (error: any) {
    console.error('Error removing client contract line:', error);
    const expected = clientContractLineActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});

export const editClientContractLine = withAuth(async (
  _user,
  { tenant },
  clientContractLineId: string,
  updates: Partial<IClientContractLine>
): Promise<ClientContractLineMutationResult> => {
  try {
    await assertCanUpdateClientContractLines(_user);
    await assertCanChangeBilling(_user, 'update');

    const { knex: db } = await createTenantKnex();
    const identity = ensureAssignmentScopedIdentity(parseClientContractLineIdentity(clientContractLineId));

    // Convert dates to proper format
    // Use 'any' type here to allow assigning Date objects, knex will handle them.
    const updateData: any = { ...updates };

    // Convert string dates to Date objects if they exist
    if (updates.start_date) {
        updateData.start_date = new Date(updates.start_date);
    }
    // Ensure end_date is null if not provided or empty, otherwise convert to Date
    updateData.end_date = updates.end_date ? new Date(updates.end_date) : null;

    // Ensure service_category is null for the DB if it's undefined or an empty string
    if (updates.service_category === undefined || updates.service_category === '') {
        updateData.service_category = null;
    } else {
        // Keep the valid UUID string if provided
        updateData.service_category = updates.service_category;
    }

    const result = await withTransaction(db, async (trx: Knex.Transaction) => {
      // An invoice run can bill this line until the lock is held.
      await lockTenantBilling(trx, tenant);
      await assertContractLineClientScope(trx, tenant, _user, identity.contractLineId);
      await assertNotReactivated(trx, tenant, identity.contractLineId, updates);
      const latestInvoicedPeriodEnd = await getLatestAuthoritativeRecurringPeriodEndDate(trx, tenant, identity);
      assertContractLineMutationAllowed(latestInvoicedPeriodEnd, identity.contractLineId, updates);
      await assertSharedHeaderMutationIsExplicit(trx, tenant, identity);
      const cadenceColumns = await resolveStoredLineCadenceColumns(
        trx,
        tenant,
        _user,
        identity.contractLineId,
        updates,
      );
      Object.assign(updateData, cadenceColumns);

      // Filter updates to include only columns that exist on contract_lines
      const {
        client_contract_line_id,
        client_id,
        start_date,
        end_date,
        client_contract_id,
        template_contract_id,
        contract_name,
        service_category_name,
        ...validUpdates
      } = updateData as any;

      if (cadenceColumns.billing_frequency === undefined) {
        // A frequency the request did not change is never rewritten.
        delete validUpdates.billing_frequency;
      }

      const updated = await tenantDb(trx, tenant).table('contract_lines')
        .where({
          contract_line_id: identity.contractLineId,
        })
        .update({ ...validUpdates, updated_at: trx.fn.now() });
      if (updates.is_active === false) {
        await retireContractLineBilling(trx, tenant, identity.contractLineId);
      }
      return updated;
    });

    if (result === 0) {
      throw new Error('Contract Line not found or no changes were made');
    }
  } catch (error: any) {
    console.error('Error editing client contract line:', error);
    const expected = clientContractLineActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});
