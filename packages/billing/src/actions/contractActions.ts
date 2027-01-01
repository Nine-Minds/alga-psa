// @alga-psa/billing/actions.ts
'use server'

import { assertContractClientScope } from '../lib/billing/contractLineClientScope';
import { lockTenantBilling } from '../lib/billing/billingMutationLock';
import { resolveEffectiveBillingTiming } from '@alga-psa/shared/billingClients/contractLineTimingRule';
import { randomUUID } from 'node:crypto';

import { resolveContractLineDisplayKinds, resolveTemplateLineDisplayKinds } from '../services/prepaidBlockConfigService';
import { resolveEffectiveRecurringUnitPricingInTransaction, resolveUnitPricingViewDate } from '../lib/billing/seatRevisions';
import { resolveUsageMeasurementRevision } from '../lib/billing/usageMeasurementTransitions';

import Contract from '@alga-psa/billing/models/contract';
import ContractTemplateModel from '../models/contractTemplate';
import {
  IContract,
  IContractAssignmentSummary,
  IContractWithClient,
  IContractLineMapping,
} from '@alga-psa/types';
import type { ContractBillingTrace } from '@alga-psa/types';
import { loadContractBillingTrace } from '@alga-psa/shared/billingClients/contractBillingTrace';
import { loadLineCycleOverrides } from '@alga-psa/shared/billingClients/billingProfileCadence';
import {
  IContractTemplate,
  IContractTemplateWithLines,
} from '@alga-psa/types';
import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import { deriveClientContractStatus, getTenantLocalToday } from '@alga-psa/shared/billingClients';
import { isContractLineTimingNotAllowedError } from '@alga-psa/shared/billingClients/contractLineTimingRule';
import {
  canonicalCadenceName,
  isClientCadenceFrequencyNotAllowedError,
  type DivergentFrequencyResolution,
} from '@alga-psa/shared/billingClients/clientCadenceFrequencyRule';
import { clientCadenceFrequencyActionError } from '../lib/billing/clientCadenceFrequencyActionError';
import { isProtectedContractLineCadenceError } from '../lib/billing/contractLineUpdate';
import { describeRenewalActivationRefusal } from '../services/renewalActivationRefusal';
import { validateDiscountInput, type DiscountAuthoringInput } from '../lib/billing/discountAuthoring';
import { getContractMonthlyFixedValuesByContract } from '@alga-psa/shared/billingClients/contractMonthlyValue';
import { getClientBillingCycle } from '@alga-psa/shared/billingClients/clientCadenceLineFrequency';
import { resolveMemberRate, type ServicePriceRateRow } from '@alga-psa/shared/billingClients/resolveFixedLineRate';
import { publishWorkflowEvent } from '@alga-psa/event-bus/publishers';
import { buildContractRecordCreatedPayload } from '@alga-psa/workflow-streams';
import { getClientLogoUrlsBatch } from '@alga-psa/formatting/avatarUtils';
import { toPlainDate } from '@alga-psa/core';
import { createClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';

import { Knex } from 'knex';
import { withAuth } from '@alga-psa/auth/withAuth';
import {
  assertMspContractBillingPermission as assertBillingPermission,
  assertContractLineMutationAuthorized,
  ContractScopeError,
} from '../lib/billing/contractAuthorization';
import { actionError, permissionError, getActionErrorMessageKey } from '@alga-psa/ui/lib/errorHandling';
import type { ActionMessageError, ActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import {
  addContractLine as repoAddContractLine,
  fetchContractLineMappings,
  fetchDetailedContractLines,
  isContractLineAttached as repoIsContractLineAttached,
  removeContractLine as repoRemoveContractLine,
  updateContractLine as repoUpdateContractLine,
  updateContractLineRate as repoUpdateContractLineRate,
  DetailedContractLine,
} from '../repositories/contractLineRepository';
import { newSupportReference } from '../lib/supportReference';
import { ContractUpdateError, updateContractHeaderWithEvents } from '../lib/contractUpdate';
import { ContractDeletionError, deleteContractWithEvents } from '../lib/contractDeletion';
import { syncRecurringServicePeriodsForContractLine } from './recurringServicePeriodSync';
import { syncPrepaidBlockIssuancesForContractLine } from '../services/prepaidBlockIssuanceSync';

type TenantScopedKnex = Knex | Knex.Transaction;
type ContractActionError = ActionMessageError | ActionPermissionError;

class ContractActionDomainError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ContractActionDomainError';
  }
}

function contractActionErrorFrom(error: unknown, permissionMessageKey?: string): ContractActionError | null {
  if (isProtectedContractLineCadenceError(error)) {
    return actionError((error as Error).message, 'msp/contracts:contractLines.errors.protectedCadenceOwner');
  }
  if (isClientCadenceFrequencyNotAllowedError(error)) {
    return clientCadenceFrequencyActionError(error);
  }
  if (isContractLineTimingNotAllowedError(error)) {
    return actionError(error.message, 'msp/contract-lines:errors.line.advanceTimingNotAllowed');
  }

  // A header edit that takes a renewal draft live completes the renewal; its refusals are
  // the operator's to act on (adjust the draft's dates).
  const activationRefusal = describeRenewalActivationRefusal(error);
  if (activationRefusal) {
    return actionError(activationRefusal.message, activationRefusal.translationKey, activationRefusal.params);
  }

  if (error instanceof ContractActionDomainError || error instanceof ContractScopeError) {
    if (error.message.startsWith('Permission denied:')) {
      return permissionError(error.message, permissionMessageKey);
    }
    return actionError(error.message);
  }

  if (error instanceof Error && error.message.startsWith('Permission denied:')) {
    return permissionError(error.message, getActionErrorMessageKey(error) ?? permissionMessageKey);
  }

  if (error instanceof Error) {
    if (error.message.startsWith('Base contract line') && error.message.includes('not found')) {
      return actionError('The selected contract line is no longer available. Please refresh and try again.', 'msp/contract-lines:errors.line.unavailable');
    }
    if (error.message.startsWith('Template contract line') && error.message.includes('not found')) {
      return actionError('The selected template line is no longer available. Please refresh and try again.', 'msp/contract-lines:errors.templateLine.unavailable');
    }
    if (error.message === 'Cannot delete contract that has associated invoices') {
      return actionError('This contract has associated invoices and cannot be deleted.', 'msp/contracts:errors.contract.hasInvoices');
    }
  }

  const dbError = error as { code?: string; column?: string; constraint?: string };
  if (dbError?.code === '22P02') {
    return actionError('One of the selected contract values is invalid. Please refresh and try again.', 'msp/contracts:errors.contract.invalidValue');
  }
  if (dbError?.code === '23502') {
    return dbError.column
      ? actionError(
          `Missing required contract field: ${dbError.column}.`,
          'msp/contracts:errors.contract.missingFieldNamed',
          { field: dbError.column },
        )
      : actionError('Missing required contract field.', 'msp/contracts:errors.contract.missingField');
  }
  if (dbError?.code === '23503') {
    return actionError('The selected contract, client, or related record no longer exists. Please refresh and try again.', 'msp/contracts:errors.contract.referenceMissing');
  }
  if (dbError?.code === '23505') {
    return actionError('This contract change conflicts with an existing record. Please refresh and try again.', 'msp/contracts:errors.contract.conflict');
  }
  if (dbError?.code === '23514') {
    return actionError('One of the contract values is not allowed. Please review the form and try again.', 'msp/contracts:errors.contract.notAllowed');
  }

  return null;
}

function tenantScopedTable(
  conn: TenantScopedKnex,
  tenant: string,
  table: string,
): Knex.QueryBuilder {
  return tenantDb(conn, tenant).table(table);
}

function maybeUserActor(user: any) {
  const userId = user?.user_id;
  if (typeof userId !== 'string' || userId.length === 0) return undefined;
  return { actorType: 'USER' as const, actorUserId: userId };
}

const assertNoSystemManagedIdentityMutation = (
  payload: Record<string, unknown>,
  operation: 'create' | 'update',
): void => {
  const protectedFields: Array<'is_system_managed_default' | 'owner_client_id'> = operation === 'create'
    ? ['is_system_managed_default']
    : ['is_system_managed_default', 'owner_client_id'];
  const attemptedFields = protectedFields.filter(
    (field) => Object.prototype.hasOwnProperty.call(payload, field) && payload[field] !== undefined,
  );

  if (attemptedFields.length > 0) {
    throw new ContractActionDomainError(
      `Permission denied: ${operation} cannot mutate system-managed contract identity fields (${attemptedFields.join(', ')})`,
    );
  }
};

async function validateTemplateDefaultDiscounts(
  trx: Knex | Knex.Transaction,
  tenant: string,
  templateId: string,
  templateMetadata: unknown,
): Promise<void> {
  const metadata = typeof templateMetadata === 'object' && templateMetadata !== null
    ? templateMetadata as Record<string, unknown> : {};
  const definitions = metadata.default_discounts ?? [];
  if (!Array.isArray(definitions)) throw new ContractActionDomainError('Default discounts must be a list.');
  const db = tenantDb(trx, tenant);
  const lines = await db.table('contract_template_lines').where({ template_id: templateId }).select('template_line_id');
  const lineIds = new Set(lines.map((line: { template_line_id: string }) => String(line.template_line_id)));
  const serviceRows = lineIds.size ? await db.table('contract_template_line_services')
    .whereIn('template_line_id', [...lineIds]).select('service_id') : [];
  const serviceIds = new Set(serviceRows.map((row: { service_id: string }) => String(row.service_id)));
  const sourceKeys = new Set<string>();
  for (const [index, raw] of definitions.entries()) {
    if (!raw || typeof raw !== 'object') throw new ContractActionDomainError(`Default discount ${index + 1} is invalid.`);
    const term = raw as Record<string, unknown>;
    const name = typeof term.discount_name === 'string' ? term.discount_name.trim() : '';
    const type = term.discount_type;
    const value = Number(term.value);
    const scope = term.scope ?? 'contract';
    if (typeof term.template_discount_key === 'string') {
      if (!term.template_discount_key.trim() || term.template_discount_key.length > 200 || sourceKeys.has(term.template_discount_key)) {
        throw new ContractActionDomainError(`Default discount ${index + 1} has a duplicate or invalid template identity. Remove and re-add that term.`);
      }
      sourceKeys.add(term.template_discount_key);
    }
    if (typeof term.is_active !== 'undefined' && typeof term.is_active !== 'boolean') {
      throw new ContractActionDomainError(`Default discount “${name || index + 1}” needs an active/inactive value.`);
    }
    if (term.priority != null && (typeof term.priority !== 'number' || !Number.isInteger(term.priority))) {
      throw new ContractActionDomainError(`Default discount “${name || index + 1}” priority must be a whole number.`);
    }
    const normalizedType = type === 'fixed' || type === 'percentage' ? type : null;
    const normalizedScope = scope === 'contract' || scope === 'line' || scope === 'service' ? scope : null;
    if (!normalizedType || !normalizedScope) throw new ContractActionDomainError(`Default discount ${index + 1} has an unsupported type or scope.`);
    const validatedInput: DiscountAuthoringInput = {
      discount_name: name,
      discount_type: normalizedType,
      value,
      start_date: typeof term.start_date === 'string' ? term.start_date : '',
      end_date: typeof term.end_date === 'string' ? term.end_date : null,
      scope: normalizedScope,
      contract_line_id: typeof term.contract_line_id === 'string' ? term.contract_line_id : null,
      scope_service_id: typeof term.scope_service_id === 'string' ? term.scope_service_id : null,
      priority: typeof term.priority === 'number' ? term.priority : null,
      is_active: typeof term.is_active === 'boolean' ? term.is_active : true,
    };
    const validationError = validateDiscountInput(validatedInput);
    if (validationError) throw new ContractActionDomainError(`Default discount ${index + 1}: ${validationError}`);
    if (value <= 0 || (normalizedType === 'fixed' && Number(value.toFixed(2)) !== value)) {
      throw new ContractActionDomainError(`Default discount “${name}” must be positive; fixed amounts must use no more than two decimal places.`);
    }
    if (scope === 'line' && (typeof term.contract_line_id !== 'string' || !lineIds.has(term.contract_line_id))) {
      throw new ContractActionDomainError(`Choose a line from this template for default discount “${name}”.`);
    }
    if (scope === 'service' && (typeof term.scope_service_id !== 'string' || !serviceIds.has(term.scope_service_id))) {
      throw new ContractActionDomainError(`Choose a service used by this template for default discount “${name}”.`);
    }
  }
}



const mapTemplateToContract = (template: IContractTemplate): IContract => ({
  tenant: template.tenant,
  contract_id: template.template_id,
  contract_name: template.template_name,
  contract_description: template.template_description ?? undefined,
  billing_frequency: template.default_billing_frequency,
  // The template's base currency. A contract created from it takes the client's
  // currency, not this one.
  currency_code: template.currency_code,
  is_active: template.template_status === 'published',
  status: template.template_status,
  is_template: true,
  template_metadata: template.template_metadata ?? undefined,
  created_at: template.created_at,
  updated_at: template.updated_at,
});

async function attachContractClientLogos(
  rows: IContractWithClient[],
  tenant: string,
): Promise<IContractWithClient[]> {
  const clientIds = Array.from(
    new Set(
      rows
        .map((row) => row.client_id)
        .filter((clientId): clientId is string => Boolean(clientId)),
    ),
  );
  if (clientIds.length === 0) {
    return rows;
  }
  const logoUrlsMap = await getClientLogoUrlsBatch(clientIds, tenant);
  return rows.map((row) => ({
    ...row,
    logoUrl: row.client_id ? logoUrlsMap.get(row.client_id) ?? null : null,
  }));
}

export const getContracts = withAuth(async (user, { tenant }): Promise<IContract[] | ContractActionError> => {
  try {
    await assertBillingPermission(user, tenant, 'read', 'view billing contracts');
    const { knex } = await createTenantKnex();

    return await Contract.getAll(knex, tenant);
  } catch (error) {
    console.error('Error fetching contracts:', error);
    const expected = contractActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    throw error;
  }
});

export const getContractTemplates = withAuth(async (user, { tenant }): Promise<IContract[] | ContractActionError> => {
  try {
    await assertBillingPermission(user, tenant, 'read', 'view billing contracts');
    const { knex } = await createTenantKnex();

    const templates = await ContractTemplateModel.getAll(tenant);
    return templates.map(mapTemplateToContract);
  } catch (error) {
    console.error('Error fetching contract templates:', error);
    const expected = contractActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    throw error;
  }
});

export const getContractsWithClients = withAuth(async (user, { tenant }): Promise<IContractWithClient[] | ContractActionError> => {
  try {
    await assertBillingPermission(user, tenant, 'read', 'view billing contracts');
    const { knex } = await createTenantKnex();

    const rows = await Contract.getAllWithClients(knex, tenant);
    return await attachContractClientLogos(rows, tenant);
  } catch (error) {
    console.error('Error fetching contracts with clients:', error);
    const expected = contractActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    throw error;
  }
});

export const getDraftContracts = withAuth(async (user, { tenant }): Promise<IContractWithClient[] | ContractActionError> => {
  try {
    await assertBillingPermission(user, tenant, 'read', 'view billing contracts');
    const { knex } = await createTenantKnex();

    const facade = tenantDb(knex, tenant);
    const query = facade.table('contracts as co');
    facade.tenantJoin(query, 'client_contracts as cc', 'co.contract_id', 'cc.contract_id', { type: 'left' });
    facade.tenantJoin(query, 'contract_templates as template', 'cc.template_contract_id', 'template.template_id', { type: 'left' });
    facade.tenantJoin(query, 'clients as c', 'cc.client_id', 'c.client_id', { type: 'left' });

    const rows = await query
      .andWhere((builder) => builder.whereNull('co.is_template').orWhere('co.is_template', false))
      .andWhere('co.status', 'draft')
      .select(
        'co.*',
        'cc.client_contract_id',
        'cc.template_contract_id',
        'c.client_id',
        'c.client_name',
        'cc.start_date',
        'cc.end_date',
        'template.template_name as template_contract_name'
      )
      .orderBy('co.updated_at', 'desc');

    return await attachContractClientLogos(rows as unknown as IContractWithClient[], tenant);
  } catch (error) {
    console.error('Error fetching draft contracts:', error);
    const expected = contractActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    throw error;
  }
});

export const getContractById = withAuth(async (user, { tenant }, contractId: string): Promise<IContract | ContractActionError | null> => {
  try {
    await assertBillingPermission(user, tenant, 'read', 'view billing contracts');
    const { knex } = await createTenantKnex();

    const contract = await Contract.getById(knex, tenant, contractId);
    if (contract) {
      return { ...contract, is_template: false };
    }

    const template = await ContractTemplateModel.getById(contractId, tenant);
    if (template) {
      return mapTemplateToContract(template);
    }

    return null;
  } catch (error) {
    console.error(`Error fetching contract ${contractId}:`, error);
    const expected = contractActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    throw error;
  }
});

export const getContractLineMappings = withAuth(async (user, { tenant }, contractId: string): Promise<IContractLineMapping[] | ContractActionError> => {
  try {
    await assertBillingPermission(user, tenant, 'read', 'view contract line mappings');
    const { knex } = await createTenantKnex();
    return await fetchContractLineMappings(knex, tenant, contractId);
  } catch (error) {
    console.error(`Error fetching contract line mappings for contract ${contractId}:`, error);
    const expected = contractActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    throw error;
  }
});

export const getDetailedContractLines = withAuth(async (user, { tenant }, contractId: string): Promise<DetailedContractLine[] | ContractActionError> => {
  try {
    await assertBillingPermission(user, tenant, 'read', 'view detailed contract lines');
    const { knex } = await createTenantKnex();
    return await fetchDetailedContractLines(knex, tenant, contractId);
  } catch (error) {
    console.error(`Error fetching detailed contract lines for contract ${contractId}:`, error);
    const expected = contractActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    throw error;
  }
});

export const addContractLine = withAuth(async (
  user,
  { tenant },
  contractId: string,
  contractLineId: string,
  customRate?: number,
  divergentFrequencyResolution?: DivergentFrequencyResolution
): Promise<IContractLineMapping | ContractActionError> => {
  try {
    const { knex } = await createTenantKnex();

    await assertBillingPermission(user, tenant, 'create', 'modify contract lines');

    return await knex.transaction(async (trx: Knex.Transaction) => {
      await lockTenantBilling(trx, tenant);
      await assertContractClientScope(trx, tenant, user, contractId);
      return repoAddContractLine(trx, tenant, contractId, contractLineId, customRate, divergentFrequencyResolution).then(async (mapping) => {
        // LEVERAGE: pattern line-obligation-sync — prepaid block issuances follow the same line-obligation changes as recurring service periods
        await syncRecurringServicePeriodsForContractLine(trx, {
          tenant,
          contractLineId: mapping.contract_line_id,
          sourceRunPrefix: 'contract_add_line',
        });
        await syncPrepaidBlockIssuancesForContractLine(trx, tenant, mapping.contract_line_id);
        return mapping;
      })
    });
  } catch (error) {
    console.error(`Error adding contract line ${contractLineId} to contract ${contractId}:`, error);
    const expected = contractActionErrorFrom(error, 'msp/contracts:errors.permissions.modifyLines');
    if (expected) {
      return expected;
    }
    throw error;
  }
});

export const removeContractLine = withAuth(async (user, { tenant }, contractId: string, contractLineId: string): Promise<void | ContractActionError> => {
  try {
    const { knex } = await createTenantKnex();

    await assertBillingPermission(user, tenant, 'update', 'modify contract lines');

    await repoRemoveContractLine(knex, tenant, contractId, contractLineId);
  } catch (error) {
    console.error(`Error removing contract line ${contractLineId} from contract ${contractId}:`, error);
    const expected = contractActionErrorFrom(error, 'msp/contracts:errors.permissions.modifyLines');
    if (expected) {
      return expected;
    }
    throw error;
  }
});

export const updateContractLineAssociation = withAuth(async (
  user,
  { tenant },
  contractId: string,
  contractLineId: string,
  updateData: Partial<IContractLineMapping>
): Promise<IContractLineMapping | ContractActionError> => {
  try {
    const { knex } = await createTenantKnex();

    return await knex.transaction(async (trx) => {
      await assertContractLineMutationAuthorized(trx, user, tenant, contractId, contractLineId);
      // The mapping writer resolves the authoring policy, so it reads the owning
      // client's cycle and can name it in a refusal.
      await assertContractClientScope(trx, tenant, user, contractId);
      const updated = await repoUpdateContractLine(trx, tenant, contractId, contractLineId, updateData);
      // LEVERAGE: pattern line-obligation-sync — prepaid block issuances follow the same line-obligation changes as recurring service periods
      await syncRecurringServicePeriodsForContractLine(trx, {
        tenant,
        contractLineId,
        sourceRunPrefix: 'contract_line_association_update',
      });
      await syncPrepaidBlockIssuancesForContractLine(trx, tenant, contractLineId);
      return updated;
    });
  } catch (error) {
    console.error(`Error updating contract line ${contractLineId} for contract ${contractId}:`, error);
    const expected = contractActionErrorFrom(error, 'msp/contracts:errors.permissions.modifyLines');
    if (expected) {
      return expected;
    }
    throw error;
  }
});

export const updateContractLineRate = withAuth(async (
  user,
  { tenant },
  contractId: string,
  contractLineId: string,
  rate: number,
  billingTiming?: 'arrears' | 'advance',
  invoiceLineDescription?: string | null
): Promise<void | ContractActionError> => {
  try {
    const { knex } = await createTenantKnex();

    if (rate !== null && rate !== undefined && (!Number.isFinite(Number(rate)) || Number(rate) < 0)) {
      return actionError('Rate must be zero or greater.');
    }

    await knex.transaction(async (trx) => {
      await assertContractLineMutationAuthorized(trx, user, tenant, contractId, contractLineId);
      const kind = await repoUpdateContractLineRate(trx, tenant, contractId, contractLineId, rate, billingTiming, invoiceLineDescription);
      if (kind === 'template') return;
      // LEVERAGE: pattern line-obligation-sync — prepaid block issuances follow the same line-obligation changes as recurring service periods
      await syncRecurringServicePeriodsForContractLine(trx, {
        tenant,
        contractLineId,
        sourceRunPrefix: 'contract_line_rate_update',
      });
      await syncPrepaidBlockIssuancesForContractLine(trx, tenant, contractLineId);
    });
  } catch (error) {
    console.error(`Error updating contract line ${contractLineId} rate for contract ${contractId}:`, error);
    const expected = contractActionErrorFrom(error, 'msp/contracts:errors.permissions.modifyLines');
    if (expected) {
      return expected;
    }
    throw error;
  }
});

export const isContractLineAttached = withAuth(async (user, { tenant }, contractId: string, contractLineId: string): Promise<boolean | ContractActionError> => {
  try {
    await assertBillingPermission(user, tenant, 'read', 'check contract line associations');
    const { knex } = await createTenantKnex();

    return await repoIsContractLineAttached(knex, tenant, contractId, contractLineId);
  } catch (error) {
    console.error(`Error checking contract line ${contractLineId} association for contract ${contractId}:`, error);
    const expected = contractActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    throw error;
  }
});

export const createContract = withAuth(async (
  user,
  { tenant },
  contractData: Omit<IContract, 'contract_id' | 'tenant' | 'created_at' | 'updated_at'>
): Promise<IContract | ContractActionError> => {
  const { knex } = await createTenantKnex();

  try {
    await assertBillingPermission(user, tenant, 'create', 'create billing contracts');
    assertNoSystemManagedIdentityMutation(contractData as Record<string, unknown>, 'create');
    const {
      tenant: _ignoredTenant,
      is_system_managed_default: _ignoredSystemManagedMarker,
      ...safeContractData
    } = contractData as any;
    const created = await Contract.create(knex, tenant, safeContractData);
    const occurredAt = created.created_at ?? new Date().toISOString();
    await publishWorkflowEvent({
      eventType: 'CONTRACT_CREATED',
      payload: buildContractRecordCreatedPayload({
        contractId: created.contract_id,
        ownerClientId: created.owner_client_id,
        userId: user.user_id,
        occurredAt: new Date(occurredAt).toISOString(),
        status: created.status,
      }),
      ctx: {
        tenantId: tenant,
        occurredAt,
        actor: maybeUserActor(user),
      },
      idempotencyKey: `contract_created:${created.contract_id}:${occurredAt}`,
    });
    return created;
  } catch (error) {
    console.error('Error creating contract:', error);
    const expected = contractActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    throw error;
  }
});

export const updateContract = withAuth(async (
  user,
  { tenant },
  contractId: string,
  updateData: Partial<IContract>
): Promise<IContract | ContractActionError> => {
  const { knex } = await createTenantKnex();

  try {
    await assertBillingPermission(user, tenant, 'update', 'update billing contracts');
    assertNoSystemManagedIdentityMutation(updateData as Record<string, unknown>, 'update');

    // Attempt to load standard contract first; fall back to template
    const currentContract = await Contract.getById(knex, tenant, contractId);
    if (!currentContract) {
      const template = await ContractTemplateModel.getById(contractId, tenant);
      if (!template) {
        throw new ContractActionDomainError(`Contract ${contractId} not found`);
      }

      const templateUpdates: Partial<IContractTemplate> = {};

      if (typeof updateData.contract_name === 'string') {
        templateUpdates.template_name = updateData.contract_name;
      }
      if (updateData.contract_description !== undefined) {
        templateUpdates.template_description = updateData.contract_description ?? null;
      }
      if (typeof updateData.billing_frequency === 'string') {
        templateUpdates.default_billing_frequency = updateData.billing_frequency;
      }
      // The base currency is not changed here: relabelling goes through
      // updateContractTemplateCurrency, which also guards the per-currency price sets.
      if (updateData.status && ['draft', 'published', 'archived'].includes(updateData.status)) {
        templateUpdates.template_status = updateData.status as IContractTemplate['template_status'];
      }
      if (updateData.template_metadata !== undefined) {
        await validateTemplateDefaultDiscounts(knex, tenant, contractId, updateData.template_metadata);
        const metadata = updateData.template_metadata && typeof updateData.template_metadata === 'object'
          ? updateData.template_metadata as Record<string, unknown> : null;
        const terms = Array.isArray(metadata?.default_discounts) ? metadata.default_discounts : null;
        templateUpdates.template_metadata = metadata && terms
          ? { ...metadata, default_discounts: terms.map((term) => ({
              ...(term as Record<string, unknown>),
              template_discount_key: typeof (term as Record<string, unknown>).template_discount_key === 'string'
                ? (term as Record<string, unknown>).template_discount_key
                : randomUUID(),
            })) }
          : updateData.template_metadata ?? null;
      }

      if (Object.keys(templateUpdates).length === 0) {
        return mapTemplateToContract(template);
      }

      const updatedTemplate = await ContractTemplateModel.update(contractId, templateUpdates, tenant);
      return mapTemplateToContract(updatedTemplate);
    }

    // Client-scope gate: this update can take a renewal draft live, which re-owns the expiring
    // term's prepaid blocks and re-materializes its service periods for the owning client. A
    // subject that may not see that client may not do that to it.
    if (currentContract.owner_client_id) {
      const clientScope = await createClientScopeContext(knex, tenant, user);
      if (!await clientScope.permits('client', currentContract.owner_client_id)) {
        return permissionError(
          'Permission denied: Cannot update contracts for this client',
          'msp/contracts:errors.contract.clientScopeDenied',
        );
      }
    }

    try {
      return await updateContractHeaderWithEvents(knex, tenant, currentContract, updateData, user.user_id);
    } catch (error) {
      // Rule refusals are expected domain errors, surfaced to the UI as messages.
      if (error instanceof ContractUpdateError) {
        throw new ContractActionDomainError(error.message);
      }
      throw error;
    }
  } catch (error) {
    console.error('Error updating contract:', error);
    const expected = contractActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    throw error;
  }
});

export const checkContractHasInvoices = withAuth(async (user, { tenant }, contractId: string): Promise<boolean> => {
  await assertBillingPermission(user, tenant, 'read', 'check contract invoices');
  const { knex } = await createTenantKnex();

  return await Contract.hasInvoices(knex, tenant, contractId);
});

export const deleteContract = withAuth(async (user, { tenant }, contractId: string): Promise<void | ContractActionError> => {
  const { knex } = await createTenantKnex();

  try {
    await assertBillingPermission(user, tenant, 'delete', 'delete billing contracts');

    // Template branch, system-managed refusal, invoice guard, transactional delete and the
    // post-commit events are shared with the REST API (DELETE /api/v1/contracts/{id}).
    try {
      await deleteContractWithEvents(knex, tenant, contractId, user.user_id);
    } catch (error) {
      // NOT_FOUND / SYSTEM_MANAGED are domain refusals; HAS_INVOICES keeps its message so
      // contractActionErrorFrom maps it to the localized "has invoices" error.
      if (error instanceof ContractDeletionError && error.code !== 'HAS_INVOICES') {
        throw new ContractActionDomainError(error.message);
      }
      throw error;
    }
  } catch (error) {
    const expected = contractActionErrorFrom(error, 'msp/contracts:errors.permissions.deleteContracts');
    if (expected) {
      console.error('Error deleting contract:', error);
      return expected;
    }
    // Next masks messages thrown from server actions in production, which left the
    // operator with no reason. Return a keyed generic error; the ref ties it to the log.
    const ref = newSupportReference();
    console.error('Error deleting contract:', { ref, contractId }, error);
    return actionError(
      `Something went wrong deleting this contract. Quote reference ${ref} when contacting support.`,
      'msp/contracts:errors.contract.deleteFailed',
      { ref },
    );
  }
});

export const getContractLinesForContract = withAuth(async (user, { tenant }, contractId: string): Promise<any[] | ContractActionError> => {
  try {
    await assertBillingPermission(user, tenant, 'read', 'view contract lines');
    const { knex } = await createTenantKnex();

    return await Contract.getContractLines(knex, tenant, contractId);
  } catch (error) {
    console.error(`Error fetching contract lines for contract ${contractId}:`, error);
    const expected = contractActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    throw error;
  }
});

export interface IContractSummary {
  /** Active lines of a contract; every line of a template. */
  contractLineCount: number;
  /**
   * Lines that can bill (active) on the contract's OWN schedule. Zero means
   * every billing line follows the client's billing cycle, so the contract-level
   * billing frequency is a value the engine never reads. Inactive lines are
   * excluded on purpose: the engine's eligibility rule skips them, so they
   * generate no charge and describe no cadence.
   */
  billedContractCadenceLineCount: number;
  /** Lines that can bill (active) following the client's billing schedule. */
  billedClientCadenceLineCount: number;
  /**
   * Distinct `billing_frequency` of the billing lines on the contract's own
   * schedule. With the two counts and the owner's cycle this is what the
   * header's Billing Frequency stat is derived from: `contracts
   * .billing_frequency` is not the cadence anything is billed on.
   */
  billedContractCadenceFrequencies: string[];
  /** How many of the client-cadence lines bill on their billing profile's own cycle, and those cycles. */
  billedProfileCycleLineCount: number;
  billedProfileCycles: string[];
  totalClientAssignments: number;
  activeClientCount: number;
  poRequiredCount: number;
  poNumbers: string[];
  earliestStartDate: string | null;
  latestEndDate: string | null;
}

interface ContractAssignmentLookupOptions {
  includeTemplateAssignments?: boolean;
}

function contractAssignmentsQuery(
  db: ReturnType<typeof tenantDb>,
  contractId: string,
  { includeTemplateAssignments = false }: ContractAssignmentLookupOptions,
) {
  const query = db.table('client_contracts as cc');
  db.tenantJoin(query, 'contracts as co', 'cc.contract_id', 'co.contract_id');

  return query.where((match) => {
    match.where('cc.contract_id', contractId);
    if (includeTemplateAssignments) {
      match.orWhere('cc.template_contract_id', contractId);
    }
  });
}

export const getContractSummary = withAuth(async (
  user,
  { tenant },
  contractId: string,
  assignmentOptions: ContractAssignmentLookupOptions = {},
): Promise<IContractSummary | ContractActionError> => {
  try {
    await assertBillingPermission(user, tenant, 'read', 'view contract summary');
    const { knex } = await createTenantKnex();

    const templateRecord = await tenantScopedTable(knex, tenant, 'contract_templates')
      .where({ template_id: contractId })
      .first();

    let lineCountRaw: string | undefined;
    let billedContractCadenceLineCount = 0;
    let billedClientCadenceLineCount = 0;
    const billedContractCadenceFrequencies: string[] = [];
    let billedProfileCycleLineCount = 0;
    let billedProfileCycles: string[] = [];
    // The billed cadence is derived from the lines that can bill: an inactive
    // line generates no service period and no invoice item, so its frequency
    // must not turn an invoiced monthly contract into a "Mixed" header. The
    // configuration count above still reports every line.
    const countBilledCadenceRows = (rows: Array<{
      cadence_owner?: string | null;
      billing_frequency?: string | null;
      total?: number | string | null;
    }>): void => {
      for (const row of rows) {
        const total = Number(row.total ?? 0);
        if ((row.cadence_owner ?? 'client') === 'contract') {
          billedContractCadenceLineCount += total;
          const frequency = canonicalCadenceName(row.billing_frequency);
          if (frequency && !billedContractCadenceFrequencies.includes(frequency)) {
            billedContractCadenceFrequencies.push(frequency);
          }
        } else {
          billedClientCadenceLineCount += total;
        }
      }
    };
    if (templateRecord) {
      const templateLineCount = await tenantScopedTable(knex, tenant, 'contract_template_lines')
        .where({ template_id: contractId })
        .count('* as count')
        .first() as { count: string } | undefined;
      lineCountRaw = templateLineCount?.count;
      countBilledCadenceRows(await tenantScopedTable(knex, tenant, 'contract_template_lines')
        .where({ template_id: contractId, is_active: true })
        .groupBy('cadence_owner', 'billing_frequency')
        .select('cadence_owner', 'billing_frequency')
        .count({ total: 'template_line_id' }) as Array<{
          cadence_owner: string | null;
          billing_frequency: string | null;
          total: number | string;
        }>);
    } else {
      const result = await tenantScopedTable(knex, tenant, 'contract_lines')
        .where({ contract_id: contractId, is_active: true })
        .count('* as count')
        .first() as { count: string } | undefined;
      lineCountRaw = result?.count;
      countBilledCadenceRows(await tenantScopedTable(knex, tenant, 'contract_lines')
        .where({ contract_id: contractId, is_active: true })
        .groupBy('cadence_owner', 'billing_frequency')
        .select('cadence_owner', 'billing_frequency')
        .count({ total: 'contract_line_id' }) as Array<{
          cadence_owner: string | null;
          billing_frequency: string | null;
          total: number | string;
        }>);
      // A client-cadence line whose billing profile sets its own cycle bills on
      // that one, not on the client's.
      const cycleOverrides = await loadLineCycleOverrides(knex, tenant, {
        contractLineIds: await tenantScopedTable(knex, tenant, 'contract_lines')
          .where({ contract_id: contractId, is_active: true })
          .pluck('contract_line_id'),
      });
      billedProfileCycleLineCount = cycleOverrides.size;
      billedProfileCycles = [...new Set(cycleOverrides.values())];
    }

    const assignmentColumns = [
      'cc.client_contract_id',
      'cc.client_id',
      'cc.is_active',
      'cc.start_date',
      'cc.end_date',
      'cc.po_required',
      'cc.po_number',
      'co.status as contract_status',
    ];

    const assignmentsRaw = await contractAssignmentsQuery(tenantDb(knex, tenant), contractId, assignmentOptions)
      .select(assignmentColumns);

    const assignments = (assignmentsRaw as any[]).map((assignment: any) => ({
      ...assignment,
      po_required: Boolean(assignment.po_required),
    }));

    const totalAssignments = new Set(assignments.map((assignment) => assignment.client_contract_id)).size;
    const tenantToday = await getTenantLocalToday(knex, tenant);
    // Only assignments billing now contribute to the active count.
    const activeAssignments = assignments.filter((assignment) =>
      deriveClientContractStatus({
        now: tenantToday,
        isActive: Boolean(assignment.is_active),
        startDate: assignment.start_date,
        endDate: assignment.end_date,
        contractStatus: assignment.contract_status,
      }) === 'active'
    );
    const activeClientCount = assignmentOptions.includeTemplateAssignments
      ? new Set(activeAssignments.map((assignment) => assignment.client_id)).size
      : activeAssignments.length;
    const poRequiredAssignments = assignments.filter((assignment) => assignment.po_required).length;

    const poNumbers = Array.from(
      new Set(
        assignments
          .map((assignment) => assignment.po_number)
          .filter((poNumber): poNumber is string => Boolean(poNumber))
      )
    );

    const startDates = assignments
      .map((assignment) => assignment.start_date)
      .filter((value): value is string => Boolean(value))
      .sort();

    const endDates = assignments
      .map((assignment) => assignment.end_date)
      .filter((value): value is string => Boolean(value))
      .sort();

    return {
      contractLineCount: Number(lineCountRaw ?? 0),
      billedContractCadenceLineCount,
      billedClientCadenceLineCount,
      billedContractCadenceFrequencies,
      billedProfileCycleLineCount,
      billedProfileCycles,
      totalClientAssignments: totalAssignments,
      activeClientCount,
      poRequiredCount: poRequiredAssignments,
      poNumbers,
      earliestStartDate: startDates[0] ?? null,
      latestEndDate: endDates.length > 0 ? endDates[endDates.length - 1] : null,
    };
  } catch (error) {
    console.error(`Error computing summary for contract ${contractId}:`, error);
    const expected = contractActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    throw error;
  }
});

export const getContractAssignments = withAuth(async (
  user,
  { tenant },
  contractId: string,
  assignmentOptions: ContractAssignmentLookupOptions = {},
): Promise<IContractAssignmentSummary[] | ContractActionError> => {
  try {
    await assertBillingPermission(user, tenant, 'read', 'view contract assignments');
    const { knex } = await createTenantKnex();

    const selection = [
      'cc.client_contract_id',
      'cc.client_id',
      'cc.start_date',
      'cc.end_date',
      'cc.renewal_mode',
      'cc.notice_period_days',
      'cc.renewal_term_months',
      'cc.use_tenant_renewal_defaults',
      'cc.decision_due_date',
      'cc.is_active',
      'cc.tenant',
      'c.client_name',
      'dbs.default_renewal_mode as tenant_default_renewal_mode',
      'dbs.default_notice_period_days as tenant_default_notice_period_days',
      'cc.po_required',
      'cc.po_number',
      'cc.po_amount',
      'cc.credit_drawdown_opt_out',
      'cc.renewal_ticket_board_id',
      'cc.renewal_ticket_status_id',
      'cc.billing_profile_id',
      'bp.name as billing_profile_name',
      'co.status as contract_status',
      'co.currency_code as contract_currency_code',
    ];

    const facade = tenantDb(knex, tenant);
    const query = contractAssignmentsQuery(facade, contractId, assignmentOptions);
    facade.tenantJoin(query, 'clients as c', 'cc.client_id', 'c.client_id', { type: 'left' });
    facade.tenantJoin(query, 'default_billing_settings as dbs', 'cc.tenant', 'dbs.tenant', { type: 'left' });
    // Which billing profile this assignment bills — the field that decides
    // where its charges land, so the contract has to be able to state it.
    facade.tenantJoin(query, 'client_billing_profiles as bp', 'cc.billing_profile_id', 'bp.billing_profile_id', { type: 'left' });

    const rows = await query
      .select(selection)
      .orderBy('cc.start_date', 'asc');

    const tenantToday = await getTenantLocalToday(knex, tenant);
    return rows.map((row: any) => {
      const renewalMode =
        row.renewal_mode === 'none' || row.renewal_mode === 'manual' || row.renewal_mode === 'auto'
          ? row.renewal_mode
          : undefined;
      const tenantDefaultRenewalMode =
        row.tenant_default_renewal_mode === 'none' ||
        row.tenant_default_renewal_mode === 'manual' ||
        row.tenant_default_renewal_mode === 'auto'
          ? row.tenant_default_renewal_mode
          : 'manual';
      const useTenantRenewalDefaults = row.use_tenant_renewal_defaults !== false;

      const noticePeriodRaw =
        typeof row.notice_period_days === 'string' ? Number(row.notice_period_days) : row.notice_period_days;
      const tenantDefaultNoticeRaw =
        typeof row.tenant_default_notice_period_days === 'string'
          ? Number(row.tenant_default_notice_period_days)
          : row.tenant_default_notice_period_days;
      const renewalTermRaw =
        typeof row.renewal_term_months === 'string' ? Number(row.renewal_term_months) : row.renewal_term_months;

      const noticePeriodDays =
        Number.isInteger(noticePeriodRaw) && Number(noticePeriodRaw) >= 0
          ? Number(noticePeriodRaw)
          : undefined;
      const tenantDefaultNoticePeriodDays =
        Number.isInteger(tenantDefaultNoticeRaw) && Number(tenantDefaultNoticeRaw) >= 0
          ? Number(tenantDefaultNoticeRaw)
          : 30;

      const renewalTermMonths =
        Number.isInteger(renewalTermRaw) && Number(renewalTermRaw) > 0
          ? Number(renewalTermRaw)
          : undefined;

      return {
        client_contract_id: row.client_contract_id,
        client_id: row.client_id,
        client_name: row.client_name ?? null,
        billing_profile_id: row.billing_profile_id ?? null,
        billing_profile_name: row.billing_profile_name ?? null,
        assignment_status: deriveClientContractStatus({
          now: tenantToday,
          isActive: Boolean(row.is_active),
          startDate: row.start_date,
          endDate: row.end_date,
          contractStatus: row.contract_status,
        }),
        start_date: row.start_date ?? null,
        end_date: row.end_date ?? null,
        renewal_mode: renewalMode,
        notice_period_days: noticePeriodDays,
        renewal_term_months: renewalTermMonths,
        use_tenant_renewal_defaults: useTenantRenewalDefaults,
        renewal_ticket_board_id: row.renewal_ticket_board_id ?? null,
        renewal_ticket_status_id: row.renewal_ticket_status_id ?? null,
        effective_renewal_mode: useTenantRenewalDefaults
          ? tenantDefaultRenewalMode
          : renewalMode ?? tenantDefaultRenewalMode,
        effective_notice_period_days: useTenantRenewalDefaults
          ? tenantDefaultNoticePeriodDays
          : noticePeriodDays ?? tenantDefaultNoticePeriodDays,
        decision_due_date: row.decision_due_date ? new Date(row.decision_due_date).toISOString().split('T')[0] : null,
        is_active: row.is_active ?? false,
        po_required: Boolean(row.po_required),
        po_number: row.po_number,
        po_amount: row.po_amount,
        currency_code: row.contract_currency_code ?? null,
        credit_drawdown_opt_out: row.credit_drawdown_opt_out === true ? true : (row.credit_drawdown_opt_out === false ? false : null),
        tenant: row.tenant,
      };
    });
  } catch (error) {
    console.error(`Error fetching assignments for contract ${contractId}:`, error);
    const expected = contractActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    throw error;
  }
});

/**
 * Contract line overview with services for display in the contract overview
 */
export interface IContractLineOverview {
  contract_line_id: string;
  contract_line_name: string;
  /** False for a line that was removed: it stays listed, but nothing bills it and no total counts it. */
  is_active: boolean;
  contract_line_type: 'Fixed' | 'Hourly' | 'Usage';
  /** Derived label kind ('PrepaidBlock' for Hourly lines with a block config); the stored type is untouched. */
  display_kind?: string;
  billing_frequency: string;
  /** 'client' lines bill once per client billing period, whatever `billing_frequency` says. */
  cadence_owner?: 'client' | 'contract';
  /** Effective timing (Hourly/Usage always resolve to arrears); never the raw column. */
  billing_timing: 'advance' | 'arrears';
  base_rate: number | null;  // For fixed lines - in cents
  /**
   * Effective recurring amount of one billing period (cents) for a Fixed line
   * that holds product members, computed by the shared contract valuation so
   * the header can never disagree with the contract total. A zero line rate is
   * a historical placeholder, not a price, so `base_rate` must not be printed
   * for such a line. Null when the line has no product members (the line's own
   * `base_rate` is then the amount) and for templates.
   */
  recurring_amount: number | null;
  /** The cycle the line bills on when its billing profile sets one; otherwise the client's applies. */
  profile_billing_cycle?: string | null;
  display_order: number;
  services: {
    service_id: string;
    service_name: string;
    billing_method: string;
    /** Catalog item kind ('product' members are billed quantity x rate, never as a bundle share). */
    item_kind: string | null;
    custom_rate: number | null;  // In cents
    /**
     * Fixed-allocation quantity. Always null for Usage lines: usage billing is
     * record-driven (only usage_tracking records/period totals create charges),
     * so any legacy configured quantity is inert audit metadata that must never
     * be presented as billable.
     */
    quantity: number | null;
    /**
     * Legacy stored quantity for Usage services, kept visible as non-billing
     * reference data ("Previously configured quantity — not used for billing").
     * Null when the Usage service has no stored legacy quantity. For Fixed
     * lines this mirrors `quantity`; the UI only renders it for Usage lines.
     */
    previouslyConfiguredQuantity: number | null;
    unit_of_measure: string | null;
    /** Service configuration identity, needed to act on this row (null for template rows). */
    config_id: string | null;
    /**
     * Explicit fixed pricing basis: 'unit' bills quantity × unit rate as
     * recurring seats, 'bundle'/null keeps the legacy line-total semantics
     * where the quantity is only an allocation.
     */
    pricing_basis: 'unit' | 'bundle' | null;
    /** Explicit usage measurement mode; null (legacy) reads as additive entries. */
    measurement_mode: 'additive' | 'period_total' | null;
    /** Unit rate in cents for unit-priced fixed services, else null. */
    unit_rate: number | null;
  }[];
}

/**
 * Complete contract overview data for at-a-glance display
 */
export interface IContractOverview {
  contractLines: IContractLineOverview[];
  totalEstimatedMonthlyValue: number | null;  // In cents, null if not calculable
  serviceCount: number;
  hasHourlyServices: boolean;
  hasUsageServices: boolean;
  hasFixedServices: boolean;
  currencyCode: string;  // ISO currency code (e.g., 'USD', 'AUD')
  /** Owning client for contract-backed overviews (null for templates); lets usage deep links prefill the client filter. */
  clientId: string | null;
  /** `clients.billing_cycle` of that client: the cadence client-cadence lines really bill on. */
  clientBillingCycle: string | null;
  /**
   * Which billing profile(s) bill this contract, its payment terms, and where
   * each value comes from. Resolved live (never stored); null for templates.
   */
  billingTrace: ContractBillingTrace | null;
}

function currentCalendarDate(): string {
  return new Date().toISOString().slice(0, 10);
}

/** Today, or the earliest assignment start when the contract has not started yet. */
async function resolveContractDisplayDate(knex: Knex, tenant: string, contractId: string): Promise<string> {
  const today = currentCalendarDate();
  const row = await tenantScopedTable(knex, tenant, 'client_contracts')
    .where({ contract_id: contractId })
    .orderBy('start_date', 'asc')
    .first('start_date');
  const start = row?.start_date ? toPlainDate(row.start_date).toString() : null;
  return start && start > today ? start : today;
}

/**
 * Get comprehensive contract overview including contract lines, services, and estimated value
 */
export const getContractOverview = withAuth(async (user, { tenant }, contractId: string): Promise<IContractOverview | ContractActionError> => {
  try {
    await assertBillingPermission(user, tenant, 'read', 'view contract overview');
    const { knex } = await createTenantKnex();

    // Check if this is a template contract
    const templateRecord = await tenantScopedTable(knex, tenant, 'contract_templates')
      .where({ template_id: contractId })
      .first();

    const isTemplate = Boolean(templateRecord);

    // Templates carry their own base currency; contracts have theirs.
    let currencyCode = templateRecord?.currency_code ?? 'USD';
    let clientId: string | null = null;
    if (!isTemplate) {
      const contractRecord = await tenantScopedTable(knex, tenant, 'contracts')
        .where({ contract_id: contractId })
        .select('currency_code', 'owner_client_id')
        .first();
      if (contractRecord?.currency_code) {
        currencyCode = contractRecord.currency_code;
      }
      clientId = contractRecord?.owner_client_id ?? null;
      if (clientId) {
        const clientScope = await createClientScopeContext(knex, tenant, user);
        if (!await clientScope.permits('client', clientId)) {
          return permissionError(
            'Permission denied: Cannot view contracts for this client',
            'msp/contracts:errors.contract.clientScopeDenied',
          );
        }
      }
    }

    // A contract that has not started yet is shown as it will first bill: a rate
    // saved before the start is effective from the start, not from today.
    const displayDate = isTemplate
      ? currentCalendarDate()
      : await resolveContractDisplayDate(knex, tenant, contractId);

    let contractLines: IContractLineOverview[] = [];
    // The date each line's rate is read at; its amount is valued at the same one.
    const priceDateByLine = new Map<string, string>();

    if (isTemplate) {
      // Get template lines with their services
      const facade = tenantDb(knex, tenant);
      const lineQuery = facade.table('contract_template_lines as ctl');
      facade.tenantJoin(lineQuery, 'contract_template_line_fixed_config as tfc', 'ctl.template_line_id', 'tfc.template_line_id', { type: 'left' });

      const lines = await lineQuery
        .where({ 'ctl.template_id': contractId })
        .select([
          'ctl.template_line_id as contract_line_id',
          'ctl.template_line_name as contract_line_name',
          'ctl.line_type as contract_line_type',
          'ctl.billing_frequency',
          'ctl.cadence_owner',
          'ctl.billing_timing',
          'ctl.display_order',
          'tfc.base_rate'
        ])
        .orderBy('ctl.display_order', 'asc');

      // Get services for each line
      for (const line of lines) {
        const serviceQuery = facade.table('contract_template_line_services as ctls');
        facade.tenantJoin(serviceQuery, 'service_catalog as s', 'ctls.service_id', 's.service_id', { type: 'left' });

        const services = await serviceQuery
          .where({ 'ctls.template_line_id': line.contract_line_id })
          .select([
            'ctls.service_id',
            's.service_name',
            's.billing_method',
            's.item_kind',
            'ctls.custom_rate',
            'ctls.quantity'
          ]);

        // Get service configurations for rates
        const configs = await tenantScopedTable(knex, tenant, 'contract_template_line_service_configuration as config')
          .where({ 'config.template_line_id': line.contract_line_id })
          .select(['config.config_id', 'config.service_id', 'config.custom_rate', 'config.quantity']);

        const configMap = new Map<string, any>((configs as any[]).map((c: any) => [c.service_id, c]));

        // Per-seat services carry their basis (and an optional default unit
        // rate) in the template fixed-config row; a bundle service has a
        // 'bundle' row or none.
        const templateConfigIds = (configs as any[]).map((c: any) => c.config_id).filter(Boolean);
        const templateFixedRows = templateConfigIds.length > 0
          ? await tenantScopedTable(knex, tenant, 'contract_template_line_service_fixed_config')
              .whereIn('config_id', templateConfigIds)
              .select(['config_id', 'pricing_basis', 'base_rate'])
          : [];
        const templateFixedByConfig = new Map<string, any>(
          (templateFixedRows as any[]).map((row: any) => [row.config_id, row]),
        );

        contractLines.push({
          contract_line_id: line.contract_line_id,
          contract_line_name: line.contract_line_name,
          is_active: true,
          contract_line_type: (line.contract_line_type || 'Fixed') as 'Fixed' | 'Hourly' | 'Usage',
          billing_frequency: line.billing_frequency || 'monthly',
          cadence_owner: line.cadence_owner ?? 'client',
          billing_timing: resolveEffectiveBillingTiming(line.contract_line_type || 'Fixed', line.billing_timing),
          base_rate: line.base_rate ? Number(line.base_rate) : null,
          recurring_amount: null,
          display_order: line.display_order ?? 0,
          services: (services as any[]).map((svc: any) => {
            const config = configMap.get(svc.service_id);
            const templateFixed = templateFixedByConfig.get(config?.config_id);
            const isUnitTemplateService = templateFixed?.pricing_basis === 'unit';
            return {
              service_id: svc.service_id,
              service_name: svc.service_name || 'Unknown Service',
              billing_method: svc.billing_method || 'fixed',
              item_kind: svc.item_kind ?? null,
              custom_rate: config?.custom_rate ? Number(config.custom_rate) : (svc.custom_rate ? Number(svc.custom_rate) : null),
              // Usage lines bill recorded usage only; legacy configured
              // quantities are audit metadata and must not read as billable.
              quantity: line.contract_line_type === 'Usage' ? null : (config?.quantity ?? svc.quantity ?? 1),
              previouslyConfiguredQuantity:
                line.contract_line_type === 'Usage'
                  ? (config?.quantity ?? svc.quantity ?? null)
                  : null,
              unit_of_measure: null,
              // Template lines carry a pricing basis only for per-seat fixed
              // services; everything else resolves to legacy semantics until a
              // contract line is authored from them. A null unit rate means
              // the contract will use the catalog price in its own currency.
              config_id: config?.config_id ?? null,
              pricing_basis: isUnitTemplateService ? 'unit' : null,
              measurement_mode: null,
              unit_rate: isUnitTemplateService && templateFixed?.base_rate != null
                ? Number(templateFixed.base_rate)
                : null
            };
          })
        });
      }
    } else {
      // Get regular contract lines with their services
      // Note: For regular contracts, custom_rate is stored directly on contract_lines table
      const facade = tenantDb(knex, tenant);
      const lines = await facade.table('contract_lines as cl')
        .where({ 'cl.contract_id': contractId })
        .select([
          'cl.contract_line_id',
          'cl.contract_line_name',
          'cl.is_active',
          'cl.contract_line_type',
          'cl.billing_frequency',
          'cl.cadence_owner',
          'cl.billing_timing',
          'cl.display_order',
          'cl.custom_rate as base_rate'
        ])
        .orderBy('cl.display_order', 'asc');

      // Get services for each line
      for (const line of lines) {
        const serviceQuery = facade.table('contract_line_services as cls');
        facade.tenantJoin(serviceQuery, 'service_catalog as s', 'cls.service_id', 's.service_id', { type: 'left' });

        const services = await serviceQuery
          .where({ 'cls.contract_line_id': line.contract_line_id })
          .select([
            'cls.service_id',
            's.service_name',
            's.billing_method',
            's.unit_of_measure',
            's.item_kind',
            's.default_rate'
          ]);

        // Get service configurations for rates
        const configs = await tenantScopedTable(knex, tenant, 'contract_line_service_configuration as config')
          .where({ 'config.contract_line_id': line.contract_line_id })
          .select([
            'config.config_id',
            'config.service_id',
            'config.custom_rate',
            'config.quantity',
            'config.configuration_type',
          ]);

        const configMap = new Map<string, any>((configs as any[]).map((c: any) => [c.service_id, c]));

        // Explicit billing semantics per configuration. They decide how this
        // row must read: a unit-priced fixed member is a recurring seat count
        // billed at a unit rate, a bundle member's quantity is only an
        // allocation, and a usage member states its measurement mode. Legacy
        // rows have no value and keep their legacy meaning.
        const configIds = (configs as any[]).map((c: any) => c.config_id).filter(Boolean);
        const fixedSemantics = configIds.length > 0
          ? await tenantScopedTable(knex, tenant, 'contract_line_service_fixed_config')
              .whereIn('config_id', configIds)
              .select(['config_id', 'pricing_basis', 'base_rate'])
          : [];
        const usageSemantics = configIds.length > 0
          ? await tenantScopedTable(knex, tenant, 'contract_line_service_usage_config')
              .whereIn('config_id', configIds)
              .select(['config_id', 'measurement_mode'])
          : [];
        const fixedSemanticsMap = new Map<string, any>(
          (fixedSemantics as any[]).map((row: any) => [row.config_id, row]),
        );
        const usageSemanticsMap = new Map<string, any>(
          (usageSemantics as any[]).map((row: any) => [row.config_id, row]),
        );

        const itemKindByService = new Map<string, string | null>(
          (services as any[]).map((svc: any) => [svc.service_id, svc.item_kind ?? null]),
        );

        // Unit pricing follows the Contract lines tab: the first service boundary
        // for a line that has never billed, otherwise the contract's display date.
        const asOf = await resolveUnitPricingViewDate({
          trx: knex as Knex.Transaction,
          tenant,
          contractLineId: line.contract_line_id,
          asOf: displayDate,
        });
        priceDateByLine.set(line.contract_line_id, asOf);
        // Configuration IDs whose displayed quantity/rate reflect the effective
        // revision-aware values rather than frozen columns.
        const effectiveUnitConfigIds = new Set<string>();
        // Configuration IDs whose effective revision switched to catalog
        // inheritance: a stale configuration custom_rate must not resurface.
        const catalogPolicyConfigIds = new Set<string>();
        for (const config of configs as any[]) {
          const fixed = fixedSemanticsMap.get(config.config_id);
          const itemKind = itemKindByService.get(config.service_id) ?? null;
          // Products and explicitly unit-priced services share the revision
          // store, so both can read the effective quantity/price for asOf.
          const kind = fixed?.pricing_basis === 'unit' ? 'service' : itemKind === 'product' ? 'product' : null;
          if (kind) {
            const effective = await resolveEffectiveRecurringUnitPricingInTransaction({
              trx: knex as Knex.Transaction,
              tenant,
              contractLineId: line.contract_line_id,
              serviceId: config.service_id,
              configId: config.config_id,
              kind,
              boundary: asOf,
            });
            // Unit services keep their existing baseline read. Untouched
            // products must keep their legacy display, so a product is only
            // restated when an operator has actually scheduled a revision.
            const applyEffective = kind === 'service' || effective.source === 'revision';
            if (applyEffective) {
              config.quantity = effective.quantity;
              if (fixed) {
                fixed.base_rate = effective.pricePolicy === 'override' ? effective.unitRateCents : null;
              }
              effectiveUnitConfigIds.add(config.config_id);
              if (effective.pricePolicy === 'catalog') {
                catalogPolicyConfigIds.add(config.config_id);
              }
            }
          }
          if (config.configuration_type === 'Usage') {
            const revision = await resolveUsageMeasurementRevision(knex, tenant, config.config_id, asOf);
            if (revision) usageSemanticsMap.set(config.config_id, revision);
          }
        }

        // A unit service with no stored unit rate (or a catalog-policy
        // revision) follows the catalog price in the contract currency. Resolve
        // it with the same shared chain the invoice and the monthly valuation
        // use, so the row reads quantity x rate = amount and cannot show a
        // blank or stale rate for what the client is actually billed.
        const catalogRateByConfig = new Map<string, number | null>();
        const inheritingUnitConfigs = (configs as any[]).filter((config: any) => {
          const fixed = fixedSemanticsMap.get(config.config_id);
          const isProduct = itemKindByService.get(config.service_id) === 'product';
          // A product is always quantity x rate (the engine never reads its
          // pricing_basis), and its fixed base_rate is never a unit rate.
          const unitValued = isProduct || fixed?.pricing_basis === 'unit' || effectiveUnitConfigIds.has(config.config_id);
          if (!unitValued) return false;
          return catalogPolicyConfigIds.has(config.config_id)
            || ((isProduct || fixed?.base_rate == null) && config.custom_rate == null);
        });
        if (inheritingUnitConfigs.length > 0) {
          const inheritingServiceIds = inheritingUnitConfigs.map((config: any) => config.service_id);
          const catalogPrices = (await tenantScopedTable(knex, tenant, 'service_prices')
            .whereIn('service_id', inheritingServiceIds)
            .select('price_id', 'service_id', 'currency_code', 'rate', 'effective_date', 'created_at')) as ServicePriceRateRow[];
          const defaultRateByService = new Map<string, number | null>(
            (services as any[]).map((svc: any) => [svc.service_id, svc.default_rate ?? null]),
          );
          const tenantSettings = await tenantScopedTable(knex, tenant, 'default_billing_settings')
            .select('default_currency_code')
            .first();
          for (const config of inheritingUnitConfigs) {
            const resolved = resolveMemberRate(
              {
                period: { start: asOf, end: asOf },
                currency: currencyCode,
                revisions: [],
                catalogPrices,
                tenantDefaultCurrency: (tenantSettings as any)?.default_currency_code ?? 'USD',
              },
              {
                service_id: config.service_id,
                config_id: config.config_id,
                configuration_quantity: config.quantity,
                configuration_custom_rate: null,
                service_base_rate: null,
                default_rate: defaultRateByService.get(config.service_id) ?? null,
                pricing_basis: 'unit',
                item_kind: itemKindByService.get(config.service_id) ?? null,
              },
            );
            catalogRateByConfig.set(config.config_id, resolved.rateCents);
          }
        }

        contractLines.push({
          contract_line_id: line.contract_line_id,
          contract_line_name: line.contract_line_name,
          is_active: line.is_active === true,
          contract_line_type: (line.contract_line_type || 'Fixed') as 'Fixed' | 'Hourly' | 'Usage',
          billing_frequency: line.billing_frequency || 'monthly',
          cadence_owner: line.cadence_owner ?? 'client',
          billing_timing: resolveEffectiveBillingTiming(line.contract_line_type || 'Fixed', line.billing_timing),
          base_rate: line.base_rate ? Number(line.base_rate) : null,
          recurring_amount: null,
          display_order: line.display_order ?? 0,
          services: (services as any[]).map((svc: any) => {
            const config = configMap.get(svc.service_id);
            const semantics = fixedSemanticsMap.get(config?.config_id);
            const isScheduledUnit = effectiveUnitConfigIds.has(config?.config_id);
            const isCatalogPolicy = catalogPolicyConfigIds.has(config?.config_id);
            const isProduct = svc.item_kind === 'product';
            const isUnitValued = semantics?.pricing_basis === 'unit' || isScheduledUnit || isProduct;
            return {
              service_id: svc.service_id,
              service_name: svc.service_name || 'Unknown Service',
              billing_method: svc.billing_method || 'fixed',
              item_kind: svc.item_kind ?? null,
              custom_rate: config?.custom_rate ? Number(config.custom_rate) : null,
              // Usage lines bill recorded usage only; legacy configured
              // quantities are audit metadata and must not read as billable.
              quantity: config?.configuration_type === 'Usage' ? null : (config?.quantity ?? 1),
              previouslyConfiguredQuantity:
                config?.configuration_type === 'Usage'
                  ? (config?.quantity ?? null)
                  : null,
              unit_of_measure: svc.unit_of_measure || null,
              config_id: config?.config_id ?? null,
              pricing_basis: semantics?.pricing_basis ?? (isScheduledUnit ? 'unit' : null),
              measurement_mode: usageSemanticsMap.get(config?.config_id)?.measurement_mode ?? null,
              // A catalog-policy revision inherits the catalog price; do not
              // fall back to a stale configuration custom_rate.
              unit_rate: !isUnitValued
                ? null
                : catalogRateByConfig.has(config?.config_id)
                  ? catalogRateByConfig.get(config?.config_id) ?? null
                  : (semantics?.base_rate != null && !isProduct
                      ? Number(semantics.base_rate)
                      : (config?.custom_rate != null ? Number(config.custom_rate) : null))
            };
          })
        });
      }
    }

    // Derived label kind so the overview labels Prepaid Block lines correctly.
    const overviewDisplayKinds = await (isTemplate ? resolveTemplateLineDisplayKinds : resolveContractLineDisplayKinds)(
      knex,
      tenant,
      contractLines.map((line) => ({ contract_line_id: line.contract_line_id, contract_line_type: line.contract_line_type })),
    );
    for (const line of contractLines) {
      line.display_kind = overviewDisplayKinds.get(line.contract_line_id) ?? line.contract_line_type;
    }

    // Calculate totals
    const activeLines = contractLines.filter((line) => line.is_active);
    const serviceCount = activeLines.reduce((acc, line) => acc + line.services.length, 0);
    const hasFixedServices = activeLines.some(line => line.contract_line_type === 'Fixed');
    const hasHourlyServices = activeLines.some(line => line.contract_line_type === 'Hourly');
    const hasUsageServices = activeLines.some(line => line.contract_line_type === 'Usage' || line.services.some(service => service.measurement_mode != null));

    // Calculate estimated monthly value: fixed lines only (mixed contracts
    // show the fixed portion; hourly/usage revenue is variable).
    // A contract whose every line was removed bills nothing, which is zero, not "variable".
    let totalEstimatedMonthlyValue: number | null = contractLines.length > 0 && activeLines.length === 0 ? 0 : null;

    if (!isTemplate && contractLines.length > 0) {
      const cycleOverrides = await loadLineCycleOverrides(knex, tenant, {
        contractLineIds: contractLines.map((line) => line.contract_line_id),
      });
      for (const line of contractLines) {
        line.profile_billing_cycle = cycleOverrides.get(line.contract_line_id) ?? null;
      }
    }

    // A cadence Prepaid Block lives on an Hourly line but bills a fixed fee every period, so a
    // contract with only such lines still has a fixed monthly value.
    const contractValues = !isTemplate && (hasFixedServices || hasHourlyServices)
      ? await getContractMonthlyFixedValuesByContract(knex, tenant, [contractId], displayDate, priceDateByLine)
      : null;
    if (contractValues && (hasFixedServices || contractValues.get(contractId)?.hasCadencePrepaidBlock)) {
      // Real contracts use the canonical shared valuation so the overview,
      // contract reports, and the summary MRR cannot disagree: unit-priced
      // lines are quantity × unit rate (revision-aware), bundles keep their
      // line rate, and every line is cadence-normalized.
      totalEstimatedMonthlyValue = contractValues.get(contractId)?.monthlyValueCents ?? 0;
      // Every Fixed line's header amount comes from the same valuation as the
      // total, so the two cannot disagree: a line under an active pricing
      // schedule bills the scheduled rate, and a line holding product members
      // bills quantity x rate (a line `custom_rate` of 0 is a legacy
      // placeholder and must not be printed).
      const linePeriodCents = contractValues.get(contractId)?.linePeriodCentsByLine;
      for (const line of contractLines) {
        if (line.contract_line_type !== 'Fixed') continue;
        line.recurring_amount = linePeriodCents?.get(line.contract_line_id) ?? null;
      }
    } else if (hasFixedServices) {
      // Templates have no contract rows for the shared valuation; keep the
      // template-line normalization. Per-seat members add quantity × default
      // unit rate when the template states one (an empty rate follows the
      // catalog in the contract currency, so it cannot be valued here).
      const toMonthly = (amount: number, frequency: string | undefined) => {
        if (frequency === 'weekly') return amount * 4.33;
        if (frequency === 'quarterly') return amount / 3;
        if (frequency === 'semi-annually' || frequency === 'semi_annually') return amount / 6;
        if (frequency === 'annually') return amount / 12;
        return amount;
      };
      totalEstimatedMonthlyValue = contractLines
        .filter(line => line.contract_line_type === 'Fixed')
        .reduce((acc, line) => {
          const unitAmount = line.services.reduce((sum, service) => {
            if (service.pricing_basis !== 'unit' || service.unit_rate == null) return sum;
            return sum + Math.ceil(Number(service.quantity ?? 0) * Math.ceil(service.unit_rate));
          }, 0);
          const bundleAmount = line.base_rate !== null ? line.base_rate : 0;
          return acc + toMonthly(bundleAmount + unitAmount, line.billing_frequency);
        }, 0);
    }

    return {
      contractLines,
      totalEstimatedMonthlyValue,
      serviceCount,
      hasFixedServices,
      hasHourlyServices,
      hasUsageServices,
      currencyCode,
      clientId,
      clientBillingCycle: await getClientBillingCycle(knex, tenant, clientId),
      // Same engine functions the invoice uses; a template has no client to bill.
      billingTrace: isTemplate
        ? null
        : await loadContractBillingTrace(knex, tenant, {
            contractId,
          }),
    };
  } catch (error) {
    console.error(`Error fetching contract overview for ${contractId}:`, error);
    const expected = contractActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    throw error;
  }
});
