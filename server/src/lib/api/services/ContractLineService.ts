import { assertMspResourcePermission, MspPermissionError } from '@alga-psa/authorization/rbac';
import { authorizeMembershipWrite, lockMembershipTarget } from '@alga-psa/billing/lib/billing/contractLineMembership';
import { lockTenantBilling } from '@alga-psa/shared/billingClients/billingMutationLock';
/**
 * Contract Line Service
 * Comprehensive service layer for contract line operations with validation, business logic, and API integration
 */

import { assertContractLineClientScope, assertContractClientScope } from '@alga-psa/billing/lib/billing/contractLineClientScope';
import { Knex } from 'knex';
import { BaseService, ServiceContext, ListResult, tenantDb } from '@alga-psa/db';
import { withTransaction } from '@alga-psa/db';
import { IContractLine, IContractLineFixedConfig, IBucketUsage } from 'server/src/interfaces/billing.interfaces';
import { IContract, IContractLineMapping, IClientContract } from 'server/src/interfaces/contract.interfaces';
import { IContractLineServiceConfiguration } from 'server/src/interfaces/contractLineServiceConfiguration.interfaces';
import { IService } from 'server/src/interfaces/billing.interfaces';
import type { IContractLinePreset } from '@alga-psa/types';
import { v4 as uuidv4 } from 'uuid';
import { cloneTemplateContractLine } from '@alga-psa/billing/lib/billing/utils/templateClone';
import {
  legacyCloneAmountReader,
  resolveTemplateAmountsForContract,
} from '@alga-psa/shared/billingClients/templateAmounts';
import {
  upsertContractLinePrepaidBlockInTransaction,
  removeContractLinePrepaidBlockInTransaction,
} from '@alga-psa/billing/services/prepaidBlockConfigService';
import { getFixedServiceBasisIssue, isUnitFixedService } from '@alga-psa/billing/lib/fixedServiceBasis';
import { assertProtectedContractLineCadenceUnchanged } from '@alga-psa/billing/lib/billing/contractLineUpdate';

// Import existing models and actions for integration
import ContractLine from '@alga-psa/billing/models/contractLine';
import ContractLineFixedConfig from '@alga-psa/billing/models/contractLineFixedConfig';
import ContractLinePreset from '@alga-psa/billing/models/contractLinePreset';
import ContractLinePresetFixedConfig from '@alga-psa/billing/models/contractLinePresetFixedConfig';
import ContractLinePresetService from '@alga-psa/billing/models/contractLinePresetService';
import {
  captureCopiedLineAnalytics,
  ContractLinePresetDomainError,
  copyPresetToContractLineInTransaction,
  type ContractLineCopiedAnalytics,
  type ContractLinePresetCopyOverrides,
} from '@alga-psa/billing/services/contractLinePresetCopyService';
import {
  BillingEngine,
  ContractLineServiceConfigurationService,
  ContractTemplateLineNotFoundError,
  ContractTemplateLineValidationError,
  MidPeriodTrueUpError,
  fetchContractTemplateById,
  fetchContractTemplateLineById,
  fetchContractTemplates,
  updateContractTemplateLineInTransaction,
  type CanonicalContractTemplateLine,
  type ContractTemplateRecord,
  type ContractTemplateWithLines,
} from '@alga-psa/billing/services';
import { publishUnregisteredEventType } from 'server/src/lib/eventBus/publishers';
import {
  addContractLine as repositoryAddContractLine,
  removeContractLine as repositoryRemoveContractLine,
} from 'server/src/lib/repositories/contractLineRepository';
import {
  adjustContractLineRates,
  ContractLineSourceNotFoundError,
  copyContractLineServices,
} from '@alga-psa/billing/repositories/contractLineRepository';
import {
  DEFAULT_RECURRING_AUTHORING_CADENCE_OWNER,
  resolveRecurringAuthoringPolicy,
} from '@shared/billingClients/recurringAuthoringPolicy';
import { normalizeRecurringStorageForLineType } from '@shared/billingClients/recurrenceStorageModel';
import {
  isContractLineTimingNotAllowedError,
  resolveEffectiveBillingTiming,
} from '@shared/billingClients/contractLineTimingRule';
import { resolveCadenceOwner } from '@shared/billingClients/recurringTiming';
import { resolveBillingCycleAlignmentForCompatibility } from '@shared/billingClients/billingCycleAlignmentCompatibility';
import { getContractLineBillingCycle } from '@shared/billingClients/clientCadenceLineFrequency';
import {
  describeContractLineDeactivationRefusal,
  getContractLineDeactivationRefusal,
} from '@shared/billingClients/contractLineDeactivationGuard';
import {
  BillingProfileAssignmentError,
  setContractLineBillingProfile,
} from '@shared/billingClients/billingProfileAssignment';
import { loadContractBillingTrace } from '@shared/billingClients/contractBillingTrace';
import {
  discardFinishedUnbilledPeriods,
  retireContractLineBilling,
  retirePeriodsOfInactiveLine,
} from '@shared/billingClients/contractLineBillingRetirement';
import {
  resolveCopiedClientCadenceFrequency,
  type DivergentFrequencyResolution,
} from '@shared/billingClients/clientCadenceFrequencyRule';
import type { RecurringAuthoringPolicy } from '@shared/billingClients/recurringAuthoringPolicy';

// Import schema types for validation
import {
  CreateContractLineData,
  UpdateContractLineData,
  ContractLineResponse,
  ContractLineFilterData,
  ContractFilterData,
  CreateFixedPlanConfigData,
  UpdateFixedPlanConfigData,
  CreateContractData,
  UpdateContractData,
  CreateContractAssignmentData,
  UpdateContractAssignmentData,
  ContractResponse,
  CreateClientContractLineData,
  UpdateClientContractLineData,
  ClientContractLineResponse,
  AddServiceToPlanData,
  UpdatePlanServiceData,
  CopyContractLineData,
  CreatePlanTemplateData,
  PlanTemplateResponse,
  CreatePlanFromTemplateData,
  PlanActivationData,
  ClientPlanActivationData,
  BulkCreateContractLinesData,
  BulkUpdateContractLinesData,
  BulkDeleteContractLinesData,
  BulkAddServicesToPlanData,
  BulkRemoveServicesFromPlanData,
  PlanAnalyticsResponse,
  ContractAnalyticsResponse,
  BillingOverviewAnalytics,
  UsageMetricsResponse,
  ContractTemplateListQuery,
  UpdateContractTemplateLineData,
} from '../schemas/contractLineSchemas';

import { ListOptions } from '../controllers/types';
import { generateResourceLinks, addHateoasLinks } from '../utils/responseHelpers';
import { CodedApiError } from '../middleware/apiErrors';
import { ConflictError, ForbiddenError, NotFoundError, UnprocessableEntityError, ValidationError } from '../middleware/apiMiddleware';
import { isTaxConfigurationError } from '@alga-psa/billing/errors/manualInvoiceErrors';
import {
  activateClientContractAssignment,
  checkAndReactivateExpiredContract,
  ClientContractError,
  createClientContractAssignment,
  getClientContractById,
  getClientContractsByContractId,
  resolveClientContractCurrency,
  updateClientContractAssignment,
} from '@alga-psa/shared/billingClients';
import { syncRecurringServicePeriodsForContract, syncRecurringServicePeriodsForContractLine } from '@alga-psa/billing/actions/recurringServicePeriodSync';
import { syncPrepaidBlockIssuancesForContract, syncPrepaidBlockIssuancesForContractLine } from '@alga-psa/billing/services/prepaidBlockIssuanceSync';
import { normalizeContractLineDate } from '@alga-psa/billing/lib/billing/contractLineWindow';
import { ContractDeletionError, deleteContractWithEvents } from '@alga-psa/billing/lib/contractDeletion';
import { ContractUpdateError, updateContractHeaderWithEvents } from '@alga-psa/billing/lib/contractUpdate';
import { completeRenewalActivation, RenewalActivationError } from '@alga-psa/billing/services/renewalActivationService';
import { createClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import { subjectFromServiceContext } from './serviceContextSubject';
import ContractModel from '@alga-psa/billing/models/contract';
import { publishWorkflowEvent, publishNonCatalogWorkflowEvent } from '@alga-psa/event-bus/publishers';
import { buildContractCreatedPayload } from '@alga-psa/workflow-streams';

const API_V1_BASE = '/api/v1';

/** Reduce an ISO datetime or YYYY-MM-DD input to the date-only form assignments store. */
function toDateOnly(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return /^\d{4}-\d{2}-\d{2}/.test(trimmed) ? trimmed.slice(0, 10) : undefined;
}

export interface ContractLineServiceOptions {
  includeServices?: boolean;
  includeUsage?: boolean;
  includeClients?: boolean;
}

function normalizeContractLineCompatibility<T extends { service_category?: unknown; cadence_owner?: IContractLine['cadence_owner'] | null }>(
  plan: T,
): T & Pick<IContractLine, 'cadence_owner'> {
  return {
    ...plan,
    service_category: plan.service_category || undefined,
    cadence_owner: resolveCadenceOwner(plan.cadence_owner),
  };
}

const PREPAID_BLOCK_API_COLUMNS = [
  'issue_mode',
  'rollover_periods',
  'block_minutes',
  'block_price',
  'sold_as_service_id',
  'expiry_months',
  'trigger_on_exhaustion',
  'trigger_threshold_percent',
  'trigger_on_expiry',
  'trigger_on_renewal',
  'replenishment_tier',
] as const;

/**
 * Attach the optional Prepaid Block overlay (`prepaid_block`, null when absent) and the
 * derived `display_kind` to Hourly lines. Never persisted; the stored type stays unchanged.
 */
async function attachPrepaidBlocks<T extends { contract_line_id?: string; contract_line_type?: string }>(
  trx: Knex | Knex.Transaction,
  tenant: string,
  plans: T[],
): Promise<Array<T & { prepaid_block: Record<string, unknown> | null; display_kind: string | undefined }>> {
  const hourlyIds = plans
    .filter((p) => p.contract_line_type === 'Hourly' && p.contract_line_id)
    .map((p) => p.contract_line_id as string);
  const byLine = new Map<string, Record<string, unknown>>();
  if (hourlyIds.length > 0) {
    const rows = await tenantDb(trx, tenant).table('contract_line_prepaid_blocks')
      .whereIn('contract_line_id', hourlyIds)
      .select('contract_line_id', ...PREPAID_BLOCK_API_COLUMNS);
    for (const row of rows) {
      const { contract_line_id, ...config } = row as Record<string, unknown>;
      byLine.set(contract_line_id as string, config);
    }
  }
  return plans.map((p) => {
    const prepaid_block = p.contract_line_id ? byLine.get(p.contract_line_id) ?? null : null;
    return {
      ...p,
      prepaid_block,
      display_kind: prepaid_block ? 'PrepaidBlock' : p.contract_line_type,
    };
  });
}

/** Run a config-service call and surface its rule violations as API validation errors. */
async function runPrepaidBlockWrite<R>(fn: () => Promise<R>): Promise<R> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof Error && !(error instanceof NotFoundError) && !(error instanceof ConflictError)) {
      throw new ValidationError(error.message);
    }
    throw error;
  }
}

async function membershipActor(trx: Knex.Transaction, context: ServiceContext) {
  const actor = subjectFromServiceContext(context);
  if (actor.tenant && actor.tenant !== context.tenant) {
    throw new ForbiddenError('Permission denied: billing tenant mismatch');
  }
  if (actor.tenant && actor.user_type) return actor;
  const stored = await tenantDb(trx, context.tenant).table('users')
    .where({ user_id: context.userId, is_inactive: false }).first('tenant', 'user_type');
  if (!stored) throw new ForbiddenError('Permission denied: MSP principal required');
  return { ...actor, tenant: stored.tenant, user_type: stored.user_type };
}

/** The `modify_rates` rule for one stored rate, or null when it changes nothing. */
function rateAdjuster(modifyRates: CopyContractLineData['modify_rates']): ((rate: number) => number) | null {
  const percentageChange = modifyRates?.percentage_change ?? 0;
  const fixedAdjustment = modifyRates?.fixed_adjustment ?? 0;
  if (percentageChange === 0 && fixedAdjustment === 0) return null;

  return (rate) => {
    // Zero means free (a tier or a seat) or unset (hourly and usage rates).
    if (rate === 0) return 0;
    const changed = rate * (1 + percentageChange / 100) + fixedAdjustment;
    // Rates are whole cents unless the source already prices below one cent.
    const adjusted = Number.isInteger(rate) ? Math.round(changed) : Math.round(changed * 100) / 100;
    // Hourly and usage billing read a zero rate as "use the catalog price".
    if (adjusted <= 0) {
      throw new ValidationError('modify_rates would reduce a rate on the copied line to zero or less');
    }
    return adjusted;
  };
}

function throwPlanServiceConfigurationApiError(error: unknown): never {
  if (!(error instanceof Error)) {
    throw error;
  }

  if (error instanceof MspPermissionError) throw new ForbiddenError(error.message);

  if (/^Configuration with ID .+ not found\.?$/.test(error.message)) {
    throw new NotFoundError('Service configuration not found');
  }

  if (/^Contract line .+ not found$/.test(error.message)) {
    throw new NotFoundError('Contract line not found');
  }

  if (error instanceof MidPeriodTrueUpError) {
    throw new CodedApiError(error.status, error.code, error.message, error.details);
  }

  if (
    error.message === 'Hourly rate is required for Hourly configuration type.' ||
    error.message === 'Hourly rate is required when creating hourly configuration.' ||
    /^Configuration with ID .+ is not an Hourly configuration\.$/.test(error.message) ||
    /^Bucket billing period \(.+\) must match contract line billing frequency \(.+\)$/.test(error.message)
  ) {
    throw new ValidationError(error.message);
  }

  throw error;
}

/**
 * Authoring rules for a Fixed service's quantity and unit rate, shared by add
 * and update so the two cannot disagree. A per-unit ('unit') service bills
 * quantity x unit rate: a whole quantity of zero or more (zero bills zero) and
 * an optional whole-cent unit rate (absent follows the catalog price in the
 * contract currency). A bundle service keeps the historical rule of a quantity
 * of at least 1. Throws ValidationError.
 */
function assertFixedServiceInputs(input: {
  pricingBasis: string | null | undefined;
  quantity: number | null | undefined;
  unitRate: number | null | undefined;
}): void {
  const issue = getFixedServiceBasisIssue(
    { pricing_basis: input.pricingBasis, quantity: input.quantity, unit_rate: input.unitRate },
    { requireUnitRate: false },
  );
  if (isUnitFixedService({ pricing_basis: input.pricingBasis })) {
    if (issue === 'quantity_invalid') {
      throw new ValidationError('Quantity must be zero or more for a per-unit service');
    }
    if (issue === 'unit_quantity_not_whole') {
      throw new ValidationError('Quantity must be a whole number for a per-unit service');
    }
    if (issue === 'unit_rate_required') {
      throw new ValidationError('Unit rate must be a whole number of cents, zero or more');
    }
    return;
  }
  if (issue === 'quantity_invalid' || (input.quantity != null && input.quantity < 1)) {
    throw new ValidationError('Quantity must be at least 1');
  }
}

export interface PlanTemplate {
  template_id: string;
  template_name: string;
  template_description?: string;
  contract_line_type: 'Fixed' | 'Hourly' | 'Usage';
  billing_frequency: string;
  default_services?: Array<{
    service_id: string;
    service_name: string;
    configuration_type: string;
    default_rate?: number;
    quantity: number;
  }>;
  is_public: boolean;
  created_by: string;
  created_at: string;
  updated_at: string;
  tenant: string;
}

/**
 * Select expressions for a contract's top-level `start_date` / `end_date`.
 *
 * Dates are an assignment property: UI-created contracts store them on
 * `client_contracts`, not `contracts`. The contract resource reports the envelope
 * over its assignments (earliest start, latest end; MIN/MAX ignore NULLs) and
 * falls back to the contract's own stored dates only when it has no assignments
 * (REST-created, unassigned contracts). The query must GROUP BY the contract key
 * and left-join `client_contracts` under `clientContractAlias`.
 *
 * Any single-contract read (e.g. a future GET /contracts/{id}) must reuse this
 * helper so list and detail cannot disagree.
 */
export function contractAssignmentPeriodSelects(
  knex: Knex,
  contractAlias = 'c',
  clientContractAlias = 'cc'
): Knex.Raw[] {
  return [
    knex.raw(
      `CASE WHEN COUNT(??.contract_id) = 0 THEN ??.start_date ELSE MIN(??.start_date) END as start_date`,
      [clientContractAlias, contractAlias, clientContractAlias]
    ),
    knex.raw(
      `CASE WHEN COUNT(??.contract_id) = 0 THEN ??.end_date ELSE MAX(??.end_date) END as end_date`,
      [clientContractAlias, contractAlias, clientContractAlias]
    ),
  ];
}

function snakeCaseKeys(value: any): any {
  if (Array.isArray(value)) return value.map(snakeCaseKeys);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, entry]) =>
    [key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`), snakeCaseKeys(entry)]));
}

export class ContractLineService extends BaseService<IContractLine> {
  private planServiceConfigService: ContractLineServiceConfigurationService;

  constructor() {
    super({
      tableName: 'contract_lines',
      primaryKey: 'contract_line_id',
      tenantColumn: 'tenant',
      searchableFields: ['contract_line_name', 'service_category'],
      defaultSort: 'contract_line_name',
      defaultOrder: 'asc'
    });
    this.planServiceConfigService = new ContractLineServiceConfigurationService();
  }


  // ============================================================================
  // BASIC CRUD OPERATIONS WITH VALIDATION
  // ============================================================================

  /**
   * List contract lines with enhanced filtering and analytics
   */
  async list(
      options: ListOptions, 
      context: ServiceContext
    ): Promise<ListResult<IContractLine>> {
      const serviceOptions: ContractLineServiceOptions = {};
      const { knex } = await this.getKnex();
      
      const {
        page = 1,
        limit = 25,
        filters = {} as ContractLineFilterData,
        sort,
        order
      } = options;
  
      // Build enhanced query with analytics if requested
      let dataQuery = this.buildContractLineQuery(knex, context, serviceOptions);
      dataQuery = this.applyExcludeTemplateShadowLines(dataQuery, knex, context, 'cl');
      dataQuery = this.applyContractLineFilters(dataQuery, filters, knex, context);
      dataQuery = this.applySorting(dataQuery, sort, order);
      dataQuery = this.applyPagination(dataQuery, page, limit);
  
      // Build count query
      let countQuery = this.buildBaseQuery(knex, context);
      countQuery = this.applyExcludeTemplateShadowLines(countQuery, knex, context);
      countQuery = this.applyContractLineFilters(countQuery, filters, knex, context);
  
      // Execute queries
      const [plans, [{ count }]] = await Promise.all([
        dataQuery,
        countQuery.count('* as count')
      ]);
  
      // Transform null to undefined for compatibility
      const transformedPlans = plans.map((plan: any) => normalizeContractLineCompatibility(plan));
  
      return {
        data: transformedPlans as IContractLine[],
        total: parseInt(count as string)
      };
    }
  
    // Extended list method for API use
    async listWithOptions(
      options: ListOptions, 
      context: ServiceContext, 
      serviceOptions: ContractLineServiceOptions = {}
    ): Promise<ListResult<ContractLineResponse>> {
      const { knex } = await this.getKnex();
      
      const {
        page = 1,
        limit = 25,
        filters = {} as ContractLineFilterData,
        sort,
        order
      } = options;
  
      // Build enhanced query with analytics if requested
      let dataQuery = this.buildContractLineQuery(knex, context, serviceOptions);
      dataQuery = this.applyExcludeTemplateShadowLines(dataQuery, knex, context, 'cl');
      dataQuery = this.applyContractLineFilters(dataQuery, filters, knex, context);
      dataQuery = this.applySorting(dataQuery, sort, order);
      dataQuery = this.applyPagination(dataQuery, page, limit);
  
      // Build count query
      let countQuery = this.buildBaseQuery(knex, context);
      countQuery = this.applyExcludeTemplateShadowLines(countQuery, knex, context);
      countQuery = this.applyContractLineFilters(countQuery, filters, knex, context);
  
      // Execute queries
      const [plans, [{ count }]] = await Promise.all([
        dataQuery,
        countQuery.count('* as count')
      ]);
  
      // Transform null to undefined for compatibility
      const transformedPlans = await attachPrepaidBlocks(
        knex,
        context.tenant,
        plans.map((plan: any) => normalizeContractLineCompatibility(plan)),
      );
  
      // Add HATEOAS links
      const plansWithLinks = transformedPlans.map((plan: any) => 
        addHateoasLinks(plan, this.generatePlanLinks(plan.contract_line_id!, context))
      );
  
      return {
        data: plansWithLinks as ContractLineResponse[],
        total: parseInt(count as string)
      };
    }



  /**
   * Get contract line by ID with related data
   */
  async getById(id: string, context: ServiceContext): Promise<IContractLine | null> {
      const { knex } = await this.getKnex();
      await this.assertNotContractTemplateLine(id, context, knex);
      
      const query = this.buildBaseQuery(knex, context)
        .where('contract_line_id', id)
        .first();
  
      const plan = await query;
      
      if (!plan) {
        return null;
      }
  
      // Transform null to undefined for compatibility
      return normalizeContractLineCompatibility(plan) as IContractLine;
    }
  
    /**
     * Get contract line by ID with related data and options
     */
    async getByIdWithOptions(
        id: string, 
        context: ServiceContext, 
        options: ContractLineServiceOptions = {}
      ): Promise<ContractLineResponse | null> {
        const { knex } = await this.getKnex();
        await this.assertNotContractTemplateLine(id, context, knex);
        
        const query = this.buildContractLineQuery(knex, context, options)
          .where('cl.contract_line_id', id)
          .first();
    
        const plan = await query;
        
        if (!plan) {
          return null;
        }
    
        // Transform null to undefined for compatibility
        const [transformedPlan] = await attachPrepaidBlocks(knex, context.tenant, [normalizeContractLineCompatibility(plan)]);
    
        // Add HATEOAS links
        return addHateoasLinks(transformedPlan, this.generatePlanLinks(id, context)) as ContractLineResponse;
      }



  /**
   * Create new contract line with validation and audit trail
   * Overloads for BaseService compatibility
   */
  async create(data: Partial<IContractLine>, context: ServiceContext): Promise<IContractLine>;
  async create(data: CreateContractLineData, context: ServiceContext): Promise<any>;
  async create(data: any, context: ServiceContext): Promise<any> {
      this.refuseProfileOnUnownedLine(data);
      const { knex } = await this.getKnex();
      
      const result = await withTransaction(knex, async (trx) => {
        const planData = await this.addCreateAuditFields(trx, data, context);
        planData.contract_line_id = uuidv4();

        const baseRate = (data as any).base_rate ?? planData.custom_rate ?? null;
        const enableProration = (data as any).enable_proration ?? false;
        const alignment = resolveBillingCycleAlignmentForCompatibility({
          billingCycleAlignment: (data as any).billing_cycle_alignment,
          enableProration,
        });
        const recurringAuthoringPolicy = resolveRecurringAuthoringPolicy({
          lineType: (data as any).contract_line_type ?? planData.contract_line_type ?? null,
          cadenceOwner: data.cadence_owner ?? planData.cadence_owner,
          defaultCadenceOwner: DEFAULT_RECURRING_AUTHORING_CADENCE_OWNER,
          billingTiming: (data as { billing_timing?: 'arrears' | 'advance' }).billing_timing,
          enableProration,
          billingCycleAlignment: alignment,
        });

        // No client-cadence frequency rule here: this route authors a line that
        // belongs to no contract, so there is no owning client whose billing
        // cycle a requested billing_frequency could diverge from. The rule runs
        // where the line reaches a client-owned contract instead.
        planData.custom_rate = data.contract_line_type === 'Fixed' ? baseRate : planData.custom_rate ?? null;
        planData.enable_proration = recurringAuthoringPolicy.enableProration;
        planData.billing_cycle_alignment = recurringAuthoringPolicy.billingCycleAlignment;
        planData.cadence_owner = recurringAuthoringPolicy.cadenceOwner;
        planData.billing_timing = recurringAuthoringPolicy.billingTiming;

        delete (planData as any).base_rate;

        // Prepaid Block config needs the line's services, which do not exist yet at creation.
        if ((data as any).prepaid_block) {
          throw new ValidationError(
            'prepaid_block cannot be set when creating a contract line: add the line\'s services first, then PUT the line with prepaid_block.',
          );
        }
        delete (planData as any).prepaid_block;

        const [contractLine] = await tenantDb(trx, context.tenant).table('contract_lines').insert(await this.filterAuditFields(trx, planData)).returning('*');

        return {
          contractLineId: contractLine.contract_line_id,
          eventPayload: {
            contractLineId: contractLine.contract_line_id,
            contractLineName: data.contract_line_name,
            contractLineType: data.contract_line_type,
          },
        };
      });

      // KNOWN DEFECT alga-2026-0002675: CONTRACT_LINE_CREATED is not in EVENT_TYPES, so the transport rejects this publish; behaviour kept as-is until the defect is fixed.
      await publishUnregisteredEventType({
        eventType: 'CONTRACT_LINE_CREATED',
        payload: {
          tenantId: context.tenant,
          contractLineId: result.eventPayload.contractLineId,
          contractLineName: result.eventPayload.contractLineName,
          contractLineType: result.eventPayload.contractLineType,
          userId: context.userId,
          timestamp: new Date().toISOString()
        }
      });

      // Re-fetch after commit so the read uses a committed, tenant-scoped
      // connection (getById does not run on the transaction connection).
      return this.getById(result.contractLineId, context);
    }


  /**
   * Update contract line with validation
   */
  async update(id: string, data: Partial<IContractLine>, context: ServiceContext): Promise<IContractLine> {
      const { knex } = await this.getKnex();
      
      return withTransaction(knex, async (trx) => {
        await lockTenantBilling(trx, context.tenant);
        // Check if plan exists and get current state
        const existingPlan = await this.getExistingPlan(id, context, trx);
        
        if (data.is_active === false) {
          await this.assertMayBeSwitchedOff(existingPlan, context, trx);
        }
        await retirePeriodsOfInactiveLine(trx, context.tenant, existingPlan);

        // Prepare update data
        const updateData = await this.addUpdateAuditFields(trx, data, context);
        await assertProtectedContractLineCadenceUnchanged(trx, context.tenant, id, existingPlan, data);
        delete (updateData as any).billing_profile_id;
        await this.applyLineBillingProfile(trx, context, id, (data as any).billing_profile_id);
        const frequency = await this.readFrequencyAfterProfile(trx, context, data, existingPlan);
        const recurringAuthoringPolicy = resolveRecurringAuthoringPolicy({
          lineType: (data as any).contract_line_type ?? existingPlan.contract_line_type ?? null,
          cadenceOwner: data.cadence_owner,
          fallbackCadenceOwner: existingPlan.cadence_owner ?? DEFAULT_RECURRING_AUTHORING_CADENCE_OWNER,
          billingTiming: (data as { billing_timing?: 'arrears' | 'advance' }).billing_timing,
          fallbackBillingTiming: existingPlan.billing_timing,
          billingFrequency: (data as any).billing_frequency,
          fallbackBillingFrequency: frequency.fallback,
          clientBillingCycle: await this.resolveLineBillingCycle(trx, context, data, existingPlan),
        });
        updateData.cadence_owner = recurringAuthoringPolicy.cadenceOwner;
        updateData.billing_timing = recurringAuthoringPolicy.billingTiming;
        this.applyResolvedBillingFrequency(updateData, recurringAuthoringPolicy, frequency.stored);

        // Handle plan type specific logic
        if (existingPlan.contract_line_type === 'Hourly') {
          // hourly_rate stays per-service on Hourly lines, so it is not a contract_lines
          // column to write here. minimum_billable_time and round_up_to_nearest moved onto
          // the line (migration 20251104112815) and are read first by the charge
          // computation, so the update must carry them through.
          delete updateData.hourly_rate;
        }

        // prepaid_block is an overlay table, never a contract_lines column.
        const prepaidBlockInput = (data as any).prepaid_block as Record<string, unknown> | null | undefined;
        delete (updateData as any).prepaid_block;
        if (prepaidBlockInput !== undefined && existingPlan.contract_line_type !== 'Hourly') {
          throw new ValidationError('prepaid_block is only supported on Hourly contract lines.');
        }

        // Update the plan
        const [updatedPlan] = await tenantDb(trx, context.tenant).table('contract_lines')
          .where('contract_line_id', id)
          .update(await this.filterAuditFields(trx, updateData))
          .returning('*');

        if (!updatedPlan) {
          throw new NotFoundError('Plan not found');
        }

        if (prepaidBlockInput === null) {
          await runPrepaidBlockWrite(() => removeContractLinePrepaidBlockInTransaction(trx, context.tenant, id));
        } else if (prepaidBlockInput) {
          await runPrepaidBlockWrite(() =>
            upsertContractLinePrepaidBlockInTransaction(trx, context.tenant, id, prepaidBlockInput as any),
          );
        }
        
        await this.syncUpdatedLinePeriods(trx, context, id, existingPlan, updatedPlan);

        // Transform null to undefined for compatibility
        const [withBlock] = await attachPrepaidBlocks(trx, context.tenant, [normalizeContractLineCompatibility(updatedPlan)]);
        return withBlock as unknown as IContractLine;
      });
    }
  
    /**
     * Update contract line with enhanced features and response
     */
    async updatePlan(
      id: string, 
      data: UpdateContractLineData, 
      context: ServiceContext
    ): Promise<ContractLineResponse> {
      const { knex } = await this.getKnex();
      
      return withTransaction(knex, async (trx) => {
        await lockTenantBilling(trx, context.tenant);
        // Check if plan exists and get current state
        const existingPlan = await this.getExistingPlan(id, context, trx);
        
        // Validate business rules
        await this.validatePlanUpdate(id, data, existingPlan, context, trx);
        
        if (data.is_active === false) {
          await this.assertMayBeSwitchedOff(existingPlan, context, trx);
        }
        await retirePeriodsOfInactiveLine(trx, context.tenant, existingPlan);

        // Prepare update data
        const updateData = await this.addUpdateAuditFields(trx, data, context);
        await assertProtectedContractLineCadenceUnchanged(trx, context.tenant, id, existingPlan, data);
        delete (updateData as any).billing_profile_id;
        await this.applyLineBillingProfile(trx, context, id, (data as any).billing_profile_id);
        const frequency = await this.readFrequencyAfterProfile(trx, context, data, existingPlan);
        const recurringAuthoringPolicy = resolveRecurringAuthoringPolicy({
          lineType: (data as any).contract_line_type ?? existingPlan.contract_line_type ?? null,
          cadenceOwner: data.cadence_owner,
          fallbackCadenceOwner: existingPlan.cadence_owner ?? DEFAULT_RECURRING_AUTHORING_CADENCE_OWNER,
          billingTiming: data.billing_timing,
          fallbackBillingTiming: existingPlan.billing_timing,
          billingFrequency: (data as any).billing_frequency,
          fallbackBillingFrequency: frequency.fallback,
          clientBillingCycle: await this.resolveLineBillingCycle(trx, context, data, existingPlan),
        });
        updateData.cadence_owner = recurringAuthoringPolicy.cadenceOwner;
        updateData.billing_timing = recurringAuthoringPolicy.billingTiming;
        this.applyResolvedBillingFrequency(updateData, recurringAuthoringPolicy, frequency.stored);
        
        // Handle plan type specific logic
        if (existingPlan.contract_line_type === 'Hourly') {
          // hourly_rate stays per-service on Hourly lines, so it is not a contract_lines
          // column to write here. minimum_billable_time and round_up_to_nearest moved onto
          // the line (migration 20251104112815) and are read first by the charge
          // computation, so the update must carry them through.
          delete updateData.hourly_rate;
        }
        
        // prepaid_block is an overlay table, never a contract_lines column.
        const prepaidBlockInput = (data as any).prepaid_block as Record<string, unknown> | null | undefined;
        delete (updateData as any).prepaid_block;
        if (prepaidBlockInput !== undefined && existingPlan.contract_line_type !== 'Hourly') {
          throw new ValidationError('prepaid_block is only supported on Hourly contract lines.');
        }

        // Update the plan
        const [updatedPlan] = await tenantDb(trx, context.tenant).table('contract_lines')
          .where('contract_line_id', id)
          .update(await this.filterAuditFields(trx, updateData))
          .returning('*');
        
        if (!updatedPlan) {
          throw new NotFoundError('Plan not found');
        }

        if (prepaidBlockInput === null) {
          await runPrepaidBlockWrite(() => removeContractLinePrepaidBlockInTransaction(trx, context.tenant, id));
        } else if (prepaidBlockInput) {
          await runPrepaidBlockWrite(() =>
            upsertContractLinePrepaidBlockInTransaction(trx, context.tenant, id, prepaidBlockInput as any),
          );
        }
        
        await this.syncUpdatedLinePeriods(trx, context, id, existingPlan, updatedPlan);

        // Transform null to undefined for compatibility
        const [transformedPlan] = await attachPrepaidBlocks(trx, context.tenant, [normalizeContractLineCompatibility(updatedPlan)]);
        
        return addHateoasLinks(transformedPlan, this.generatePlanLinks(id, context)) as ContractLineResponse;
      });
    }


  /** A line created outside a contract has no client whose profile it could bill on. */
  private refuseProfileOnUnownedLine(data: { billing_profile_id?: string | null }): void {
    if (data.billing_profile_id) this.throwLineProfileError(new BillingProfileAssignmentError('noOwningClient'));
  }

  private throwLineProfileError(error: BillingProfileAssignmentError): never {
    throw new ValidationError(error.message, [{ path: ['billing_profile_id'], message: error.message }]);
  }

  /** Set (or, with null, clear) the billing profile a line's charges are invoiced on. */
  private async applyLineBillingProfile(
    trx: Knex.Transaction,
    context: ServiceContext,
    contractLineId: string,
    billingProfileId: string | null | undefined,
  ): Promise<void> {
    if (billingProfileId === undefined) return;
    await assertContractLineClientScope(trx, context.tenant, subjectFromServiceContext(context), contractLineId);
    try {
      await setContractLineBillingProfile(trx, context.tenant, { contractLineId, billingProfileId });
    } catch (error) {
      if (error instanceof BillingProfileAssignmentError) this.throwLineProfileError(error);
      throw error;
    }
  }

  private async syncUpdatedLinePeriods(
    trx: Knex.Transaction,
    context: ServiceContext,
    contractLineId: string,
    before: IContractLine & { start_date?: unknown; end_date?: unknown },
    after: IContractLine & { start_date?: unknown; end_date?: unknown },
  ): Promise<void> {
    // Match the line editor: pricing edits and confirmation of the ignored
    // client-cadence frequency label leave the persisted ledger untouched.
    // Switching the line off cancels its schedule and switching it on restores it.
    const periodShapeChanged =
      (before.is_active !== false) !== (after.is_active !== false) ||
      before.billing_timing !== after.billing_timing ||
      resolveCadenceOwner(before.cadence_owner) !== resolveCadenceOwner(after.cadence_owner) ||
      (before.billing_frequency !== after.billing_frequency && after.cadence_owner === 'contract') ||
      normalizeContractLineDate(before.start_date) !== normalizeContractLineDate(after.start_date) ||
      normalizeContractLineDate(before.end_date) !== normalizeContractLineDate(after.end_date);
    if (periodShapeChanged) {
      await syncRecurringServicePeriodsForContractLine(trx, {
        tenant: context.tenant,
        contractLineId,
        sourceRunPrefix: 'api_contract_line_update',
      });
      await syncPrepaidBlockIssuancesForContractLine(trx, context.tenant, contractLineId);
    }
  }

  /**
   * Delete contract line with cascade checks.
   * Pass `trx` to enlist in a caller's transaction (bulk delete) instead of
   * opening a new one per line.
   */
  async delete(id: string, context: ServiceContext, trx?: Knex.Transaction): Promise<void> {
    const deleteInTransaction = async (conn: Knex.Transaction) => {
      await lockTenantBilling(conn, context.tenant);
      await this.assertNotContractTemplateLine(id, context, conn);

      // Check if plan is in use
      const isInUse = await this.isPlanInUse(id, context, conn);
      if (isInUse.inUse) {
        throw new ConflictError(`Cannot delete plan: ${isInUse.reason}`);
      }

      // Remove associated services first
      await this.removeAllServicesFromPlan(id, context, conn);

      // Remove from any contracts
      await this.removeContractLineFromAllContracts(id, context, conn);

      // Delete the plan
      const deletedCount = await tenantDb(conn, context.tenant).table('contract_lines')
        .where('contract_line_id', id)
        .delete();

      if (deletedCount === 0) {
        throw new NotFoundError('Plan not found');
      }
    };

    if (trx) {
      return deleteInTransaction(trx);
    }

    const { knex } = await this.getKnex();
    return withTransaction(knex, deleteInTransaction);
  }

  // ============================================================================
  // PLAN CONFIGURATION MANAGEMENT
  // ============================================================================

  /**
   * Get fixed plan configuration
   */
  async getFixedPlanConfig(
    planId: string, 
    context: ServiceContext
  ): Promise<IContractLineFixedConfig | null> {
    const { knex } = await this.getKnex();
    await this.assertNotContractTemplateLine(planId, context, knex);
    const model = new ContractLineFixedConfig(knex, context.tenant);
    return model.getByPlanId(planId);
  }

  /**
   * Create or update fixed plan configuration
   */
  async upsertFixedPlanConfig(
    planId: string,
    data: CreateFixedPlanConfigData,
    context: ServiceContext
  ): Promise<IContractLineFixedConfig> {
    const { knex } = await this.getKnex();
    
    return withTransaction(knex, async (trx) => {
      await lockTenantBilling(trx, context.tenant);
      // Verify plan exists and is Fixed type
      const plan = await this.getExistingPlan(planId, context, trx);
      if (plan.contract_line_type !== 'Fixed') {
        throw new ValidationError('Can only add fixed configuration to Fixed type plans');
      }

      const model = new ContractLineFixedConfig(trx, context.tenant);
      const existingConfig = await model.getByPlanId(planId);
      await model.upsert({
        contract_line_id: planId,
        base_rate: data.base_rate,
        enable_proration: data.enable_proration,
        billing_cycle_alignment: resolveBillingCycleAlignmentForCompatibility({
          billingCycleAlignment: data.billing_cycle_alignment,
          enableProration: data.enable_proration,
          fallbackAlignment: existingConfig?.billing_cycle_alignment,
        }),
        tenant: context.tenant,
      });

      return (await model.getByPlanId(planId))!;
    });
  }

  /**
   * Get combined fixed plan configuration (plan-level + service-level)
   */
  async getCombinedFixedPlanConfig(
    planId: string,
    serviceId: string,
    context: ServiceContext
  ): Promise<any> {
    const { knex } = await this.getKnex();
    
    // Get plan-level config
    const planConfig = await this.getFixedPlanConfig(planId, context);
    
    // Get service-level config
    this.planServiceConfigService = new ContractLineServiceConfigurationService(knex, context.tenant);
    const serviceConfig = await this.planServiceConfigService.getConfigurationForService(planId, serviceId);
    
    return {
      base_rate: planConfig?.base_rate || null,
      enable_proration: planConfig?.enable_proration || false,
      billing_cycle_alignment: resolveBillingCycleAlignmentForCompatibility({
        billingCycleAlignment: planConfig?.billing_cycle_alignment,
        enableProration: planConfig?.enable_proration,
      }),
      config_id: serviceConfig?.config_id
    };
  }

  // ============================================================================
  // SERVICE MANAGEMENT
  // ============================================================================

  /**
   * Add service to contract line. Pass `outerTrx` when the caller already holds
   * the billing lock: a second connection would wait on it until it times out.
   */
  async addServiceToPlan(
      planId: string,
      data: AddServiceToPlanData,
      context: ServiceContext,
      outerTrx?: Knex.Transaction
    ): Promise<any> {
      return withTransaction(outerTrx ?? context.db ?? (await this.getKnex()).knex, async (trx) => {
        const actor = await membershipActor(trx, context);
        const membership = await authorizeMembershipWrite(trx, context.tenant, actor, planId, data.service_id, 'live');
        const plan = await this.getExistingPlan(planId, context, trx, { allowTemplateLine: true });
        
        // Validate service exists
        const service = await this.getServiceById(data.service_id, context, trx);
        if (!service) {
          throw new NotFoundError('Service not found');
        }
        
        if (membership.configurationExists) {
          throw new ConflictError('Service already exists in this plan');
        }

        // Create service configuration
        const configurationService = new ContractLineServiceConfigurationService(trx, context.tenant);

        const configurationType = data.configuration_type || plan.contract_line_type;
        const requestedTypeConfig = (data.type_config || {}) as Record<string, any>;
        const pricingBasis: string | undefined = requestedTypeConfig.pricing_basis ?? undefined;
        const isUnit = isUnitFixedService({ pricing_basis: pricingBasis });
        let typeConfig: Record<string, any> = requestedTypeConfig;
        let customRate = data.custom_rate;

        if (isUnit) {
          if (configurationType !== 'Fixed') {
            throw new ValidationError('Per-unit pricing is only available for Fixed services');
          }
          if (service.item_kind === 'product') {
            throw new ValidationError('Products are billed by unit quantity and cannot be priced as recurring per-unit services');
          }
          // The unit rate lives in the fixed config's base_rate. custom_rate is
          // accepted as an alias (as on update) but must not disagree.
          const explicitBaseRate = requestedTypeConfig.base_rate;
          if (explicitBaseRate != null && data.custom_rate != null && explicitBaseRate !== data.custom_rate) {
            throw new ValidationError('custom_rate and type_config.base_rate disagree; provide the unit rate once');
          }
          const unitRate = explicitBaseRate ?? data.custom_rate ?? null;
          typeConfig = { ...requestedTypeConfig, pricing_basis: 'unit', base_rate: unitRate, base_rate_basis: 'per_unit' };
          // A second, conflicting price on the base configuration would be
          // ambiguous; the per-unit rate is the only price.
          customRate = undefined;
        } else if (pricingBasis !== undefined && pricingBasis !== 'bundle') {
          throw new ValidationError(`Unsupported pricing basis: ${pricingBasis}`);
        } else if (configurationType === 'Fixed' && typeConfig.base_rate != null && typeConfig.base_rate_basis == null) {
          // A bundle member's stored rate must state its meaning. The API's
          // documented sense of base_rate is the unit rate.
          typeConfig = { ...typeConfig, base_rate_basis: 'per_unit' };
        }

        if (configurationType === 'Fixed') {
          assertFixedServiceInputs({
            pricingBasis,
            quantity: data.quantity ?? 1,
            unitRate: isUnit ? typeConfig.base_rate : null,
          });
        } else if ((data.quantity ?? 1) < 1) {
          throw new ValidationError('Quantity must be at least 1');
        }

        // The billing engine reads a line's members from contract_line_services;
        // a configuration without a membership row never bills. This mirrors
        // the UI action (addServiceToContractLineInTransaction).
        if (!membership.membershipExists) {
          await tenantDb(trx, context.tenant).table('contract_line_services').insert({
            tenant: context.tenant,
            contract_line_id: planId,
            service_id: data.service_id,
          });
        }

        const baseConfigData = {
          contract_line_id: planId,
          service_id: data.service_id,
          configuration_type: configurationType,
          custom_rate: customRate,
          // ?? not ||: zero seats is a real per-unit quantity.
          quantity: data.quantity ?? 1,
          tenant: context.tenant
        };

        const configId = await configurationService.createConfiguration(
          baseConfigData,
          typeConfig
        ).catch(throwPlanServiceConfigurationApiError);
        
        // Return the created configuration
        return await configurationService.getConfigurationWithDetails(configId);
      }).catch(throwPlanServiceConfigurationApiError);
    }


  /**
   * Remove service from contract line
   */
  async removeServiceFromPlan(
    planId: string,
    serviceId: string,
    context: ServiceContext
  ): Promise<void> {
    const knex = context.db ?? (await this.getKnex()).knex;
    
    return withTransaction(knex, async (trx) => {
      await lockMembershipTarget(trx, context.tenant, planId, 'live');
      const actor = await membershipActor(trx, context);
      await assertMspResourcePermission(actor, context.tenant, 'billing', 'delete', 'Permission denied: billing delete required', trx, false);
      await assertContractLineClientScope(trx, context.tenant, actor, planId);
      // Get configuration to delete
      const config = await tenantDb(trx, context.tenant).table('contract_line_service_configuration')
        .where('contract_line_id', planId)
        .where('service_id', serviceId)
        .first();
      
      if (!config) {
        throw new NotFoundError('Service configuration not found in plan');
      }
      
      // Use service to delete configuration and related data
      const configurationService = new ContractLineServiceConfigurationService(trx, context.tenant);
      await configurationService.deleteConfiguration(config.config_id);
      await tenantDb(trx, context.tenant).table('contract_line_services')
        .where({ contract_line_id: planId, service_id: serviceId })
        .delete();
    }).catch(throwPlanServiceConfigurationApiError);
  }

  /**
   * Update service configuration in plan
   */
  async updatePlanService(
      planId: string,
      serviceId: string,
      data: UpdatePlanServiceData,
      context: ServiceContext
    ): Promise<any> {
      const knex = context.db ?? (await this.getKnex()).knex;
      
      return withTransaction(knex, async (trx) => {
        await lockMembershipTarget(trx, context.tenant, planId, 'live');
        const actor = await membershipActor(trx, context);
        await assertMspResourcePermission(actor, context.tenant, 'billing', 'update', 'Permission denied: billing update required', trx, false);
        await assertContractLineClientScope(trx, context.tenant, actor, planId);
        // Get existing configuration
        const config = await tenantDb(trx, context.tenant).table('contract_line_service_configuration')
          .where('contract_line_id', planId)
          .where('service_id', serviceId)
          .first();
        
        if (!config) {
          throw new NotFoundError('Service configuration not found in plan');
        }
        
        // Update service configuration
        const configurationService = new ContractLineServiceConfigurationService(trx, context.tenant);

        let typeConfig: Record<string, any> = data.type_config || {};
        if (config.configuration_type === 'Fixed') {
          const fixed = await tenantDb(trx, context.tenant).table('contract_line_service_fixed_config')
            .where('config_id', config.config_id)
            .first();
          const storedBasis = fixed?.pricing_basis ?? 'bundle';
          const requestedBasis = typeConfig.pricing_basis;
          if (requestedBasis !== undefined && requestedBasis !== null && requestedBasis !== storedBasis) {
            throw new ValidationError('The pricing basis is chosen when the service is added and cannot be changed; remove the service and add it again');
          }
          const { pricing_basis: _unchangedBasis, ...restTypeConfig } = typeConfig;
          typeConfig = restTypeConfig;
          // custom_rate is the unit-rate alias for a per-unit service (see addServiceToPlan).
          const isUnit = isUnitFixedService({ pricing_basis: storedBasis });
          if (typeConfig.base_rate != null && typeConfig.base_rate_basis == null && !fixed?.base_rate_basis) {
            // Nothing stored and nothing stated: the API's documented unit-rate sense.
            typeConfig = { ...typeConfig, base_rate_basis: 'per_unit' };
          }
          if (isUnit && typeConfig.base_rate != null && data.custom_rate != null && typeConfig.base_rate !== data.custom_rate) {
            throw new ValidationError('custom_rate and type_config.base_rate disagree; provide the unit rate once');
          }
          if (data.quantity !== undefined || (isUnit && (typeConfig.base_rate !== undefined || data.custom_rate !== undefined))) {
            assertFixedServiceInputs({
              pricingBasis: storedBasis,
              quantity: data.quantity ?? Number(config.quantity ?? 1),
              unitRate: isUnit ? (typeConfig.base_rate ?? data.custom_rate ?? null) : null,
            });
          }
        } else if (data.quantity !== undefined && data.quantity < 1) {
          throw new ValidationError('Quantity must be at least 1');
        }

        // Quantity and unit-rate edits on a per-unit service are scheduled as a
        // dated revision by updateConfiguration (never written in place once
        // periods have been billed).
        // type_config / rate_tiers / user_type_rates are not columns of the base
        // configuration; passing them through as base fields fails the write.
        const {
          type_config: _typeConfig,
          rate_tiers: rateTiers,
          user_type_rates: _userTypeRates,
          allow_mid_period: allowMidPeriod,
          mid_period_effective_date: midPeriodEffectiveDate,
          effective_period_start: effectivePeriodStart,
          expected_version: expectedVersion,
          idempotency_key: idempotencyKey,
          ...baseConfigUpdate
        } = data;
        const result = await configurationService.updateConfigurationWithResult(
          config.config_id,
          baseConfigUpdate,
          typeConfig,
          rateTiers as any,
          null,
          allowMidPeriod
            ? {
                allowMidPeriod: true,
                midPeriodEffectiveDate,
                effectivePeriodStart,
                expectedVersion,
                idempotencyKey,
                userId: context.userId ?? null,
              }
            : undefined,
        ).catch(throwPlanServiceConfigurationApiError);

        // A changed true-up is materialized on an editable draft invoice; reprice it
        // (tax, discounts, totals) in this same transaction so a failure rolls back
        // the revision, the ledger and the draft together.
        for (const invoiceId of new Set([result.settledInvoiceId, ...(result.settledInvoiceIds ?? [])])) {
          if (!invoiceId) continue;
          await new BillingEngine().recalculateInvoice(invoiceId, trx, context.tenant).catch((error) => {
            if (!isTaxConfigurationError(error)) throw error;
            throw new UnprocessableEntityError(error.message, { code: error.code, ...error.params });
          });
        }

        // Return updated configuration
        const updatedConfig = await configurationService.getConfigurationWithDetails(config.config_id);
        return allowMidPeriod
          ? { ...updatedConfig, replayed: result.replayed, unchanged: result.unchanged, revision: result.revision ?? null }
          : updatedConfig;
      }).catch(throwPlanServiceConfigurationApiError);
    }


  /**
   * Get all services in a contract line
   */
  async getPlanServices(
    planId: string,
    context: ServiceContext
  ): Promise<Array<any>> {
    const { knex } = await this.getKnex();
    
    const services = await tenantDb(knex, context.tenant).table('contract_line_service_configuration as psc')
      .modify((q) => tenantDb(knex, context.tenant).tenantJoin(q, 'service_catalog as sc', 'psc.service_id', 'sc.service_id'))
      .where('psc.contract_line_id', planId)
      .select(
        'psc.*',
        'sc.service_name',
        'sc.default_rate',
        'sc.unit_of_measure',
        'sc.billing_method',
        'sc.item_kind',
        'sc.is_license'
      );
    
    // Add configuration details for each service
    const servicesWithConfig = await Promise.all(
      services.map(async (service) => {
        this.planServiceConfigService = new ContractLineServiceConfigurationService(knex, context.tenant);
        const details = await this.planServiceConfigService.getConfigurationWithDetails(service.config_id);
        return {
          service: {
            service_id: service.service_id,
            service_name: service.service_name,
            default_rate: service.default_rate,
            unit_of_measure: service.unit_of_measure,
            billing_method: service.billing_method,
            item_kind: service.item_kind,
            is_license: service.is_license
          },
          configuration: service,
          type_config: details.typeConfig,
          rate_tiers: details.rateTiers || []
        };
      })
    );
    
    return servicesWithConfig;
  }

  // ============================================================================
  // CONTRACT MANAGEMENT
  // ============================================================================

  /**
   * List client-owned contract headers exposed by the /contracts resource.
   * Templates are managed through dedicated template endpoints and are excluded here.
   */
  async listContracts(
    options: ListOptions,
    context: ServiceContext
  ): Promise<ListResult<ContractResponse>> {
    const { knex } = await this.getKnex();
    const {
      page = 1,
      limit = 25,
      filters = {} as ContractFilterData,
      sort,
      order,
    } = options;

    const sortColumns: Record<string, string> = {
      contract_name: 'c.contract_name',
      billing_frequency: 'c.billing_frequency',
      is_active: 'c.is_active',
      created_at: 'c.created_at',
      updated_at: 'c.updated_at',
    };
    const sortColumn = sort ? sortColumns[sort] ?? 'c.contract_name' : 'c.contract_name';
    const sortDirection = order === 'desc' ? 'desc' : 'asc';

    const scopedDb = tenantDb(knex, context.tenant);
    const baseQuery = scopedDb.table('contracts as c')
      .modify((q) => scopedDb.tenantJoin(q, 'clients as oc', 'c.owner_client_id', 'oc.client_id', { type: 'left' }))
      .modify((q) => scopedDb.tenantJoin(q, 'contract_lines as cl', 'c.contract_id', 'cl.contract_id', { type: 'left' }))
      .modify((q) => scopedDb.tenantJoin(q, 'client_contracts as cc', 'c.contract_id', 'cc.contract_id', { type: 'left' }))
      .andWhere((builder) => builder.whereNull('c.is_template').orWhere('c.is_template', false))
      .whereNotNull('c.owner_client_id')
      .groupBy('c.tenant', 'c.contract_id', 'oc.client_name')
      .select(
        'c.contract_id',
        'c.contract_name',
        'c.contract_description',
        'c.owner_client_id',
        'c.billing_frequency',
        'c.status',
        'c.is_active',
        'c.is_template',
        ...contractAssignmentPeriodSelects(knex),
        'c.created_at',
        'c.updated_at',
        'c.tenant',
        'oc.client_name as owner_client_name',
        knex.raw('COUNT(DISTINCT cl.contract_line_id)::int as total_plans'),
        knex.raw('COUNT(DISTINCT cc.client_id)::int as clients_using_contract')
      );

    if (filters.contract_name) {
      baseQuery.andWhere('c.contract_name', 'ilike', `%${filters.contract_name}%`);
    }

    if (typeof filters.is_active === 'boolean') {
      baseQuery.andWhere('c.is_active', filters.is_active);
    }

    if (typeof filters.has_plans === 'boolean') {
      baseQuery.havingRaw(
        `COUNT(DISTINCT cl.contract_line_id) ${filters.has_plans ? '>' : '='} 0`
      );
    }

    if (typeof filters.clients_count_min === 'number') {
      baseQuery.havingRaw('COUNT(DISTINCT cc.client_id) >= ?', [filters.clients_count_min]);
    }

    if (typeof filters.clients_count_max === 'number') {
      baseQuery.havingRaw('COUNT(DISTINCT cc.client_id) <= ?', [filters.clients_count_max]);
    }

    const [contracts, [{ count }]] = await Promise.all([
      baseQuery
        .clone()
        .orderBy(sortColumn, sortDirection)
        .limit(limit)
        .offset((page - 1) * limit),
      knex
        .from(baseQuery.clone().as('client_owned_contracts'))
        .count('* as count'),
    ]);

    const contractsWithLinks = contracts.map((contract: any) =>
      addHateoasLinks(
        // Public v1 shape: `client_id` aliases the owning client, matching the
        // createContract response so create and list project the same fields.
        { ...contract, client_id: contract.owner_client_id },
        this.generateContractLinks(contract.contract_id, context)
      )
    );

    return {
      data: contractsWithLinks as ContractResponse[],
      total: parseInt(String(count ?? '0'), 10),
    };
  }

  /**
   * Create a client-owned contract the way the UI wizard does: header, client assignment
   * (client_contracts row, via the shared createClientContractAssignment) and optional contract
   * lines commit in ONE transaction. If any step fails nothing is written, so a failed create
   * can never leave an orphaned, UI-invisible header behind.
   */
  async createContract(
    data: CreateContractData,
    context: ServiceContext
  ): Promise<ContractResponse> {
    const { knex } = await this.getKnex();

    const ownerClientId = this.resolveContractOwnerClientId(data);
    if (typeof ownerClientId !== 'string' || ownerClientId.trim().length === 0) {
      throw new ValidationError('Non-template contracts require an owning client');
    }

    const startDate = toDateOnly(data.start_date);
    if (!startDate) {
      throw new ValidationError('start_date is required');
    }
    const endDate = toDateOnly(data.end_date) ?? null;

    const { contract, assignment, lines } = await withTransaction(knex, async (trx) => {
      await this.validateClientExists(ownerClientId, context, trx);

      // `client_id` is the public alias for the owning client; it maps onto
      // `owner_client_id` below and must not re-enter the insert via `...rest`.
      // Assignment terms and `lines` belong to client_contracts / contract_lines, not the header.
      const {
        contract_description,
        client_id: _clientId,
        lines: lineInputs,
        billing_profile_id,
        renewal_mode,
        notice_period_days,
        renewal_term_months,
        use_tenant_renewal_defaults,
        renewal_due_date_action_policy,
        renewal_ticket_board_id,
        renewal_ticket_status_id,
        renewal_ticket_priority,
        renewal_ticket_assignee_id,
        po_required,
        po_number,
        po_amount,
        ...rest
      } = data as any;

      const status = data.status ?? 'draft';
      const contractData = await this.addCreateAuditFields(
        trx,
        {
          contract_id: uuidv4(),
          ...rest,
          contract_description,
          owner_client_id: ownerClientId,
          // A contract is billed in its client's currency (same resolution as the wizard).
          currency_code: await resolveClientContractCurrency(trx, context.tenant, ownerClientId),
          start_date: data.start_date,
          end_date: data.end_date,
          // The owning client is enforced, so this is a non-template contract.
          // Explicitly flag it (the column defaults to true) so non-template
          // listings/reports that filter on is_template don't silently drop it.
          is_template: false,
          status,
        },
        context,
        'contracts'
      );

      const [contract] = await tenantDb(trx, context.tenant).table('contracts').insert(contractData).returning('*');

      // Same rule as the wizard: a draft contract carries an inactive assignment.
      const assignment = await this.runAssignmentOperation(() =>
        createClientContractAssignment(trx, context.tenant, {
          client_id: ownerClientId,
          contract_id: contract.contract_id,
          start_date: startDate,
          end_date: endDate,
          is_active: contract.is_active === true && status !== 'draft',
          billing_profile_id: billing_profile_id ?? null,
          renewal_mode,
          notice_period_days,
          renewal_term_months,
          use_tenant_renewal_defaults,
          renewal_due_date_action_policy,
          renewal_ticket_board_id,
          renewal_ticket_status_id,
          renewal_ticket_priority,
          renewal_ticket_assignee_id,
          po_required,
          po_number,
          po_amount,
        })
      );

      const lines: IContractLineMapping[] = [];
      // `addContractLineSchema` accepts the caller's choice for a line whose
      // frequency diverges from this client's cycle, so it has to reach the
      // clone: without it a quarterly client-cadence template line on a monthly
      // client was refused as "choice required" even when the request answered
      // the question.
      for (const line of (lineInputs ?? []) as Array<{
        contract_line_id: string;
        custom_rate?: number;
        divergent_frequency_resolution?: DivergentFrequencyResolution;
        billing_profile_id?: string | null;
      }>) {
        lines.push(
          await this.addContractLineInTransaction(
            contract.contract_id,
            line.contract_line_id,
            line.custom_rate,
            context,
            trx,
            line.divergent_frequency_resolution,
            line.billing_profile_id
          )
        );
      }

      // Lines are in place, so the assignment's service periods can be materialised.
      if (assignment.is_active) {
        await syncRecurringServicePeriodsForContract(trx, {
          tenant: context.tenant,
          contractId: contract.contract_id,
          sourceRunPrefix: 'api_contract_create',
        });
      }

      return { contract, assignment, lines };
    });

    await this.publishContractCreated(contract, assignment, ownerClientId, startDate, endDate, context);

    return addHateoasLinks(
      {
        ...contract,
        client_id: contract.owner_client_id,
        // The public contract period is assignment-owned. Return the same
        // date-only values used by list/detail projections instead of the
        // timestamp precision retained on the contract header.
        start_date: assignment.start_date,
        end_date: assignment.end_date,
        assignment: this.withAssignmentLinks(contract.contract_id, assignment),
        contract_lines: lines,
      },
      this.generateContractLinks(contract.contract_id, context)
    ) as ContractResponse;
  }

  /**
   * Get one non-template contract with its assignments and contract lines.
   */
  async getContract(contractId: string, context: ServiceContext): Promise<ContractResponse> {
    const { knex } = await this.getKnex();
    const db = tenantDb(knex, context.tenant);

    const query = db.table('contracts as c');
    db.tenantJoin(query, 'clients as oc', 'c.owner_client_id', 'oc.client_id', { type: 'left' });
    const contract = await query
      .where('c.contract_id', contractId)
      .andWhere((builder: Knex.QueryBuilder) => builder.whereNull('c.is_template').orWhere('c.is_template', false))
      .first('c.*', 'oc.client_name as owner_client_name');
    if (!contract) {
      throw new NotFoundError('Contract not found');
    }

    const [assignments, contractLines] = await Promise.all([
      getClientContractsByContractId(knex, context.tenant, contractId),
      db.table('contract_lines')
        .where({ contract_id: contractId })
        .orderBy('display_order', 'asc')
        .select(
          'contract_line_id',
          'contract_line_name',
          'contract_line_type',
          'billing_frequency',
          'custom_rate',
          'display_order',
          'is_active',
          'billing_profile_id'
        ),
    ]);

    return addHateoasLinks(
      {
        ...contract,
        client_id: contract.owner_client_id,
        assignments: assignments.map((assignment) => this.withAssignmentLinks(contractId, assignment)),
        contract_lines: contractLines,
      },
      this.generateContractLinks(contractId, context)
    ) as ContractResponse;
  }

  /** Which billing profile each active line of the contract is invoiced on, and why. Works for a draft contract. */
  async getContractBillingTrace(
    contractId: string,
    options: { client_contract_id?: string; as_of?: string },
    context: ServiceContext
  ) {
    const { knex } = await this.getKnex();
    await assertContractClientScope(knex, context.tenant, subjectFromServiceContext(context), contractId);
    let trace: Awaited<ReturnType<typeof loadContractBillingTrace>>;
    try {
      trace = await loadContractBillingTrace(knex, context.tenant, {
        contractId, clientContractId: options.client_contract_id, asOf: options.as_of,
      });
    } catch (error) {
      if (error instanceof Error && error.message === 'That assignment does not belong to this contract.') {
        throw new NotFoundError('Contract assignment not found on this contract');
      }
      if (error instanceof Error && error.message === 'That billing profile belongs to a different client.') {
        throw new ConflictError('The contract or one of its lines points at a billing profile of a different client. Assign a profile of the contract\'s client.');
      }
      throw error;
    }
    if (!trace) {
      throw new NotFoundError('Contract not found, or it has no client to bill');
    }
    const { asOf, lines, profiles, workItemProfiles = [], warnings } = trace;
    return { contract_id: contractId, ...snakeCaseKeys({ asOf, lines, profiles, workItemProfiles, warnings }) };
  }

  /**
   * Update contract header fields with the same rules and events as the UI (shared
   * updateContractHeaderWithEvents).
   */
  async updateContract(
    contractId: string,
    data: UpdateContractData,
    context: ServiceContext
  ): Promise<ContractResponse> {
    const { knex } = await this.getKnex();

    const current = await ContractModel.getById(knex, context.tenant, contractId);
    if (!current) {
      throw new NotFoundError('Contract not found');
    }

    // Client-scope gate, as on the UI action: this update can take a renewal draft live, which
    // re-owns the expiring term's prepaid blocks and re-materializes its service periods for the
    // owning client. The subject comes from the verified `userId` (and API key) rather than from
    // an attached user object, so a context that carries only ids is gated too instead of
    // skipping the check.
    if (current.owner_client_id) {
      const clientScope = await createClientScopeContext(knex, context.tenant, subjectFromServiceContext(context));
      if (!await clientScope.permits('client', current.owner_client_id)) {
        throw new ForbiddenError('Cannot update contracts for this client');
      }
    }

    try {
      await updateContractHeaderWithEvents(knex, context.tenant, current, data as any, context.userId);
    } catch (error) {
      // Taking a renewal draft live here completes the renewal; a refusal is about the
      // draft's dates and the operator can fix it, so 422 rather than 500.
      if (error instanceof RenewalActivationError) {
        throw new UnprocessableEntityError(error.message);
      }
      if (error instanceof ContractUpdateError) {
        // System-managed contracts are not editable at all (422); the remaining rules are
        // conflicts with the contract's current state (409).
        if (error.code === 'SYSTEM_MANAGED') {
          throw new UnprocessableEntityError(error.message);
        }
        throw new ConflictError(error.message);
      }
      throw error;
    }

    return this.getContract(contractId, context);
  }

  /**
   * Delete a contract with exactly the UI's rules and events (shared deleteContractWithEvents).
   */
  async deleteContract(contractId: string, context: ServiceContext): Promise<void> {
    const { knex } = await this.getKnex();

    try {
      await deleteContractWithEvents(knex, context.tenant, contractId, context.userId);
    } catch (error) {
      if (error instanceof ContractDeletionError) {
        switch (error.code) {
          case 'NOT_FOUND':
            throw new NotFoundError('Contract not found');
          case 'SYSTEM_MANAGED':
            throw new UnprocessableEntityError(error.message);
          case 'HAS_INVOICES':
            throw new ConflictError(error.message);
        }
      }
      throw error;
    }
  }

  /**
   * List the client assignments (client_contracts rows) of a contract.
   */
  async listContractAssignments(contractId: string, context: ServiceContext): Promise<any[]> {
    const { knex } = await this.getKnex();
    await this.requireNonTemplateContract(knex, contractId, context);
    const assignments = await getClientContractsByContractId(knex, context.tenant, contractId);
    return assignments.map((assignment) => this.withAssignmentLinks(contractId, assignment));
  }

  /**
   * Assign a contract to its owning client (e.g. an existing contract that has no
   * client_contracts row and is therefore invisible in the UI).
   */
  async createContractAssignment(
    contractId: string,
    data: CreateContractAssignmentData,
    context: ServiceContext
  ): Promise<any> {
    const { knex } = await this.getKnex();

    const startDate = toDateOnly(data.start_date);
    if (!startDate) {
      throw new ValidationError('start_date is required');
    }
    const endDate = toDateOnly(data.end_date) ?? null;

    const created = await withTransaction(knex, async (trx) => {
      const contract = await this.requireNonTemplateContract(trx, contractId, context);
      if (contract.is_system_managed_default === true) {
        throw new UnprocessableEntityError(
          'System-managed default contracts are attribution-only; manual assignment authoring is disabled.'
        );
      }

      // Contracts are client-owned: the assignment is to the owner, as the wizard always does.
      const clientId = data.client_id ?? contract.owner_client_id;
      if (!clientId || clientId !== contract.owner_client_id) {
        throw new UnprocessableEntityError('A contract can only be assigned to its owning client');
      }

      const existing = await getClientContractsByContractId(trx, context.tenant, contractId);
      if (existing.length > 0) {
        throw new ConflictError(
          'Contract already has a client assignment; update it instead',
          { client_contract_id: existing[0].client_contract_id }
        );
      }

      const {
        client_id: _clientId,
        start_date: _start,
        end_date: _end,
        is_active,
        ...terms
      } = data as any;
      const assignment = await this.runAssignmentOperation(() =>
        createClientContractAssignment(trx, context.tenant, {
          ...terms,
          billing_profile_id: terms.billing_profile_id ?? null,
          client_id: clientId,
          contract_id: contractId,
          start_date: startDate,
          end_date: endDate,
          is_active: is_active ?? (contract.is_active === true && contract.status !== 'draft'),
        })
      );

      if (assignment.is_active) {
        await syncRecurringServicePeriodsForContract(trx, {
          tenant: context.tenant,
          contractId,
          sourceRunPrefix: 'api_client_contract_assignment_create',
        });
      }
      return assignment;
    });

    return this.withAssignmentLinks(contractId, created);
  }

  /**
   * Update an assignment. `is_active: true` activates the assignment and its contract header
   * together (the UI's "Set to Active"); other fields go through updateClientContractAssignment.
   */
  async updateContractAssignment(
    contractId: string,
    clientContractId: string,
    data: UpdateContractAssignmentData,
    context: ServiceContext
  ): Promise<any> {
    const { knex } = await this.getKnex();

    const updated = await withTransaction(knex, async (trx) => {
      const contract = await this.requireNonTemplateContract(trx, contractId, context);
      const existing = await getClientContractById(trx, context.tenant, clientContractId);
      if (!existing || existing.contract_id !== contractId) {
        throw new NotFoundError('Client contract assignment not found');
      }
      if (contract.is_system_managed_default === true) {
        throw new UnprocessableEntityError(
          'System-managed default contracts are attribution-only; assignment lifecycle and date edits are disabled.'
        );
      }

      const { is_active, start_date, end_date, ...terms } = data as any;
      const fieldUpdates: Record<string, unknown> = { ...terms };
      if (start_date !== undefined) fieldUpdates.start_date = toDateOnly(start_date);
      if (end_date !== undefined) fieldUpdates.end_date = toDateOnly(end_date) ?? null;
      if (is_active === false) fieldUpdates.is_active = false;

      let result = existing;
      if (Object.keys(fieldUpdates).length > 0) {
        result = await this.runAssignmentOperation(() =>
          updateClientContractAssignment(trx, context.tenant, clientContractId, fieldUpdates as any)
        );
      }
      if (is_active === true) {
        // Client-scope gate, as on the UI "Set to Active": the completion below re-owns the
        // expiring term's prepaid blocks and truncates its term for the owning client.
        if (existing.client_id) {
          const clientScope = await createClientScopeContext(trx, context.tenant, subjectFromServiceContext(context));
          if (!await clientScope.permits('client', existing.client_id)) {
            throw new ForbiddenError('Cannot change contract assignments for this client');
          }
        }
        result = await this.runAssignmentOperation(() =>
          activateClientContractAssignment(trx, context.tenant, clientContractId)
        );
        // Same shared completion as the UI "Set to Active": a renewal draft going live
        // re-owns its blocks, truncates the expiring term and closes the work item. A
        // refusal is about the draft's dates, so it answers 422, not 500.
        try {
          await completeRenewalActivation(trx, context.tenant, {
            activatedContractId: contractId,
            actorUserId: context.userId ?? null,
          });
        } catch (error) {
          if (error instanceof RenewalActivationError) {
            throw new UnprocessableEntityError(error.message);
          }
          throw error;
        }
      }

      await syncRecurringServicePeriodsForContract(trx, {
        tenant: context.tenant,
        contractId,
        sourceRunPrefix: 'api_client_contract_assignment_update',
      });
      // Completion cancels the source's superseded renewal. Schedule the successor's
      // opening block in this transaction, just as UI assignment activation does.
      await syncPrepaidBlockIssuancesForContract(trx, context.tenant, contractId);
      return result;
    });

    await checkAndReactivateExpiredContract(knex, context.tenant, contractId);

    const refreshed = await getClientContractById(knex, context.tenant, clientContractId);
    return this.withAssignmentLinks(contractId, refreshed ?? updated);
  }

  /**
   * Remove an assignment. Refused once any invoice references it (end it with an update
   * instead: set end_date or is_active=false).
   */
  async deleteContractAssignment(
    contractId: string,
    clientContractId: string,
    context: ServiceContext
  ): Promise<void> {
    const { knex } = await this.getKnex();

    const removed = await withTransaction(knex, async (trx) => {
      const contract = await this.requireNonTemplateContract(trx, contractId, context);
      const existing = await getClientContractById(trx, context.tenant, clientContractId);
      if (!existing || existing.contract_id !== contractId) {
        throw new NotFoundError('Client contract assignment not found');
      }
      if (contract.is_system_managed_default === true) {
        throw new UnprocessableEntityError(
          'System-managed default contracts are attribution-only; assignment lifecycle and date edits are disabled.'
        );
      }

      const db = tenantDb(trx, context.tenant);
      const chargeRef = await db.table('invoice_charges').where({ client_contract_id: clientContractId }).first('item_id');
      const invoiceRef = await db.table('invoices').where({ client_contract_id: clientContractId }).first('invoice_id');
      if (chargeRef || invoiceRef) {
        throw new ConflictError(
          'Cannot delete an assignment that has associated invoices; end it with an update instead'
        );
      }

      await db.table('client_contracts').where({ client_contract_id: clientContractId }).delete();
      return existing;
    });

    const occurredAt = new Date().toISOString();
    await publishNonCatalogWorkflowEvent({
      eventType: 'CLIENT_CONTRACT_DELETED',
      payload: {
        clientContractId,
        contractId,
        clientId: removed.client_id,
        userId: context.userId,
        timestamp: occurredAt,
      },
      ctx: {
        tenantId: context.tenant,
        occurredAt,
        actor: { actorType: 'USER' as const, actorUserId: context.userId },
      },
      idempotencyKey: `client_contract_deleted:${clientContractId}:${occurredAt}`,
    });
  }

  private async requireNonTemplateContract(
    conn: Knex | Knex.Transaction,
    contractId: string,
    context: ServiceContext
  ): Promise<any> {
    const contract = await tenantDb(conn, context.tenant).table('contracts')
      .where({ contract_id: contractId })
      .andWhere((builder: Knex.QueryBuilder) => builder.whereNull('is_template').orWhere('is_template', false))
      .first();
    if (!contract) {
      throw new NotFoundError('Contract not found');
    }
    return contract;
  }

  /**
   * The shared assignment engine reports domain failures as ClientContractError; translate the
   * code to the API's HTTP errors instead of letting them surface as 500s.
   */
  private async runAssignmentOperation<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      if (error instanceof ClientContractError) {
        switch (error.code) {
          case 'NOT_FOUND':
            throw new NotFoundError(error.message);
          case 'CONFLICT':
            throw new ConflictError(error.message);
          case 'INVALID':
            throw new ValidationError(error.message);
        }
      }
      throw error;
    }
  }

  private withAssignmentLinks(contractId: string, assignment: any): any {
    const href = `/api/v1/contracts/${contractId}/assignments/${assignment.client_contract_id}`;
    return {
      ...assignment,
      _links: {
        self: { href, method: 'GET', rel: 'self' },
        edit: { href, method: 'PUT', rel: 'edit' },
        delete: { href, method: 'DELETE', rel: 'delete' },
        collection: { href: `/api/v1/contracts/${contractId}/assignments`, method: 'GET', rel: 'collection' },
        contract: { href: `/api/v1/contracts/${contractId}`, method: 'GET', rel: 'contract' },
      },
    };
  }

  /**
   * CONTRACT_CREATED, same payload and idempotency key as the wizard. Published after commit;
   * a bus failure must not turn a committed create into a 500.
   */
  private async publishContractCreated(
    contract: any,
    assignment: any,
    clientId: string,
    startDate: string,
    endDate: string | null,
    context: ServiceContext
  ): Promise<void> {
    const createdAt = new Date(contract.created_at ?? Date.now()).toISOString();
    try {
      await publishWorkflowEvent({
        eventType: 'CONTRACT_CREATED',
        payload: buildContractCreatedPayload({
          contractId: contract.contract_id,
          clientId,
          createdByUserId: context.userId,
          createdAt,
          startDate,
          endDate,
          status: assignment.assignment_status ?? contract.status,
        }),
        ctx: {
          tenantId: context.tenant,
          occurredAt: createdAt,
          actor: { actorType: 'USER' as const, actorUserId: context.userId },
        },
        idempotencyKey: `contract_created:${contract.contract_id}:${clientId}`,
      });
    } catch (error) {
      console.error('Failed to publish CONTRACT_CREATED for API-created contract', {
        contractId: contract.contract_id,
        error,
      });
    }
  }

  /**
   * Resolve the owning client id for a contract. The public v1 create contract
   * schema exposes `client_id`; internal callers historically sent
   * `owner_client_id`. Accept both and prefer `client_id` so a payload that
   * includes both stays consistent.
   */
  private resolveContractOwnerClientId(data: CreateContractData): string {
    const clientId = (data as any).client_id;
    const ownerClientId = (data as any).owner_client_id;
    const value = clientId ?? ownerClientId;
    return typeof value === 'string' ? value.trim() : '';
  }

  /**
   * Associate a contract line with a contract
   */
  async addContractLine(
    contractId: string,
    contractLineId: string,
    customRate: number | undefined,
    context: ServiceContext,
    divergentFrequencyResolution?: DivergentFrequencyResolution,
    billingProfileId?: string | null
  ): Promise<IContractLineMapping> {
    const { knex } = await this.getKnex();

    return withTransaction(knex, async (trx) => {
      const line = await this.addContractLineInTransaction(
        contractId, contractLineId, customRate, context, trx, divergentFrequencyResolution, billingProfileId,
      );
      // Use the cloned live identity, not the source template line. The
      // create-with-lines caller syncs its whole contract after all copies.
      await syncRecurringServicePeriodsForContractLine(trx, {
        tenant: context.tenant,
        contractLineId: line.contract_line_id,
        sourceRunPrefix: 'api_contract_line_attach',
      });
      await syncPrepaidBlockIssuancesForContractLine(trx, context.tenant, line.contract_line_id);
      return line;
    });
  }

  /**
   * The body of addContractLine, runnable inside a caller's transaction so create-with-lines
   * and POST /contracts/{id}/contract-lines share one implementation.
   */
  private async addContractLineInTransaction(
    contractId: string,
    contractLineId: string,
    customRate: number | undefined,
    context: ServiceContext,
    trx: Knex.Transaction,
    divergentFrequencyResolution?: DivergentFrequencyResolution,
    billingProfileId?: string | null
  ): Promise<IContractLineMapping> {
    await lockTenantBilling(trx, context.tenant);
    await this.validateContractExists(contractId, context, trx);
    await assertContractClientScope(trx, context.tenant, subjectFromServiceContext(context), contractId);

    try {
      const line = await repositoryAddContractLine(
        trx,
        context.tenant,
        contractId,
        contractLineId,
        customRate,
        divergentFrequencyResolution,
        billingProfileId,
      );
      // A new line starts unassigned, so null has nothing to clear.
      if (billingProfileId) {
        await this.applyLineBillingProfile(trx, context, line.contract_line_id, billingProfileId);
      }
      return { ...line, billing_profile_id: billingProfileId ?? null };
    } catch (error) {
      if (error instanceof ContractLineSourceNotFoundError) {
        throw new NotFoundError('Contract Line not found');
      }
      if (error instanceof ContractTemplateLineNotFoundError) {
        // A template line can exist independently of any live line. Check the
        // live table only when cloning found no template source.
        await this.getExistingPlan(contractLineId, context, trx);
        throw new ValidationError(
          `Only contract-template lines can be cloned onto a contract through this endpoint. Contract line ${contractLineId} is not a contract-template line.`
        );
      }
      throw error;
    }
  }

  /**
   * Remove a contract line from a contract
   */
  async removeContractLine(
    contractId: string,
    contractLineId: string,
    context: ServiceContext
  ): Promise<void> {
    const { knex } = await this.getKnex();
    
    return withTransaction(knex, async (trx) => {
      await lockTenantBilling(trx, context.tenant);
      // Check if this contract is assigned to any clients via client_contracts
      // If so, we shouldn't allow removing contract lines
      const clientAssignments = await tenantDb(trx, context.tenant).table('client_contracts as cc')
        .where('cc.contract_id', contractId)
        .count<{ count: string }[]>({ count: '*' });

      const assignmentCount = parseInt(clientAssignments?.[0]?.count ?? '0', 10);

      if (assignmentCount > 0) {
        throw new ConflictError('Cannot remove contract line: the contract is assigned to clients');
      }

      await repositoryRemoveContractLine(trx, context.tenant, contractId, contractLineId);
    });
  }

  // ============================================================================
  // COMPANY ASSIGNMENT OPERATIONS
  // ============================================================================

  /**
   * List contract lines that belong to client contracts (the live, client-owned
   * lines created by assignPlanToClient). A client contract line is a
   * contract_lines row whose contract_id belongs to a client_contracts row, so
   * we join the two and surface the client_id / client_contract_id alongside the
   * line. Supports the clientContractLineFilterSchema filters and pagination.
   */
  async listClientContractLines(
    options: ListOptions,
    context: ServiceContext
  ): Promise<ListResult<any>> {
    const { knex } = await this.getKnex();
    const { page = 1, limit = 25, filters = {} as any, sort, order } = options;

    const buildQuery = () => {
      let q = tenantDb(knex, context.tenant).table('contract_lines as cl')
        .modify((query) => tenantDb(knex, context.tenant).tenantJoin(query, 'client_contracts as cc', 'cl.contract_id', 'cc.contract_id'));

      if (filters.client_id) q = q.where('cc.client_id', filters.client_id);
      if (filters.contract_line_id) q = q.where('cl.contract_line_id', filters.contract_line_id);
      if (filters.service_category) q = q.where('cl.service_category', filters.service_category);
      if (filters.is_active !== undefined) q = q.where('cl.is_active', filters.is_active);
      if (filters.has_custom_rate !== undefined) {
        q = filters.has_custom_rate ? q.whereNotNull('cl.custom_rate') : q.whereNull('cl.custom_rate');
      }
      if (filters.start_date_from) q = q.where('cc.start_date', '>=', filters.start_date_from);
      if (filters.start_date_to) q = q.where('cc.start_date', '<=', filters.start_date_to);
      if (filters.end_date_from) q = q.where('cc.end_date', '>=', filters.end_date_from);
      if (filters.end_date_to) q = q.where('cc.end_date', '<=', filters.end_date_to);
      return q;
    };

    const SORTABLE = ['contract_line_name', 'service_category', 'display_order', 'created_at'];
    const sortColumn = sort && SORTABLE.includes(sort) ? sort : 'created_at';
    const sortOrder = order === 'asc' ? 'asc' : 'desc';

    const [{ count }] = await buildQuery().count('* as count');
    const data = await buildQuery()
      .select(
        'cl.*',
        'cc.client_id',
        'cc.client_contract_id',
        'cc.start_date',
        'cc.end_date',
        'cc.is_active as contract_is_active'
      )
      .orderBy(`cl.${sortColumn}`, sortOrder)
      .limit(limit)
      .offset((page - 1) * limit);

    return { data, total: parseInt(count as string, 10) };
  }

  /**
   * Assign contract line to client
   * Creates a new contract_line for the client's contract based on a template line.
   */
  async assignPlanToClient(
    data: CreateClientContractLineData,
    context: ServiceContext
  ): Promise<ClientContractLineResponse> {
    const { knex } = await this.getKnex();

    return withTransaction(knex, async (trx) => {
      await lockTenantBilling(trx, context.tenant);
      // Validate template line exists (assignment clones a template line onto a client contract,
      // so a matching contract_template_lines row is expected and must not trigger the
      // /api/v1/contract-lines template-line guard).
      const templateLine = await this.getExistingPlan(data.contract_line_id, context, trx, {
        allowTemplateLine: true,
      });

      // Validate client exists
      await this.validateClientExists(data.client_id, context, trx);

      // Get the client's contract to assign this line to
      let targetContractId: string | null = null;
      let templateContractId: string | null = null;

      if (data.client_contract_id) {
        const clientContract = await tenantDb(trx, context.tenant).table('client_contracts')
          .where('client_contract_id', data.client_contract_id)
          .first('template_contract_id', 'contract_id');

        if (clientContract) {
          targetContractId = clientContract.contract_id;
          templateContractId = clientContract.template_contract_id ?? null;
        }
      }

      if (!targetContractId) {
        throw new NotFoundError('Client contract not found or missing contract_id');
      }
      // The frequency refusal below names the owning client's billing cycle.
      await assertContractClientScope(trx, context.tenant, subjectFromServiceContext(context), targetContractId);
      if (!templateContractId) {
        throw new ConflictError(
          `Client contract ${data.client_contract_id} is missing template provenance (template_contract_id) required for template clone operations`
        );
      }

      // Renewed or replacement assignments must create a fresh line identity so
      // historical recurring detail periods stay attached to the superseded line.
      // The template link stays as provenance on the assignment/response, but
      // recurring cadence fields are copied onto the live line and do not keep
      // following future template edits.
      // A template line authored "quarterly, 900.00" on the client schedule
      // would bill 900.00 every CLIENT period here, because the engine derives a
      // client-cadence line's service periods from `clients.billing_cycle` and
      // never reads `billing_frequency`. The template line's own cadence owner
      // decides: a contract-cadence line copies through at its authored
      // frequency, a client-cadence one takes the client's cycle — and a
      // divergent client-cadence copy needs the caller's explicit
      // `divergent_frequency_resolution` (otherwise a 400 naming both options,
      // raised before anything is written).
      // Resolved BEFORE the duplicate-clone guard below, because the guard has
      // to look for the cadence columns this clone will actually write: a
      // divergent copy stores the client's cycle, so comparing the template's
      // own frequency would match nothing and let a second identical clone in.
      const copiedCadence = resolveCopiedClientCadenceFrequency({
        sourceCadenceOwner: templateLine.cadence_owner,
        sourceBillingFrequency: templateLine.billing_frequency,
        clientBillingCycle: await getContractLineBillingCycle(
          trx,
          context.tenant,
          targetContractId,
          { billingProfileId: data.billing_profile_id },
        ),
        resolution: data.divergent_frequency_resolution,
      });
      // LEVERAGE: pattern recurring-storage-copy — copy sites each re-derive (billing_timing, cadence_owner) from the source row; a shared copy helper would remove the repeated per-site normalization
      const templateRecurringStorage = normalizeRecurringStorageForLineType({
        billing_timing: templateLine.billing_timing,
        cadence_owner: copiedCadence.cadence_owner,
      }, templateLine.contract_line_type);

      // The client contract owns the live cloned line. Reject only true duplicate
      // clones inside that target contract rather than colliding on the removed
      // client_contract_lines assignment rows.
      await this.validateNoOverlappingAssignments(
        data,
        templateLine,
        targetContractId,
        {
          billing_frequency: copiedCadence.billing_frequency ?? templateLine.billing_frequency,
          billing_timing: templateRecurringStorage.billing_timing,
          cadence_owner: templateRecurringStorage.cadence_owner,
        },
        context,
        trx,
      );

      const newContractLineId = uuidv4();
      // The template's amounts in the TARGET contract's currency. The template
      // line's own custom_rate / overtime_rate columns are in the template's
      // currency and are never copied onto the contract line.
      const templateAmounts = await resolveTemplateAmountsForContract(
        trx,
        context.tenant,
        templateContractId,
        targetContractId,
      );
      const templateAmountReader = legacyCloneAmountReader(templateAmounts, data.contract_line_id);
      const contractLineData = await this.addCreateAuditFields(trx, {
        contract_line_id: newContractLineId,
        contract_id: targetContractId,
        contract_line_name: templateLine.contract_line_name,
        description: templateLine.description,
        billing_frequency: copiedCadence.billing_frequency ?? templateLine.billing_frequency,
        contract_line_type: templateLine.contract_line_type,
        service_category: templateLine.service_category ?? data.service_category,
        billing_timing: templateRecurringStorage.billing_timing,
        cadence_owner: templateRecurringStorage.cadence_owner,
        is_active: data.is_active ?? true,
        is_custom: false,
        custom_rate: data.custom_rate ?? templateAmountReader.lineRate(),
        display_order: templateLine.display_order ?? 0,
        enable_proration: templateLine.enable_proration,
        enable_overtime: templateLine.enable_overtime,
        overtime_rate: templateAmountReader.lineOvertimeRate(),
        overtime_threshold: templateLine.overtime_threshold,
        enable_after_hours_rate: templateLine.enable_after_hours_rate,
        after_hours_multiplier: templateLine.after_hours_multiplier,
        // Carried explicitly: the column defaults to 15, so omitting these
        // would override a source line that says "no minimum" / "no rounding".
        minimum_billable_time: templateLine.minimum_billable_time ?? null,
        round_up_to_nearest: templateLine.round_up_to_nearest ?? null,
      }, context);

      const [newContractLine] = await tenantDb(trx, context.tenant).table('contract_lines')
        .insert(await this.filterAuditFields(trx, contractLineData))
        .returning('*');

      // LEVERAGE: pattern template-clone-substrate — legacy clone path; see cloneTemplateLineToContract (alga-2026-0002371).
      // Clone services and configuration from template
      await cloneTemplateContractLine(trx, {
        tenant: context.tenant,
        templateContractLineId: data.contract_line_id,
        contractLineId: newContractLineId,
        templateContractId,
        overrideRate: data.custom_rate ?? null,
        effectiveDate: data.start_date,
        amounts: templateAmounts,
      });
      await this.applyLineBillingProfile(trx, context, newContractLineId, data.billing_profile_id);

      await syncRecurringServicePeriodsForContractLine(trx, {
        tenant: context.tenant,
        contractLineId: newContractLineId,
        sourceRunPrefix: 'api_contract_line_assign',
      });
      await syncPrepaidBlockIssuancesForContractLine(trx, context.tenant, newContractLineId);

      // Return response in legacy format for backwards compatibility
      const response = {
        ...newContractLine,
        billing_profile_id: data.billing_profile_id ?? null,
        client_contract_line_id: newContractLine.contract_line_id,
        client_id: data.client_id,
        client_contract_id: data.client_contract_id,
        start_date: data.start_date,
        end_date: data.end_date,
        template_contract_line_id: data.contract_line_id,
      };

      return addHateoasLinks(response, this.generateClientPlanLinks(newContractLine.contract_line_id, context)) as ClientContractLineResponse;
    });
  }

  /**
   * Unassign contract line from client
   * Client-owned lines are canonical after the post-drop cutover, so
   * unassignment deactivates the cloned contract_line directly.
   */
  async unassignPlanFromClient(
    clientContractLineId: string,
    context: ServiceContext,
    options: { discardUnbilledPeriods?: boolean } = {}
  ): Promise<void> {
    const { knex } = await this.getKnex();

    return withTransaction(knex, async (trx) => {
      await lockTenantBilling(trx, context.tenant);
      const line = await tenantDb(trx, context.tenant).table('contract_lines as cl')
        .modify((q) => tenantDb(trx, context.tenant).tenantJoin(q, 'contracts as c', 'cl.contract_id', 'c.contract_id'))
        .where('cl.contract_line_id', clientContractLineId)
        .select({ is_active: 'cl.is_active' })
        .first();

      if (!line) {
        throw new NotFoundError('Client contract line assignment not found');
      }

      await assertContractLineClientScope(trx, context.tenant, subjectFromServiceContext(context), clientContractLineId);
      if (line.is_active === false) return;

      await this.assertSafeDeactivation(clientContractLineId, 'remove', context, trx, options);
      if (options.discardUnbilledPeriods) {
        await discardFinishedUnbilledPeriods(trx, context.tenant, clientContractLineId);
      }

      const updateData = await this.addUpdateAuditFields(trx, {
        is_active: false
      }, context);

      await tenantDb(trx, context.tenant).table('contract_lines')
        .where('contract_line_id', clientContractLineId)
        .update(await this.filterAuditFields(trx, updateData));
      await retireContractLineBilling(trx, context.tenant, clientContractLineId);
    });
  }

  // ============================================================================
  // PLAN ACTIVATION AND LIFECYCLE
  // ============================================================================

  /**
   * Activate or deactivate contract line
   */
  async setPlanActivation(
    planId: string,
    data: PlanActivationData,
    context: ServiceContext
  ): Promise<ContractLineResponse> {
    const { knex } = await this.getKnex();
    
    return withTransaction(knex, async (trx) => {
      await lockTenantBilling(trx, context.tenant);
      const plan = await this.getExistingPlan(planId, context, trx);
      // Rescheduling the line reads and writes its client's invoicing schedule.
      await assertContractLineClientScope(trx, context.tenant, subjectFromServiceContext(context), planId);
      
      // Validate deactivation is safe
      if (!data.is_active) {
        const usage = await this.isPlanInUse(planId, context, trx);
        if (usage.inUse && !data.reason) {
          throw new ConflictError('Cannot deactivate plan that is in use without providing a reason');
        }
        await this.assertMayBeSwitchedOff(plan, context, trx);
      }
      await retirePeriodsOfInactiveLine(trx, context.tenant, plan);
      
      // Update plan activation status
      const updateData = await this.addUpdateAuditFields(trx, {
        is_active: data.is_active
      }, context);
      updateData.cadence_owner = resolveCadenceOwner(plan.cadence_owner);
      
      const [updatedPlan] = await tenantDb(trx, context.tenant).table('contract_lines')
        .where('contract_line_id', planId)
        .update(await this.filterAuditFields(trx, updateData))
        .returning('*');

      await syncRecurringServicePeriodsForContractLine(trx, {
        tenant: context.tenant,
        contractLineId: planId,
        sourceRunPrefix: 'api_contract_line_activation',
      });
      await syncPrepaidBlockIssuancesForContractLine(trx, context.tenant, planId);

      return addHateoasLinks(
        normalizeContractLineCompatibility(updatedPlan),
        this.generatePlanLinks(planId, context),
      ) as ContractLineResponse;
    });
  }

  // ============================================================================
  // TEMPLATE AND COPYING OPERATIONS
  // ============================================================================

  /**
   * Copy existing contract line
   */
  async copyPlan(
    data: CopyContractLineData,
    context: ServiceContext
  ): Promise<ContractLineResponse> {
    const { knex } = await this.getKnex();
    
    return withTransaction(knex, async (trx) => {
      await lockTenantBilling(trx, context.tenant);
      await assertContractLineClientScope(trx, context.tenant, subjectFromServiceContext(context), data.source_contract_line_id);
      // Get source plan
      const sourcePlan = await this.getExistingPlan(data.source_contract_line_id, context, trx);
      
      // A copy authors its frequency again, so the copy rule applies: the source
      // line's own cadence owner decides, and a client-cadence source whose
      // frequency is not the client's cycle needs an explicit resolution
      // (otherwise a 400 naming both options, raised before anything is written).
      const copiedCadence = resolveCopiedClientCadenceFrequency({
        sourceCadenceOwner: sourcePlan.cadence_owner,
        sourceBillingFrequency: sourcePlan.billing_frequency,
        clientBillingCycle: await getContractLineBillingCycle(
          trx,
          context.tenant,
          (sourcePlan as { contract_id?: string }).contract_id,
          { contractLineId: data.source_contract_line_id, billingProfileId: data.billing_profile_id },
        ),
        resolution: data.divergent_frequency_resolution,
      });

      // Create new plan
// LEVERAGE: pattern recurring-storage-copy — copy sites each re-derive (billing_timing, cadence_owner) from the source row; a shared copy helper would remove the repeated per-site normalization
      const newPlanData = {
        ...sourcePlan,
        billing_timing: resolveEffectiveBillingTiming(sourcePlan.contract_line_type, sourcePlan.billing_timing),
        cadence_owner: copiedCadence.cadence_owner,
        billing_frequency: copiedCadence.billing_frequency ?? sourcePlan.billing_frequency,
        contract_line_id: uuidv4(),
        contract_line_name: data.new_contract_line_name,
        is_custom: true,
        created_at: new Date(),
        updated_at: new Date(),
        created_by: context.userId,
        updated_by: context.userId
      };
      
      delete newPlanData.tenant; // Will be set by addCreateAuditFields
      const auditedData = await this.addCreateAuditFields(trx, newPlanData, context);
      
      const [newPlan] = await tenantDb(trx, context.tenant).table('contract_lines').insert(await this.filterAuditFields(trx, auditedData)).returning('*');
      
      // Copy configurations if requested
      if (data.copy_configurations) {
        await this.copyPlanConfigurations(data.source_contract_line_id, newPlan.contract_line_id, context, trx);
      }

      // Copy services if requested. This runs last: a rate change also covers
      // the line rate and block price the configuration copy writes.
      if (data.copy_services) {
        await this.copyPlanServices(data.source_contract_line_id, newPlan.contract_line_id, data.modify_rates, context, trx);
        // A rate change may have rewritten the line's own rates.
        Object.assign(newPlan, await this.getExistingPlan(newPlan.contract_line_id, context, trx));
      }

      // The copy inherits the source line's billing profile unless the request names one.
      if (data.billing_profile_id !== undefined) {
        await this.applyLineBillingProfile(trx, context, newPlan.contract_line_id, data.billing_profile_id);
        newPlan.billing_profile_id = data.billing_profile_id;
      }

      // The copy retains the source contract and active state. Persist its own
      // invoice schedule before committing that live identity.
      await syncRecurringServicePeriodsForContractLine(trx, {
        tenant: context.tenant,
        contractLineId: newPlan.contract_line_id,
        sourceRunPrefix: 'api_contract_line_copy',
      });
      await syncPrepaidBlockIssuancesForContractLine(trx, context.tenant, newPlan.contract_line_id);
      
      return addHateoasLinks(newPlan, this.generatePlanLinks(newPlan.contract_line_id, context)) as ContractLineResponse;
    });
  }

  /**
   * Create a line template, stored as a Contract Line Preset: the same record the
   * presets screen lists and edits.
   */
  async createTemplate(
    data: CreatePlanTemplateData,
    context: ServiceContext
  ): Promise<PlanTemplateResponse> {
    const { knex } = await this.getKnex();
    const defaultServices = data.default_services ?? [];
    const isFixed = data.contract_line_type === 'Fixed';

    return withTransaction(knex, async (trx) => {
      const catalogRows: Array<{ service_id: string; service_name: string; unit_of_measure: string | null }> =
        await tenantDb(trx, context.tenant).table('service_catalog')
          .whereIn('service_id', defaultServices.map((service) => service.service_id))
          .select('service_id', 'service_name', 'unit_of_measure');
      const catalog = new Map(catalogRows.map((row) => [row.service_id, row]));
      const missing = defaultServices.filter((service) => !catalog.has(service.service_id));
      if (missing.length > 0) {
        throw new ValidationError(
          `default_services names services that do not exist: ${missing.map((service) => service.service_id).join(', ')}`,
        );
      }

      const preset = await ContractLinePreset.create(trx, context.tenant, {
        preset_name: data.template_name,
        contract_line_type: data.contract_line_type,
        billing_frequency: data.billing_frequency,
      });

      if (isFixed) {
        await ContractLinePresetFixedConfig.upsert(trx, preset.preset_id, {
          base_rate: data.base_rate ?? null,
          enable_proration: false,
          billing_cycle_alignment: 'start',
        });
      }

      const services = defaultServices.map((service) => ({
        service_id: service.service_id,
        service_name: catalog.get(service.service_id)!.service_name,
        configuration_type: data.contract_line_type,
        default_rate: service.default_rate ?? null,
        quantity: service.quantity ?? (isFixed ? 1 : null),
      }));
      for (const service of services) {
        await ContractLinePresetService.create(trx, {
          preset_id: preset.preset_id,
          service_id: service.service_id,
          custom_rate: service.default_rate,
          quantity: service.quantity ?? undefined,
          ...(data.contract_line_type === 'Usage'
            ? { unit_of_measure: catalog.get(service.service_id)!.unit_of_measure ?? undefined }
            : {}),
        });
      }

      return {
        template_id: preset.preset_id,
        template_name: preset.preset_name,
        contract_line_type: data.contract_line_type,
        billing_frequency: data.billing_frequency,
        base_rate: isFixed ? data.base_rate ?? null : null,
        default_services: services,
        created_at: new Date(preset.created_at!).toISOString(),
        updated_at: new Date(preset.updated_at!).toISOString(),
        tenant: context.tenant,
      };
    });
  }

  /**
   * Create a line on a contract from a template (a Contract Line Preset). The
   * contract is required: a line created outside one can be neither attached nor billed.
   */
  async createFromTemplate(
    data: CreatePlanFromTemplateData & { template_id: string },
    context: ServiceContext
  ): Promise<ContractLineResponse> {
    const { knex } = await this.getKnex();
    const subject = subjectFromServiceContext(context);
    const copiedLines: ContractLineCopiedAnalytics[] = [];

    const line = await withTransaction(knex, async (trx) => {
      await lockTenantBilling(trx, context.tenant);
      const contract = await tenantDb(trx, context.tenant).table('contracts')
        .where('contract_id', data.contract_id)
        .first('is_template');
      if (!contract) {
        throw new NotFoundError('Contract not found');
      }
      if (contract.is_template) {
        throw new ValidationError('contract_id names a contract template. Name a client contract.');
      }
      const preset = await ContractLinePreset.findById(trx, context.tenant, data.template_id);
      if (!preset) {
        throw new NotFoundError('Template not found');
      }

      const contractLineId = await copyPresetToContractLineInTransaction(
        trx,
        subject,
        context.tenant,
        data.contract_id,
        data.template_id,
        await this.resolveTemplateOverrides(data, preset, trx),
        copiedLines,
        { billingProfileId: data.billing_profile_id },
      ).catch((error) => {
        if (
          error instanceof ContractLinePresetDomainError
          || (error instanceof Error && error.message.startsWith('Cannot save prepaid block'))
        ) {
          throw new ValidationError(error.message);
        }
        throw error;
      });
      await this.applyLineBillingProfile(trx, context, contractLineId, data.billing_profile_id);
      return this.getExistingPlan(contractLineId, context, trx);
    });

    await captureCopiedLineAnalytics(subject, copiedLines);
    return addHateoasLinks(line, this.generatePlanLinks(line.contract_line_id!, context)) as ContractLineResponse;
  }

  /**
   * `modify_rates` applies to the template's own base rate and service rates; a rate
   * the request names itself wins, and an unset one keeps following the catalog.
   */
  private async resolveTemplateOverrides(
    data: CreatePlanFromTemplateData,
    preset: IContractLinePreset,
    trx: Knex.Transaction
  ): Promise<ContractLinePresetCopyOverrides> {
    const templateServices = await ContractLinePresetService.getByPresetId(trx, preset.preset_id);
    const requested = new Map((data.override_services ?? []).map((service) => [service.service_id, service]));
    const unknown = [...requested.keys()].filter(
      (serviceId) => !templateServices.some((service) => service.service_id === serviceId),
    );
    if (unknown.length > 0) {
      throw new ValidationError(`override_services names services that are not on the template: ${unknown.join(', ')}`);
    }

    const adjust = rateAdjuster(data.modify_rates);
    const adjusted = (rate: number | string | null | undefined) =>
      adjust && rate != null ? adjust(Number(rate)) : undefined;

    const services: NonNullable<ContractLinePresetCopyOverrides['services']> = {};
    for (const service of templateServices) {
      const override = requested.get(service.service_id);
      services[service.service_id] = {
        custom_rate: override?.custom_rate ?? adjusted(service.custom_rate),
        quantity: override?.quantity,
      };
    }
    // Unlike a usage rate, an hourly rate cannot be left to the catalog.
    const unpriced = preset.contract_line_type === 'Hourly'
      ? templateServices.filter((service) => service.custom_rate == null && services[service.service_id].custom_rate == null)
      : [];
    if (unpriced.length > 0) {
      throw new ValidationError(
        `The template has no hourly rate for these services, name one in override_services: ${unpriced.map((service) => service.service_id).join(', ')}`,
      );
    }

    const fixedConfig = adjust ? await ContractLinePresetFixedConfig.getByPresetId(trx, preset.preset_id) : null;
    return {
      contract_line_name: data.contract_line_name,
      divergent_frequency_resolution: data.divergent_frequency_resolution,
      base_rate: adjusted(fixedConfig?.base_rate),
      services,
    };
  }

  // ============================================================================
  // USAGE TRACKING AND METERING
  // ============================================================================

  /**
   * Time logged against a line in `[periodStart, periodEnd)`, and what its own
   * bucket pools burned in the usage periods that start in that window. The two
   * overlap (bucket minutes come from the same time entries), so they are
   * reported apart. No money: a true cost needs the billing engine.
   */
  async getUsageMetrics(
    planId: string,
    periodStart: Date,
    periodEnd: Date,
    context: ServiceContext
  ): Promise<UsageMetricsResponse> {
    const { knex } = await this.getKnex();
    await this.getExistingPlan(planId, context);
    await assertContractLineClientScope(knex, context.tenant, subjectFromServiceContext(context), planId);

    const db = tenantDb(knex, context.tenant);
    const timeRows = await db.table('time_entries')
      .where('contract_line_id', planId)
      .where('start_time', '>=', periodStart)
      .where('start_time', '<', periodEnd)
      .where('billable_duration', '>', 0)
      .groupBy('service_id', 'user_id')
      .select('service_id', 'user_id')
      .sum({ minutes: 'billable_duration' }) as Array<{ service_id: string | null; user_id: string; minutes: string | number }>;

    const bucketQuery = db.table('bucket_usage as bu');
    db.tenantJoin(bucketQuery, 'contract_line_buckets as clb', 'bu.bucket_id', 'clb.bucket_id');
    const bucketUsage = await bucketQuery
      .where('clb.contract_line_id', planId)
      .where('bu.period_start', '>=', periodStart)
      .where('bu.period_start', '<', periodEnd)
      .sum({ minutes_used: 'bu.minutes_used', overage_minutes: 'bu.overage_minutes' })
      .first();

    // SUM() arrives as a string.
    let billableUsage = 0;
    const usageByService: Record<string, number> = {};
    const usageByUser: Record<string, number> = {};
    for (const row of timeRows) {
      const minutes = Number(row.minutes);
      billableUsage += minutes;
      if (row.service_id) {
        usageByService[row.service_id] = (usageByService[row.service_id] ?? 0) + minutes;
      }
      usageByUser[row.user_id] = (usageByUser[row.user_id] ?? 0) + minutes;
    }

    return {
      period_start: periodStart.toISOString(),
      period_end: periodEnd.toISOString(),
      billable_usage: billableUsage,
      usage_by_service: usageByService,
      usage_by_user: usageByUser,
      bucket_minutes_used: Number(bucketUsage?.minutes_used ?? 0),
      overage_usage: Number(bucketUsage?.overage_minutes ?? 0),
    };
  }

  // ============================================================================
  // BULK OPERATIONS
  // ============================================================================

  /**
   * Bulk create contract lines
   */
  async bulkCreateContractLines(
      data: BulkCreateContractLinesData,
      context: ServiceContext
    ): Promise<ContractLineResponse[]> {
      const { knex } = await this.getKnex();
      
      return withTransaction(knex, async (trx) => {
        const results: ContractLineResponse[] = [];
        
        for (const planData of data.plans) {
          this.refuseProfileOnUnownedLine(planData);
          // Validate each plan
          await this.validatePlanCreation(planData, context, trx);

          // Create plan. Like the single create, these lines belong to no
          // contract, so no owning client's billing cycle applies yet.
          const auditedData = await this.addCreateAuditFields(trx, {
            contract_line_id: uuidv4(),
            ...planData
          }, context);

          const [plan] = await tenantDb(trx, context.tenant).table('contract_lines').insert(await this.filterAuditFields(trx, auditedData)).returning('*');
          results.push(addHateoasLinks(plan, this.generatePlanLinks(plan.contract_line_id, context)) as ContractLineResponse);
        }
        
        return results;
      });
    }


  /**
   * Bulk update contract lines
   */
  async bulkUpdateContractLines(
      data: BulkUpdateContractLinesData,
      context: ServiceContext
    ): Promise<ContractLineResponse[]> {
      const { knex } = await this.getKnex();
      
      return withTransaction(knex, async (trx) => {
        const results: ContractLineResponse[] = [];
        
        for (const update of data.plans) {
          const updatedPlan = await this.updatePlan(update.contract_line_id, update.data, context);
          results.push(updatedPlan);
        }
        
        return results;
      });
    }


  /**
   * Bulk delete contract lines
   */
  async bulkDeleteContractLines(
      data: BulkDeleteContractLinesData,
      context: ServiceContext
    ): Promise<void> {
      const { knex } = await this.getKnex();
      
      return withTransaction(knex, async (trx) => {
        for (const planId of data.contract_line_ids) {
          await this.delete(planId, context, trx);
        }
      });
    }


  // ============================================================================
  // ANALYTICS AND REPORTING
  // ============================================================================

  /**
   * Get plan analytics
   */
  async getPlanAnalytics(
    planId: string,
    context: ServiceContext
  ): Promise<PlanAnalyticsResponse> {
    const { knex } = await this.getKnex();
    
    // Get basic plan info
    const plan = await this.getExistingPlan(planId, context);
    
    // Get client assignments
    const clientStats = await tenantDb(knex, context.tenant).table('contract_lines as cl')
      .modify((q) => tenantDb(knex, context.tenant).tenantJoin(q, 'contracts as c', 'cl.contract_id', 'c.contract_id'))
      .modify((q) => tenantDb(knex, context.tenant).tenantJoin(q, 'client_contracts as cc', 'c.contract_id', 'cc.contract_id', { type: 'left' }))
      .where('cl.contract_line_id', planId)
      .select(
        knex.raw('COUNT(DISTINCT cc.client_id) as total_clients'),
        knex.raw('COUNT(DISTINCT CASE WHEN cc.is_active = true THEN cc.client_id END) as active_clients')
      )
      .whereRaw('c.owner_client_id = cc.client_id')
      .andWhere(function limitToClientOwnedContracts() {
        this.whereNull('c.is_template').orWhere('c.is_template', false);
      })
      .first();
    
    // Get revenue data (simplified)
    const revenueStats = {
      monthly: 0,
      quarterly: 0,
      yearly: 0,
      average_per_client: 0
    };
    
    // Get service usage stats
    const serviceStats = await tenantDb(knex, context.tenant).table('contract_line_service_configuration as psc')
      .modify((q) => tenantDb(knex, context.tenant).tenantJoin(q, 'service_catalog as sc', 'psc.service_id', 'sc.service_id'))
      .where('psc.contract_line_id', planId)
      .select({ service_name: 'sc.service_name', service_id: 'psc.service_id' })
      .count('* as usage_count');
    
    return {
      contract_line_id: planId,
      contract_line_name: plan.contract_line_name,
      contract_line_type: plan.contract_line_type,
      total_clients: parseInt(clientStats?.total_clients || '0'),
      active_clients: parseInt(clientStats?.active_clients || '0'),
      revenue: revenueStats,
      usage_stats: {
        total_services: serviceStats.length,
        most_used_services: serviceStats.map((s: any) => ({
          service_id: s.service_id,
          service_name: s.service_name,
          usage_count: parseInt(s.usage_count)
        })),
        average_services_per_client: serviceStats.length / (parseInt(clientStats?.total_clients || '1'))
      },
      growth_metrics: {
        new_clients_this_month: 0,
        churn_rate: 0,
        revenue_growth_rate: 0
      }
    };
  }

  /**
   * Get billing overview analytics
   */
  async getBillingOverviewAnalytics(context: ServiceContext): Promise<BillingOverviewAnalytics> {
    const { knex } = await this.getKnex();
    
    // Get basic counts
    const [planCount, contractCount, assignmentCount] = await Promise.all([
      tenantDb(knex, context.tenant).table('contract_lines').count('* as count').first(),
      tenantDb(knex, context.tenant).table('contracts').count('* as count').first(),
      tenantDb(knex, context.tenant).table('contract_lines as cl')
        .modify((q) => tenantDb(knex, context.tenant).tenantJoin(q, 'contracts as c', 'cl.contract_id', 'c.contract_id'))
        .modify((q) => tenantDb(knex, context.tenant).tenantJoin(q, 'client_contracts as cc', 'c.contract_id', 'cc.contract_id'))
        .where('cl.is_active', true)
        .where('cc.is_active', true)
        .whereRaw('c.owner_client_id = cc.client_id')
        .andWhere(function limitToClientOwnedContracts() {
          this.whereNull('c.is_template').orWhere('c.is_template', false);
        })
        .countDistinct('cl.contract_line_id as count')
        .first()
    ]);
    
    // Get plans by type
    const plansByType = await tenantDb(knex, context.tenant).table('contract_lines')
      .groupBy('contract_line_type')
      .select('contract_line_type')
      .count('* as count');
    
    const planTypeDistribution: Record<string, number> = {};
    plansByType.forEach((item: any) => {
      planTypeDistribution[item.contract_line_type] = parseInt(String(item.count));
    });
    
    // Get billing frequency distribution
    const frequencyDistribution = await tenantDb(knex, context.tenant).table('contract_lines')
      .groupBy('billing_frequency')
      .select('billing_frequency')
      .count('* as count');
    
    const billingFrequencyDistribution: Record<string, number> = {};
    frequencyDistribution.forEach((item: any) => {
      billingFrequencyDistribution[item.billing_frequency] = parseInt(String(item.count));
    });
    
    return {
      total_plans: parseInt(String(planCount?.count || '0')),
      total_contracts: parseInt(String(contractCount?.count || '0')),
      total_assignments: parseInt(String(assignmentCount?.count || '0')),
      plans_by_type: planTypeDistribution,
      revenue_summary: {
        total_monthly_revenue: 0,
        average_revenue_per_plan: 0,
        top_revenue_plans: []
      },
      usage_trends: {
        most_popular_contract_line_types: Object.entries(planTypeDistribution).map(([type, count]) => ({
          contract_line_type: type as any,
          count,
          percentage: (count / parseInt(String(planCount?.count || '1'))) * 100
        })),
        billing_frequency_distribution: billingFrequencyDistribution
      }
    };
  }

  // ============================================================================
  // CONTRACT TEMPLATE AND TEMPLATE LINE OPERATIONS (CANONICAL)
  // ============================================================================

  async listContractTemplates(
    query: Partial<ContractTemplateListQuery>,
    context: ServiceContext,
  ): Promise<ListResult<ContractTemplateRecord>> {
    const { knex } = await this.getKnex();
    return fetchContractTemplates(knex, context.tenant, {
      page: query.page,
      limit: query.limit,
      status: query.status,
      search: query.search,
    });
  }

  async getContractTemplate(
    templateId: string,
    context: ServiceContext,
  ): Promise<ContractTemplateWithLines> {
    const { knex } = await this.getKnex();
    const template = await fetchContractTemplateById(knex, context.tenant, templateId);
    if (!template) {
      throw new NotFoundError('Contract template not found');
    }
    return template;
  }

  async getContractTemplateLine(
    templateId: string,
    templateLineId: string,
    context: ServiceContext,
  ): Promise<CanonicalContractTemplateLine> {
    const { knex } = await this.getKnex();
    const template = await tenantDb(knex, context.tenant)
      .table('contract_templates')
      .where('template_id', templateId)
      .first('template_id');
    if (!template) {
      throw new NotFoundError('Contract template not found');
    }
    const line = await fetchContractTemplateLineById(knex, context.tenant, templateId, templateLineId);
    if (!line) {
      throw new NotFoundError('Contract template line not found');
    }
    return line;
  }

  async updateContractTemplateLine(
    templateId: string,
    templateLineId: string,
    data: UpdateContractTemplateLineData,
    context: ServiceContext,
  ): Promise<CanonicalContractTemplateLine> {
    const { knex } = await this.getKnex();
    return withTransaction(knex, async (trx) => {
      const template = await tenantDb(trx, context.tenant)
        .table('contract_templates')
        .where('template_id', templateId)
        .first('template_id');
      if (!template) {
        throw new NotFoundError('Contract template not found');
      }

      try {
        const result = await updateContractTemplateLineInTransaction(
          trx,
          context.tenant,
          templateId,
          templateLineId,
          data,
        );
        return result.line;
      } catch (error) {
        if (error instanceof ContractTemplateLineNotFoundError) {
          throw new NotFoundError('Contract template line not found');
        }
        if (error instanceof ContractTemplateLineValidationError || isContractLineTimingNotAllowedError(error)) {
          throw new ValidationError(error instanceof Error ? error.message : 'Invalid contract template line update');
        }
        throw error;
      }
    });
  }

  // ============================================================================
  // PRIVATE HELPER METHODS
  // ============================================================================

  private applyExcludeTemplateShadowLines(
    query: Knex.QueryBuilder,
    knex: Knex,
    context: ServiceContext,
    tableAlias?: string,
  ): Knex.QueryBuilder {
    const scopedDb = tenantDb(knex, context.tenant);
    const idColumn = tableAlias ? `${tableAlias}.contract_line_id` : 'contract_lines.contract_line_id';
    const templateLineProbe = scopedDb
      .table('contract_template_lines as ctl_shadow')
      .whereRaw('?? = ??', ['ctl_shadow.template_line_id', idColumn])
      .select(1);
    return query.whereNotExists(templateLineProbe);
  }

  private async assertNotContractTemplateLine(
    planId: string,
    context: ServiceContext,
    knexOrTrx?: Knex | Knex.Transaction,
  ): Promise<void> {
    const knex = knexOrTrx ?? (await this.getKnex()).knex;
    const templateLine = await tenantDb(knex, context.tenant)
      .table('contract_template_lines')
      .where('template_line_id', planId)
      .first('template_id', 'template_line_id');
    if (templateLine) {
      throw new ConflictError(
        `Contract line ${planId} is a contract template line and cannot be accessed or updated through /api/v1/contract-lines. Use /api/v1/contract-templates/${templateLine.template_id}/lines/${templateLine.template_line_id} instead.`,
        {
          code: 'CONTRACT_TEMPLATE_LINE_USE_TEMPLATE_ENDPOINT',
          template_id: templateLine.template_id,
          template_line_id: templateLine.template_line_id,
        },
      );
    }
  }

  private buildContractLineQuery(
    knex: Knex,
    context: ServiceContext,
    options: ContractLineServiceOptions
  ): Knex.QueryBuilder {
    let query = tenantDb(knex, context.tenant).table('contract_lines as cl');

    query = query.select('cl.*');

    // Add service count if requested
    if (options.includeServices) {
      query = query
        .modify((q) => tenantDb(knex, context.tenant).tenantJoin(q, 'contract_line_service_configuration as psc', 'cl.contract_line_id', 'psc.contract_line_id', { type: 'left' }))
        .groupBy('cl.tenant', 'cl.contract_line_id')
        .select(knex.raw('COUNT(DISTINCT psc.service_id) as total_services'));
    }

    return query;
  }

  private applyContractLineFilters(
    query: Knex.QueryBuilder, 
    filters: ContractLineFilterData,
    knex: Knex,
    context: ServiceContext
  ): Knex.QueryBuilder {
    // Apply base filters
    query = this.applyFilters(query, filters);
    
    // Apply specific contract line filters
    if (filters.has_services !== undefined) {
      const scopedDb = tenantDb(knex, context.tenant);
      const serviceConfigurationProbe = scopedDb.table('contract_lines as service_probe_cl')
        .whereRaw('?? = ??', ['service_probe_cl.contract_line_id', 'cl.contract_line_id'])
        .select(1)
        .modify((q) => scopedDb.tenantJoin(
          q,
          'contract_line_service_configuration as psc',
          'service_probe_cl.contract_line_id',
          'psc.contract_line_id',
          { rootTenantColumn: 'cl.tenant' },
        ));

      if (filters.has_services) {
        query = query.whereExists(serviceConfigurationProbe);
      } else {
        query = query.whereNotExists(serviceConfigurationProbe);
      }
    }

    if (filters.clients_count_min !== undefined) {
      query = query.havingRaw('COUNT(ccl.client_id) >= ?', [filters.clients_count_min]);
    }

    if (filters.clients_count_max !== undefined) {
      query = query.havingRaw('COUNT(ccl.client_id) <= ?', [filters.clients_count_max]);
    }
    
    return query;
  }

  private async validatePlanCreation(
      data: CreateContractLineData,
      context: ServiceContext,
      trx?: Knex.Transaction
    ): Promise<void> {
      const { knex } = trx ? { knex: trx } : await this.getKnex();
      
      // Check for duplicate plan names
      const existingPlan = await tenantDb(knex, context.tenant).table('contract_lines')
        .where('contract_line_name', data.contract_line_name)
        .first();
      
      if (existingPlan) {
        throw new ConflictError('A plan with this name already exists');
      }
      
      // Validate plan type specific requirements
      if (data.contract_line_type === 'Fixed') {
        const baseRate = (data as any).base_rate;
        if (baseRate !== undefined && baseRate < 0) {
          throw new ValidationError('Base rate must be non-negative for Fixed plans');
        }
      }
      
      // Add more validation rules as needed
    }


  private async validatePlanUpdate(
    planId: string,
    data: UpdateContractLineData,
    existingPlan: IContractLine,
    context: ServiceContext,
    trx: Knex.Transaction
  ): Promise<void> {
    // Check if plan name conflicts (if changing)
    if (data.contract_line_name && data.contract_line_name !== existingPlan.contract_line_name) {
      const conflictingPlan = await tenantDb(trx, context.tenant).table('contract_lines')
        .where('contract_line_name', data.contract_line_name)
        .whereNot('contract_line_id', planId)
        .first();
      
      if (conflictingPlan) {
        throw new ConflictError('A plan with this name already exists');
      }
    }
    
    // Validate plan type changes are not allowed if plan is in use
    if (data.contract_line_type && data.contract_line_type !== existingPlan.contract_line_type) {
      const usage = await this.isPlanInUse(planId, context, trx);
      if (usage.inUse) {
        throw new ConflictError('Cannot change plan type when plan is in use');
      }
    }
  }

  /**
   * The billing cycle the line bills on once this request is saved, read only
   * when the request actually touches cadence or frequency (otherwise there is
   * no rule to apply and no reason to pay for the join).
   */
  private async resolveLineBillingCycle(
    trx: Knex.Transaction,
    context: ServiceContext,
    data: Record<string, unknown>,
    existingPlan: IContractLine,
  ): Promise<string | null> {
    if (!('cadence_owner' in data) && !('billing_frequency' in data)) return null;
    const contractId = (data.contract_id as string | undefined) ?? (existingPlan as { contract_id?: string }).contract_id;
    if (contractId) {
      await assertContractClientScope(trx, context.tenant, subjectFromServiceContext(context), contractId);
    }
    return getContractLineBillingCycle(trx, context.tenant, contractId, {
      contractLineId: existingPlan.contract_line_id,
      billingProfileId: data.billing_profile_id as string | null | undefined,
    });
  }

  /**
   * A new billing profile can move a line that follows the client's schedule to
   * another cycle, and its stored frequency with it. `stored` is the column as it
   * is now. `fallback` is the frequency the line keeps when the request names
   * none: on the contract's own schedule that is the one its rate was entered
   * for, not the cycle of a profile the line no longer bills on.
   */
  private async readFrequencyAfterProfile(
    trx: Knex.Transaction,
    context: ServiceContext,
    data: { billing_profile_id?: string | null; cadence_owner?: IContractLine['cadence_owner'] },
    existingPlan: IContractLine,
  ): Promise<{ stored: string | undefined; fallback: string | undefined }> {
    const before = existingPlan.billing_frequency;
    if (data.billing_profile_id === undefined) return { stored: before, fallback: before };
    const line = await tenantDb(trx, context.tenant).table('contract_lines')
      .where('contract_line_id', existingPlan.contract_line_id)
      .first('billing_frequency');
    const onOwnSchedule = resolveCadenceOwner(data.cadence_owner ?? existingPlan.cadence_owner) === 'contract';
    return { stored: line?.billing_frequency, fallback: onOwnSchedule ? before : line?.billing_frequency };
  }

  /**
   * Writes the resolved frequency only when it actually differs from what is
   * stored: a PATCH that repeats the stored frequency of a legacy mismatched
   * line must leave that column byte-identical.
   */
  private applyResolvedBillingFrequency(
    updateData: Record<string, unknown>,
    policy: RecurringAuthoringPolicy,
    storedFrequency: string | null | undefined,
  ): void {
    if (policy.billingFrequency !== null && policy.billingFrequency !== storedFrequency) {
      updateData.billing_frequency = policy.billingFrequency;
    } else {
      delete updateData.billing_frequency;
    }
  }

  private async getExistingPlan(
    planId: string,
    context: ServiceContext,
    trx?: Knex.Transaction,
    options: { allowTemplateLine?: boolean } = {},
  ): Promise<IContractLine> {
    const { knex } = trx ? { knex: trx } : await this.getKnex();
    if (!options.allowTemplateLine) {
      await this.assertNotContractTemplateLine(planId, context, knex);
    }
    
    const plan = await tenantDb(knex, context.tenant).table('contract_lines')
      .where('contract_line_id', planId)
      .first();
    
    if (!plan) {
      throw new NotFoundError('Contract Line not found');
    }
    
    return plan;
  }

  private async isPlanInUse(
    planId: string,
    context: ServiceContext,
    trx?: Knex.Transaction
  ): Promise<{ inUse: boolean; reason?: string }> {
    const { knex } = trx ? { knex: trx } : await this.getKnex();

    // Check if plan is associated with any contracts and fetch associated clients
    // After migration 20251028090000, data is stored directly in contract_lines
    const contractsWithClients = await tenantDb(knex, context.tenant).table('contract_lines as clx')
      .modify((q) => tenantDb(knex, context.tenant).tenantJoin(q, 'contracts as c', 'clx.contract_id', 'c.contract_id'))
      .modify((q) => tenantDb(knex, context.tenant).tenantJoin(q, 'client_contracts as cc', 'c.contract_id', 'cc.contract_id', {
        type: 'left',
        on(join) {
          join.andOn('cc.is_active', '=', knex.raw('?', [true]));
        },
      }))
      .modify((q) => tenantDb(knex, context.tenant).tenantJoin(q, 'clients as cl', 'cc.client_id', 'cl.client_id', { type: 'left' }))
      .where('clx.contract_line_id', planId)
      .whereNotNull('clx.contract_id')
      .whereRaw('c.owner_client_id = cc.client_id')
      .andWhere(function limitToClientOwnedContracts() {
        this.whereNull('c.is_template').orWhere('c.is_template', false);
      })
      .select({ contract_name: 'c.contract_name', client_name: 'cl.client_name', contract_id: 'c.contract_id' })
      .orderBy(['c.contract_name', 'cl.client_name']);

    if (contractsWithClients.length > 0) {
      // Group clients by contract
      const contractMap = new Map<string, { contractName: string; clients: string[] }>();

      for (const row of contractsWithClients) {
        if (!contractMap.has(row.contract_id)) {
          contractMap.set(row.contract_id, {
            contractName: row.contract_name,
            clients: []
          });
        }
        if (row.client_name) {
          contractMap.get(row.contract_id)!.clients.push(row.client_name);
        }
      }

      // Create a structured error message that the UI can parse
      const errorData = JSON.stringify({
        type: 'CONTRACT_LINE_IN_USE',
        contracts: Array.from(contractMap.values()).map(({ contractName, clients }) => ({
          name: contractName,
          clients: clients
        }))
      });

      return {
        inUse: true,
        reason: `STRUCTURED_ERROR:${errorData}`
      };
    }

    return { inUse: false };
  }

  private async removeAllServicesFromPlan(
    planId: string,
    context: ServiceContext,
    trx: Knex.Transaction
  ): Promise<void> {
    // Get all service configurations for the plan
    const configs = await tenantDb(trx, context.tenant).table('contract_line_service_configuration')
      .where('contract_line_id', planId)
      .select('config_id');
    
    // Delete each configuration (which should cascade to type-specific configs)
    for (const config of configs) {
      this.planServiceConfigService = new ContractLineServiceConfigurationService(trx, context.tenant);
      await this.planServiceConfigService.deleteConfiguration(config.config_id);
    }
  }

  private async removeContractLineFromAllContracts(
    contractLineId: string,
    context: ServiceContext,
    trx: Knex.Transaction
  ): Promise<void> {
    await tenantDb(trx, context.tenant).table('contract_lines')
      .where('contract_line_id', contractLineId)
      .update({ contract_id: null });
  }

  private async createFixedPlanConfig(
    planId: string,
    data: CreateFixedPlanConfigData,
    context: ServiceContext,
    trx: Knex.Transaction
  ): Promise<IContractLineFixedConfig> {
    const model = new ContractLineFixedConfig(trx, context.tenant);
    await model.upsert({
      contract_line_id: planId,
      base_rate: data.base_rate,
      enable_proration: data.enable_proration,
      billing_cycle_alignment: resolveBillingCycleAlignmentForCompatibility({
        billingCycleAlignment: data.billing_cycle_alignment,
        enableProration: data.enable_proration,
      }),
      tenant: context.tenant,
    });

    return (await model.getByPlanId(planId))!;
  }

  private async validateContractExists(
    contractId: string,
    context: ServiceContext,
    trx: Knex.Transaction
  ): Promise<void> {
    const contract = await tenantDb(trx, context.tenant).table('contracts')
      .where('contract_id', contractId)
      .first();
    
    if (!contract) {
      throw new NotFoundError('Contract not found');
    }
  }

  private async validateClientExists(
    clientId: string,
    context: ServiceContext,
    trx: Knex.Transaction
  ): Promise<void> {
    const client = await tenantDb(trx, context.tenant).table('clients')
      .where('client_id', clientId)
      .first();
    
    if (!client) {
      throw new NotFoundError('Client not found');
    }
  }

  /**
   * A duplicate clone is one whose stored row would be indistinguishable from a
   * live line already in the target contract, so the comparison has to use the
   * cadence columns the clone WILL write (`clonedCadence`) rather than the
   * template's own: a divergent client-cadence copy stores the client's cycle,
   * and comparing the template's authored frequency would match nothing and let
   * the same clone in twice.
   */
  private async validateNoOverlappingAssignments(
    data: CreateClientContractLineData,
    templateLine: IContractLine,
    targetContractId: string,
    clonedCadence: {
      billing_frequency: string | null;
      billing_timing: 'arrears' | 'advance' | null;
      cadence_owner: 'client' | 'contract' | null;
    },
    context: ServiceContext,
    trx: Knex.Transaction
  ): Promise<void> {
    const clonedCustomRate = data.custom_rate ?? templateLine.custom_rate ?? null;
    const overlapping = await tenantDb(trx, context.tenant).table('contract_lines')
      .where('contract_id', targetContractId)
      .where('is_active', true)
      .where('contract_line_name', templateLine.contract_line_name)
      .where('description', templateLine.description ?? null)
      .where('billing_frequency', clonedCadence.billing_frequency)
      .where('contract_line_type', templateLine.contract_line_type)
      .where('service_category', templateLine.service_category ?? data.service_category ?? null)
      .where('billing_timing', clonedCadence.billing_timing)
      .where('cadence_owner', clonedCadence.cadence_owner)
      .where('custom_rate', clonedCustomRate)
      // The same line billed to another profile is on another invoice, so it is no duplicate.
      .where('billing_profile_id', data.billing_profile_id ?? null)
      .first();

    if (overlapping) {
      throw new ConflictError('Client contract already has an active cloned line matching this template assignment');
    }
  }

  /** A PUT that switches an active line off follows the rule of its removal, client scope included. */
  private async assertMayBeSwitchedOff(
    line: IContractLine,
    context: ServiceContext,
    trx: Knex.Transaction
  ): Promise<void> {
    if (line.is_active === false) return;
    const contractLineId = line.contract_line_id!;
    await assertContractLineClientScope(trx, context.tenant, subjectFromServiceContext(context), contractLineId);
    await this.assertSafeDeactivation(contractLineId, 'deactivate', context, trx);
  }

  /** Refuses (409) to switch off a line whose billing would be lost or is paid ahead. */
  private async assertSafeDeactivation(
    contractLineId: string,
    verb: 'remove' | 'deactivate',
    context: ServiceContext,
    trx: Knex.Transaction,
    options: { discardUnbilledPeriods?: boolean } = {}
  ): Promise<void> {
    const refusal = await getContractLineDeactivationRefusal(trx, context.tenant, contractLineId, options);
    if (!refusal) return;
    const message = describeContractLineDeactivationRefusal(refusal, verb);
    throw new ConflictError(
      refusal.reason === 'UNBILLED_PERIODS'
        ? `${message} To give up their fees instead, call DELETE /api/v1/client-contract-lines/${contractLineId}?discard_unbilled_periods=true.`
        : message,
      refusal,
    );
  }

  private async getServiceById(
    serviceId: string,
    context: ServiceContext,
    trx: Knex.Transaction
  ): Promise<IService | null> {
    const service = await tenantDb(trx, context.tenant).table('service_catalog')
      .where('service_id', serviceId)
      .first();
    
    return service || null;
  }

  /**
   * Copy the source line's services with everything they bill by. `modify_rates` then
   * applies to every stored price on the copy, rate tiers included; a price that follows
   * the catalog keeps following it.
   */
  private async copyPlanServices(
    sourcePlanId: string,
    targetPlanId: string,
    modifyRates: CopyContractLineData['modify_rates'],
    context: ServiceContext,
    trx: Knex.Transaction
  ): Promise<void> {
    await copyContractLineServices(trx, context.tenant, sourcePlanId, targetPlanId);

    const adjust = rateAdjuster(modifyRates);
    if (adjust) await adjustContractLineRates(trx, context.tenant, targetPlanId, adjust);
  }

  private async copyPlanConfigurations(
    sourcePlanId: string,
    targetPlanId: string,
    context: ServiceContext,
    trx: Knex.Transaction
  ): Promise<void> {
    const prepaid = await tenantDb(trx, context.tenant).table('contract_line_prepaid_blocks')
      .where({ contract_line_id: sourcePlanId }).first();
    if (prepaid) {
      // Copy configuration, never the source's issued or consumed blocks.
      const { created_at, updated_at, ...configuration } = prepaid;
      await tenantDb(trx, context.tenant).table('contract_line_prepaid_blocks').insert({
        ...configuration,
        contract_line_id: targetPlanId,
      });
    }

    // Copy fixed plan configuration if exists
    const fixedConfigModel = new ContractLineFixedConfig(trx, context.tenant);
    const fixedConfig = await fixedConfigModel.getByPlanId(sourcePlanId);
    
    if (fixedConfig) {
      await this.createFixedPlanConfig(targetPlanId, {
        base_rate: fixedConfig.base_rate ?? undefined,
        enable_proration: fixedConfig.enable_proration ?? false,
        billing_cycle_alignment: resolveBillingCycleAlignmentForCompatibility({
          billingCycleAlignment: fixedConfig.billing_cycle_alignment,
          enableProration: fixedConfig.enable_proration,
        }),
      }, context, trx);
    }
  }

  private generatePlanLinks(planId: string, context: ServiceContext): Record<string, { href: string; method: string; rel: string }> {
    // generateResourceLinks appends `/${resource}/${id}` to its base, so the base is the API root.
    const links = generateResourceLinks('contract-lines', planId, API_V1_BASE, ['read', 'update', 'delete']);
    // /contract-lines/{id} has no PATCH route (GET/PUT/DELETE only).
    delete links.patch;
    return links;
  }

  private generateContractLinks(contractId: string, context: ServiceContext): Record<string, { href: string; method: string; rel: string }> {
    // Every route advertised here exists: /contracts/{id} serves GET/PUT/PATCH/DELETE.
    const links = generateResourceLinks('contracts', contractId, API_V1_BASE, ['read', 'update', 'delete']);
    links.assignments = { href: `${API_V1_BASE}/contracts/${contractId}/assignments`, method: 'GET', rel: 'assignments' };
    links['contract-lines'] = { href: `${API_V1_BASE}/contracts/${contractId}/contract-lines`, method: 'POST', rel: 'contract-lines' };
    return links;
  }

  private generateClientPlanLinks(clientContractLineId: string, context: ServiceContext): Record<string, { href: string; method: string; rel: string }> {
    const links = generateResourceLinks('client-contract-lines', clientContractLineId, API_V1_BASE, ['read', 'update', 'delete']);
    // /client-contract-lines/{id} has no PATCH route.
    delete links.patch;
    return links;
  }
}
