// server/src/lib/actions/contractLineActions.ts
'use server'
import { lockTenantBilling } from '../lib/billing/billingMutationLock';
import ContractLine from '../models/contractLine';
import { DeletionValidationResult, IContractLine, IContractLineFixedConfig } from '@alga-psa/types'; // Added IContractLineFixedConfig
import { createTenantKnex, tenantDb } from '@alga-psa/db';
import { Knex } from 'knex'; // Import Knex type
import { ContractLineServiceConfigurationService } from '../services/contractLineServiceConfigurationService';
import { IContractLineServiceFixedConfig } from '@alga-psa/types';
import ContractLineFixedConfig from '../models/contractLineFixedConfig'; // Added import for new model
import { withTransaction } from '@alga-psa/db';
import { withAuth } from '@alga-psa/auth';
import { hasPermission } from '@alga-psa/auth/rbac';
import { getAnalyticsAsync } from '../lib/authHelpers';
import { deleteEntityWithValidation } from '@alga-psa/core/server';
import { resolveBillingCycleAlignmentForCompatibility } from '@shared/billingClients/billingCycleAlignmentCompatibility';
import {
    DEFAULT_RECURRING_AUTHORING_CADENCE_OWNER,
    resolveRecurringAuthoringPolicy,
} from '@shared/billingClients/recurringAuthoringPolicy';
import {
    normalizeLiveRecurringStorage,
    normalizeTemplateRecurringStorage,
} from '@shared/billingClients/recurrenceStorageModel';
import {
    ContractLineTimingNotAllowedError,
    isAdvanceTimingAllowedForLineType,
} from '@shared/billingClients/contractLineTimingRule';
import { getContractLineBillingCycle } from '@shared/billingClients/clientCadenceLineFrequency';
import { assertContractClientScope, assertContractLineClientScope } from '../lib/billing/contractLineClientScope';
import {
    normalizeExplicitLocationId,
    resolveDefaultLocationIdForContract,
} from '../lib/billing/clientDefaultLocation';
import { syncRecurringServicePeriodsForContractLine } from './recurringServicePeriodSync';
import { retirePeriodsOfInactiveLine } from '@alga-psa/shared/billingClients/contractLineBillingRetirement';
import { normalizeContractLineDate } from '../lib/billing/contractLineWindow';
import {
    assertContractLineIsAuthorable,
    assertNonNegativeContractLineRate,
    getActiveContractLineAssignmentWindow,
    getProtectedContractLinePeriods,
    updateContractLineInTransaction,
    contractLineActionErrorFrom,
} from '../lib/billing/contractLineUpdate';
import { syncPrepaidBlockIssuancesForContractLine } from '../services/prepaidBlockIssuanceSync';
import { actionError, getErrorMessage, permissionError } from '@alga-psa/ui/lib/errorHandling';
import type { ActionMessageError, ActionPermissionError } from '@alga-psa/ui/lib/errorHandling';

type ContractLineActionError = ActionMessageError | ActionPermissionError;


export const hasContractLineProtectedHistory = withAuth(async (
    user, { tenant }, contractLineId: string,
): Promise<boolean | ContractLineActionError> => {
    const { knex } = await createTenantKnex();
    if (!tenant) throw new Error('tenant context not found');
    if (!await hasPermission(user, 'billing', 'update', knex)) throw new Error('Permission denied: Cannot update contract lines');
    const bounds = await getProtectedContractLinePeriods(knex, tenant, contractLineId);
    return Boolean(bounds.earliestStart || bounds.latestEnd);
});

export const getContractLines = withAuth(async (
    user,
    { tenant }
): Promise<IContractLine[] | ContractLineActionError> => {
    try {
        const isBypass = process.env.E2E_AUTH_BYPASS === 'true';

        const { knex } = await createTenantKnex();
        if (!tenant) {
            throw new Error("tenant context not found");
        }

        return await withTransaction(knex, async (trx: Knex.Transaction) => {
            if (!isBypass && !await hasPermission(user, 'billing', 'read', trx)) {
                throw new Error('Permission denied: Cannot read contract lines');
            }

            const plans = await ContractLine.getAll(trx);
            const enrichedPlans = plans.map((plan) => normalizeLiveRecurringStorage(plan));

            return enrichedPlans;
        });
    } catch (error) {
        console.error('Error fetching contract lines:', error);
        const expected = contractLineActionErrorFrom(error);
        if (expected) {
            return expected;
        }
        throw error;
    }
});

// New function to get a single contract line by ID
export const getContractLineById = withAuth(async (
    user,
    { tenant },
    planId: string
): Promise<IContractLine | ContractLineActionError | null> => {
    try {
        const isBypass = process.env.E2E_AUTH_BYPASS === 'true';

        const { knex } = await createTenantKnex();
        if (!tenant) {
            throw new Error("tenant context not found");
        }

        return await withTransaction(knex, async (trx: Knex.Transaction) => {
            if (!isBypass && !await hasPermission(user, 'billing', 'read', trx)) {
                throw new Error('Permission denied: Cannot read contract lines');
            }

            const templateLine = await tenantDb(trx, tenant).table('contract_template_lines')
                .where({ template_line_id: planId })
                .first();

            if (templateLine) {
                return {
                    contract_line_id: templateLine.template_line_id,
                    contract_line_name: templateLine.template_line_name,
                    billing_frequency: templateLine.billing_frequency,
                    is_custom: true,
                    contract_id: templateLine.template_id,
                    tenant,
                    display_order: templateLine.display_order ?? 0,
                    custom_rate: templateLine.custom_rate != null ? Number(templateLine.custom_rate) : null,
                    ...normalizeTemplateRecurringStorage({
                        billing_timing: templateLine.billing_timing,
                        cadence_owner: templateLine.cadence_owner,
                    }),
                    contract_line_type: templateLine.line_type ?? 'Fixed',
                    service_category: templateLine.service_category ?? null,
                    is_active: templateLine.is_active ?? true,
                    created_at: templateLine.created_at,
                    updated_at: templateLine.updated_at,
                } as IContractLine;
            }

            // Assuming the ContractLine model has a method like findById
            // This might need adjustment based on the actual model implementation
            // It should ideally fetch the base plan and potentially join/fetch config details
            const plan = await ContractLine.findById(trx, planId);
            if (!plan) {
                return null;
            }

            // billing_timing is stored directly on contract_lines
            return normalizeLiveRecurringStorage(plan);
        });
    } catch (error) {
        console.error(`Error fetching contract line with ID ${planId}:`, error);
        const expected = contractLineActionErrorFrom(error);
        if (expected) {
            return expected;
        }
        throw error;
    }
});

export const createContractLine = withAuth(async (
    user,
    { tenant },
    planData: Omit<IContractLine, 'contract_line_id'>
): Promise<IContractLine | ContractLineActionError> => {
    try {
        const { knex } = await createTenantKnex();
        if (!tenant) {
            throw new Error("tenant context not found");
        }

        return await withTransaction(knex, async (trx: Knex.Transaction) => {
            if (!await hasPermission(user, 'billing', 'create', trx)) {
                throw new Error('Permission denied: Cannot create contract lines');
            }

            // Remove tenant field if present in planData to prevent override
            const { tenant: _, ...safePlanData } = planData;
            if (safePlanData.contract_id) {
                await lockTenantBilling(trx, tenant);
                await assertContractClientScope(trx, tenant, user, safePlanData.contract_id);
            }
            assertNonNegativeContractLineRate(safePlanData.custom_rate);
            const recurringAuthoringPolicy = resolveRecurringAuthoringPolicy({
                lineType: safePlanData.contract_line_type ?? null,
                cadenceOwner: safePlanData.cadence_owner,
                defaultCadenceOwner: DEFAULT_RECURRING_AUTHORING_CADENCE_OWNER,
                billingTiming: safePlanData.billing_timing,
                billingFrequency: safePlanData.billing_frequency,
                // A client-cadence line bills once per CLIENT period whatever its
                // frequency says, so the policy normalizes it (or refuses an
                // explicitly divergent one) against the owning client's cycle.
                clientBillingCycle: await getContractLineBillingCycle(
                    trx,
                    tenant,
                    safePlanData.contract_id,
                ),
            });
            safePlanData.cadence_owner = recurringAuthoringPolicy.cadenceOwner;
            safePlanData.billing_timing = recurringAuthoringPolicy.billingTiming;
            if (recurringAuthoringPolicy.billingFrequency !== null) {
                safePlanData.billing_frequency = recurringAuthoringPolicy.billingFrequency;
            }
            const isTemplateLine = Boolean(
                (safePlanData as { is_template?: boolean | null }).is_template,
            );
            const explicitLocationId = normalizeExplicitLocationId(safePlanData.location_id);
            if (explicitLocationId !== null) {
                safePlanData.location_id = explicitLocationId;
            } else if (safePlanData.contract_id && !isTemplateLine) {
                safePlanData.location_id = await resolveDefaultLocationIdForContract(
                    trx,
                    tenant,
                    safePlanData.contract_id,
                );
            }
            const plan = await ContractLine.create(trx, safePlanData);
            const enrichedPlan: IContractLine = normalizeLiveRecurringStorage(plan);

            if (enrichedPlan.contract_line_id) {
                // LEVERAGE: pattern line-obligation-sync — prepaid block issuances follow the same line-obligation changes as recurring service periods
                await syncRecurringServicePeriodsForContractLine(trx, {
                    tenant,
                    contractLineId: enrichedPlan.contract_line_id,
                    sourceRunPrefix: 'contract_line_create',
                });
                await syncPrepaidBlockIssuancesForContractLine(trx, tenant, enrichedPlan.contract_line_id);
            }

            // Track analytics
            const { analytics, AnalyticsEvents } = await getAnalyticsAsync();
            analytics.capture(AnalyticsEvents.BILLING_RULE_CREATED, {
                contract_line_id: enrichedPlan.contract_line_id,
                contract_line_name: enrichedPlan.contract_line_name,
                contract_line_type: enrichedPlan.contract_line_type
            }, user.user_id);

            return enrichedPlan;
        });
    } catch (error) {
        console.error('Error creating contract line:', error);
        const expected = contractLineActionErrorFrom(error);
        if (expected) {
            return expected;
        }
        throw error;
    }
});

export const updateContractLine = withAuth(async (
    user,
    { tenant },
    planId: string,
    updateData: Partial<IContractLine>
): Promise<IContractLine | ContractLineActionError> => {
    try {
        const { knex } = await createTenantKnex();
        if (!tenant) {
            throw new Error("tenant context not found");
        }

        return await withTransaction(knex, async (trx: Knex.Transaction) => {
            if (!await hasPermission(user, 'billing', 'update', trx)) {
                throw new Error('Permission denied: Cannot update contract lines');
            }

            await lockTenantBilling(trx, tenant);
            await assertContractLineClientScope(trx, tenant, user, planId);
            const { line: enrichedPlan, updatedFields, isTemplate, presentationOnly } = await updateContractLineInTransaction(
                trx,
                tenant,
                planId,
                updateData,
            );
            // Template lines have no service periods; invoice text is presentation only.
            if (isTemplate || presentationOnly) {
                return enrichedPlan;
            }

            // LEVERAGE: pattern line-obligation-sync — prepaid block issuances follow the same line-obligation changes as recurring service periods
            await syncRecurringServicePeriodsForContractLine(trx, {
                tenant,
                contractLineId: planId,
                sourceRunPrefix: 'contract_line_update',
            });
            await syncPrepaidBlockIssuancesForContractLine(trx, tenant, planId);

            // Track analytics
            const { analytics, AnalyticsEvents } = await getAnalyticsAsync();
            analytics.capture(AnalyticsEvents.BILLING_RULE_UPDATED, {
                contract_line_id: enrichedPlan.contract_line_id,
                contract_line_name: enrichedPlan.contract_line_name,
                contract_line_type: enrichedPlan.contract_line_type,
                updated_fields: updatedFields
            }, user.user_id);

            return enrichedPlan;
        });
    } catch (error) {
        console.error('Error updating contract line:', error);
        const expected = contractLineActionErrorFrom(error);
        if (expected) {
            return expected;
        }
        throw error;
    }
});

export const upsertContractLineTerms = withAuth(async (
    user,
    { tenant },
    contractLineId: string,
    billingTiming: 'arrears' | 'advance'
): Promise<void | ContractLineActionError> => {
    try {
        const { knex } = await createTenantKnex();
        if (!tenant) {
            throw new Error("tenant context not found");
        }

        await withTransaction(knex, async (trx: Knex.Transaction) => {
            if (!await hasPermission(user, 'billing', 'update', trx)) {
                throw new Error('Permission denied: Cannot update contract line terms');
            }

            await lockTenantBilling(trx, tenant);

            const contractLine = await ContractLine.findById(trx, contractLineId);
            if (!contractLine) {
                throw new Error(`Contract line ${contractLineId} not found.`);
            }
            await assertContractLineIsAuthorable(trx, tenant, contractLineId);

            if (billingTiming === 'advance' && !isAdvanceTimingAllowedForLineType(contractLine.contract_line_type)) {
                throw new ContractLineTimingNotAllowedError();
            }
            await retirePeriodsOfInactiveLine(trx, tenant, contractLine);

            await tenantDb(trx, tenant).table('contract_lines')
                .where({ contract_line_id: contractLineId })
                .update({
                    billing_timing: billingTiming,
                    updated_at: trx.fn.now(),
                });

            // LEVERAGE: pattern line-obligation-sync — prepaid block issuances follow the same line-obligation changes as recurring service periods
            await syncRecurringServicePeriodsForContractLine(trx, {
                tenant,
                contractLineId,
                sourceRunPrefix: 'contract_line_terms_update',
            });
            await syncPrepaidBlockIssuancesForContractLine(trx, tenant, contractLineId);

        });
    } catch (error) {
        console.error(`Error upserting contract line terms for ${contractLineId}:`, error);
        const expected = contractLineActionErrorFrom(error);
        if (expected) {
            return expected;
        }
        throw error;
    }
});

export const deleteContractLine = withAuth(async (
    user,
    { tenant },
    planId: string
): Promise<DeletionValidationResult & { success: boolean; deleted?: boolean }> => {
    try {
        const { knex } = await createTenantKnex();
        if (!tenant) {
            return {
                success: false,
                canDelete: false,
                code: 'VALIDATION_FAILED',
                message: 'Tenant context not found',
                dependencies: [],
                alternatives: []
            };
        }

        const result = await withTransaction(knex, async (trx: Knex.Transaction): Promise<DeletionValidationResult & { deleted?: boolean }> => {
            if (!await hasPermission(user, 'billing', 'delete', trx)) {
                throw new Error('Permission denied: Cannot delete contract lines');
            }

            // Another edit can attach the line until the lock is held.
            await lockTenantBilling(trx, tenant);

            const db = tenantDb(trx, tenant);
            const query = db.table('contract_lines as cl');
            db.tenantJoin(query, 'contracts as c', 'cl.contract_id', 'c.contract_id');
            db.tenantJoin(query, 'client_contracts as cc', 'c.contract_id', 'cc.contract_id', {
                type: 'left',
                on(join) {
                    join.andOn('cc.is_active', '=', trx.raw('?', [true]));
                },
            });
            db.tenantJoin(query, 'clients as cli', 'cc.client_id', 'cli.client_id', { type: 'left' });

            const contractsWithClients = await query
                .where('cl.contract_line_id', planId)
                .whereNotNull('cl.contract_id')
                .select('c.contract_id');
            if (contractsWithClients.length > 0) {
                return {
                    canDelete: false,
                    code: 'DEPENDENCIES_EXIST',
                    message: 'Cannot delete contract line: It is currently assigned to one or more clients.',
                    dependencies: [{ type: 'contract', count: contractsWithClients.length, label: 'contract' }],
                    alternatives: []
                };
            }

            return deleteEntityWithValidation('contract_line', planId, trx, tenant, async (deleteTrx) => {
                await ContractLine.delete(deleteTrx, planId);
            });
        });

        return {
            ...result,
            success: result.deleted === true,
            deleted: result.deleted
        };
    } catch (error) {
        console.error('Error deleting contract line:', error);
        const expected = contractLineActionErrorFrom(error);
        return {
            success: false,
            canDelete: false,
            code: expected && 'permissionError' in expected ? 'PERMISSION_DENIED' : 'VALIDATION_FAILED',
            message: expected ? getErrorMessage(expected) : 'Failed to delete contract line',
            dependencies: [],
            alternatives: []
        };
    }
});

/**
 * Gets the combined fixed plan configuration (plan-level and service-level)
 * Fetches legacy partial-period compatibility settings from contract_line_fixed_config
 * and base_rate from contract_line_service_fixed_config.
 */
export const getCombinedFixedPlanConfiguration = withAuth(async (
    user,
    { tenant },
    planId: string,
    serviceId: string
): Promise<{
    base_rate?: number | null;
    enable_proration: boolean;
    billing_cycle_alignment: 'start' | 'end' | 'prorated';
    config_id?: string; // Service-specific config ID
} | ContractLineActionError | null> => {
    try {
        const { knex } = await createTenantKnex(); // Get knex instance
        if (!tenant) {
            throw new Error("tenant context not found");
        }

        return await withTransaction(knex, async (trx: Knex.Transaction) => {
            if (!await hasPermission(user, 'billing', 'read', trx)) {
                throw new Error('Permission denied: Cannot read contract line configurations');
            }

            // --- Fetch Plan-Level Config (Base Rate, Partial-Period Compatibility) ---
            // Use the existing getContractLineFixedConfig action which should now return base_rate
            const planConfig = await getContractLineFixedConfig(planId);

            // Default values if plan-level config doesn't exist
            const contract_line_base_rate = planConfig?.base_rate ?? null; // Get base_rate from plan config
            const enable_proration = planConfig?.enable_proration ?? false;
            const billing_cycle_alignment = resolveBillingCycleAlignmentForCompatibility({
                billingCycleAlignment: planConfig?.billing_cycle_alignment,
                enableProration: planConfig?.enable_proration,
            });

            // --- Fetch Service-Level Config ID (Optional, if needed elsewhere) ---
            // We no longer need service-level config to get the base rate for the combined view.
            // We might still need the config_id if the caller uses it.
            const configService = new ContractLineServiceConfigurationService(trx, tenant);
            const serviceBaseConfig = await configService.getConfigurationForService(planId, serviceId, 'live');
            const config_id: string | undefined = serviceBaseConfig?.config_id;

            // Base rate now comes from planConfig fetched above
            const base_rate = contract_line_base_rate;

            // --- Combine Results ---
            // Return null only if BOTH plan and service config are missing? Or just if service config is missing?
            // Current logic: returns combined data even if service config (base_rate) is missing.
            // If serviceBaseConfig is required, uncomment the check below:
            // if (!serviceBaseConfig) {
            //     return null;
            // }

            return {
                base_rate: base_rate,
                enable_proration: enable_proration,
                billing_cycle_alignment: billing_cycle_alignment,
                config_id: config_id
            };
        });

    } catch (error) {
        console.error('Error fetching combined fixed plan configuration:', error);
        const expected = contractLineActionErrorFrom(error);
        if (expected) {
            return expected;
        }
        throw error;
    }
});

/**
 * Gets only the plan-level fixed configuration (partial-period compatibility)
 */
export const getContractLineFixedConfig = withAuth(async (
    user,
    { tenant },
    planId: string
): Promise<IContractLineFixedConfig | ContractLineActionError | null> => {
    try {
        const isBypass = process.env.E2E_AUTH_BYPASS === 'true';

        const { knex } = await createTenantKnex();
        if (!tenant) {
            throw new Error("tenant context not found");
        }

        return await withTransaction(knex, async (trx: Knex.Transaction) => {
            if (!isBypass && !await hasPermission(user, 'billing', 'read', trx)) {
                throw new Error('Permission denied: Cannot read contract line configurations');
            }

            const model = new ContractLineFixedConfig(trx, tenant);
            return await model.getByPlanId(planId);
        });
    } catch (error) {
        console.error(`Error fetching contract_line_fixed_config for plan ${planId}:`, error);
        const expected = contractLineActionErrorFrom(error);
        if (expected) {
            return expected;
        }
        throw error;
    }
});

/**
 * Updates the plan-level fixed configuration (partial-period compatibility) in
 * contract_line_fixed_config.
 * Uses upsert logic: creates if not exists, updates if exists.
 */
export const updateContractLineFixedConfig = withAuth(async (
    user,
    { tenant },
    planId: string,
    configData: Partial<Omit<IContractLineFixedConfig, 'contract_line_id' | 'tenant' | 'created_at' | 'updated_at'>>
): Promise<boolean | ContractLineActionError> => {
    try {
        const { knex } = await createTenantKnex();
        if (!tenant) {
            throw new Error("tenant context not found");
        }

        return await withTransaction(knex, async (trx: Knex.Transaction) => {
            if (!await hasPermission(user, 'billing', 'update', trx)) {
                throw new Error('Permission denied: Cannot update contract line configurations');
            }

            await lockTenantBilling(trx, tenant);

            // Fetch the existing plan to check its type
            const existingPlan = await ContractLine.findById(trx, planId); // Use ContractLine model directly
            if (!existingPlan) {
                throw new Error(`Contract Line with ID ${planId} not found.`);
            }
            await assertContractLineIsAuthorable(trx, tenant, planId);
            if (existingPlan.contract_line_type !== 'Fixed') {
                throw new Error(`Cannot update fixed plan configuration for non-fixed plan type: ${existingPlan.contract_line_type}`);
            }

            assertNonNegativeContractLineRate(configData.base_rate, 'Base rate');

            const model = new ContractLineFixedConfig(trx, tenant);
            const existingConfig = await model.getByPlanId(planId);

            // Prepare data for upsert, ensuring contract_line_id and tenant are included
            // Prepare data for upsert, ensuring contract_line_id, tenant, and base_rate are included
            const upsertData: Omit<IContractLineFixedConfig, 'created_at' | 'updated_at'> & { base_rate?: number | null } = {
                contract_line_id: planId,
                base_rate: configData.base_rate, // Include base_rate from input
                enable_proration: configData.enable_proration ?? false, // Provide default if undefined
                billing_cycle_alignment: resolveBillingCycleAlignmentForCompatibility({
                    billingCycleAlignment: configData.billing_cycle_alignment,
                    enableProration: configData.enable_proration,
                    fallbackAlignment: existingConfig?.billing_cycle_alignment,
                }),
                tenant: tenant,
            };

            return await model.upsert(upsertData);
        });

    } catch (error) {
        console.error(`Error upserting contract_line_fixed_config for plan ${planId}:`, error);
        const expected = contractLineActionErrorFrom(error);
        if (expected) {
            return expected;
        }
        throw error;
    }
});


