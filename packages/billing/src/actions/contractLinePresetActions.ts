
'use server'

import { resolveUnitOfMeasure } from '@alga-psa/core/unitOfMeasure';
// server/src/lib/actions/contractLinePresetActions.ts
import { v4 as uuidv4 } from 'uuid';
import ContractLinePreset from '../models/contractLinePreset';
import ContractLinePresetService from '../models/contractLinePresetService';
import ContractLinePresetFixedConfig from '../models/contractLinePresetFixedConfig';
import { CadenceOwner, IContractLinePreset, IContractLinePresetService, IContractLinePresetFixedConfig, IContractLine, IContractLineService, IContractLineFixedConfig } from '@alga-psa/types';
import { createTenantKnex, tenantDb } from '@alga-psa/db';
import { Knex } from 'knex';
import { withTransaction } from '@alga-psa/db';
import { withAuth } from '@alga-psa/auth';
import { hasPermission } from '@alga-psa/auth/rbac';
import { getAnalyticsAsync } from '../lib/authHelpers';
import {
    DEFAULT_RECURRING_AUTHORING_CADENCE_OWNER,
    resolveRecurringAuthoringPolicy,
} from '@shared/billingClients/recurringAuthoringPolicy';
import { isContractLineTimingNotAllowedError } from '@shared/billingClients/contractLineTimingRule';
import {
    isClientCadenceFrequencyNotAllowedError,
    isSupportedContractCadenceFrequency,
    ClientCadenceFrequencyNotAllowedError,
    resolveCopiedClientCadenceFrequency,
    type DivergentFrequencyResolution,
} from '@shared/billingClients/clientCadenceFrequencyRule';
import { getUnsupportedRecurringAuthoringCombinationMessage } from '@shared/billingClients/recurringAuthoringValidation';
import { getOwnerClientBillingCycleForContract } from '@shared/billingClients/clientCadenceLineFrequency';




import ContractLine from '../models/contractLine';
import ContractLineFixedConfig from '../models/contractLineFixedConfig';
import { ContractLineServiceConfigurationService } from '../services/contractLineServiceConfigurationService';
import { IContractLineServiceConfiguration } from '@alga-psa/types';
import { syncRecurringServicePeriodsForContractLine } from './recurringServicePeriodSync';
import { syncPrepaidBlockIssuancesForContractLine } from '../services/prepaidBlockIssuanceSync';
import {
    copyPresetPrepaidBlockToLine,
    upsertContractLinePrepaidBlockInTransaction,
    upsertPresetPrepaidBlockInTransaction,
    type PrepaidBlockConfigInput,
} from '../services/prepaidBlockConfigService';
import {
    getFixedServiceBasisIssue,
    hasBundleFixedService,
    isUnitFixedService,
} from '../lib/fixedServiceBasis';
import { upsertBucketOverlayInTransaction } from './bucketOverlayActions';
import { validateContractLineWindow, normalizeContractLineDate } from '../lib/billing/contractLineWindow';
import { clientCadenceFrequencyActionError } from '../lib/billing/clientCadenceFrequencyActionError';
import {
    actionError,
    permissionError,
    type ActionMessageError,
    type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';

type ContractLinePresetActionError = ActionMessageError | ActionPermissionError;

class ContractLinePresetDomainError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'ContractLinePresetDomainError';
    }
}

/**
 * Recurring rates are never negative. A negative fixed rate is not a discount
 * (credits are authored as configured discounts or manual invoice adjustments),
 * so it is rejected here before it can reach a stored charge and silently get
 * zero tax and no discount-base inclusion.
 */
function assertNonNegativeRate(value: number | string | null | undefined, label: string): void {
    if (value === null || value === undefined) return;
    const numericValue = typeof value === 'string' && value.trim() === '' ? Number.NaN : Number(value);
    if (!Number.isFinite(numericValue) || numericValue < 0) {
        throw new ContractLinePresetDomainError(`${label} must be zero or greater.`);
    }
}

function contractLinePresetActionErrorFrom(error: unknown): ContractLinePresetActionError | null {
    if (isContractLineTimingNotAllowedError(error)) {
        return actionError(error.message, 'msp/contract-lines:errors.line.advanceTimingNotAllowed');
    }

    if (isClientCadenceFrequencyNotAllowedError(error)) {
        return clientCadenceFrequencyActionError(error);
    }

    if (error instanceof ContractLinePresetDomainError) {
        if (error.message.startsWith('Permission denied:')) {
            return permissionError(error.message);
        }
        return actionError(error.message);
    }

    if (error instanceof Error && error.message.startsWith('Permission denied:')) {
        return permissionError(error.message);
    }

    // Validation failures from the shared prepaid block config service.
    if (error instanceof Error && error.message.startsWith('Cannot save prepaid block')) {
        return actionError(error.message);
    }

    const dbError = error as { code?: string; column?: string; constraint?: string };
    if (dbError?.code === '22P02') {
        return actionError('One of the selected contract line preset values is invalid. Please refresh and try again.', 'msp/contract-lines:errors.preset.invalidValue');
    }
    if (dbError?.code === '23502') {
        return dbError.column
          ? actionError(
              `Missing required contract line preset field: ${dbError.column}.`,
              'msp/contract-lines:errors.preset.missingFieldNamed',
              { field: dbError.column },
            )
          : actionError('Missing required contract line preset field.', 'msp/contract-lines:errors.preset.missingField');
    }
    if (dbError?.code === '23503') {
        return actionError('The selected contract line preset, contract, or service no longer exists. Please refresh and try again.', 'msp/contract-lines:errors.preset.referenceMissing');
    }
    if (dbError?.code === '23505') {
        return actionError('This contract line preset change conflicts with an existing record. Please refresh and try again.', 'msp/contract-lines:errors.preset.conflict');
    }
    if (dbError?.code === '23514') {
        return actionError('One of the contract line preset values is not allowed. Please review the form and try again.', 'msp/contract-lines:errors.preset.notAllowed');
    }

    return null;
}

export const getContractLinePresets = withAuth(async (user, { tenant }): Promise<IContractLinePreset[] | ContractLinePresetActionError> => {
    try {
        const { knex } = await createTenantKnex();

        return await withTransaction(knex, async (trx: Knex.Transaction) => {
            if (!await hasPermission(user, 'billing', 'read', trx)) {
                throw new ContractLinePresetDomainError('Permission denied: Cannot read contract line presets');
            }

            const presets = await ContractLinePreset.getAll(trx, tenant);
            return presets;
        });
    } catch (error) {
        console.error('Error fetching contract line presets:', error);
        const expected = contractLinePresetActionErrorFrom(error);
        if (expected) {
            return expected;
        }
        throw error;
    }
});

export const getContractLinePresetById = withAuth(async (user, { tenant }, presetId: string): Promise<IContractLinePreset | ContractLinePresetActionError | null> => {
    try {
        const { knex } = await createTenantKnex();

        return await withTransaction(knex, async (trx: Knex.Transaction) => {
            if (!await hasPermission(user, 'billing', 'read', trx)) {
                throw new ContractLinePresetDomainError('Permission denied: Cannot read contract line presets');
            }

            const preset = await ContractLinePreset.findById(trx, tenant, presetId);
            return preset;
        });
    } catch (error) {
        console.error(`Error fetching contract line preset with ID ${presetId}:`, error);
        const expected = contractLinePresetActionErrorFrom(error);
        if (expected) {
            return expected;
        }
        if (error instanceof Error) {
            if (error.message.includes('not found')) {
                return null;
            }
            throw error;
        }
        throw error;
    }
});

export const createContractLinePreset = withAuth(async (
    user,
    { tenant },
    presetData: Omit<IContractLinePreset, 'preset_id' | 'tenant' | 'created_at' | 'updated_at'> & {
        /** Hourly presets only: stores contract_line_preset_prepaid_blocks so lines copied from the preset are Prepaid Block lines. */
        prepaid_block?: PrepaidBlockConfigInput | null;
    }
): Promise<IContractLinePreset | ContractLinePresetActionError> => {
    try {
        const { knex } = await createTenantKnex();

        return await withTransaction(knex, async (trx: Knex.Transaction) => {
            if (!await hasPermission(user, 'billing', 'create', trx)) {
                throw new ContractLinePresetDomainError('Permission denied: Cannot create contract line presets');
            }

            const { tenant: _, prepaid_block: prepaidBlock, ...safePresetData } = presetData as any;
            if (prepaidBlock && safePresetData.contract_line_type !== 'Hourly') {
                throw new ContractLinePresetDomainError('Only Hourly presets can be sold as prepaid blocks.');
            }
            safePresetData.cadence_owner = safePresetData.cadence_owner ?? DEFAULT_RECURRING_AUTHORING_CADENCE_OWNER;
            const preset = await ContractLinePreset.create(trx, tenant, safePresetData);
            if (prepaidBlock) {
                await upsertPresetPrepaidBlockInTransaction(trx, tenant, preset.preset_id, prepaidBlock);
            }

            // Track analytics
            const { analytics, AnalyticsEvents } = await getAnalyticsAsync();
            analytics.capture(AnalyticsEvents.BILLING_RULE_CREATED, {
                preset_id: preset.preset_id,
                preset_name: preset.preset_name,
                contract_line_type: preset.contract_line_type,
                is_preset: true
            }, user.user_id);

            return preset;
        });
    } catch (error) {
        console.error('Error creating contract line preset:', error);
        const expected = contractLinePresetActionErrorFrom(error);
        if (expected) {
            return expected;
        }
        throw error;
    }
});

export const updateContractLinePreset = withAuth(async (
    user,
    { tenant },
    presetId: string,
    updateData: Partial<IContractLinePreset>
): Promise<IContractLinePreset | ContractLinePresetActionError> => {
    try {
        const { knex } = await createTenantKnex();

        return await withTransaction(knex, async (trx: Knex.Transaction) => {
            if (!await hasPermission(user, 'billing', 'update', trx)) {
                throw new ContractLinePresetDomainError('Permission denied: Cannot update contract line presets');
            }

            const existingPreset = await ContractLinePreset.findById(trx, tenant, presetId);
            if (!existingPreset) {
                throw new ContractLinePresetDomainError(`Contract Line Preset with ID ${presetId} not found.`);
            }

            const { tenant: _, preset_id: __, ...safeUpdateData } = updateData as any;
            const preset = await ContractLinePreset.update(trx, tenant, presetId, safeUpdateData);

            // Track analytics
            const { analytics, AnalyticsEvents } = await getAnalyticsAsync();
            analytics.capture(AnalyticsEvents.BILLING_RULE_UPDATED, {
                preset_id: preset.preset_id,
                preset_name: preset.preset_name,
                contract_line_type: preset.contract_line_type,
                updated_fields: Object.keys(safeUpdateData),
                is_preset: true
            }, user.user_id);

            return preset;
        });
    } catch (error) {
        console.error('Error updating contract line preset:', error);
        const expected = contractLinePresetActionErrorFrom(error);
        if (expected) {
            return expected;
        }
        if (error instanceof Error) {
            if (error.message.includes('not found')) {
                return actionError(
                    `Contract Line Preset with ID ${presetId} not found during update.`,
                    'msp/contract-lines:errors.preset.notFoundDuringUpdate',
                    { presetId },
                );
            }
            throw error;
        }
        throw error;
    }
});

export const deleteContractLinePreset = withAuth(async (user, { tenant }, presetId: string): Promise<void | ContractLinePresetActionError> => {
    try {
        const { knex } = await createTenantKnex();

        await withTransaction(knex, async (trx: Knex.Transaction) => {
            if (!await hasPermission(user, 'billing', 'delete', trx)) {
                throw new ContractLinePresetDomainError('Permission denied: Cannot delete contract line presets');
            }

            await ContractLinePreset.delete(trx, tenant, presetId);
        });
    } catch (error) {
        console.error('Error deleting contract line preset:', error);
        const expected = contractLinePresetActionErrorFrom(error);
        if (expected) {
            return expected;
        }
        throw error;
    }
});

/**
 * Get services for a contract line preset
 */
export const getContractLinePresetServices = withAuth(async (user, { tenant }, presetId: string): Promise<IContractLinePresetService[] | ContractLinePresetActionError> => {
    try {
        const { knex } = await createTenantKnex();

        return await withTransaction(knex, async (trx: Knex.Transaction) => {
            if (!await hasPermission(user, 'billing', 'read', trx)) {
                throw new ContractLinePresetDomainError('Permission denied: Cannot read contract line preset services');
            }

            const services = await ContractLinePresetService.getByPresetId(trx, presetId);
            return services;
        });
    } catch (error) {
        console.error(`Error fetching services for preset ${presetId}:`, error);
        const expected = contractLinePresetActionErrorFrom(error);
        if (expected) {
            return expected;
        }
        throw error;
    }
});

/**
 * Get the service count for every contract line preset in a single round trip
 */
export const getContractLinePresetServiceCounts = withAuth(async (user, { tenant }): Promise<Record<string, number> | ContractLinePresetActionError> => {
    try {
        const { knex } = await createTenantKnex();

        return await withTransaction(knex, async (trx: Knex.Transaction) => {
            if (!await hasPermission(user, 'billing', 'read', trx)) {
                throw new ContractLinePresetDomainError('Permission denied: Cannot read contract line preset services');
            }

            return await ContractLinePresetService.getServiceCountsByPreset(trx);
        });
    } catch (error) {
        console.error('Error fetching contract line preset service counts:', error);
        const expected = contractLinePresetActionErrorFrom(error);
        if (expected) {
            return expected;
        }
        throw error;
    }
});

/**
 * Authoring rules for a Fixed preset's per-seat services, enforced where the
 * rows are written so no UI or API caller can store a half-valid unit service.
 * Unit services need a whole quantity >= 0 and an optional (currency-neutral)
 * default unit rate; a product is billed by unit quantity already and cannot be
 * a recurring seat.
 */
async function assertPresetServiceBasisInputs(
    trx: Knex.Transaction,
    tenant: string,
    presetId: string,
    services: Array<Pick<IContractLinePresetService, 'service_id' | 'quantity' | 'custom_rate' | 'pricing_basis'>>
): Promise<void> {
    const basisRows = services.filter((service) => service.pricing_basis != null);
    if (basisRows.length === 0) return;

    for (const service of basisRows) {
        if (!['bundle', 'unit'].includes(service.pricing_basis as string)) {
            throw new ContractLinePresetDomainError('Choose bundle or recurring unit pricing.');
        }
    }

    const unitRows = services.filter((service) => isUnitFixedService(service));
    if (unitRows.length === 0) return;

    const preset = await ContractLinePreset.findById(trx, tenant, presetId);
    if (!preset) {
        throw new ContractLinePresetDomainError(`Contract line preset ${presetId} not found`);
    }
    if (preset.contract_line_type !== 'Fixed') {
        throw new ContractLinePresetDomainError('Recurring unit pricing is only available on Fixed contract line presets.');
    }

    const products = await tenantDb(trx, tenant).table('service_catalog')
        .whereIn('service_id', unitRows.map((service) => service.service_id))
        .where({ item_kind: 'product' })
        .select('service_id');
    if (products.length > 0) {
        throw new ContractLinePresetDomainError('Products are billed by unit quantity and cannot be priced as recurring seats.');
    }

    for (const service of unitRows) {
        const issue = getFixedServiceBasisIssue(
            { pricing_basis: service.pricing_basis, quantity: service.quantity, unit_rate: service.custom_rate },
            { requireUnitRate: false },
        );
        if (issue === 'quantity_invalid') {
            throw new ContractLinePresetDomainError('Recurring units require a quantity of zero or more.');
        }
        if (issue === 'unit_quantity_not_whole') {
            throw new ContractLinePresetDomainError('Recurring unit quantities must be whole numbers.');
        }
        if (issue === 'unit_rate_required') {
            throw new ContractLinePresetDomainError('A recurring unit rate must be zero or more, in minor units.');
        }
    }
}

/**
 * Update services for a contract line preset
 */
export const updateContractLinePresetServices = withAuth(async (
    user,
    { tenant },
    presetId: string,
    services: Omit<IContractLinePresetService, 'tenant' | 'created_at' | 'updated_at'>[]
): Promise<IContractLinePresetService[] | ContractLinePresetActionError> => {
    try {
        const { knex } = await createTenantKnex();

        return await withTransaction(knex, async (trx: Knex.Transaction) => {
            if (!await hasPermission(user, 'billing', 'update', trx)) {
                throw new ContractLinePresetDomainError('Permission denied: Cannot update contract line preset services');
            }

            await assertPresetServiceBasisInputs(trx, tenant, presetId, services);

            const updatedServices = await ContractLinePresetService.updateForPreset(trx, presetId, services);
            return updatedServices;
        });
    } catch (error) {
        console.error(`Error updating services for preset ${presetId}:`, error);
        const expected = contractLinePresetActionErrorFrom(error);
        if (expected) {
            return expected;
        }
        throw error;
    }
});

/**
 * Get fixed config for a contract line preset
 */
export const getContractLinePresetFixedConfig = withAuth(async (user, { tenant }, presetId: string): Promise<IContractLinePresetFixedConfig | ContractLinePresetActionError | null> => {
    try {
        const { knex } = await createTenantKnex();

        return await withTransaction(knex, async (trx: Knex.Transaction) => {
            if (!await hasPermission(user, 'billing', 'read', trx)) {
                throw new ContractLinePresetDomainError('Permission denied: Cannot read contract line preset fixed config');
            }

            const config = await ContractLinePresetFixedConfig.getByPresetId(trx, presetId);
            return config;
        });
    } catch (error) {
        console.error(`Error fetching fixed config for preset ${presetId}:`, error);
        const expected = contractLinePresetActionErrorFrom(error);
        if (expected) {
            return expected;
        }
        throw error;
    }
});

/**
 * Update fixed config for a contract line preset
 */
export const updateContractLinePresetFixedConfig = withAuth(async (
    user,
    { tenant },
    presetId: string,
    configData: Omit<IContractLinePresetFixedConfig, 'preset_id' | 'tenant' | 'created_at' | 'updated_at'>
): Promise<IContractLinePresetFixedConfig | ContractLinePresetActionError> => {
    try {
        const { knex } = await createTenantKnex();

        return await withTransaction(knex, async (trx: Knex.Transaction) => {
            if (!await hasPermission(user, 'billing', 'update', trx)) {
                throw new ContractLinePresetDomainError('Permission denied: Cannot update contract line preset fixed config');
            }

            const config = await ContractLinePresetFixedConfig.upsert(trx, presetId, configData);
            return config;
        });
    } catch (error) {
        console.error(`Error updating fixed config for preset ${presetId}:`, error);
        const expected = contractLinePresetActionErrorFrom(error);
        if (expected) {
            return expected;
        }
        throw error;
    }
});

/**
 * Copy a contract line preset into an actual contract line for a contract
 * This creates a new contract line based on the preset's data and links it to the specified contract
 */
export const copyPresetToContractLine = withAuth(async (
    user,
    { tenant },
    contractId: string,
    presetId: string,
    overrides?: {
        base_rate?: number | null;
        services?: Record<string, { custom_rate?: number }>;
        minimum_billable_time?: number;
        round_up_to_nearest?: number;
        cadence_owner?: CadenceOwner;
        invoice_line_description?: string | null;
        start_date?: string | null;
        end_date?: string | null;
        /**
         * How to copy a preset whose frequency differs from the client's billing
         * cycle under client cadence: bill it on the contract's own schedule at
         * the authored frequency, or bill that rate every client period. Absent
         * on a divergent copy, the action refuses with a choice-required error
         * and writes nothing.
         */
        divergent_frequency_resolution?: DivergentFrequencyResolution;
    }
): Promise<string | ContractLinePresetActionError> => {
    try {
        const { knex } = await createTenantKnex();

        // Capture tenant as a string for use in the transaction
        const tenantId: string = tenant;

        return await withTransaction(knex, async (trx: Knex.Transaction) => {
            if (!await hasPermission(user, 'billing', 'create', trx)) {
                throw new ContractLinePresetDomainError('Permission denied: Cannot create contract lines from presets');
            }

            // Recurring rates come from overrides, preset services and the preset
            // fixed config; reject a negative value at any of those sources.
            assertNonNegativeRate(overrides?.base_rate, 'Base rate');
            if (overrides?.services) {
                for (const override of Object.values(overrides.services)) {
                    assertNonNegativeRate(override?.custom_rate, 'Service rate');
                }
            }
            const overrideWindowError = await validateContractLineWindow(trx, tenantId, contractId, {
                start_date: overrides?.start_date,
                end_date: overrides?.end_date,
            });
            if (overrideWindowError) {
                throw new ContractLinePresetDomainError(overrideWindowError);
            }

            // 1. Fetch the preset
            const preset = await ContractLinePreset.findById(trx, tenant, presetId);
            if (!preset) {
                throw new ContractLinePresetDomainError(`Contract line preset ${presetId} not found`);
            }
            console.log(`[copyPresetToContractLine] Preset data:`, {
                preset_id: preset.preset_id,
                preset_name: preset.preset_name,
                minimum_billable_time: preset.minimum_billable_time,
                round_up_to_nearest: preset.round_up_to_nearest,
                overrides: overrides
            });

            const presetFixedConfig =
                preset.contract_line_type === 'Fixed'
                    ? await ContractLinePresetFixedConfig.getByPresetId(trx, presetId)
                    : null;
            // A preset authored "quarterly, 900.00" copied onto a monthly client
            // under client cadence would bill 900.00 every month. The source
            // line's own cadence owner decides: a contract-cadence preset copies
            // through untouched, a client-cadence one either already matches the
            // client's cycle or needs the user's explicit choice.
            const copiedCadence = resolveCopiedClientCadenceFrequency({
                sourceCadenceOwner: overrides?.cadence_owner ?? preset.cadence_owner,
                sourceBillingFrequency: preset.billing_frequency,
                authoredRate: overrides?.base_rate !== undefined ? overrides.base_rate : presetFixedConfig?.base_rate,
                clientBillingCycle: await getOwnerClientBillingCycleForContract(trx, tenantId, contractId),
                resolution: overrides?.divergent_frequency_resolution,
            });
            const recurringAuthoringPolicy = resolveRecurringAuthoringPolicy({
                lineType: preset.contract_line_type ?? null,
                cadenceOwner: copiedCadence.cadence_owner,
                // The preset's timing is a stored value being copied, not a user choice:
                // a stale advance on an Hourly/Usage preset normalizes to arrears.
                fallbackBillingTiming: preset.billing_timing,
                enableProration: presetFixedConfig?.enable_proration,
                billingCycleAlignment: presetFixedConfig?.billing_cycle_alignment,
            });

            // 2. Create the contract line
            // Use override if provided, otherwise use preset value, otherwise use default
            const minBillableTime = overrides?.minimum_billable_time !== undefined
                ? overrides.minimum_billable_time
                : preset.minimum_billable_time !== undefined && preset.minimum_billable_time !== null
                    ? preset.minimum_billable_time
                    : 15;

            const roundUpToNearest = overrides?.round_up_to_nearest !== undefined
                ? overrides.round_up_to_nearest
                : preset.round_up_to_nearest !== undefined && preset.round_up_to_nearest !== null
                    ? preset.round_up_to_nearest
                    : 15;

            const contractLineData: Omit<IContractLine, 'contract_line_id' | 'tenant' | 'created_at' | 'updated_at'> = {
                contract_line_name: preset.preset_name,
                contract_line_type: preset.contract_line_type,
                billing_frequency: copiedCadence.billing_frequency ?? preset.billing_frequency,
                billing_timing: recurringAuthoringPolicy.billingTiming,
                cadence_owner: recurringAuthoringPolicy.cadenceOwner,
                service_category: undefined, // Presets don't have service_category
                is_custom: false, // Contract lines created from presets are not custom
                // Add hourly-specific fields if this is an hourly contract line
                ...(preset.contract_line_type === 'Hourly' ? {
                    minimum_billable_time: minBillableTime,
                    round_up_to_nearest: roundUpToNearest,
                } : {}),
            };
            const contractLine = await ContractLine.create(trx, contractLineData);

            if (!contractLine.contract_line_id) {
                throw new ContractLinePresetDomainError('Contract line creation completed without returning a contract_line_id.');
            }

            const contractLineId = contractLine.contract_line_id;

            // 3. Link the contract line to the contract by updating contract_lines directly
            // After migration 20251028090000, data is stored directly in contract_lines
            const countResult = await tenantDb(trx, tenantId).table('contract_lines')
                .where({ contract_id: contractId })
                .count<{ count: string | number }>('contract_line_id as count')
                .first();

            const existingCount =
                countResult?.count != null
                    ? typeof countResult.count === 'string'
                        ? Number.parseInt(countResult.count, 10)
                        : Number(countResult.count)
                    : 0;

            await tenantDb(trx, tenantId).table('contract_lines')
                .where({ contract_line_id: contractLineId })
                .update({
                    contract_id: contractId,
                    display_order: existingCount,
                    custom_rate: null,
                    invoice_line_description: overrides?.invoice_line_description?.trim() || null,
                    start_date: normalizeContractLineDate(overrides?.start_date),
                    end_date: normalizeContractLineDate(overrides?.end_date),
                    updated_at: trx.fn.now()
                });

            // 4. Copy services and their configurations
            const presetServices = await ContractLinePresetService.getByPresetId(trx, presetId);
            console.log(`[copyPresetToContractLine] Found ${presetServices.length} services for preset ${presetId}:`, presetServices);

            if (presetServices.length > 0) {
                const configService = new ContractLineServiceConfigurationService(trx, tenantId);

                for (const presetService of presetServices) {
                    const serviceOverride = overrides?.services?.[presetService.service_id];
                    assertNonNegativeRate(serviceOverride?.custom_rate ?? presetService.custom_rate, 'Service rate');
                    console.log(`[copyPresetToContractLine] Copying service ${presetService.service_id}, override:`, serviceOverride);

                    // Insert into contract_line_services table
                    await tenantDb(trx, tenantId).table('contract_line_services').insert({
                        contract_line_id: contractLineId,
                        service_id: presetService.service_id,
                        tenant: tenantId
                    });

                    console.log(`[copyPresetToContractLine] Successfully inserted service ${presetService.service_id} for contract line ${contractLineId}`);

                    // Determine configuration type based on contract line type
                    let configurationType: 'Fixed' | 'Hourly' | 'Usage' | 'Bucket' = preset.contract_line_type as any;

                    // A per-seat Fixed service keeps its unit rate in the fixed config (below),
                    // never in the service's allocation custom_rate. An empty preset rate
                    // stays empty so the line follows the catalog in the contract currency.
                    const isUnitPresetService =
                        preset.contract_line_type === 'Fixed' && isUnitFixedService(presetService);
                    const presetUnitRate = isUnitPresetService
                        ? serviceOverride?.custom_rate ?? presetService.custom_rate ?? null
                        : null;

                    // Create the base configuration.
                    // Usage billing is record-driven: a configured quantity is never a billing
                    // input, so new Usage configurations are created without one.
                    const baseConfig: Omit<IContractLineServiceConfiguration, 'config_id' | 'created_at' | 'updated_at'> = {
                        contract_line_id: contractLineId,
                        service_id: presetService.service_id,
                        configuration_type: configurationType,
                        custom_rate: isUnitPresetService
                            ? undefined
                            : serviceOverride?.custom_rate ?? presetService.custom_rate ?? undefined,
                        quantity: configurationType === 'Usage'
                            ? undefined
                            : presetService.quantity ?? 1,
                        instance_name: undefined,
                        tenant: tenantId
                    };

                    // Create type-specific config based on contract line type
                    let typeConfig: any = {};

                    if (configurationType === 'Hourly') {
                        // Use override if provided, otherwise use preset value, otherwise use default of 15
                        const minBillableTime = overrides?.minimum_billable_time !== undefined
                            ? overrides.minimum_billable_time
                            : preset.minimum_billable_time !== undefined && preset.minimum_billable_time !== null
                                ? preset.minimum_billable_time
                                : 15;

                        const roundUpToNearest = overrides?.round_up_to_nearest !== undefined
                            ? overrides.round_up_to_nearest
                            : preset.round_up_to_nearest !== undefined && preset.round_up_to_nearest !== null
                                ? preset.round_up_to_nearest
                                : 15;

                        typeConfig = {
                            hourly_rate: baseConfig.custom_rate,
                            minimum_billable_time: minBillableTime,
                            round_up_to_nearest: roundUpToNearest
                        };
                    } else if (configurationType === 'Usage') {
                        typeConfig = {
                            unit_of_measure: presetService.unit_of_measure || resolveUnitOfMeasure({ fallback: 'C62' }).label,
                            base_rate: baseConfig.custom_rate,
                            enable_tiered_pricing: false,
                            minimum_usage: undefined
                        };
                    } else if (isUnitPresetService) {
                        typeConfig = {
                            pricing_basis: 'unit',
                            base_rate: presetUnitRate,
                            base_rate_basis: presetUnitRate == null ? undefined : 'per_unit',
                        };
                    }

                    // Create the configuration record
                    await configService.createConfiguration(baseConfig, typeConfig);

                    console.log(`[copyPresetToContractLine] Successfully created configuration for service ${presetService.service_id}`);

                    // Handle bucket overlay if present
                    if (presetService.bucket_total_minutes != null && presetService.bucket_overage_rate != null) {
                        console.log(`[copyPresetToContractLine] Creating bucket overlay for service ${presetService.service_id}`);

                        // Route through the compat layer so the overlay is
                        // created as the single-member 1x pool for this
                        // (line, service) under the weighted-burn model.
                        await upsertBucketOverlayInTransaction(
                            trx,
                            tenantId,
                            user,
                            contractLineId,
                            presetService.service_id,
                            {
                                total_minutes: Math.max(0, Math.round(presetService.bucket_total_minutes)),
                                overage_rate: Math.max(0, Math.round(presetService.bucket_overage_rate)),
                                allow_rollover: presetService.bucket_allow_rollover ?? false,
                                billing_period: (contractLine.billing_frequency as 'weekly' | 'monthly') ?? 'monthly',
                            },
                            null,
                            null,
                        );

                        console.log(`[copyPresetToContractLine] Successfully created bucket configuration for service ${presetService.service_id}`);
                    }
                }
            } else {
                console.log(`[copyPresetToContractLine] No services found for preset ${presetId}, skipping service copy`);
            }

            // 5. Copy type-specific config
            if (preset.contract_line_type === 'Fixed') {
                if (presetFixedConfig) {
                    // The line base rate is the bundle total for allocation members only. A
                    // preset whose every service is a per-seat unit has no bundle, so a stale
                    // base rate must not be billed on top of quantity x unit rate.
                    const presetHasBundleService =
                        presetServices.length === 0 || hasBundleFixedService(presetServices);
                    const fixedConfigData: Omit<IContractLineFixedConfig, 'created_at' | 'updated_at'> = {
                        contract_line_id: contractLineId,
                        base_rate: !presetHasBundleService
                            ? null
                            : overrides?.base_rate !== undefined ? overrides.base_rate : presetFixedConfig.base_rate,
                        enable_proration: recurringAuthoringPolicy.enableProration,
                        billing_cycle_alignment: recurringAuthoringPolicy.billingCycleAlignment,
                        tenant: tenantId
                    };
                    const fixedConfigModel = new ContractLineFixedConfig(trx, tenantId);
                    await fixedConfigModel.upsert(fixedConfigData);
                }
            }

            // Track analytics
            const { analytics, AnalyticsEvents } = await getAnalyticsAsync();
            analytics.capture(AnalyticsEvents.BILLING_RULE_CREATED, {
                contract_line_id: contractLineId,
                contract_line_name: contractLine.contract_line_name,
                contract_line_type: contractLine.contract_line_type,
                copied_from_preset: presetId,
                contract_id: contractId
            }, user.user_id);

            // Presets with a contract_line_preset_prepaid_blocks row produce a Prepaid Block line.
            if (preset.contract_line_type === 'Hourly') {
                await copyPresetPrepaidBlockToLine(trx, tenantId, presetId, contractLineId);
            }

            // LEVERAGE: pattern line-obligation-sync — prepaid block issuances follow the same line-obligation changes as recurring service periods
            await syncRecurringServicePeriodsForContractLine(trx, {
                tenant: tenantId,
                contractLineId,
                sourceRunPrefix: 'contract_line_preset_copy',
            });
            await syncPrepaidBlockIssuancesForContractLine(trx, tenantId, contractLineId);

            return contractLineId;
        });
    } catch (error) {
        console.error(`Error copying preset ${presetId} to contract ${contractId}:`, error);
        const expected = contractLinePresetActionErrorFrom(error);
        if (expected) {
            return expected;
        }
        throw error;
    }
});

/**
 * Service configuration for custom contract line creation
 */
export interface CustomContractLineServiceConfig {
    service_id: string;
    quantity?: number;
    custom_rate?: number;  // Rate in cents
    unit_of_measure?: string;  // For usage-based services
    measurement_mode?: 'additive' | 'period_total';
    minimum_usage?: number;
    enable_tiered_pricing?: boolean;
    rate_tiers?: Array<{ min_quantity: number; max_quantity: number | null; rate: number }>;
    pricing_basis?: 'bundle' | 'unit';
    bucket_overlay?: {
        total_minutes: number;
        overage_rate: number;
        allow_rollover: boolean;
        billing_period: 'weekly' | 'monthly';
    } | null;
}

/**
 * Input data for creating a custom contract line
 */
export interface CreateCustomContractLineInput {
    contract_line_name: string;
    contract_line_type: 'Fixed' | 'Hourly' | 'Usage';
    billing_frequency: string;
    billing_timing?: 'arrears' | 'advance';
    cadence_owner?: CadenceOwner;
    /** Verbatim invoice line text; falls back to the line name when null. */
    invoice_line_description?: string | null;
    /** Authored line window (half-open), constrained to the client contract. */
    start_date?: string | null;
    end_date?: string | null;
    services: CustomContractLineServiceConfig[];
    // Fixed-specific config
    base_rate?: number | null;  // For Fixed type, overall base rate
    enable_proration?: boolean;
    billing_cycle_alignment?: 'start' | 'end' | 'prorated';
    // Hourly-specific config
    minimum_billable_time?: number;
    round_up_to_nearest?: number;
    /**
     * Hourly only. Creates a Prepaid Block line: the Hourly line plus its block
     * config in one transaction. Money is minor units of the contract currency.
     */
    prepaid_block?: PrepaidBlockConfigInput | null;
}

/**
 * Create a custom contract line directly for a contract (without using a preset)
 * This creates a new contract line with the provided configuration and links it to the specified contract
 */
export const createCustomContractLine = withAuth(async (
    user,
    { tenant },
    contractId: string,
    input: CreateCustomContractLineInput
): Promise<string | ContractLinePresetActionError> => {
    try {
        const { knex } = await createTenantKnex();

        const tenantId: string = tenant;

        return await withTransaction(knex, async (trx: Knex.Transaction) => {
            if (!await hasPermission(user, 'billing', 'create', trx)) {
                throw new ContractLinePresetDomainError('Permission denied: Cannot create contract lines');
            }

            // 1. Validate the input
            if (!input.contract_line_name?.trim()) {
                throw new ContractLinePresetDomainError('Contract line name is required');
            }

            if (!input.services || input.services.length === 0) {
                throw new ContractLinePresetDomainError('At least one service is required');
            }

            if (input.prepaid_block) {
                if (input.contract_line_type !== 'Hourly') {
                    throw new ContractLinePresetDomainError('Only Hourly contract lines can be sold as prepaid blocks.');
                }
                if (input.services.some((service) => service.bucket_overlay)) {
                    throw new ContractLinePresetDomainError('A Prepaid Block line cannot also carry bucket pools.');
                }
            }

            for (const service of input.services) {
                if (service.measurement_mode != null && !['additive', 'period_total'].includes(service.measurement_mode)) {
                    throw new ContractLinePresetDomainError('Choose additive consumption or a period total.');
                }
                if (service.pricing_basis != null && !['bundle', 'unit'].includes(service.pricing_basis)) {
                    throw new ContractLinePresetDomainError('Choose bundle or recurring unit pricing.');
                }
                assertNonNegativeRate(service.custom_rate, 'Service rate');
                if (input.contract_line_type === 'Fixed' && service.pricing_basis === 'unit' &&
                    (service.quantity == null || !Number.isFinite(service.quantity) || service.quantity < 0 ||
                     service.custom_rate == null || !Number.isSafeInteger(service.custom_rate) || service.custom_rate < 0)) {
                    throw new ContractLinePresetDomainError('Recurring units require a nonnegative quantity and a unit rate in minor units.');
                }
                if (service.minimum_usage != null && (!Number.isFinite(service.minimum_usage) || service.minimum_usage < 0)) {
                    throw new ContractLinePresetDomainError('Usage minimum must be zero or greater.');
                }
            }
            assertNonNegativeRate(input.base_rate, 'Base rate');

            const windowError = await validateContractLineWindow(trx, tenantId, contractId, {
                start_date: input.start_date,
                end_date: input.end_date,
            });
            if (windowError) {
                throw new ContractLinePresetDomainError(windowError);
            }

            // 2. Create the contract line
            const minBillableTime = input.contract_line_type === 'Hourly'
                ? (input.minimum_billable_time ?? 15)
                : undefined;

            const roundUpToNearest = input.contract_line_type === 'Hourly'
                ? (input.round_up_to_nearest ?? 15)
                : undefined;
            // The dialog's Billing Frequency is only authored when the line bills
            // on the contract's own schedule; under the client's schedule the
            // engine bills one client period at a time, so the policy stores the
            // client's cycle and refuses an explicitly divergent frequency.
            const clientBillingCycle = await getOwnerClientBillingCycleForContract(trx, tenantId, contractId);
            const recurringAuthoringPolicy = resolveRecurringAuthoringPolicy({
                lineType: input.contract_line_type ?? null,
                cadenceOwner: input.cadence_owner,
                defaultCadenceOwner: DEFAULT_RECURRING_AUTHORING_CADENCE_OWNER,
                billingTiming: input.billing_timing,
                enableProration: input.enable_proration,
                billingCycleAlignment: input.billing_cycle_alignment,
                billingFrequency: input.billing_frequency,
                clientBillingCycle,
            });
            if (recurringAuthoringPolicy.cadenceOwner === 'contract' &&
                !isSupportedContractCadenceFrequency(recurringAuthoringPolicy.billingFrequency)) {
                if (clientBillingCycle) {
                    throw new ClientCadenceFrequencyNotAllowedError({
                        authoredFrequency: recurringAuthoringPolicy.billingFrequency ?? input.billing_frequency,
                        clientBillingCycle,
                    });
                }
                throw new ContractLinePresetDomainError(getUnsupportedRecurringAuthoringCombinationMessage({
                    lineType: input.contract_line_type,
                    cadenceOwner: 'contract',
                    billingFrequency: recurringAuthoringPolicy.billingFrequency,
                })!);
            }

            const contractLineData: Omit<IContractLine, 'contract_line_id' | 'tenant' | 'created_at' | 'updated_at'> = {
                contract_line_name: input.contract_line_name,
                contract_line_type: input.contract_line_type,
                billing_frequency: recurringAuthoringPolicy.billingFrequency ?? input.billing_frequency,
                billing_timing: recurringAuthoringPolicy.billingTiming,
                cadence_owner: recurringAuthoringPolicy.cadenceOwner,
                service_category: undefined,
                is_custom: true,  // Mark as custom since it's not from a preset
                ...(input.contract_line_type === 'Hourly' ? {
                    minimum_billable_time: minBillableTime,
                    round_up_to_nearest: roundUpToNearest,
                } : {}),
            };
            const contractLine = await ContractLine.create(trx, contractLineData);

            if (!contractLine.contract_line_id) {
                throw new ContractLinePresetDomainError('Contract line creation completed without returning a contract_line_id.');
            }

            const contractLineId = contractLine.contract_line_id;

            // 3. Link the contract line to the contract
            const countResult = await tenantDb(trx, tenantId).table('contract_lines')
                .where({ contract_id: contractId })
                .count<{ count: string | number }>('contract_line_id as count')
                .first();

            const existingCount =
                countResult?.count != null
                    ? typeof countResult.count === 'string'
                        ? Number.parseInt(countResult.count, 10)
                        : Number(countResult.count)
                    : 0;

            await tenantDb(trx, tenantId).table('contract_lines')
                .where({ contract_line_id: contractLineId })
                .update({
                    contract_id: contractId,
                    display_order: existingCount,
                    custom_rate: null,
                    invoice_line_description: input.invoice_line_description?.trim() || null,
                    start_date: normalizeContractLineDate(input.start_date),
                    end_date: normalizeContractLineDate(input.end_date),
                    updated_at: trx.fn.now()
                });

            // 4. Create service configurations
            const configService = new ContractLineServiceConfigurationService(trx, tenantId);

            for (const serviceConfig of input.services) {
                // Insert into contract_line_services table
                await tenantDb(trx, tenantId).table('contract_line_services').insert({
                    contract_line_id: contractLineId,
                    service_id: serviceConfig.service_id,
                    tenant: tenantId
                });

                // Create the base configuration
                const baseConfig: Omit<IContractLineServiceConfiguration, 'config_id' | 'created_at' | 'updated_at'> = {
                    contract_line_id: contractLineId,
                    service_id: serviceConfig.service_id,
                    configuration_type: input.contract_line_type,
                    custom_rate: serviceConfig.custom_rate ?? undefined,
                    quantity: input.contract_line_type === 'Usage' ? undefined : serviceConfig.quantity ?? 1,
                    instance_name: undefined,
                    tenant: tenantId
                };

                // Create type-specific config based on contract line type
                let typeConfig: any = {};

                if (input.contract_line_type === 'Hourly') {
                    typeConfig = {
                        hourly_rate: serviceConfig.custom_rate,
                        minimum_billable_time: minBillableTime,
                        round_up_to_nearest: roundUpToNearest
                    };
                } else if (input.contract_line_type === 'Usage') {
                    typeConfig = {
                        unit_of_measure: serviceConfig.unit_of_measure || resolveUnitOfMeasure({ fallback: 'C62' }).label,
                        base_rate: serviceConfig.custom_rate,
                        measurement_mode: serviceConfig.measurement_mode ?? 'additive',
                        enable_tiered_pricing: serviceConfig.enable_tiered_pricing ?? false,
                        minimum_usage: serviceConfig.minimum_usage ?? 0
                    };
                }

                if (input.contract_line_type === 'Fixed') {
                    // Only a per-unit service stores a rate here (its unit price). A bundle
                    // member's custom_rate can be stale (the dialog keeps the unit-rate field
                    // when the user switches back to bundle), and a bundle member's stored
                    // base_rate would be read as a share/per-unit price on the invoice.
                    const isUnitService = (serviceConfig.pricing_basis ?? 'bundle') === 'unit';
                    const unitRate = isUnitService ? serviceConfig.custom_rate ?? null : null;
                    typeConfig = {
                        pricing_basis: serviceConfig.pricing_basis ?? 'bundle',
                        base_rate: unitRate,
                        ...(unitRate === null ? {} : { base_rate_basis: 'per_unit' }),
                    };
                }

                // Persist semantic intent and prices together in the creation transaction.
                await configService.createConfiguration(baseConfig, typeConfig,
                    input.contract_line_type === 'Usage'
                        ? serviceConfig.rate_tiers?.map(tier => ({ ...tier, max_quantity: tier.max_quantity ?? undefined, tenant: tenantId }))
                        : undefined);

                // Handle bucket overlay if present
                if (serviceConfig.bucket_overlay &&
                    serviceConfig.bucket_overlay.total_minutes != null &&
                    serviceConfig.bucket_overlay.overage_rate != null) {

                    // Route through the compat layer so the overlay is created
                    // as the single-member 1x pool for this (line, service).
                    await upsertBucketOverlayInTransaction(
                        trx,
                        tenantId,
                        user,
                        contractLineId,
                        serviceConfig.service_id,
                        {
                            total_minutes: Math.max(0, Math.round(serviceConfig.bucket_overlay.total_minutes)),
                            overage_rate: Math.max(0, Math.round(serviceConfig.bucket_overlay.overage_rate)),
                            allow_rollover: serviceConfig.bucket_overlay.allow_rollover ?? false,
                            billing_period: (serviceConfig.bucket_overlay.billing_period || input.billing_frequency) as 'weekly' | 'monthly',
                        },
                        null,
                        null,
                    );
                }
            }

            // Prepaid Block overlay: same transaction as the line and its services.
            if (input.prepaid_block) {
                await upsertContractLinePrepaidBlockInTransaction(trx, tenantId, contractLineId, input.prepaid_block);
            }

            // 5. Create type-specific config for Fixed type
            if (input.contract_line_type === 'Fixed') {
                const fixedConfigData: Omit<IContractLineFixedConfig, 'created_at' | 'updated_at'> = {
                    contract_line_id: contractLineId,
                    base_rate: input.base_rate ?? null,
                    enable_proration: recurringAuthoringPolicy.enableProration,
                    billing_cycle_alignment: recurringAuthoringPolicy.billingCycleAlignment,
                    tenant: tenantId
                };
                const fixedConfigModel = new ContractLineFixedConfig(trx, tenantId);
                await fixedConfigModel.upsert(fixedConfigData);
            }

            // Track analytics
            const { analytics, AnalyticsEvents } = await getAnalyticsAsync();
            analytics.capture(AnalyticsEvents.BILLING_RULE_CREATED, {
                contract_line_id: contractLineId,
                contract_line_name: contractLine.contract_line_name,
                contract_line_type: contractLine.contract_line_type,
                is_custom: true,
                contract_id: contractId
            }, user.user_id);

            // LEVERAGE: pattern line-obligation-sync — prepaid block issuances follow the same line-obligation changes as recurring service periods
            await syncRecurringServicePeriodsForContractLine(trx, {
                tenant: tenantId,
                contractLineId,
                sourceRunPrefix: 'contract_line_custom_create',
            });
            await syncPrepaidBlockIssuancesForContractLine(trx, tenantId, contractLineId);

            return contractLineId;
        });
    } catch (error) {
        console.error(`Error creating custom contract line for contract ${contractId}:`, error);
        const expected = contractLinePresetActionErrorFrom(error);
        if (expected) {
            return expected;
        }
        throw error;
    }
});
