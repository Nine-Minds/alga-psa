'use server';

import { resolveAssetHolderDisplays } from '../lib/assetHolderDisplay';
import { resolveAssetListOpenCheckouts } from '../lib/assetListOpenCheckouts';
import { resolveCheckoutTimezone } from '@alga-psa/shared/models/checkoutTimezone';
import { tenantScopedTable, resolveValidatedAssetLocation, resolveValidatedAssetContact, assertValidAssetStatus, trimToNull, resolveValidatedAssetVendor, resolveTenantDefaultCurrency, applyPurchaseCostCurrency, getExtensionData, encodeExtensionJsonArrays, upsertExtensionData, nullableNumber, formatAssetForOutput, createAssetInTransaction as createAssetCore, getAssetWithExtensions, type AssetCreateHooks, type AssetExtensionType, type AssetLocationRow, type AssetAuthUser } from '../lib/assetCreateCore';

import type { IUserWithRoles } from '@alga-psa/types';
import { assertAssetCreateAllowed } from '../lib/assetCreateAuthorization';
import { resolveEffectiveAssetClientIdForWrite } from '../lib/tenantOwnClient';
import { revalidatePath } from 'next/cache';
import { loadAssetSummaryFacts, loadAssetSummaryTickets, calculateAssetSummaryMetrics } from '../lib/assetSummary';
import { getClientLogoUrlsBatch } from '@alga-psa/formatting/avatarUtils';
import { z } from 'zod';
import {
    CreateAssetInput,
    CreateAssetRequest,
    UpdateAssetRequest,
    AssetQueryParams,
    CreateAssetAssociationRequest,
    CreateMaintenanceScheduleRequest,
    UpdateMaintenanceScheduleRequest,
    CreateMaintenanceHistoryRequest,
    CreateAssetRelationshipRequest,
    Asset,
    AssetListResponse,
    AssetAssociation,
    AssetHistory,
    AssetTicketSummary,
    AssetMaintenanceSchedule,
    AssetMaintenanceHistory,
    AssetMaintenanceReport,
    ClientMaintenanceSummary,
    AssetRelationship,
    AssetAssignment,
    AssetAssignmentSource,
    WorkstationAsset,
    NetworkDeviceAsset,
    ServerAsset,
    MobileDeviceAsset,
    PrinterAsset,
    AssetSummaryMetrics,
    DeletionValidationResult,
    AssetFact,
    AssetMaintenanceOccurrence,
    AssetMaintenanceOccurrenceStatus,
    MaintenanceOccurrenceFilters,
    MaintenanceOccurrenceListResult,
    MaintenanceAggregates,
} from '@alga-psa/types';
import type { IDocument } from '@alga-psa/types';
import { validateData } from '@alga-psa/validation';
import { deleteEntityWithValidation } from '@alga-psa/core/server';
import {
    assetSchema,
    assetAssociationSchema,
    createAssetSchema,
    createAssetAssociationSchema,
    updateAssetSchema,
    assetQuerySchema,
    assetMaintenanceScheduleSchema,
    createMaintenanceScheduleSchema,
    updateMaintenanceScheduleSchema,
    assetMaintenanceHistorySchema,
    createMaintenanceHistorySchema,
    assetMaintenanceReportSchema,
    clientMaintenanceSummarySchema,
    assetRelationshipSchema,
    createAssetRelationshipSchema
} from '../lib/schemas/asset.schema';
import { formatClientLocation, type ClientLocationLike } from '../lib/formatClientLocation';
import {
    lockMaintenanceOccurrence,
    linkMaintenanceOccurrenceTicket,
    completeMaintenanceOccurrence,
    skipMaintenanceOccurrence,
    setMaintenanceSchedulePaused,
} from '@alga-psa/shared/services/assets/maintenanceLifecycle';
import {
    projectAssetReadFields,
    removeAssetReadMaskedFields,
    restoreAssetReadMaskedDescendants,
    createAssetReadFieldMask,
} from '../lib/projectAssetReadFields';
import { advanceMaintenanceDate, parseCustomRecurrence } from '../lib/maintenanceRecurrence';
import { orderEntityAssetIds, type EntityAssociationRow } from '../lib/entityAssetOrder';
import { applyAssetListFilters, applyAssetTypeFilter, joinAssetListRelations, selectedAssetTypes } from '../lib/assetListFilters';
import { localizeActionError, withAuth, hasPermission } from '@alga-psa/auth';
import { createTenantKnex, tenantDb } from '@alga-psa/db';
import { setPrimaryTicketAssignee } from '@alga-psa/shared/services/tickets/primaryTicketAssignment';
import { authorizeAssetLinkedRecord, createAssetLinkedTicketReader, explainTicketUpdateRefusal, removeLinkDenied } from '../lib/assetLinkedAuthorization';
import { resolveEffectiveTimeZone } from '@alga-psa/db';
import { Knex } from 'knex';
import { registerAfterCommit, registerAfterCommitWithConnection, withTransaction } from '@alga-psa/db';
import { publishWorkflowEvent, publishNonCatalogWorkflowEvent } from '@alga-psa/event-bus/publishers';
import { emitDateDomainEventOnce, toTenantLocalDate } from '@alga-psa/event-bus/workflow/dateDomainEvents';
import {
    buildAssetAssignedPayload,
    buildAssetCreatedPayload,
    buildAssetUnassignedPayload,
    buildAssetUpdatedPayload,
    buildAssetWarrantyExpiringPayload,
    computeAssetWarrantyExpiring,
} from '@alga-psa/workflow-streams';
import {
    BuiltinAuthorizationKernelProvider,
    BundleAuthorizationKernelProvider,
    RequestLocalAuthorizationCache,
    builtinResolversRestrict,
    bundleRulesRestrict,
    createAuthorizationKernel,
    type AuthorizationRecord,
    type AuthorizationSubject,
    type BundleNarrowingRule,
    type AuthorizationDecision,
} from '@alga-psa/authorization/kernel';
import { assetSummaryRecordSource, projectReadableRecord, projectRecordByRedactions } from '@alga-psa/authorization/recordProjection';
import { admits as admitsCapability } from '@alga-psa/core/capability';
import { resolveBundleNarrowingRulesForEvaluation } from '@alga-psa/authorization/bundles/service';
import { buildAuthorizationAwarePage } from '@alga-psa/authorization/pagination';
import { listAvailableAssetFactsForAsset } from '../lib/assetFactsService';
import {
  EXTENSION_TABLE_BY_ASSET_TYPE,
  attributeValidationError,
  isTypedAssetWriteError,
} from '../lib/assetTypeAttributes';
import { resolveWritableAssetType, resolveAttributeSchemaForWrite, validateAttributesForWrite, attributesMergeExpression, serializeAttributesForInsert } from '../lib/assetAttributeWrites';
import { validateAssetStatusSlug } from '../lib/assetStatusRegistry';
import {
    authorizeAssetTransition,
    createAssetReadContext as createSharedAssetReadContext,
    filterReadableAssets as filterSharedReadableAssets,
    resolveAuthorizationSubjectForUser as resolveSharedAuthorizationSubject,
    resolveAssetAuthorizationRecords as resolveSharedAssetAuthorizationRecords,
    isAssetActionAllowed as isSharedAssetActionAllowed,
    isAssetReadAllowed as isSharedAssetReadAllowed,
    authorizeAssetsForAction,
    assetClosedActions,
    assetClosedFields,
    assetColumnsOpenTo,
    assetDenialsConcealed,
    assetClosedOperations,
    projectReadableAssets,
    type AssetAuthUser as SharedAssetAuthUser,
    type AssetAuthorizationAction,
} from '../lib/assetReadAuthorization';
import { isAssetAssigneeError, setAssetAssignee } from '../lib/assetAssignment';
import { prepareAssetIdentity, claimAssetTag, normalizeAssetTag, assetTagClaimsRequired } from '../lib/assetNumbering';
import { getAssetGroupSummariesForAssets, getAuthorizedAssetGroupSummariesForAssets, getAuthorizedAssetGroupSummary, getAssetGroupSummary, removeAssetFromAnyGroup } from '../lib/assetGroups';
import { getAssetImportSources, getAssetImportSourcesForAssets } from '../lib/assetImportSources';
import {
    ASSET_BILLING_PROFILE_UNAVAILABLE,
    assertBillingProfileForClient,
} from '@alga-psa/shared/models/assetBillingProfileModel';
import {
    ASSET_CONTACT_UNAVAILABLE_MESSAGE,
    ASSET_VENDOR_UNAVAILABLE_MESSAGE,
    ASSET_WORKSPACE_MEMBER_MESSAGE,
    assetActionErrorFrom,
    type AssetActionError,
} from './assetActionErrors';

/** What the asset screens leave out for the signed-in user; see `getAssetSurfaceAccess`. */
export interface AssetSurfaceAccess {
    closedActions: string[];
    closedOperations: string[];
    closedFields: string[];
}

export interface AssetDetailBundle {
    asset: Asset;
    maintenanceReport: AssetMaintenanceReport;
    maintenanceHistory: AssetMaintenanceHistory[];
    history: AssetHistory[];
    tickets: AssetTicketSummary[];
    documents: IDocument[];
}

export interface BulkAssetActionResult {
    asset_id: string;
    success: boolean;
    asset?: Asset;
    error?: string;
}

export interface BulkAssetActionResponse {
    total: number;
    succeeded: number;
    failed: number;
    results: BulkAssetActionResult[];
}

const BULK_ASSET_ACTION_LIMIT = 100;
// Cap parallel per-asset work so a 100-item bulk doesn't seize the whole
// connection pool. Each iteration still opens its own transaction so partial
// failures stay isolated; this just bounds how many run at once.
const BULK_ASSET_ACTION_CONCURRENCY = 5;

async function mapWithConcurrency<T, R>(
    items: readonly T[],
    concurrency: number,
    fn: (item: T, index: number) => Promise<R>
): Promise<R[]> {
    const results = new Array<R>(items.length);
    let cursor = 0;
    const workerCount = Math.max(1, Math.min(concurrency, items.length));
    const workers = Array.from({ length: workerCount }, async () => {
        while (true) {
            const index = cursor++;
            if (index >= items.length) return;
            results[index] = await fn(items[index], index);
        }
    });
    await Promise.all(workers);
    return results;
}

const normalizeNullableString = (value: string | null | undefined) => (value ?? undefined);

function normalizeBulkAssetIds(assetIds: string[]): string[] {
    const ids = Array.from(new Set(assetIds.map((id) => id.trim()).filter(Boolean)));
    if (ids.length === 0) {
        throw new Error('Select at least one asset');
    }
    if (ids.length > BULK_ASSET_ACTION_LIMIT) {
        throw new Error(`Bulk actions are limited to ${BULK_ASSET_ACTION_LIMIT} assets at a time`);
    }
    z.array(z.string().guid()).parse(ids);
    return ids;
}

// Reports failure as a bare string, so withAuth's boundary never sees the
// payload's messageKey. Localize before flattening.
async function assetActionErrorMessage(error: unknown, fallback: string): Promise<string> {
    const expected = expectedAssetActionError(error);
    if (expected) {
        const candidate = (await localizeActionError(expected)) as unknown as {
            permissionError?: unknown;
            actionError?: unknown;
        };
        return typeof candidate.permissionError === 'string'
            ? candidate.permissionError
            : String(candidate.actionError ?? fallback);
    }

    const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';

    if (
        message === 'Asset not found' ||
        message === 'Selected location is not available for this client' ||
        message === ASSET_CONTACT_UNAVAILABLE_MESSAGE ||
        message === ASSET_VENDOR_UNAVAILABLE_MESSAGE ||
        message === ASSET_WORKSPACE_MEMBER_MESSAGE ||
        message === ASSET_BILLING_PROFILE_UNAVAILABLE ||
        message.startsWith('Invalid input data:') ||
        message.startsWith('Asset validation failed:') ||
        message.startsWith('Permission denied:')
    ) {
        return message;
    }

    return fallback;
}

function expectedAssetActionError(error: unknown): AssetActionError | null {
    return assetActionErrorFrom(error);
}

function serializedAssetValidationError(error: z.ZodError): Error {
    return new Error(JSON.stringify({
        kind: 'validation',
        issues: error.issues.map((issue) => ({
            path: issue.path,
            message: issue.message,
            code: issue.code,
            ...('received' in issue ? { received: issue.received } : {}),
            ...('params' in issue ? { params: issue.params } : {}),
        })),
    }));
}

function buildBulkAssetActionResponse(results: BulkAssetActionResult[]): BulkAssetActionResponse {
    const succeeded = results.filter((result) => result.success).length;
    return {
        total: results.length,
        succeeded,
        failed: results.length - succeeded,
        results,
    };
}

function pruneNullishValues(value: unknown, path = '', mask?: ReturnType<typeof createAssetReadFieldMask>): unknown {
    if (Array.isArray(value)) {
        const preservePositions = mask?.isMasked(path) ?? false;
        return value
            .map((item, index) => {
                const itemPath = path ? `${path}.${index}` : String(index);
                const cleanedValue = pruneNullishValues(item, itemPath, mask);
                // Even a visible {} may stand for an item whose only fields
                // were redacted. Retain every position in a masked array so
                // trusted restoration can preserve it and apply sibling edits.
                if (cleanedValue === undefined && preservePositions) {
                    if (Array.isArray(item)) return [];
                    return item && typeof item === 'object' ? {} : null;
                }
                return cleanedValue;
            })
            .filter((item) => item !== undefined);
    }

    if (value && typeof value === 'object') {
        const entries = Object.entries(value as Record<string, unknown>).reduce<Record<string, unknown>>((acc, [key, val]) => {
            const childPath = path ? `${path}.${key}` : key;
            const cleanedValue = pruneNullishValues(val, childPath, mask);
            if (cleanedValue !== undefined) {
                acc[key] = cleanedValue;
            }
            return acc;
        }, {});

        return Object.keys(entries).length > 0 ? entries : undefined;
    }

    return value === null ? undefined : value;
}

// Extension number columns that are nullable in the database (see
// 20241112031335_implement_asset_extension_tables.cjs); "empty" means unknown.
const NULLABLE_EXTENSION_NUMBER_KEYS = {
    workstation: ['cpu_cores', 'ram_gb', 'storage_capacity_gb'],
    network_device: ['port_count', 'power_draw_watts'],
    server: ['cpu_cores', 'ram_gb'],
    printer: ['max_paper_size', 'monthly_duty_cycle'],
} as const;

function sanitizeUpdatePayload(data: UpdateAssetRequest, redactedFields: readonly string[] = []): UpdateAssetRequest {
    const sanitized = {
        ...data,
        workstation: data.workstation ? (({ last_login, gpu_model, ...rest }) => ({
            ...rest,
            last_login: normalizeNullableString(last_login),
            gpu_model: normalizeNullableString(gpu_model)
        }))(data.workstation) : undefined,
        network_device: data.network_device,
        server: data.server ? (({ raid_config, hypervisor, primary_ip, ...rest }) => ({
            ...rest,
            raid_config: normalizeNullableString(raid_config),
            hypervisor: normalizeNullableString(hypervisor),
            primary_ip: normalizeNullableString(primary_ip)
        }))(data.server) : undefined,
        mobile_device: data.mobile_device ? (({ carrier, phone_number, ...rest }) => ({
            ...rest,
            carrier: normalizeNullableString(carrier),
            phone_number: normalizeNullableString(phone_number)
        }))(data.mobile_device) : undefined,
        printer: data.printer ? (({ ip_address, ...rest }) => ({
            ...rest,
            ip_address: normalizeNullableString(ip_address)
        }))(data.printer) : undefined
    };

    // A payload made only of explicit nulls prunes to undefined; restore the object so they can be re-attached.
    const cleaned = (pruneNullishValues(sanitized, '', createAssetReadFieldMask(redactedFields)) ?? {}) as UpdateAssetRequest;
    if (data.location_id === null) {
        cleaned.location_id = null;
    }
    // An explicit null clears the assignee; pruneNullishValues would drop it.
    if (data.contact_name_id === null) {
        cleaned.contact_name_id = null;
    }
    // Same for the procurement fields: null means "clear", not "keep".
    for (const key of ['vendor_id', 'purchase_cost', 'purchase_cost_currency', 'manufacturer', 'model', 'order_number', 'billing_profile_id'] as const) {
        if (data[key] === null) {
            (cleaned as Record<string, unknown>)[key] = null;
        }
    }
    // pruneNullishValues deletes null, which would turn "clear this field" into
    // "keep the stored value". An explicit null on a nullable extension number
    // column means clear it (alga0002283), like location_id above.
    for (const [type, keys] of Object.entries(NULLABLE_EXTENSION_NUMBER_KEYS) as Array<[keyof typeof NULLABLE_EXTENSION_NUMBER_KEYS, readonly string[]]>) {
        const source = data[type] as Record<string, unknown> | undefined;
        if (!source) continue;
        const explicitNulls = keys.filter((key) => source[key] === null);
        if (explicitNulls.length === 0) continue;
        // pruneNullishValues drops a sub-object that ends up empty, so recreate it.
        const target = ((cleaned as Record<string, unknown>)[type] ?? {}) as Record<string, unknown>;
        for (const key of explicitNulls) target[key] = null;
        (cleaned as Record<string, unknown>)[type] = target;
    }
    return cleaned;
}

async function resolveAuthorizationSubjectForUser(
    trx: Knex.Transaction,
    tenant: string,
    user: AssetAuthUser,
    requestCache?: RequestLocalAuthorizationCache
): Promise<AuthorizationSubject> {
    return resolveSharedAuthorizationSubject(trx, tenant, user, undefined, requestCache);
}

async function resolveAssetAuthorizationRecords(
    trx: Knex.Transaction,
    tenant: string,
    assets: Array<Pick<Asset, 'asset_id' | 'client_id'>>
): Promise<Map<string, AuthorizationRecord>> {
    return resolveSharedAssetAuthorizationRecords(trx, tenant, assets);
}

type AssetAuthorizationInput = Pick<Asset, 'asset_id' | 'client_id'>;

type AssetReadAuthorizationContext = {
    subject: AuthorizationSubject;
    authorizationKernel: ReturnType<typeof createAuthorizationKernel>;
    requestCache: RequestLocalAuthorizationCache;
};

function createAssetReadAuthorizationKernel(trx: Knex.Transaction, assetReadRules?: BundleNarrowingRule[]) {
    return createAuthorizationKernel({
        builtinProvider: new BuiltinAuthorizationKernelProvider(),
        bundleProvider: new BundleAuthorizationKernelProvider({
            resolveRules: async (input) => {
                if (assetReadRules && input.resource.type === 'asset' && input.resource.action === 'read') {
                    return assetReadRules;
                }
                try {
                    return await resolveBundleNarrowingRulesForEvaluation(trx, input);
                // write-admission: exempt — authorization-rule read, never a write
                } catch {
                    return [];
                }
            },
        }),
        rbacEvaluator: async () => true,
    });
}

const createAssetReadAuthorizationContext = createSharedAssetReadContext;

type AssetAction = AssetAuthorizationAction;

async function authorizeAssetDecision(
    trx: Knex.Transaction,
    tenant: string,
    context: AssetReadAuthorizationContext,
    asset: AssetAuthorizationInput,
    action: AssetAction
) {
    return { allowed: await isSharedAssetActionAllowed(trx, tenant, context, asset, action) };
}

async function authorizeAssetReadDecision(
    trx: Knex.Transaction,
    tenant: string,
    context: AssetReadAuthorizationContext,
    asset: AssetAuthorizationInput
) {
    const assetRecords = await resolveAssetAuthorizationRecords(trx, tenant, [asset]);
    return context.authorizationKernel.authorizeResource({
        subject: context.subject,
        resource: {
            type: 'asset',
            action: 'read',
            id: asset.asset_id,
        },
        record: assetRecords.get(asset.asset_id),
        requestCache: context.requestCache,
        knex: trx,
    });
}

async function assertAssetActionAllowed(
    trx: Knex.Transaction,
    tenant: string,
    context: AssetReadAuthorizationContext,
    asset: AssetAuthorizationInput,
    action: AssetAction
): Promise<void> {
    if (action !== 'read' && !await isSharedAssetReadAllowed(trx, tenant, context, asset)) {
        // Keep unreadable records indistinguishable from missing records.
        throw new Error('Asset not found');
    }
    const allowed = await isSharedAssetActionAllowed(trx, tenant, context, asset, action);
    if (!allowed) {
        if (action === 'read' && assetDenialsConcealed(context.subject)) throw new Error('Asset not found');
        throw new Error(`Permission denied: Cannot ${action} assets`);
    }
}

async function assertAssetReadAllowed(
    trx: Knex.Transaction,
    tenant: string,
    context: AssetReadAuthorizationContext,
    asset: AssetAuthorizationInput
): Promise<Awaited<ReturnType<typeof authorizeAssetReadDecision>>> {
    const decision = await authorizeAssetReadDecision(trx, tenant, context, asset);
    if (!decision.allowed) {
        if (assetDenialsConcealed(context.subject)) throw new Error('Asset not found');
        throw new Error('Permission denied: Cannot read assets');
    }
    return decision;
}

async function resolveAssetAuthorizationInputById(
    trx: Knex.Transaction,
    tenant: string,
    asset_id: string
): Promise<AssetAuthorizationInput> {
    const asset = await tenantScopedTable(trx, 'assets', tenant)
        .where({ asset_id })
        .select('asset_id', 'client_id')
        .first() as AssetAuthorizationInput | undefined;

    if (!asset) {
        throw new Error('Asset not found');
    }

    return asset;
}

async function assertAssetActionAllowedById(
    trx: Knex.Transaction,
    tenant: string,
    context: AssetReadAuthorizationContext,
    asset_id: string,
    action: AssetAction
): Promise<AssetAuthorizationInput> {
    const asset = await resolveAssetAuthorizationInputById(trx, tenant, asset_id);
    await assertAssetActionAllowed(trx, tenant, context, asset, action);
    return asset;
}

async function assertAssetReadAllowedById(
    trx: Knex.Transaction,
    tenant: string,
    context: AssetReadAuthorizationContext,
    asset_id: string
): Promise<AssetAuthorizationInput> {
    return assertAssetActionAllowedById(trx, tenant, context, asset_id, 'read');
}

/** Builds the subject context and makes the per-record decision for `action` on `asset_id`. */
async function createAuthorizedAssetContextForUser(
    trx: Knex.Transaction,
    tenant: string,
    user: AssetAuthUser,
    asset_id: string,
    action: AssetAction
): Promise<{ context: AssetReadAuthorizationContext; asset: AssetAuthorizationInput }> {
    const context = await createAssetReadAuthorizationContext(trx, tenant, user);
    const asset = await assertAssetActionAllowedById(trx, tenant, context, asset_id, action);
    return { context, asset };
}

async function createAuthorizedAssetReadContextForUser(
    trx: Knex.Transaction,
    tenant: string,
    user: AssetAuthUser,
    asset_id: string
): Promise<{ context: AssetReadAuthorizationContext; asset: AssetAuthorizationInput; decision: Awaited<ReturnType<typeof authorizeAssetReadDecision>> }> {
    const context = await createAssetReadAuthorizationContext(trx, tenant, user);
    const asset = await resolveAssetAuthorizationInputById(trx, tenant, asset_id);
    const decision = await assertAssetReadAllowed(trx, tenant, context, asset);
    return { context, asset, decision };
}

async function createAuthorizedAssetUpdateContextForUser(
    trx: Knex.Transaction,
    tenant: string,
    user: AssetAuthUser,
    asset_id: string
): Promise<{ context: AssetReadAuthorizationContext; asset: AssetAuthorizationInput }> {
    const context = await createAssetReadAuthorizationContext(trx, tenant, user);
    const asset = await resolveAssetAuthorizationInputById(trx, tenant, asset_id);

    if (!await isSharedAssetReadAllowed(trx, tenant, context, asset)) {
        throw new Error('Asset not found');
    }
    if (!await isSharedAssetActionAllowed(trx, tenant, context, asset, 'update')) {
        throw new Error('Permission denied: Cannot update assets');
    }

    return { context, asset };
}

async function getAuthorizedAssetIdsForClient(
    trx: Knex.Transaction,
    tenant: string,
    context: AssetReadAuthorizationContext,
    client_id: string
): Promise<string[]> {
    const assets = await tenantScopedTable(trx, 'assets', tenant)
        .where({ client_id })
        .select('asset_id', 'client_id') as AssetAuthorizationInput[];

    if (assets.length === 0) {
        return [];
    }

    const decisions = await Promise.all(
        assets.map((asset) => authorizeAssetReadDecision(trx, tenant, context, asset))
    );

    return assets
        .filter((_, index) => decisions[index]?.allowed)
        .map((asset) => asset.asset_id);
}

function collectAssetUpdatedPaths(validatedData: Record<string, unknown>): string[] {
    const extensionKeys = new Set(['workstation', 'network_device', 'server', 'mobile_device', 'printer']);
    const paths: string[] = [];

    for (const [key, value] of Object.entries(validatedData)) {
        if (value === undefined) continue;

        if (extensionKeys.has(key) && value && typeof value === 'object' && !Array.isArray(value)) {
            for (const nestedKey of Object.keys(value as Record<string, unknown>)) {
                paths.push(`${key}.${nestedKey}`);
            }
            continue;
        }

        paths.push(key);
    }

    return paths;
}

async function deleteExtensionData(
    knex: Knex,
    tenant: string,
    asset_id: string,
    asset_type: string | undefined
): Promise<void> {
    if (!asset_type) {
        return;
    }

    // 'unknown' and custom registry slugs carry no extension table.
    const table = EXTENSION_TABLE_BY_ASSET_TYPE[asset_type.toLowerCase()];
    if (!table) return;
    await tenantScopedTable(knex, table, tenant)
        .where({ asset_id })
        .delete();
}

// Export getAsset for external use
export const getAsset = withAuth(async (user, { tenant }, asset_id: string): Promise<Asset | AssetActionError> => {
    try {
    const { knex } = await createTenantKnex();

    // Check permission for asset reading
    if (!await hasPermission(user, 'asset', 'read')) {
        throw new Error('Permission denied: Cannot read assets');
    }

    return await withTransaction(knex, async (trx: Knex.Transaction) => {
        const context = await createAssetReadAuthorizationContext(trx, tenant, user as AssetAuthUser);
        const closedFields = assetClosedFields(context.subject);
        const asset = await getAssetWithExtensions(trx, tenant, asset_id, user as AssetAuthUser, false, closedFields);
        const decision = await assertAssetReadAllowed(trx, tenant, context, { asset_id: asset.asset_id, client_id: asset.client_id });
        const formattedAsset = formatAssetForOutput(asset);
        const readableAsset = projectReadableRecord('asset', { asset_id: formattedAsset.asset_id, client_id: formattedAsset.client_id }, decision.redactedFields);
        if (!readableAsset) throw new Error('Asset not found');
        return projectAssetReadFields(formattedAsset, decision.redactedFields);
    });
    } catch (error) {
        const expected = expectedAssetActionError(error);
        if (expected) return expected;
        throw error;
    }
});

/**
 * What the asset screens must not render for the signed-in user, decided on the server from the same seat
 * authority that enforces it: the asset actions a closed baseline denies outright and the operations (remote
 * access, RMM commands) it shuts. Empty lists for everyone else, so the MSP screens render as they always have.
 * The screens take this as data and omit the controls; a control that is merely disabled is not enough.
 */
export const getAssetSurfaceAccess = withAuth(async (user, { tenant }): Promise<AssetSurfaceAccess> => {
    const { knex } = await createTenantKnex();
    const subject = await resolveSharedAuthorizationSubject(knex, tenant, user as AssetAuthUser);
    return {
        closedActions: assetClosedActions(subject),
        closedOperations: assetClosedOperations(subject),
        closedFields: assetClosedFields(subject),
    };
});

export const getAvailableAssetFacts = withAuth(async (user, { tenant }, asset_id: string): Promise<AssetFact[] | AssetActionError> => {
    try {
    const { knex } = await createTenantKnex();
    if (!await hasPermission(user, 'asset', 'read')) {
        throw new Error('Permission denied: Cannot read asset facts');
    }

    return await withTransaction(knex, async (trx: Knex.Transaction): Promise<AssetFact[]> => {
        await createAuthorizedAssetContextForUser(trx, tenant, user as AssetAuthUser, asset_id, 'read');
        return listAvailableAssetFactsForAsset(trx, { tenant, assetId: asset_id });
    });
    } catch (error) {
        const expected = expectedAssetActionError(error);
        if (expected) return expected;
        throw error;
    }
});

export const getAssetDetailBundle = withAuth(async (user, { tenant }, asset_id: string): Promise<AssetDetailBundle | AssetActionError> => {
    try {
    const { knex } = await createTenantKnex();

    if (!await hasPermission(user, 'asset', 'read', knex)) {
        throw new Error('Permission denied: Cannot read assets');
    }

    return await withTransaction(knex, async (trx: Knex.Transaction): Promise<AssetDetailBundle> => {
        const context = await createAssetReadAuthorizationContext(trx, tenant, user as AssetAuthUser);
        const closedFields = assetClosedFields(context.subject);
        const [assetRecord, canReadTickets, canReadDocuments] = await Promise.all([
            getAssetWithExtensions(trx, tenant, asset_id, user as AssetAuthUser, false, closedFields),
            hasPermission(user, 'ticket', 'read', trx),
            hasPermission(user, 'document', 'read', trx)
        ]);

        const decision = await assertAssetReadAllowed(
            trx,
            tenant,
            context,
            { asset_id: assetRecord.asset_id, client_id: assetRecord.client_id }
        );

        const formattedAssetRecord = formatAssetForOutput(assetRecord);
        const readableAsset = projectReadableRecord('asset', { asset_id: formattedAssetRecord.asset_id, client_id: formattedAssetRecord.client_id }, decision.redactedFields);
        if (!readableAsset) throw new Error('Asset not found');
        const formattedAsset = projectAssetReadFields(formattedAssetRecord, decision.redactedFields);

        // Structural child data inherits parent-asset authorization. Linked ticket/document data
        // additionally intersects with their own resource-family authorization.
        const [rawMaintenanceReport, rawHistory, tickets, documents] = await Promise.all([
            fetchAssetMaintenanceReport(trx, tenant, asset_id),
            fetchAssetHistory(trx, tenant, asset_id, closedFields),
            canReadTickets ? fetchAssetLinkedTickets(trx, tenant, asset_id, context) : Promise.resolve([]),
            canReadDocuments ? fetchAssetDocuments(trx, tenant, asset_id, assetRecord.client_id ?? null, 15, context) : Promise.resolve([])
        ]);
        const maintenanceReport = projectAssetMaintenanceReport(rawMaintenanceReport, decision.redactedFields);
        const history = rawHistory.map((entry) => ({
            ...entry,
            changes: projectAssetReadFields({ changes: entry.changes }, decision.redactedFields).changes,
        }));

        return {
            asset: formattedAsset,
            maintenanceReport,
            maintenanceHistory: maintenanceReport?.maintenance_history ?? [],
            history,
            tickets,
            documents
        };
    });
    } catch (error) {
        const expected = expectedAssetActionError(error);
        if (expected) return expected;
        throw error;
    }
});

/**
 * Post-commit side effects (workflow events, date-event emission) are
 * best-effort: the asset write has already committed, so a failure here must
 * never turn a successful save into a reported failure (alga0002283). Failures
 * are logged with tenant / asset / event type and never re-thrown.
 *
 * Trade-off: ASSET_CREATED / ASSET_UPDATED / ASSET_ASSIGNED have no retry. Only
 * ASSET_WARRANTY_EXPIRING is recovered, by the daily warranty scan, because
 * emitDateDomainEventOnce deletes its dedupe row when publishing fails.
 */
async function runAssetPostCommitEffects(
    eventType: string,
    ctx: { tenant: string; assetId: string },
    effect: () => Promise<unknown>
): Promise<void> {
    try {
        await effect();
    } catch (error) {
        console.error(
            `Post-commit effect failed (tenant=${ctx.tenant} asset_id=${ctx.assetId} event=${eventType}); the asset write is committed:`,
            error
        );
    }
}

/**
 * Actor-injectable asset creation core (no withAuth). Shared by the createAsset
 * server action (passes the session user id) and sessionless callers such as
 * the Hudu background sync (passes a resolved tenant audit user id). Permission
 * checks live in the withAuth wrapper; this core trusts its caller. It owns
 * its transaction; callers that must commit atomically with other writes use
 * createAssetInTransaction and publish events themselves.
 */
export async function createAssetRecord(
    knex: Knex,
    tenant: string,
    actorUserId: string,
    data: CreateAssetInput,
    // Importers (e.g. Hudu) project best-effort attributes and must never fail
    // on a required custom field the source didn't supply; they pass false.
    options?: { requireCustomAttributes?: boolean; assignmentSource?: AssetAssignmentSource },
    hooks?: AssetCreateHooks
): Promise<Asset> {
    try {
        // Validate input data first
        try {
            validateData(createAssetSchema, data);
        } catch (error) {
            console.error('Input validation error:', error);
            if (error instanceof z.ZodError) {
                throw serializedAssetValidationError(error);
            }
            throw new Error('Invalid asset input data. Review required fields and try again.');
        }

        // Start transaction. The output-schema check lives inside it.
        const created = await withTransaction(knex, async (trx: Knex.Transaction) => {
            return createAssetInTransaction(trx, tenant, actorUserId, data, options, hooks);
        });

        const occurredAt = created.created_at || new Date().toISOString();
        const postCommit = { tenant, assetId: created.asset_id };

        await runAssetPostCommitEffects('ASSET_CREATED', postCommit, () =>
            publishWorkflowEvent({
                eventType: 'ASSET_CREATED',
                payload: buildAssetCreatedPayload({
                    assetId: created.asset_id,
                    clientId: created.client_id || undefined,
                    createdByUserId: actorUserId,
                    createdAt: created.created_at || occurredAt,
                    assetType: created.asset_type,
                    serialNumber: created.serial_number,
                }),
                ctx: {
                    tenantId: tenant,
                    occurredAt,
                    actor: { actorType: 'USER', actorUserId },
                },
            })
        );

        const warranty = computeAssetWarrantyExpiring({
            now: occurredAt,
            previousExpiresAt: undefined,
            newExpiresAt: created.warranty_end_date ?? null,
            windowDays: 30,
        });

        if (warranty) {
            await runAssetPostCommitEffects('ASSET_WARRANTY_EXPIRING', postCommit, async () => {
                const warrantyDate = toTenantLocalDate(warranty.expiresAt, await resolveEffectiveTimeZone(knex, tenant));
                await emitDateDomainEventOnce(knex, tenant, {
                    eventType: 'ASSET_WARRANTY_EXPIRING', entityId: created.asset_id,
                    cycleKey: warrantyDate, occursOn: warrantyDate,
                    payload: buildAssetWarrantyExpiringPayload({
                        assetId: created.asset_id,
                        clientId: created.client_id || undefined,
                        ...warranty,
                    }),
                    ctx: {
                        tenantId: tenant,
                        occurredAt,
                        actor: { actorType: 'USER', actorUserId },
                    },
                });
            });
        }

        return created;

    } catch (error) {
        console.error('Error creating asset:', error);
        if (error instanceof Error) {
            throw error; // Preserve the original error message
        }
        throw new Error('Asset creation failed with a non-Error exception.');
    }
}

export const createAsset = withAuth(async (
    user,
    { tenant },
    data: CreateAssetInput,
    options?: { requireCustomAttributes?: boolean }
): Promise<Asset | AssetActionError> => {
    try {
    const { knex } = await createTenantKnex();

    // Check permission for asset creation
    if (!await hasPermission(user, 'asset', 'create')) {
        throw new Error('Permission denied: Cannot create assets');
    }

    return await createAssetRecord(knex, tenant, user.user_id, data, options, {
        authorize: (trx, clientId) => assertAssetCreateAllowed(trx, tenant, user, clientId),
    });
    } catch (error) {
        const expected = expectedAssetActionError(error);
        if (expected) return expected;
        throw error;
    }
});

export interface AssetWriteHooks {
    /**
     * Runs inside the write transaction. The withAuth wrappers supply the
     * user-scoped read-authorization context; sessionless callers (e.g. the
     * Hudu background sync) omit it and write as a full-access system actor.
     */
    authorize?: (trx: Knex.Transaction) => Promise<void | readonly string[]>;
    authorizeTransition?: (
        trx: Knex.Transaction,
        current: AssetAuthorizationInput,
        proposed: AssetAuthorizationInput & { ownership: 'client' | 'msp' }
    ) => Promise<void>;
    /** The caller whose visibility must also constrain the returned group summary. */
    summaryUser?: AssetAuthUser;
}

/**
 * Actor-injectable asset update core (no withAuth). Shared by the updateAsset
 * server action and sessionless callers. Permission + user authorization live
 * in the wrapper / authorize hook; this core trusts its caller.
 */
export async function updateAssetRecord(
    knex: Knex,
    tenant: string,
    actorUserId: string,
    asset_id: string,
    data: UpdateAssetRequest,
    opts?: { suppressRevalidate?: boolean; assignmentSource?: AssetAssignmentSource; deferWorkflowEvents?: boolean },
    hooks?: AssetWriteHooks
): Promise<Asset> {
    try {
        const result = await withTransaction(knex, async (trx: Knex.Transaction) => {
            const asset = await tenantScopedTable(trx, 'assets', tenant).where({ asset_id }).forUpdate().first();
            if (!asset) throw new Error('Asset not found');

            let redactedFields: readonly string[] = [];
            if (hooks?.authorize) {
                const authorizationRedactions = await hooks.authorize(trx);
                // `void` authorizers are supported for trusted callers. Nullish
                // coalescing keeps `void` in the inferred union here, so narrow
                // the result to the array the mutation pipeline consumes.
                redactedFields = Array.isArray(authorizationRedactions) ? authorizationRedactions : [];
            }

            // A masked value is absent from the authorized read. Remove even
            // caller-supplied replacements/nulls before defaults, coercion, or
            // validation can turn them into a destructive update.
            const protectedData = removeAssetReadMaskedFields(data, redactedFields);
            const beforeCompleteAsset = await getAssetWithExtensions(trx, tenant, asset_id);
            const beforeFormatted = formatAssetForOutput(beforeCompleteAsset) as unknown as Record<string, unknown>;
            const normalizedData = sanitizeUpdatePayload(protectedData, redactedFields);
            const validatedData = validateData(updateAssetSchema, normalizedData);
            // Validation and audit data use only caller-visible fields. Before
            // writing, restore masked descendants only inside JSON values the
            // database will replace (attributes keys and extension columns).
            const writeData = restoreAssetReadMaskedDescendants(validatedData, beforeCompleteAsset, redactedFields);
            const {
                workstation,
                network_device,
                server: serverExtension,
                mobile_device,
                printer,
                attributes: attributesPayload,
                ...baseCandidate
            } = writeData;

            const extensionPayloads = {
                workstation,
                network_device,
                server: serverExtension,
                mobile_device,
                printer
            };

            // F087: preserve the MSP ownership invariant on updates — switching to 'msp'
            // or editing an 'msp' asset must keep it on the tenant's own default client.
            const nextOwnership = (baseCandidate.ownership as 'client' | 'msp' | undefined) ?? asset.ownership ?? 'client';
            if (nextOwnership === 'msp') {
                const requestedClientId = Object.prototype.hasOwnProperty.call(baseCandidate, 'client_id')
                    ? (baseCandidate.client_id as string | undefined)
                    : undefined;
                const ownClientId = await resolveEffectiveAssetClientIdForWrite(
                    trx,
                    tenant,
                    'msp',
                    requestedClientId,
                );
                if (asset.client_id !== ownClientId) {
                    baseCandidate.client_id = ownClientId;
                }
            }

            await hooks?.authorizeTransition?.(trx, asset, { ...asset, ...baseCandidate, ownership: nextOwnership });

            // F310: validate a provided asset_type against built-ins/registry,
            // and validate a provided attributes payload against the (next)
            // custom type's fields_schema. Merge semantics: omitted keys keep
            // their stored values, so required presence is not re-enforced.
            const customTypeEntry = await resolveAttributeSchemaForWrite(trx, tenant, {
                nextAssetType: typeof baseCandidate.asset_type === 'string' ? baseCandidate.asset_type : undefined,
                storedAssetType: asset.asset_type,
                attributesProvided: validatedData.attributes !== undefined,
            });
            const attributeIssues = validatedData.attributes !== undefined
                ? validateAttributesForWrite(customTypeEntry, validatedData.attributes, 'merge')
                : [];
            if (attributeIssues.length > 0) {
                throw attributeValidationError(attributeIssues);
            }

            const locationIdWasProvided = Object.prototype.hasOwnProperty.call(baseCandidate, 'location_id');
            const locationWasProvided = Object.prototype.hasOwnProperty.call(baseCandidate, 'location');
            if (locationIdWasProvided) {
                const selectedLocation = await resolveValidatedAssetLocation(
                    trx,
                    tenant,
                    (baseCandidate.client_id as string | undefined) ?? asset.client_id,
                    baseCandidate.location_id as string | null | undefined
                );

                if (selectedLocation) {
                    baseCandidate.location_id = selectedLocation.location_id;
                    // Caller-supplied free-text wins over the resolved address
                    // so a more specific in-room descriptor isn't overwritten.
                    if (!locationWasProvided) {
                        baseCandidate.location = selectedLocation.location ?? '';
                    }
                }
            } else if (baseCandidate.client_id && baseCandidate.client_id !== asset.client_id && asset.location_id) {
                baseCandidate.location_id = null;
                if (!Object.prototype.hasOwnProperty.call(baseCandidate, 'location')) {
                    baseCandidate.location = '';
                }
            }

            // FR-C3: the assignee never travels in the column patch — it is
            // applied through setAssetAssignee after the rest of the write so
            // the assignment row, the column and the history entry agree.
            let pendingAssignee: { contactId: string | null; source: AssetAssignmentSource } | undefined;
            if (Object.prototype.hasOwnProperty.call(baseCandidate, 'contact_name_id')) {
                const selectedContact = await resolveValidatedAssetContact(
                    trx,
                    tenant,
                    (baseCandidate.client_id as string | undefined) ?? asset.client_id,
                    baseCandidate.contact_name_id as string | null | undefined
                );
                if (selectedContact) {
                    pendingAssignee = {
                        contactId: selectedContact.contact_name_id,
                        source: opts?.assignmentSource ?? 'manual',
                    };
                }
                delete baseCandidate.contact_name_id;
            } else if (baseCandidate.client_id && baseCandidate.client_id !== asset.client_id && asset.contact_name_id) {
                // The assignee belongs to the previous client; moving the asset
                // clears it, and that clear is a `system` assignment event.
                pendingAssignee = { contactId: null, source: 'system' };
            }

            if (typeof baseCandidate.status === 'string') {
                await assertValidAssetStatus(trx, tenant, baseCandidate.status, asset.status);
            }

            if (baseCandidate.client_id && baseCandidate.client_id !== asset.client_id) {
                const openEpisode = await tenantScopedTable(trx, 'asset_custody', tenant)
                    .where({ asset_id })
                    .whereNull('closed_at')
                    .first('custody_id');
                if (openEpisode) {
                    throw new Error('This asset is currently in custody and cannot move to another client. Return it first.');
                }
            }

            if (Object.prototype.hasOwnProperty.call(baseCandidate, 'vendor_id')) {
                const selectedVendor = await resolveValidatedAssetVendor(
                    trx,
                    tenant,
                    baseCandidate.vendor_id as string | null | undefined
                );
                if (selectedVendor) {
                    baseCandidate.vendor_id = selectedVendor.vendor_id;
                }
            }

            for (const key of ['manufacturer', 'model', 'order_number'] as const) {
                if (Object.prototype.hasOwnProperty.call(baseCandidate, key)) {
                    (baseCandidate as Record<string, unknown>)[key] = trimToNull(baseCandidate[key]);
                }
            }

            await applyPurchaseCostCurrency(
                trx,
                tenant,
                baseCandidate as Record<string, unknown>,
                asset.purchase_cost_currency
            );

            const clientChanged = Boolean(baseCandidate.client_id && baseCandidate.client_id !== asset.client_id);
            if (Object.prototype.hasOwnProperty.call(baseCandidate, 'billing_profile_id')) {
                baseCandidate.billing_profile_id = await assertBillingProfileForClient(
                    trx,
                    tenant,
                    (baseCandidate.client_id as string | undefined) ?? asset.client_id,
                    (baseCandidate.billing_profile_id as string | null | undefined) ?? null
                );
            } else if (clientChanged && asset.billing_profile_id) {
                // FR-F1: a profile belongs to one client, so the move clears it.
                baseCandidate.billing_profile_id = null;
            }

            // Update base asset fields (excluding extension payloads)
            const baseUpdateData: Record<string, unknown> = {};
            Object.entries(baseCandidate).forEach(([key, value]) => {
                if (value !== undefined) {
                    baseUpdateData[key] = value;
                }
            });

            if (Object.prototype.hasOwnProperty.call(baseUpdateData, 'asset_tag')) {
                const nextTag = String(baseUpdateData.asset_tag ?? '');
                const normalizedTag = normalizeAssetTag(nextTag);
                baseUpdateData.asset_tag_normalized = normalizedTag || null;
                if (normalizedTag !== normalizeAssetTag(asset.asset_tag ?? '')) {
                    baseUpdateData.asset_tag_legacy_exempt = false;
                    baseUpdateData.asset_tag_managed = await assetTagClaimsRequired(trx, tenant);
                    await claimAssetTag(trx, { tenant, assetTag: nextTag, ownerKind: 'asset', ownerId: asset_id });
                }
            }

            if (attributesPayload !== undefined) {
                // jsonb merge (not replace) so sibling namespaces like
                // hudu_fields survive partial attribute writes.
                baseUpdateData.attributes = attributesMergeExpression(trx, attributesPayload);
            }

            if (Object.keys(baseUpdateData).length > 0) {
                baseUpdateData.updated_at = trx.fn.now();
                await tenantScopedTable(trx, 'assets', tenant)
                    .where({ asset_id })
                    .update(baseUpdateData);
            } else {
                await tenantScopedTable(trx, 'assets', tenant)
                    .where({ asset_id })
                    .update({ updated_at: trx.fn.now() });
            }

            if (baseCandidate.client_id && baseCandidate.client_id !== asset.client_id) {
                // FR-E5: the group belongs to the old client, so the asset
                // leaves it. Client merge is exempt — the groups move too.
                await removeAssetFromAnyGroup(trx, tenant, asset_id, { actorUserId });
            }

            if (pendingAssignee) {
                await setAssetAssignee(trx, tenant, asset_id, pendingAssignee.contactId, {
                    actorUserId,
                    source: pendingAssignee.source,
                    // A client move clears the assignee no matter what the
                    // group model says; the group membership goes with it.
                    allowWorkspaceMember: pendingAssignee.contactId === null,
                });
            }

            const nextAssetType = (baseCandidate.asset_type as string | undefined) ?? asset.asset_type;

            if (baseCandidate.asset_type && baseCandidate.asset_type !== asset.asset_type) {
                await deleteExtensionData(trx, tenant, asset_id, asset.asset_type);
            }

            const extensionData = nextAssetType
                ? extensionPayloads[nextAssetType as keyof typeof extensionPayloads]
                : undefined;

            if (extensionData) {
                await upsertExtensionData(trx, tenant, asset_id, nextAssetType, extensionData);
            }

            // Create history record
            await tenantScopedTable(trx, 'asset_history', tenant).insert({
                tenant,
                asset_id,
                changed_by: actorUserId,
                change_type: 'updated',
                changes: removeAssetReadMaskedFields(validatedData, redactedFields),
                changed_at: knex.fn.now()
            });

            // Return normalized asset data for client consumption
            const completeAsset = await getAssetWithExtensions(trx, tenant, asset_id, hooks?.summaryUser, !hooks);
            const afterFormatted = formatAssetForOutput(completeAsset) as unknown as Record<string, unknown>;

            // Output-schema check inside the transaction: a failure rolls the write
            // back and is reported honestly instead of failing a committed save
            // (alga0002283).
            const updated = validateData(assetSchema, afterFormatted) as Asset;

            return {
                before: beforeFormatted,
                after: afterFormatted,
                updated: projectAssetReadFields(updated, redactedFields),
                validatedUpdate: validatedData as unknown as Record<string, unknown>,
                redactedFields,
            };
        });

        if (!opts?.suppressRevalidate) {
            revalidatePath('/assets');
            revalidatePath(`/assets/${asset_id}`);
            revalidatePath('/msp/assets');
            revalidatePath(`/msp/assets/${asset_id}`);
        }

        const { updated } = result;
        const publishEffects = async (connection: Knex): Promise<void> => {
            const occurredAt = new Date().toISOString();
            const postCommit = { tenant, assetId: asset_id };

            const updatedPaths = collectAssetUpdatedPaths(result.validatedUpdate);
            const resolvedClientId =
                (typeof (result.after as any)?.client_id === 'string' && (result.after as any).client_id)
                || (typeof (result.before as any)?.client_id === 'string' && (result.before as any).client_id)
                || undefined;
            const updatePayload = buildAssetUpdatedPayload({
                assetId: asset_id,
                ...(resolvedClientId ? { clientId: resolvedClientId } : {}),
                before: projectAssetReadFields(result.before, result.redactedFields),
                after: projectAssetReadFields(result.after, result.redactedFields),
                updatedPaths,
                updatedByUserId: actorUserId,
                updatedAt: occurredAt,
            });

            if (updatePayload.updatedFields || updatePayload.changes) {
                await runAssetPostCommitEffects('ASSET_UPDATED', postCommit, () =>
                    publishWorkflowEvent({
                        eventType: 'ASSET_UPDATED',
                        payload: updatePayload,
                        ctx: {
                            tenantId: tenant,
                            occurredAt,
                            actor: { actorType: 'USER', actorUserId },
                        },
                    })
                );
            }

            const previousClientId = (result.before as any)?.client_id as string | undefined;
            const newClientId = (result.after as any)?.client_id as string | undefined;
            if (previousClientId && newClientId && previousClientId !== newClientId) {
                await runAssetPostCommitEffects('ASSET_ASSIGNED', postCommit, () =>
                    publishWorkflowEvent({
                        eventType: 'ASSET_ASSIGNED',
                        payload: buildAssetAssignedPayload({
                            assetId: asset_id,
                            previousOwnerType: 'client',
                            previousOwnerId: previousClientId,
                            newOwnerType: 'client',
                            newOwnerId: newClientId,
                            assignedAt: occurredAt,
                        }),
                        ctx: {
                            tenantId: tenant,
                            occurredAt,
                            actor: { actorType: 'USER', actorUserId },
                        },
                    })
                );
            }

            const warranty = computeAssetWarrantyExpiring({
                now: occurredAt,
                previousExpiresAt: (result.before as any)?.warranty_end_date ?? null,
                newExpiresAt: (result.after as any)?.warranty_end_date ?? null,
                windowDays: 30,
            });

            if (warranty) {
                await runAssetPostCommitEffects('ASSET_WARRANTY_EXPIRING', postCommit, async () => {
                    const warrantyDate = toTenantLocalDate(warranty.expiresAt, await resolveEffectiveTimeZone(connection, tenant));
                    await emitDateDomainEventOnce(connection, tenant, {
                        eventType: 'ASSET_WARRANTY_EXPIRING', entityId: asset_id,
                        cycleKey: warrantyDate, occursOn: warrantyDate,
                        payload: buildAssetWarrantyExpiringPayload({
                            assetId: asset_id,
                            clientId: newClientId || previousClientId,
                            ...warranty,
                        }),
                        ctx: {
                            tenantId: tenant,
                            occurredAt,
                            actor: { actorType: 'USER', actorUserId },
                        },
                    });
                });
            }
        };

        // An integration may need a wider transaction for the asset and its mapping.
        if (opts?.deferWorkflowEvents && knex.isTransaction) {
            registerAfterCommitWithConnection(knex as Knex.Transaction, publishEffects, 'asset update');
        } else {
            await publishEffects(knex);
        }

        return updated;
    } catch (error) {
        console.error('Error updating asset:', error);
        if (error instanceof z.ZodError) {
            // Serialize field-level issues so the client can render them inline + in a toast
            // without losing the user's in-progress form data.
            throw serializedAssetValidationError(error);
        }
        if (isAssetAssigneeError(error)) {
            throw error;
        }
        if (isTypedAssetWriteError(error)) {
            // invalid_asset_type / attribute-schema issues already carry a
            // structured message the client knows how to render.
            throw error;
        }
        if (expectedAssetActionError(error)) {
            throw error;
        }
        if (error instanceof Error) {
            throw error;
        }
        throw new Error('Asset update failed with a non-Error exception.');
    }
}

export const updateAsset = withAuth(async (
    user,
    { tenant },
    asset_id: string,
    data: UpdateAssetRequest,
    opts?: { suppressRevalidate?: boolean; assignmentSource?: AssetAssignmentSource }
): Promise<Asset | AssetActionError> => {
    try {
    const { knex } = await createTenantKnex();

    // Check permission for asset updating
    if (!await hasPermission(user, 'asset', 'update')) {
        throw new Error('Permission denied: Cannot update assets');
    }

    // `await` so a rejection from the core lands in the catch below and is returned.
    return await updateAssetRecord(knex, tenant, user.user_id, asset_id, data, opts, {
        authorize: async (trx) => {
            const context = await createAssetReadAuthorizationContext(trx, tenant, user as AssetAuthUser);
            const asset = await resolveAssetAuthorizationInputById(trx, tenant, asset_id);
            const decision = await authorizeAssetReadDecision(trx, tenant, context, asset);
            if (!decision.allowed) throw new Error('Asset not found');
            if (!await isSharedAssetActionAllowed(trx, tenant, context, asset, 'update')) {
                throw new Error('Permission denied: Cannot update assets');
            }
            return decision.redactedFields;
        },
        authorizeTransition: async (trx, current, proposed) => {
            if (current.client_id === proposed.client_id) return;
            const context = await createAssetReadAuthorizationContext(trx, tenant, user);
            const record = (await resolveAssetAuthorizationRecords(trx, tenant, [current])).get(asset_id)!;
            if (!await authorizeAssetTransition(trx, context, {
                current: record,
                proposed: { clientId: proposed.client_id },
            })) {
                throw new Error('Permission denied: Cannot update assets');
            }
            // Changes into MSP stock must also satisfy the existing MSP intake policy.
            if (proposed.ownership === 'msp') {
                await assertAssetCreateAllowed(trx, tenant, user, proposed.client_id);
            }
        },
        summaryUser: user as AssetAuthUser,
    });
    } catch (error) {
        // Validation and invalid-type failures are RETURNED, not thrown: Next.js
        // masks thrown server-action messages in production builds, which turned
        // every validation failure into the generic "Failed to update asset"
        // (alga0002283). `updateAssetRecord` still throws for sessionless callers.
        const expected = expectedAssetActionError(error);
        if (expected) return expected;
        throw error;
    }
});

/**
 * Actor-injectable asset deletion core (no withAuth). Shared by the deleteAsset
 * server action and sessionless callers (e.g. Hudu orphan cleanup). Permission
 * + user authorization live in the wrapper / authorize hook.
 */
export async function deleteAssetRecord(
    knex: Knex,
    tenant: string,
    actorUserId: string,
    asset_id: string,
    opts?: { suppressRevalidate?: boolean },
    hooks?: { authorize?: (trx: Knex.Transaction, tenantId: string) => Promise<void> }
): Promise<DeletionValidationResult & { success: boolean; deleted?: boolean }> {
    try {
        let deletedClientId: string | undefined;
        const result = await deleteEntityWithValidation('asset', asset_id, knex, tenant, async (trx, tenantId) => {
            const asset = await tenantScopedTable(trx as Knex.Transaction, 'assets', tenantId)
                .where({ asset_id })
                .forUpdate()
                .first();

            if (!asset) {
                throw new Error('Asset not found');
            }
            await hooks?.authorize?.(trx as Knex.Transaction, tenantId);
            if (typeof asset.client_id === 'string' && asset.client_id.length > 0) {
                deletedClientId = asset.client_id;
            }

            // Serialize asset deletion with group mutations and membership writers before
            // removing anything that belongs to this asset.
            await removeAssetFromAnyGroup(trx as Knex.Transaction, tenantId, asset_id, { actorUserId });

            // C4: custody is a chain of custody, so an asset that is physically here cannot be deleted, and
            // closed episodes (append-only events with FKs to the asset) keep the row alive as history.
            const custodyRows = await tenantScopedTable(trx as Knex.Transaction, 'asset_custody', tenantId)
                .where({ asset_id })
                .select('closed_at');
            if (custodyRows.some((row: { closed_at: unknown }) => row.closed_at === null)) {
                throw new Error('This asset is currently in custody. Return it to the client before deleting it.');
            }
            if (custodyRows.length > 0) {
                throw new Error('This asset has custody history that must be kept. Set its status to retired instead of deleting it.');
            }

            // Citus does not enforce ON DELETE CASCADE across distributed
            // tables, so every FK pointing at assets must be cleared
            // explicitly here regardless of the migration's onDelete clause.

            await deleteExtensionData(trx, tenantId, asset_id, asset.asset_type);
            // Asset-type may be wrong/null on stale rows; sweep every known
            // extension subtype table so the asset row can actually delete.
            for (const subtypeTable of [
                'workstation_assets',
                'server_assets',
                'mobile_device_assets',
                'network_device_assets',
                'printer_assets',
            ]) {
                await tenantScopedTable(trx as Knex.Transaction, subtypeTable, tenantId).where({ asset_id }).delete();
            }

            // FR-C1 / FR-E6: the assignment history and group membership point
            // at the asset row, so both go before it.
            await tenantScopedTable(trx as Knex.Transaction, 'asset_assignments', tenantId).where({ asset_id }).delete();
            await tenantScopedTable(trx as Knex.Transaction, 'asset_history', tenantId).where({ asset_id }).delete();
            await tenantScopedTable(trx as Knex.Transaction, 'asset_maintenance_history', tenantId).where({ asset_id }).delete();
            await tenantScopedTable(trx as Knex.Transaction, 'asset_maintenance_schedules', tenantId).where({ asset_id }).delete();
            await tenantScopedTable(trx as Knex.Transaction, 'asset_maintenance_notifications', tenantId).where({ asset_id }).delete();
            await tenantScopedTable(trx as Knex.Transaction, 'asset_ticket_associations', tenantId).where({ asset_id }).delete();
            await tenantScopedTable(trx as Knex.Transaction, 'asset_service_history', tenantId).where({ asset_id }).delete();
            await tenantScopedTable(trx as Knex.Transaction, 'asset_document_associations', tenantId).where({ asset_id }).delete();
            // RMM alerts outlive the device they fired on; its maintenance windows do not.
            await tenantScopedTable(trx as Knex.Transaction, 'rmm_alerts', tenantId).where({ asset_id })
                .update({ asset_id: null, updated_at: new Date().toISOString() });
            await tenantScopedTable(trx as Knex.Transaction, 'rmm_maintenance_windows', tenantId).where({ asset_id }).delete();
            if (await trx.schema.hasTable('asset_facts')) {
                await tenantScopedTable(trx as Knex.Transaction, 'asset_facts', tenantId).where({ asset_id }).delete();
            }
            if (await trx.schema.hasTable('asset_software')) {
                await tenantScopedTable(trx as Knex.Transaction, 'asset_software', tenantId).where({ asset_id }).delete();
            }
            await tenantScopedTable(trx as Knex.Transaction, 'asset_relationships', tenantId)
                .where(function(this: Knex.QueryBuilder) {
                    this.where({ parent_asset_id: asset_id })
                        .orWhere({ child_asset_id: asset_id });
                })
                .delete();
            await tenantScopedTable(trx as Knex.Transaction, 'asset_associations', tenantId).where({ asset_id }).delete();
            await tenantScopedTable(trx as Knex.Transaction, 'document_associations', tenantId)
                .where({ entity_type: 'asset', entity_id: asset_id })
                .delete();
            // Polymorphic link table — no FK, but otherwise leaves dangling rows.
            await tenantScopedTable(trx as Knex.Transaction, 'ticket_entity_links', tenantId)
                .where({ entity_type: 'asset', entity_id: asset_id })
                .delete();
            await tenantScopedTable(trx as Knex.Transaction, 'external_entity_mappings', tenantId)
                .where({ asset_id })
                .delete();
            await tenantScopedTable(trx as Knex.Transaction, 'import_job_items', tenantId)
                .where({ asset_id })
                .delete();

            await tenantScopedTable(trx as Knex.Transaction, 'assets', tenantId)
                .where({ asset_id })
                .delete();
        });

        if (result.deleted) {
            if (!opts?.suppressRevalidate) {
                revalidatePath('/assets');
                revalidatePath('/msp/assets');
                revalidatePath(`/assets/${asset_id}`);
                revalidatePath(`/msp/assets/${asset_id}`);
            }

            const occurredAt = new Date().toISOString();
            await publishNonCatalogWorkflowEvent({
                eventType: 'ASSET_DELETED',
                payload: {
                    assetId: asset_id,
                    ...(deletedClientId ? { clientId: deletedClientId } : {}),
                    userId: actorUserId,
                    timestamp: occurredAt,
                },
                ctx: {
                    tenantId: tenant,
                    occurredAt,
                    actor: { actorType: 'USER', actorUserId },
                },
                idempotencyKey: `asset_deleted:${asset_id}:${occurredAt}`,
            });
        }

        return {
            ...result,
            success: result.deleted === true,
            deleted: result.deleted
        };
    } catch (error) {
        console.error('Error deleting asset:', error);
        const expected = expectedAssetActionError(error);
        if (!expected) {
            throw error;
        }
        return {
            success: false,
            canDelete: false,
            code: 'VALIDATION_FAILED',
            message: await assetActionErrorMessage(expected, 'Failed to delete asset'),
            dependencies: [],
            alternatives: []
        };
    }
}

export const deleteAsset = withAuth(async (
    user,
    { tenant },
    asset_id: string,
    opts?: { suppressRevalidate?: boolean }
): Promise<(DeletionValidationResult & { success: boolean; deleted?: boolean }) | AssetActionError> => {
    try {
    const { knex } = await createTenantKnex();

    if (!await hasPermission(user, 'asset', 'delete')) {
        throw new Error('Permission denied: Cannot delete assets');
    }

    return await deleteAssetRecord(knex, tenant, user.user_id, asset_id, opts, {
        authorize: async (trx, tenantId) => {
            await createAuthorizedAssetContextForUser(trx as Knex.Transaction, tenantId, user as AssetAuthUser, asset_id, 'delete');
        },
    });
    } catch (error) {
        const expected = expectedAssetActionError(error);
        if (expected) return expected;
        throw error;
    }
});

// Each item in a bulk action commits independently so partial failures
// still report per-id success/failure. Path revalidation is deferred until
// the loop finishes so 100 updates produce 4 path invalidations, not 400.
export const bulkUpdateAssets = withAuth(async (
    user,
    _ctx,
    assetIds: string[],
    // FR-A4: the procurement fields are bulk-editable too — a delivery of
    // thirty identical laptops shares one supplier, model and order number.
    data: Pick<
        UpdateAssetRequest,
        | 'status'
        | 'location'
        | 'location_id'
        | 'contact_name_id'
        | 'manufacturer'
        | 'model'
        | 'vendor_id'
        | 'purchase_cost'
        | 'purchase_cost_currency'
        | 'order_number'
    >
): Promise<BulkAssetActionResponse | AssetActionError> => {
    try {
    if (!await hasPermission(user, 'asset', 'update')) {
        throw new Error('Permission denied: Cannot update assets');
    }

    const { status, location, location_id, contact_name_id, manufacturer, model, vendor_id,
        purchase_cost, purchase_cost_currency, order_number } = data;
    const updates = Object.fromEntries(Object.entries({ status, location, location_id, contact_name_id,
        manufacturer, model, vendor_id, purchase_cost, purchase_cost_currency, order_number })
        .filter(([, value]) => value !== undefined));

    const ids = normalizeBulkAssetIds(assetIds);

    const results = await mapWithConcurrency<string, BulkAssetActionResult>(
        ids,
        BULK_ASSET_ACTION_CONCURRENCY,
        async (asset_id) => {
            try {
                const asset = await updateAsset(asset_id, updates, { suppressRevalidate: true });
                const expected = expectedAssetActionError(asset);
                if (expected) {
                    return {
                        asset_id,
                        success: false,
                        error: await assetActionErrorMessage(expected, 'Failed to update asset'),
                    };
                }
                return { asset_id, success: true, asset };
            } catch (error) {
                return {
                    asset_id,
                    success: false,
                    error: await assetActionErrorMessage(error, 'Failed to update asset'),
                };
            }
        }
    );

    if (results.some((result) => result.success)) {
        revalidatePath('/assets');
        revalidatePath('/msp/assets');
    }

    return buildBulkAssetActionResponse(results);
    } catch (error) {
        const expected = expectedAssetActionError(error);
        if (expected) return expected;
        throw error;
    }
});

export const bulkDeleteAssets = withAuth(async (
    user,
    _ctx,
    assetIds: string[]
): Promise<BulkAssetActionResponse | AssetActionError> => {
    try {
    if (!await hasPermission(user, 'asset', 'delete')) {
        throw new Error('Permission denied: Cannot delete assets');
    }

    const ids = normalizeBulkAssetIds(assetIds);

    const results = await mapWithConcurrency<string, BulkAssetActionResult>(
        ids,
        BULK_ASSET_ACTION_CONCURRENCY,
        async (asset_id) => {
            try {
                const result = await deleteAsset(asset_id, { suppressRevalidate: true });
                const expected = expectedAssetActionError(result);
                if (expected) {
                    return {
                        asset_id,
                        success: false,
                        error: await assetActionErrorMessage(expected, 'Failed to delete asset'),
                    };
                }
                const success = result.success === true;
                return {
                    asset_id,
                    success,
                    error: success ? undefined : result.message,
                };
            } catch (error) {
                return {
                    asset_id,
                    success: false,
                    error: await assetActionErrorMessage(error, 'Failed to delete asset'),
                };
            }
        }
    );

    if (results.some((result) => result.success)) {
        revalidatePath('/assets');
        revalidatePath('/msp/assets');
    }

    return buildBulkAssetActionResponse(results);
    } catch (error) {
        const expected = expectedAssetActionError(error);
        if (expected) return expected;
        throw error;
    }
});

export const getAssetRelationships = withAuth(async (user, { tenant }, asset_id: string): Promise<AssetRelationship[] | AssetActionError> => {
    const { knex } = await createTenantKnex();

    // Check permission for asset reading
    if (!await hasPermission(user, 'asset', 'read')) {
        return expectedAssetActionError(new Error('Permission denied: Cannot read asset relationships'))!;
    }

    try {
        return await withTransaction(knex, async (trx: Knex.Transaction): Promise<AssetRelationship[]> => {
        await createAuthorizedAssetContextForUser(trx, tenant, user as AssetAuthUser, asset_id, 'read');

        const db = tenantDb(trx, tenant);
        const relationshipsQuery = tenantScopedTable(trx, 'asset_relationships as ar', tenant)
            .select(
                'ar.*',
                'parent.name as parent_name',
                'child.name as child_name'
            );
        db.tenantJoin(relationshipsQuery, 'assets as parent', 'ar.parent_asset_id', 'parent.asset_id', { type: 'left' });
        db.tenantJoin(relationshipsQuery, 'assets as child', 'ar.child_asset_id', 'child.asset_id', { type: 'left' });
        const rawRelationships = await relationshipsQuery
            .andWhere(function(this: Knex.QueryBuilder) {
                this.where('ar.parent_asset_id', asset_id)
                    .orWhere('ar.child_asset_id', asset_id);
            })
            .orderBy('ar.created_at', 'desc');

        return rawRelationships.map((rel: any): AssetRelationship => {
            const created_at = rel.created_at instanceof Date ? rel.created_at.toISOString() : rel.created_at;
            const updated_at = rel.updated_at instanceof Date ? rel.updated_at.toISOString() : rel.updated_at;
            const name = asset_id === rel.parent_asset_id ? (rel.child_name ?? '') : (rel.parent_name ?? '');

            return validateData(assetRelationshipSchema, {
                tenant: rel.tenant,
                parent_asset_id: rel.parent_asset_id,
                child_asset_id: rel.child_asset_id,
                relationship_type: rel.relationship_type,
                created_at,
                updated_at,
                name
            }) as AssetRelationship;
        });
    });
    } catch (error) {
        const expected = expectedAssetActionError(error);
        if (expected) return expected;
        throw error;
    }
});

export const createAssetRelationship = withAuth(async (user, { tenant }, data: CreateAssetRelationshipRequest): Promise<AssetRelationship | AssetActionError> => {
    const { knex } = await createTenantKnex();

    // Check permission for asset updating (relationships are an update operation)
    if (!await hasPermission(user, 'asset', 'update')) {
        return expectedAssetActionError(new Error('Permission denied: Cannot create asset relationships'))!;
    }

    try {
    const validated = validateData(createAssetRelationshipSchema, data);

    // Prevent self-link
    if (validated.parent_asset_id === validated.child_asset_id) {
        throw new Error('An asset cannot be related to itself');
    }

    const rel = await withTransaction(knex, async (trx: Knex.Transaction) => {
        const context = await createAssetReadAuthorizationContext(trx, tenant, user as AssetAuthUser);
        await assertAssetActionAllowedById(trx, tenant, context, validated.parent_asset_id, 'update');
        await assertAssetActionAllowedById(trx, tenant, context, validated.child_asset_id, 'update');

        await tenantScopedTable(trx, 'asset_relationships', tenant)
            .insert({
                tenant,
                parent_asset_id: validated.parent_asset_id,
                child_asset_id: validated.child_asset_id,
                relationship_type: validated.relationship_type,
                created_at: trx.fn.now(),
                updated_at: trx.fn.now()
            })
            .returning('*');

        // Hydrate name for response
        const db = tenantDb(trx, tenant);
        const relationshipQuery = tenantScopedTable(trx, 'asset_relationships as ar', tenant)
            .select(
                'ar.*',
                'parent.name as parent_name',
                'child.name as child_name'
            );
        db.tenantJoin(relationshipQuery, 'assets as parent', 'ar.parent_asset_id', 'parent.asset_id', { type: 'left' });
        db.tenantJoin(relationshipQuery, 'assets as child', 'ar.child_asset_id', 'child.asset_id', { type: 'left' });
        return relationshipQuery
            .where({
                'ar.parent_asset_id': validated.parent_asset_id,
                'ar.child_asset_id': validated.child_asset_id
            })
            .first();
    });

    if (!rel) {
        throw new Error('Asset relationship insert completed without returning a hydrated record.');
    }

    const created_at = rel.created_at instanceof Date ? rel.created_at.toISOString() : rel.created_at;
    const updated_at = rel.updated_at instanceof Date ? rel.updated_at.toISOString() : rel.updated_at;
    const name = validated.parent_asset_id === rel.parent_asset_id ? (rel.child_name ?? '') : (rel.parent_name ?? '');

    revalidatePath('/assets');
    revalidatePath(`/assets/${validated.parent_asset_id}`);
    revalidatePath(`/assets/${validated.child_asset_id}`);
    revalidatePath('/msp/assets');
    revalidatePath(`/msp/assets/${validated.parent_asset_id}`);
    revalidatePath(`/msp/assets/${validated.child_asset_id}`);

    return validateData(assetRelationshipSchema, {
        tenant: rel.tenant,
        parent_asset_id: rel.parent_asset_id,
        child_asset_id: rel.child_asset_id,
        relationship_type: rel.relationship_type,
        created_at,
        updated_at,
        name
    }) as AssetRelationship;
    } catch (error) {
        const expected = expectedAssetActionError(error);
        if (expected) return expected;
        throw error;
    }
});

export const deleteAssetRelationship = withAuth(async (user, { tenant }, parent_asset_id: string, child_asset_id: string): Promise<void | AssetActionError> => {
    const { knex } = await createTenantKnex();

    // Check permission for asset updating (relationships are an update operation)
    if (!await hasPermission(user, 'asset', 'update')) {
        return expectedAssetActionError(new Error('Permission denied: Cannot delete asset relationships'))!;
    }

    try {
    await withTransaction(knex, async (trx: Knex.Transaction) => {
        const context = await createAssetReadAuthorizationContext(trx, tenant, user as AssetAuthUser);
        await assertAssetActionAllowedById(trx, tenant, context, parent_asset_id, 'update');
        await assertAssetActionAllowedById(trx, tenant, context, child_asset_id, 'update');

        await tenantScopedTable(trx, 'asset_relationships', tenant)
            .where({
                parent_asset_id,
                child_asset_id
            })
            .delete();
    });

    revalidatePath('/assets');
    revalidatePath(`/assets/${parent_asset_id}`);
    revalidatePath(`/assets/${child_asset_id}`);
    revalidatePath('/msp/assets');
    revalidatePath(`/msp/assets/${parent_asset_id}`);
    revalidatePath(`/msp/assets/${child_asset_id}`);
    } catch (error) {
        const expected = expectedAssetActionError(error);
        if (expected) return expected;
        throw error;
    }
});

export const listAssets = withAuth(async (user, { tenant }, params: AssetQueryParams): Promise<AssetListResponse | AssetActionError> => {
    const { knex } = await createTenantKnex();

    // Check permission for asset reading
    if (!await hasPermission(user, 'asset', 'read')) {
        return expectedAssetActionError(new Error('Permission denied: Cannot read assets'))!;
    }

    try {
        // Validate query parameters
        const validatedParams = validateData(assetQuerySchema, params);

        return await withTransaction(knex, async (trx: Knex.Transaction) => {
            const resolveSortColumn = (sortBy?: string): string | null => {
                if (!sortBy) return null;
                const allowed: Record<string, string> = {
                    name: 'assets.name',
                    asset_tag: 'assets.asset_tag',
                    asset_type: 'assets.asset_type',
                    status: 'assets.status',
                    agent_status: 'assets.agent_status',
                    location: 'assets.location',
                    client_name: 'clients.client_name',
                    contact_name: 'contacts.full_name',
                    created_at: 'assets.created_at',
                };
                return allowed[sortBy] ?? null;
            };

            const applySort = (query: Knex.QueryBuilder) => {
                const sortColumn = resolveSortColumn(validatedParams.sort_by);
                const sortDirection = validatedParams.sort_direction ?? 'desc';
                if (sortColumn) {
                    if (sortColumn === 'clients.client_name' || sortColumn === 'assets.name') {
                        query.orderByRaw(`lower(${sortColumn}) ${sortDirection}`);
                    } else {
                        query.orderBy(sortColumn, sortDirection);
                    }
                    query.orderBy('assets.created_at', 'desc');
                    return;
                }

                query.orderBy('assets.created_at', 'desc');
            };

            // Type counts remain a facet over every filter except the selected type.
            const facetQuery = joinAssetListRelations(trx, tenant);
            // S36: the overdue filter needs the tenant timezone; resolved only when it is asked for.
            const checkoutTimezone = validatedParams.checkout_overdue
                ? await resolveCheckoutTimezone(trx, tenant)
                : undefined;
            applyAssetListFilters(facetQuery, { trx, tenant, params: validatedParams, exclude: 'asset_type', checkoutTimezone });
            const baseContext = await createAssetReadAuthorizationContext(trx, tenant, user as AssetAuthUser);
            // Use one rule snapshot for both the page and its facet.
            const assetReadRules = await resolveBundleNarrowingRulesForEvaluation(trx, {
                subject: baseContext.subject,
                resource: { type: 'asset', action: 'read' },
                requestCache: baseContext.requestCache,
                knex: trx,
            });
            const context: AssetReadAuthorizationContext = {
                ...baseContext,
                authorizationKernel: createAssetReadAuthorizationKernel(trx, assetReadRules),
            };
            // A closed bundle that does not name asset:read restricts it too, so ask the kernel rather than
            // looking for an asset:read rule; otherwise the type facet below would count every asset.
            const requiresRecordAuthorization = context.subject.userType === 'client'
                || bundleRulesRestrict(assetReadRules, 'asset', 'read')
                // A registered built-in rule resolver (closed baseline or named rule) restricts it as well.
                || builtinResolversRestrict({ subject: context.subject, resource: { type: 'asset', action: 'read' } });
            const requiresIndividualOwnerResolution = assetReadRules.some((rule) =>
                rule.resource === 'asset' && rule.action === 'read'
                && (rule.templateKey === 'own' || rule.templateKey === 'own_or_assigned' || rule.templateKey === 'own_or_managed')
            );
            // Restricted users must authorize every matching type before counting.
            const assetTypeFilter = selectedAssetTypes(validatedParams);
            const listQuery = requiresRecordAuthorization
                ? facetQuery.clone()
                : applyAssetTypeFilter(facetQuery.clone(), assetTypeFilter);
            const assetTypeCounts = new Map<string, number>();

            if (!requiresRecordAuthorization) {
                const typeCountRows = await facetQuery.clone()
                    .select('assets.asset_type')
                    .groupBy('assets.asset_type')
                    .count<Array<{ asset_type: string | null; count: string | number }>>('assets.asset_id as count');
                for (const row of typeCountRows) {
                    assetTypeCounts.set(row.asset_type ?? 'unknown', Number(row.count));
                }
            }

            // A seat subject's list never selects the commercial columns (see SEAT_AUTHORITY_PROJECTION).
            const listColumns = await assetColumnsOpenTo(trx, assetClosedFields(context.subject)) ?? ['assets.*'];
            type AssetListQueryRow = Asset & { client_name: string | null };
            type AssetListScanRow = { asset: AssetListQueryRow; decision: AuthorizationDecision };
            const fetchPage = async (sourcePage: number, sourceLimit: number) => {
                const offset = (sourcePage - 1) * sourceLimit;
                const countRow = await listQuery.clone()
                    .count<{ count: string }>('assets.asset_id as count')
                    .first();
                if (!countRow || countRow.count === null || countRow.count === undefined) {
                    throw new Error('Asset list count query returned no count');
                }
                const sourceTotal = Number(countRow.count);
                if (!Number.isSafeInteger(sourceTotal) || sourceTotal < 0) {
                    throw new Error('Asset list count query returned an invalid count');
                }
                const rows: AssetListQueryRow[] = await listQuery.clone()
                    .select<AssetListQueryRow[]>(...listColumns, 'clients.client_name', 'contacts.full_name as contact_name', 'vendors.vendor_name')
                    .modify(applySort)
                    .limit(sourceLimit)
                    .offset(offset);
                const decisions = await authorizeAssetsForAction(trx, tenant, context, rows, 'read', {
                    resolveMultiUserOwnersIndividually: requiresIndividualOwnerResolution,
                });

                return {
                    data: rows.map((asset, index) => ({ asset, decision: decisions[index] })),
                    total: sourceTotal,
                };
            };

            const page = validatedParams.page || 1;
            const limit = validatedParams.limit || 10;
            const decisionsByAssetId = new Map<string, string[]>();
            const authorizedPage = await buildAuthorizationAwarePage<AssetListScanRow>({
                page,
                limit,
                fetchPage,
                authorizeRecord: async ({ asset, decision }) => {
                    // Identity-hidden rows must be excluded before pagination and facet counts.
                    if (!decision.allowed || !projectReadableRecord('asset', asset, decision.redactedFields)) return false;
                    decisionsByAssetId.set(asset.asset_id, decision.redactedFields);
                    if (requiresRecordAuthorization) {
                        const assetType = asset.asset_type ?? 'unknown';
                        assetTypeCounts.set(assetType, (assetTypeCounts.get(assetType) ?? 0) + 1);
                        return assetTypeFilter.length === 0 || assetTypeFilter.includes(asset.asset_type);
                    }
                    return true;
                },
                scanLimit: Math.max(limit, 100),
            });
            const pageAssets = authorizedPage.data.map(({ asset }) => asset);

        // F075: the Group column reads `asset.group`, so the page's summaries
        // are fetched in one batch rather than per row.
        const [groupSummaries, importSourcesByAssetId] = await Promise.all([
            getAuthorizedAssetGroupSummariesForAssets(
                trx,
                tenant,
                user as AssetAuthUser,
                pageAssets.map((asset) => asset.asset_id)
            ),
            getAssetImportSourcesForAssets(
                trx,
                tenant,
                pageAssets.map((asset) => asset.asset_id)
            ),
        ]);

        // S37 / F025: the client Assets tab renders the holder chip, so the page's holder
        // names are resolved in one batch (names only for readable asset holders).
        const holderDisplays = await resolveAssetHolderDisplays(trx, tenant, user as AssetAuthUser, pageAssets);

        // S36 / F022: the page's open checkouts (due date, overdue, acceptance, and the id bulk Check in needs).
        const openCheckouts = await resolveAssetListOpenCheckouts(
            trx,
            tenant,
            pageAssets.map((asset) => asset.asset_id),
        );

        // Logos only for the distinct clients on this page (one batched lookup).
        const pageClientIds = Array.from(new Set(
            pageAssets.map((asset) => asset.client_id).filter(Boolean)
        )) as string[];
        const clientLogoUrls = pageClientIds.length > 0
            ? await getClientLogoUrlsBatch(pageClientIds, tenant)
            : new Map<string, string | null>();

        // Get extension data for each asset if requested
        const assetsWithExtensions = await Promise.all(
            pageAssets.map(async (asset): Promise<Asset> => {
                const extensionData = validatedParams.include_extension_data
                    ? await getExtensionData(trx, tenant, asset.asset_id, asset.asset_type)
                    : null;

                return projectAssetReadFields({
                    ...asset,
                    client: {
                        client_id: asset.client_id,
                        client_name: asset.client_name || '',
                        client_logo_url: clientLogoUrls.get(asset.client_id) ?? null,
                    },
                    group: groupSummaries.get(asset.asset_id) ?? null,
                    holder_name: holderDisplays.get(asset.asset_id)?.holder_name ?? null,
                    holder_client_id: holderDisplays.get(asset.asset_id)?.holder_client_id ?? null,
                    open_checkout: openCheckouts.get(asset.asset_id) ?? null,
                    import_sources: importSourcesByAssetId.get(asset.asset_id) ?? [],
                    relationships: [],  // Initialize empty array for relationships
                    ...(extensionData ? {
                        [asset.asset_type]: extensionData
                    } : {})
                }, decisionsByAssetId.get(asset.asset_id) ?? []);
            })
        );

            const response = {
                // Reuse the scan's decisions after enrichment so derived fields cannot reappear,
                // without resolving associations or evaluating authorization a second time.
                assets: assetsWithExtensions.map((asset, index) =>
                    projectAssetReadFields(asset, authorizedPage.data[index].decision.redactedFields)
                ),
                total: authorizedPage.total,
                page,
                limit,
                asset_type_counts: Object.fromEntries(assetTypeCounts)
            };

            return response;
        });
    } catch (error) {
        console.error('Error listing assets:', error);
        const expected = expectedAssetActionError(error);
        if (expected) return expected;
        throw error;
    }
});

// Maintenance Schedule Management
export const createMaintenanceSchedule = withAuth(async (user, { tenant }, data: CreateMaintenanceScheduleRequest): Promise<AssetMaintenanceSchedule | AssetActionError> => {
    const { knex } = await createTenantKnex();

    // Check permission for asset updating (maintenance is considered an update operation)
    if (!await hasPermission(user, 'asset', 'update')) {
        return expectedAssetActionError(new Error('Permission denied: Cannot create maintenance schedules'))!;
    }

    try {
        // Validate the input data
        const validatedData = validateData(createMaintenanceScheduleSchema, data);

        const schedule = await withTransaction(knex, async (trx: Knex.Transaction) => {
            await createAuthorizedAssetUpdateContextForUser(trx, tenant, user as AssetAuthUser, validatedData.asset_id);

            // Insert the schedule
            const [createdSchedule] = await tenantScopedTable(trx, 'asset_maintenance_schedules', tenant)
                .insert({
                    tenant,
                    asset_id: validatedData.asset_id,
                    schedule_name: validatedData.schedule_name,
                    description: validatedData.description || null,
                    maintenance_type: validatedData.maintenance_type,
                    frequency: validatedData.frequency,
                    frequency_interval: validatedData.frequency_interval,
                    schedule_config: validatedData.schedule_config,
                    next_maintenance: validatedData.next_maintenance,
                    created_by: user.user_id
                })
                .returning('*');

            // Create initial notification
            await tenantScopedTable(trx, 'asset_maintenance_notifications', tenant)
                .insert({
                    tenant,
                    schedule_id: createdSchedule.schedule_id,
                    asset_id: createdSchedule.asset_id,
                    notification_type: 'upcoming',
                    notification_date: createdSchedule.next_maintenance,
                    notification_data: {
                        schedule_name: createdSchedule.schedule_name,
                        maintenance_type: createdSchedule.maintenance_type
                    }
                });

            if (createdSchedule.is_active) {
                await tenantScopedTable(trx, 'asset_maintenance_occurrences', tenant).insert({
                    tenant,
                    schedule_id: createdSchedule.schedule_id,
                    asset_id: createdSchedule.asset_id,
                    due_date: createdSchedule.next_maintenance,
                    status: 'open',
                });
            }

            return createdSchedule;
        });

        revalidatePath('/assets');
        revalidatePath(`/assets/${data.asset_id}`);

        // Transform the returned schedule to match the schema (convert Date objects to ISO strings)
        const transformedSchedule = {
            ...schedule,
            next_maintenance: schedule.next_maintenance instanceof Date
                ? schedule.next_maintenance.toISOString()
                : schedule.next_maintenance,
            last_maintenance: schedule.last_maintenance instanceof Date
                ? schedule.last_maintenance.toISOString()
                : schedule.last_maintenance || undefined,
            created_at: schedule.created_at instanceof Date
                ? schedule.created_at.toISOString()
                : schedule.created_at,
            updated_at: schedule.updated_at instanceof Date
                ? schedule.updated_at.toISOString()
                : schedule.updated_at,
            description: schedule.description || undefined
        };

        return validateData(assetMaintenanceScheduleSchema, transformedSchedule) as AssetMaintenanceSchedule;
    } catch (error) {
        console.error('Error creating maintenance schedule:', error);
        const expected = expectedAssetActionError(error);
        if (expected) return expected;
        throw error;
    }
});

export const updateMaintenanceSchedule = withAuth(async (
    user,
    { tenant },
    schedule_id: string,
    data: UpdateMaintenanceScheduleRequest
): Promise<AssetMaintenanceSchedule | AssetActionError> => {
    const { knex } = await createTenantKnex();

    // Check permission for asset updating (maintenance is considered an update operation)
    if (!await hasPermission(user, 'asset', 'update')) {
        return expectedAssetActionError(new Error('Permission denied: Cannot update maintenance schedules'))!;
    }

    try {
        // Validate the update data
        const validatedData = validateData(updateMaintenanceScheduleSchema, data);

        const schedule = await withTransaction(knex, async (trx: Knex.Transaction) => {
            const existingSchedule = await tenantScopedTable(trx, 'asset_maintenance_schedules', tenant)
                .where({ schedule_id })
                .select('*')
                .first();

            if (!existingSchedule) {
                throw new Error('Maintenance schedule not found');
            }

            await createAuthorizedAssetUpdateContextForUser(trx, tenant, user as AssetAuthUser, existingSchedule.asset_id);

            if ((validatedData.frequency ?? existingSchedule.frequency) === 'custom') {
                parseCustomRecurrence(validatedData.schedule_config ?? existingSchedule.schedule_config);
            }

            // Update the schedule
            const [updatedSchedule] = await tenantScopedTable(trx, 'asset_maintenance_schedules', tenant)
                .where({ schedule_id })
                .update({
                    ...validatedData,
                    updated_at: trx.fn.now()
                })
                .returning('*');

            // Update notifications if next_maintenance changed
            if (validatedData.next_maintenance) {
                await tenantScopedTable(trx, 'asset_maintenance_notifications', tenant)
                    .where({
                        schedule_id,
                        is_sent: false
                    })
                    .update({
                        notification_date: validatedData.next_maintenance,
                        notification_data: trx.raw(`
                            jsonb_set(
                                notification_data,
                                '{schedule_name}',
                                ?::jsonb
                            )
                        `, [JSON.stringify(validatedData.schedule_name || updatedSchedule.schedule_name)])
                    });
                await tenantScopedTable(trx, 'asset_maintenance_occurrences', tenant)
                    .where({ schedule_id, status: 'open' })
                    .update({ due_date: validatedData.next_maintenance, updated_at: trx.fn.now() });
            }

            if (validatedData.is_active === false && existingSchedule.is_active) {
                await tenantScopedTable(trx, 'asset_maintenance_occurrences', tenant)
                    .where({ schedule_id, status: 'open' })
                    .update({ status: 'cancelled', closed_at: trx.fn.now(), closed_by: user.user_id, updated_at: trx.fn.now() });
            } else if (validatedData.is_active === true && !existingSchedule.is_active && !updatedSchedule.archived_at) {
                await tenantScopedTable(trx, 'asset_maintenance_occurrences', tenant)
                    .insert({ tenant, schedule_id, asset_id: updatedSchedule.asset_id, due_date: updatedSchedule.next_maintenance, status: 'open' })
                    .onConflict().ignore();
            }

            return updatedSchedule;
        });

        revalidatePath('/assets');
        revalidatePath(`/assets/${schedule.asset_id}`);

        // Transform the returned schedule to match the schema (convert Date objects to ISO strings)
        const transformedSchedule = {
            ...schedule,
            next_maintenance: schedule.next_maintenance instanceof Date 
                ? schedule.next_maintenance.toISOString() 
                : schedule.next_maintenance,
            last_maintenance: schedule.last_maintenance instanceof Date 
                ? schedule.last_maintenance.toISOString() 
                : schedule.last_maintenance || undefined,
            created_at: schedule.created_at instanceof Date 
                ? schedule.created_at.toISOString() 
                : schedule.created_at,
            updated_at: schedule.updated_at instanceof Date 
                ? schedule.updated_at.toISOString() 
                : schedule.updated_at,
            description: schedule.description || undefined
        };

        return validateData(assetMaintenanceScheduleSchema, transformedSchedule) as AssetMaintenanceSchedule;
    } catch (error) {
        console.error('Error updating maintenance schedule:', error);
        const expected = expectedAssetActionError(error);
        if (expected) return expected;
        throw error;
    }
});

export const deleteMaintenanceSchedule = withAuth(async (user, { tenant }, schedule_id: string): Promise<void | AssetActionError> => {
    const { knex } = await createTenantKnex();

    // Check permission for asset deletion
    if (!await hasPermission(user, 'asset', 'delete')) {
        return expectedAssetActionError(new Error('Permission denied: Cannot delete maintenance schedules'))!;
    }

    try {
        const [schedule] = await withTransaction(knex, async (trx: Knex.Transaction) => {
            const existingSchedule = await tenantScopedTable(trx, 'asset_maintenance_schedules', tenant)
                .where({ schedule_id })
                .select('asset_id')
                .first();
            if (!existingSchedule) {
                throw new Error('Maintenance schedule not found');
            }

            await createAuthorizedAssetContextForUser(trx, tenant, user as AssetAuthUser, existingSchedule.asset_id, 'delete');

            const history = await tenantScopedTable(trx, 'asset_maintenance_history', tenant)
                .where({ schedule_id })
                .count('* as count')
                .first();
            if (Number(history?.count || 0) > 0) {
                await tenantScopedTable(trx, 'asset_maintenance_occurrences', tenant)
                    .where({ schedule_id, status: 'open' })
                    .update({ status: 'cancelled', closed_at: trx.fn.now(), closed_by: user.user_id, updated_at: trx.fn.now() });
                return await tenantScopedTable(trx, 'asset_maintenance_schedules', tenant)
                    .where({ schedule_id })
                    .update({ is_active: false, archived_at: trx.fn.now(), updated_at: trx.fn.now() })
                    .returning(['asset_id']);
            }
            return await tenantScopedTable(trx, 'asset_maintenance_schedules', tenant).where({ schedule_id }).delete().returning(['asset_id']);
        });

        revalidatePath('/assets');
        if (schedule) {
            revalidatePath(`/assets/${schedule.asset_id}`);
        }
    } catch (error) {
        console.error('Error deleting maintenance schedule:', error);
        const expected = expectedAssetActionError(error);
        if (expected) return expected;
        throw error;
    }
});

function asOccurrence(row: any): AssetMaintenanceOccurrence {
    const asIso = (value: unknown) => value instanceof Date ? value.toISOString() : String(value);
    return {
        ...row,
        due_date: asIso(row.due_date),
        created_at: asIso(row.created_at),
        updated_at: asIso(row.updated_at),
        closed_at: row.closed_at ? asIso(row.closed_at) : undefined,
        performed_at: row.performed_at ? asIso(row.performed_at) : undefined,
        ticket_id: row.ticket_id || undefined,
        history_id: row.history_id || undefined,
        skip_reason: row.skip_reason || undefined,
        closed_by: row.closed_by || undefined,
        maintenance_data: row.maintenance_data || undefined,
        ticket_restricted: row.ticket_restricted === true,
    } as AssetMaintenanceOccurrence;
}

/** A mutation returns the stored row, so its ticket link is decided like the queue's. */
async function asAuthorizedOccurrence(
    trx: Knex.Transaction,
    tenant: string,
    user: IUserWithRoles,
    row: { ticket_id?: string | null },
): Promise<AssetMaintenanceOccurrence> {
    if (!row.ticket_id) return asOccurrence(row);
    const ticket = await tenantScopedTable(trx, 'tickets', tenant).where({ ticket_id: row.ticket_id }).first();
    const authorizeTicket = await createAssetLinkedTicketReader(trx, tenant, user);
    const decision = ticket ? await authorizeTicket(ticket) : null;
    const readable = decision && projectReadableRecord('ticket', { ticket_id: row.ticket_id }, decision.redactedFields)?.ticket_id;
    return asOccurrence(readable ? row : { ...row, ticket_id: undefined, ticket_restricted: true });
}

async function getOccurrenceForMutation(
    trx: Knex.Transaction,
    tenant: string,
    user: AssetAuthUser,
    occurrence_id: string,
): Promise<any> {
    const occurrence = await lockMaintenanceOccurrence(trx, tenant, occurrence_id);
    await createAuthorizedAssetUpdateContextForUser(trx, tenant, user, occurrence.asset_id);
    return occurrence;
}

interface MaintenanceOccurrenceQueryRow {
    tenant: string;
    occurrence_id: string;
    schedule_id: string;
    asset_id: string;
    due_date: Date;
    status: AssetMaintenanceOccurrenceStatus;
    ticket_id: string | null;
    history_id: string | null;
    skip_reason: string | null;
    closed_at: Date | null;
    closed_by: string | null;
    created_at: Date;
    updated_at: Date;
    schedule_name: string;
    maintenance_type: NonNullable<AssetMaintenanceOccurrence['maintenance_type']>;
    frequency: NonNullable<AssetMaintenanceOccurrence['frequency']>;
    frequency_interval: number;
    schedule_config: Record<string, unknown>;
    last_maintenance: Date | null;
    asset_name: string;
    asset_type: string;
    asset_tag: string;
    asset_location: string | null;
    client_id: string;
    client_name: string | null;
    linked_ticket_id: string | null;
    ticket_title: string | null;
    ticket_number: string | null;
    ticket_closed: boolean | null;
    ticket_assigned_to: string | null;
    ticket_assigned_team_id: string | null;
    ticket_entered_by: string | null;
    ticket_client_id: string | null;
    ticket_board_id: string | null;
    ticket_contact_name_id: string | null;
    ticket_contact_group_id: string | null;
    ticket_billing_profile_id: string | null;
    ticket_attributes: Record<string, unknown> | null;
    ticket_assignee_first_name: string | null;
    ticket_assignee_last_name: string | null;
    schedule_created_by_first_name: string | null;
    schedule_created_by_last_name: string | null;
    performed_at: Date | null;
    performed_by: string | null;
    completion_notes: string | null;
    maintenance_data: Record<string, unknown> | null;
    performed_by_first_name: string | null;
    performed_by_last_name: string | null;
    closed_by_first_name: string | null;
    closed_by_last_name: string | null;
    schedule_archived_at: Date | null;
}

/** The queue and aggregates are computed over the same authorized occurrences. */
async function loadVisibleMaintenanceOccurrences(
    trx: Knex.Transaction,
    tenant: string,
    user: IUserWithRoles,
    filters: MaintenanceOccurrenceFilters = {},
    // Archived plans keep their history: totals over past work count it, the queue does not.
    { includeArchived = false }: { includeArchived?: boolean } = {}
): Promise<Array<AssetMaintenanceOccurrence & { schedule_archived: boolean }>> {
    const db = tenantDb(trx, tenant);
    const query = tenantScopedTable(trx, 'asset_maintenance_occurrences as o', tenant)
        .select<MaintenanceOccurrenceQueryRow[]>(
            'o.*',
            's.schedule_name',
            's.maintenance_type',
            's.frequency',
            's.frequency_interval',
            's.schedule_config',
            's.last_maintenance',
            'a.name as asset_name',
            'a.asset_type',
            'a.asset_tag',
            'a.location as asset_location',
            'a.client_id',
            'c.client_name',
            't.ticket_id as linked_ticket_id',
            't.title as ticket_title',
            't.ticket_number',
            'ts.is_closed as ticket_closed',
            't.assigned_to as ticket_assigned_to',
            't.assigned_team_id as ticket_assigned_team_id',
            't.entered_by as ticket_entered_by',
            't.client_id as ticket_client_id',
            't.board_id as ticket_board_id',
            't.contact_name_id as ticket_contact_name_id',
            't.contact_group_id as ticket_contact_group_id',
            't.billing_profile_id as ticket_billing_profile_id',
            't.attributes as ticket_attributes',
            'ticket_assignee.first_name as ticket_assignee_first_name',
            'ticket_assignee.last_name as ticket_assignee_last_name',
            'schedule_creator.first_name as schedule_created_by_first_name',
            'schedule_creator.last_name as schedule_created_by_last_name',
            'h.performed_at',
            'h.performed_by',
            'h.description as completion_notes',
            'h.maintenance_data',
            'performed_by_user.first_name as performed_by_first_name',
            'performed_by_user.last_name as performed_by_last_name',
            'closed_by_user.first_name as closed_by_first_name',
            'closed_by_user.last_name as closed_by_last_name',
            's.archived_at as schedule_archived_at',
        );
    if (!includeArchived) query.whereNull('s.archived_at');
    db.tenantJoin(query, 'asset_maintenance_schedules as s', 'o.schedule_id', 's.schedule_id');
    db.tenantJoin(query, 'assets as a', 'o.asset_id', 'a.asset_id');
    db.tenantJoin(query, 'clients as c', 'a.client_id', 'c.client_id', { type: 'left' });
    db.tenantJoin(query, 'tickets as t', 'o.ticket_id', 't.ticket_id', { type: 'left' });
    db.tenantJoin(query, 'statuses as ts', 't.status_id', 'ts.status_id', { type: 'left', rootTenantColumn: 't.tenant' });
    db.tenantJoin(query, 'asset_maintenance_history as h', 'o.history_id', 'h.history_id', { type: 'left' });
    db.tenantJoin(query, 'users as performed_by_user', 'h.performed_by', 'performed_by_user.user_id', { type: 'left' });
    db.tenantJoin(query, 'users as closed_by_user', 'o.closed_by', 'closed_by_user.user_id', { type: 'left' });
    db.tenantJoin(query, 'users as ticket_assignee', 't.assigned_to', 'ticket_assignee.user_id', { type: 'left' });
    db.tenantJoin(query, 'users as schedule_creator', 's.created_by', 'schedule_creator.user_id', { type: 'left' });
    if (filters.status?.length) query.whereIn('o.status', filters.status);
    if (filters.client_id) query.where('a.client_id', filters.client_id);
    if (filters.asset_id) query.where('o.asset_id', filters.asset_id);
    if (filters.asset_type) query.where('a.asset_type', filters.asset_type);
    if (filters.maintenance_type) query.where('s.maintenance_type', filters.maintenance_type);
    if (filters.due_from) query.where('o.due_date', '>=', filters.due_from);
    if (filters.due_to) query.where('o.due_date', '<=', filters.due_to);
    if (filters.search?.trim()) query.where((builder) => builder.whereILike('s.schedule_name', `%${filters.search!.trim()}%`).orWhereILike('a.name', `%${filters.search!.trim()}%`).orWhereILike('c.client_name', `%${filters.search!.trim()}%`));
    const rows = await query.orderByRaw("CASE WHEN o.status = 'open' THEN 0 ELSE 1 END").orderBy('o.due_date', 'asc');
    const context = await createAssetReadAuthorizationContext(trx, tenant, user);
    const assets = [...new Map<string, AssetAuthorizationInput>(rows.map(row => [row.asset_id, {
        asset_id: row.asset_id, client_id: row.client_id,
    }])).values()];
    const allowedAssets = new Set((await filterSharedReadableAssets(trx, tenant, context, assets)).map(asset => asset.asset_id));
    const authorizeTicket = await createAssetLinkedTicketReader(trx, tenant, user);

    const decisions = new Map<string, Awaited<ReturnType<typeof authorizeTicket>>>();
    const result: Array<AssetMaintenanceOccurrence & { schedule_archived: boolean }> = [];
    for (const row of rows) {
        if (!allowedAssets.has(row.asset_id)) continue;
        const {
            linked_ticket_id, ticket_id: _ticketId, ticket_title, ticket_number, ticket_closed, ticket_assigned_to,
            ticket_assignee_first_name, ticket_assignee_last_name, ticket_assigned_team_id, ticket_entered_by,
            ticket_client_id, ticket_board_id, ticket_contact_name_id, ticket_contact_group_id, ticket_billing_profile_id,
            ticket_attributes, schedule_archived_at, ...occurrence
        } = row;
        if (linked_ticket_id && !decisions.has(linked_ticket_id)) {
            decisions.set(linked_ticket_id, await authorizeTicket({
                ticket_id: linked_ticket_id, assigned_to: ticket_assigned_to, assigned_team_id: ticket_assigned_team_id,
                entered_by: ticket_entered_by, client_id: ticket_client_id, board_id: ticket_board_id,
                contact_name_id: ticket_contact_name_id, contact_group_id: ticket_contact_group_id,
                billing_profile_id: ticket_billing_profile_id,
                attributes: ticket_attributes,
            }));
        }
        const decision = linked_ticket_id ? decisions.get(linked_ticket_id) : undefined;
        const ticket = decision && projectReadableRecord('ticket', {
            ticket_id: linked_ticket_id, title: ticket_title, ticket_number,
            is_closed: ticket_closed, assigned_to: ticket_assigned_to,
        }, decision.redactedFields);
        const visible = ticket && ticket.ticket_id ? ticket : null;
        const projected = asOccurrence(visible ? {
            ...occurrence,
            ticket_id: visible.ticket_id,
            ticket_title: visible.title,
            ticket_number: visible.ticket_number,
            ticket_closed: visible.is_closed,
            ticket_assigned_to: visible.assigned_to,
            ticket_assignee_first_name: visible.assigned_to ? ticket_assignee_first_name : undefined,
            ticket_assignee_last_name: visible.assigned_to ? ticket_assignee_last_name : undefined,
        } : { ...occurrence, ticket_restricted: Boolean(linked_ticket_id) });
        result.push({ ...projected, schedule_archived: Boolean(schedule_archived_at) });
    }
    return result;
}

export const listMaintenanceOccurrences = withAuth(async (
    user, { tenant }, filters: MaintenanceOccurrenceFilters = {}
): Promise<MaintenanceOccurrenceListResult | AssetActionError> => {
    const { knex } = await createTenantKnex();
    if (!await hasPermission(user, 'asset', 'read', knex)) return expectedAssetActionError(new Error('Permission denied: Cannot read maintenance occurrences'))!;
    try {
        const rows = await withTransaction(knex, trx => loadVisibleMaintenanceOccurrences(trx, tenant, user, filters));
        const page = Math.max(1, filters.page || 1);
        const limit = Math.min(10000, Math.max(1, filters.limit || 50));
        const occurrences = rows.slice((page - 1) * limit, page * limit)
            .map(({ schedule_archived: _, ...occurrence }) => occurrence);
        return { occurrences, total: rows.length };
    } catch (error) {
        const expected = expectedAssetActionError(error); if (expected) return expected; throw error;
    }
});

export const getMaintenanceAggregates = withAuth(async (user, { tenant }): Promise<MaintenanceAggregates | AssetActionError> => {
    const { knex } = await createTenantKnex();
    if (!await hasPermission(user, 'asset', 'read', knex)) return expectedAssetActionError(new Error('Permission denied: Cannot read maintenance occurrences'))!;

    const now = new Date();
    const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    const tomorrow = new Date(today); tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
    const sevenDays = new Date(today); sevenDays.setUTCDate(sevenDays.getUTCDate() + 8);
    const since = new Date(now); since.setUTCDate(since.getUTCDate() - 90);

    const rows = await withTransaction(knex, trx => loadVisibleMaintenanceOccurrences(trx, tenant, user, {}, { includeArchived: true }));
    const open = rows.filter(row => row.status === 'open' && !row.schedule_archived);
    const completed = rows.filter(row => row.status === 'completed' && new Date(row.due_date) >= since);
    const onTime = completed.filter(row => row.closed_at && new Date(row.closed_at) <= new Date(row.due_date));
    return {
        overdue: open.filter(row => new Date(row.due_date) < today).length,
        due_today: open.filter(row => new Date(row.due_date) >= today && new Date(row.due_date) < tomorrow).length,
        upcoming_7d: open.filter(row => new Date(row.due_date) >= tomorrow && new Date(row.due_date) < sevenDays).length,
        open_maintenance_tickets: new Set(rows.filter(row => row.ticket_closed === false).map(row => row.ticket_id)).size,
        compliance_90d: completed.length ? (onTime.length / completed.length) * 100 : 0,
    };
});

/** Stamp the ticket created through the composition-layer QuickAddTicket. The row lock makes retries idempotent. */
export const createOccurrenceTicket = withAuth(async (user, { tenant }, occurrence_id: string, ticket_id: string): Promise<AssetMaintenanceOccurrence | AssetActionError> => {
    const { knex } = await createTenantKnex();
    if (!await hasPermission(user, 'asset', 'update', knex) || !await hasPermission(user, 'ticket', 'read', knex) || !await hasPermission(user, 'ticket', 'update', knex)) return expectedAssetActionError(new Error('Permission denied: Cannot create maintenance ticket'))!;
    try {
        return await withTransaction(knex, async (trx) => {
            const current = await lockMaintenanceOccurrence(trx, tenant, occurrence_id);
            // The link operation is session-free: authorizing the supplied ticket is this caller's job.
            await authorizeAssetLinkedRecord(trx, tenant, user, {
                assetId: current.asset_id, assetAction: 'update', entityType: 'ticket',
                entityId: ticket_id, entityAction: 'update',
            });
            if (current.ticket_id && current.ticket_id !== ticket_id) throw new Error('Occurrence already has a linked ticket');
            return asAuthorizedOccurrence(trx, tenant, user,
                await linkMaintenanceOccurrenceTicket(trx, tenant, user.user_id, current.occurrence_id, ticket_id));
        });
    } catch (error) { const expected = expectedAssetActionError(error); if (expected) return expected; throw error; }
});

export const completeOccurrence = withAuth(async (user, { tenant }, input: { occurrence_id: string; performed_at?: string; notes?: string; maintenance_data?: Record<string, unknown>; asset_id?: string }): Promise<AssetMaintenanceOccurrence | AssetActionError> => {
    const { knex } = await createTenantKnex();
    if (!await hasPermission(user, 'asset', 'update', knex)) return expectedAssetActionError(new Error('Permission denied: Cannot complete maintenance'))!;
    try {
        const next = await withTransaction(knex, async (trx) => {
            await getOccurrenceForMutation(trx, tenant, user as AssetAuthUser, input.occurrence_id);
            return asAuthorizedOccurrence(trx, tenant, user,
                await completeMaintenanceOccurrence(trx, tenant, user.user_id, input));
        });
        revalidatePath('/msp/assets/maintenance');
        return next;
    } catch (error) { const expected = expectedAssetActionError(error); if (expected) return expected; throw error; }
});

export const skipOccurrence = withAuth(async (user, { tenant }, occurrence_id: string, reason: string): Promise<AssetMaintenanceOccurrence | AssetActionError> => {
    const { knex } = await createTenantKnex();
    if (!reason.trim()) return expectedAssetActionError(new Error('A skip reason is required'))!;
    if (!await hasPermission(user, 'asset', 'update', knex)) return expectedAssetActionError(new Error('Permission denied: Cannot skip maintenance'))!;
    try {
        const next = await withTransaction(knex, async (trx) => {
            await getOccurrenceForMutation(trx, tenant, user as AssetAuthUser, occurrence_id);
            return asAuthorizedOccurrence(trx, tenant, user,
                await skipMaintenanceOccurrence(trx, tenant, user.user_id, occurrence_id, reason));
        });
        revalidatePath('/msp/assets/maintenance'); return next;
    } catch (error) { const expected = expectedAssetActionError(error); if (expected) return expected; throw error; }
});

export const setSchedulePaused = withAuth(async (user, { tenant }, schedule_id: string, paused: boolean): Promise<void | AssetActionError> => {
    const { knex } = await createTenantKnex();
    if (!await hasPermission(user, 'asset', 'update', knex)) return expectedAssetActionError(new Error('Permission denied: Cannot update maintenance schedule'))!;
    try {
        await withTransaction(knex, async (trx) => {
            const schedule = await tenantScopedTable(trx, 'asset_maintenance_schedules', tenant).where({ schedule_id }).forUpdate().first();
            if (!schedule) throw new Error('Maintenance schedule not found');
            await createAuthorizedAssetUpdateContextForUser(trx, tenant, user as AssetAuthUser, schedule.asset_id);
            await setMaintenanceSchedulePaused(trx, tenant, user.user_id, schedule_id, paused);
        });
        revalidatePath('/msp/assets/maintenance');
    } catch (error) { const expected = expectedAssetActionError(error); if (expected) return expected; throw error; }
});

export const listMaintenanceAssignableUsers = withAuth(async (user, { tenant }): Promise<{ user_id: string; first_name: string; last_name: string }[] | AssetActionError> => {
    const { knex } = await createTenantKnex();
    if (!await hasPermission(user, 'asset', 'read', knex)) return expectedAssetActionError(new Error('Permission denied: Cannot read assets'))!;
    try {
        return await withTransaction(knex, async (trx) => tenantScopedTable(trx, 'users', tenant)
            .where({ user_type: 'internal', is_inactive: false })
            .select('user_id', 'first_name', 'last_name')
            .orderBy(['first_name', 'last_name']));
    } catch (error) { const expected = expectedAssetActionError(error); if (expected) return expected; throw error; }
});

export const setOccurrenceTicketAssignee = withAuth(async (user, { tenant }, occurrence_id: string, assignee_user_id: string | null): Promise<void | AssetActionError> => {
    const { knex } = await createTenantKnex();
    if (!await hasPermission(user, 'asset', 'update', knex)) return expectedAssetActionError(new Error('Permission denied: Cannot update maintenance occurrence'))!;
    try {
        await withTransaction(knex, async (trx) => {
            const occurrence = await lockMaintenanceOccurrence(trx, tenant, occurrence_id);
            if (!occurrence.ticket_id) {
                await createAuthorizedAssetUpdateContextForUser(trx, tenant, user, occurrence.asset_id);
                throw new Error('Occurrence has no linked ticket to assign');
            }
            await authorizeAssetLinkedRecord(trx, tenant, user, {
                assetId: occurrence.asset_id, assetAction: 'update', entityType: 'ticket',
                entityId: occurrence.ticket_id, entityAction: 'update', ticketCheckedByWrite: true,
            });
            try {
                await setPrimaryTicketAssignee(trx, tenant, user, occurrence.ticket_id, assignee_user_id);
            } catch (error) {
                throw await explainTicketUpdateRefusal(trx, tenant, user, occurrence.ticket_id, error);
            }
        });
        revalidatePath('/msp/assets/maintenance');
    } catch (error) { const expected = expectedAssetActionError(error); if (expected) return expected; throw error; }
});

export const recordMaintenanceHistory = withAuth(async (user, { tenant }, data: CreateMaintenanceHistoryRequest): Promise<AssetMaintenanceHistory | AssetActionError> => {
    const { knex } = await createTenantKnex();

    // Check permission for asset updating (maintenance recording is considered an update operation)
    if (!await hasPermission(user, 'asset', 'update')) {
        return expectedAssetActionError(new Error('Permission denied: Cannot record maintenance history'))!;
    }

    try {
        // Validate the input data
        const validatedData = validateData(createMaintenanceHistorySchema, data);

        const history = await withTransaction(knex, async (trx: Knex.Transaction) => {
            const schedule = await tenantScopedTable(trx, 'asset_maintenance_schedules', tenant)
                .where({
                    schedule_id: validatedData.schedule_id
                })
                .select('schedule_id', 'asset_id', 'frequency', 'frequency_interval', 'schedule_config', 'schedule_name', 'maintenance_type')
                .first();

            if (!schedule) {
                throw new Error('Maintenance schedule not found');
            }

            if (schedule.asset_id !== validatedData.asset_id) {
                throw new Error('Maintenance history schedule does not belong to the provided asset');
            }

            await createAuthorizedAssetUpdateContextForUser(trx, tenant, user as AssetAuthUser, schedule.asset_id);

            // Record the maintenance history
            const [createdHistory] = await tenantScopedTable(trx, 'asset_maintenance_history', tenant)
                .insert({
                    tenant,
                    ...validatedData,
                    performed_by: user.user_id
                })
                .returning('*');

            // Update the schedule's last maintenance date and calculate next maintenance
            const [updatedSchedule] = await tenantScopedTable(trx, 'asset_maintenance_schedules', tenant)
                .where({
                    schedule_id: validatedData.schedule_id
                })
                .update({
                    last_maintenance: validatedData.performed_at,
                    next_maintenance: advanceMaintenanceDate(
                        validatedData.performed_at, schedule.frequency, schedule.frequency_interval, schedule.schedule_config
                    )
                })
                .returning('*');

            // Create next notification
            await tenantScopedTable(trx, 'asset_maintenance_notifications', tenant)
                .insert({
                    tenant,
                    schedule_id: updatedSchedule.schedule_id,
                    asset_id: updatedSchedule.asset_id,
                    notification_type: 'upcoming',
                    notification_date: updatedSchedule.next_maintenance,
                    notification_data: {
                        schedule_name: updatedSchedule.schedule_name,
                        maintenance_type: updatedSchedule.maintenance_type
                    }
                });

            return createdHistory;
        });

        revalidatePath('/assets');
        revalidatePath(`/assets/${data.asset_id}`);

        return validateData(assetMaintenanceHistorySchema, history) as AssetMaintenanceHistory;
    } catch (error) {
        console.error('Error recording maintenance history:', error);
        const expected = expectedAssetActionError(error);
        if (expected) return expected;
        throw error;
    }
});

// Maintenance Schedule Listing
export const getAssetMaintenanceSchedules = withAuth(async (user, { tenant }, asset_id: string): Promise<AssetMaintenanceSchedule[] | AssetActionError> => {
    const { knex } = await createTenantKnex();

    if (!await hasPermission(user, 'asset', 'read', knex)) {
        return expectedAssetActionError(new Error('Permission denied: Cannot read asset maintenance schedules'))!;
    }

    try {
        return await withTransaction(knex, async (trx: Knex.Transaction): Promise<AssetMaintenanceSchedule[]> => {
            await createAuthorizedAssetContextForUser(trx, tenant, user as AssetAuthUser, asset_id, 'read');

            const schedules = await tenantScopedTable(trx, 'asset_maintenance_schedules', tenant)
                .where({ asset_id })
                .orderBy('next_maintenance', 'asc')
                .select('*');

            // Transform Date objects to ISO strings
            return schedules.map((schedule: any) => ({
                ...schedule,
                next_maintenance: schedule.next_maintenance instanceof Date
                    ? schedule.next_maintenance.toISOString()
                    : schedule.next_maintenance,
                last_maintenance: schedule.last_maintenance instanceof Date
                    ? schedule.last_maintenance.toISOString()
                    : schedule.last_maintenance || undefined,
                created_at: schedule.created_at instanceof Date
                    ? schedule.created_at.toISOString()
                    : schedule.created_at,
                updated_at: schedule.updated_at instanceof Date
                    ? schedule.updated_at.toISOString()
                    : schedule.updated_at,
                description: schedule.description || undefined
            })) as AssetMaintenanceSchedule[];
        });
    } catch (error) {
        console.error('Error getting asset maintenance schedules:', error);
        const expected = expectedAssetActionError(error);
        if (expected) return expected;
        throw error;
    }
});

// Reporting Functions
export const getAssetMaintenanceReport = withAuth(async (user, { tenant }, asset_id: string): Promise<AssetMaintenanceReport | AssetActionError> => {
    const { knex } = await createTenantKnex();

    if (!await hasPermission(user, 'asset', 'read', knex)) {
        return expectedAssetActionError(new Error('Permission denied: Cannot read asset maintenance reports'))!;
    }

    try {
        return await withTransaction(knex, async (trx: Knex.Transaction): Promise<AssetMaintenanceReport> => {
            const { decision } = await createAuthorizedAssetReadContextForUser(trx, tenant, user as AssetAuthUser, asset_id);
            const report = await fetchAssetMaintenanceReport(trx, tenant, asset_id);
            return projectAssetMaintenanceReport(report, decision.redactedFields);
        });
    } catch (error) {
        console.error('Error getting asset maintenance report:', error);
        const expected = expectedAssetActionError(error);
        if (expected) return expected;
        throw error;
    }
});

export const getAssetHistory = withAuth(async (user, { tenant }, asset_id: string): Promise<AssetHistory[] | AssetActionError> => {
    const { knex } = await createTenantKnex();

    try {
        return await withTransaction(knex, async (trx: Knex.Transaction): Promise<AssetHistory[]> => {
            if (!await hasPermission(user, 'asset', 'read', trx)) {
                throw new Error('Permission denied: Cannot read asset history');
            }

            const { decision } = await createAuthorizedAssetReadContextForUser(trx, tenant, user as AssetAuthUser, asset_id);
            const history = await fetchAssetHistory(trx, tenant, asset_id);
            return history.map((entry) => ({
                ...entry,
                changes: projectAssetReadFields({ changes: entry.changes }, decision.redactedFields).changes,
            }));
        });
    } catch (error) {
        console.error('Error getting asset history:', error);
        const expected = expectedAssetActionError(error);
        if (expected) return expected;
        throw error;
    }
});

type RawLinkedTicket = {
    entity_id: string;
    relationship_type?: string | null;
    linked_at: string | Date;
    ticket_id: string | null;
    entered_by?: string | null;
    assigned_to?: string | null;
    assigned_team_id?: string | null;
    client_id?: string | null;
    board_id?: string | null;
    title: string | null;
    status_id: string | null;
    status_name: string | null;
    priority_id: string | null;
    priority_name: string | null;
    updated_at: string | Date | null;
    assigned_first_name?: string | null;
    assigned_last_name?: string | null;
    client_name?: string | null;
};

export const getAssetLinkedTickets = withAuth(async (user, { tenant }, asset_id: string): Promise<AssetTicketSummary[] | AssetActionError> => {
    const { knex } = await createTenantKnex();

    try {
        return await withTransaction(knex, async (trx: Knex.Transaction): Promise<AssetTicketSummary[]> => {
            if (!await hasPermission(user, 'ticket', 'read', trx)) {
                throw new Error('Permission denied: Cannot read linked tickets');
            }

            const { context } = await createAuthorizedAssetContextForUser(trx, tenant, user as AssetAuthUser, asset_id, 'read');

            return fetchAssetLinkedTickets(trx, tenant, asset_id, context);
        });
    } catch (error) {
        console.error('Error getting asset linked tickets:', error);
        const expected = expectedAssetActionError(error);
        if (expected) return expected;
        throw error;
    }
});

export const getClientMaintenanceSummary = withAuth(async (user, { tenant }, client_id: string): Promise<ClientMaintenanceSummary | AssetActionError> => {
    const { knex } = await createTenantKnex();

    // Check permission for asset reading
    if (!await hasPermission(user, 'asset', 'read')) {
        return expectedAssetActionError(new Error('Permission denied: Cannot read client maintenance summaries'))!;
    }

    try {
        return await withTransaction(knex, async (trx: Knex.Transaction): Promise<ClientMaintenanceSummary> => {
            const context = await createAssetReadAuthorizationContext(trx, tenant, user as AssetAuthUser);
            const authorizedAssetIds = await getAuthorizedAssetIdsForClient(trx, tenant, context, client_id);

            if (authorizedAssetIds.length === 0) {
                const clientAssetCount = await countAssetsForClient(trx, tenant, client_id);
                if (clientAssetCount > 0) {
                    throw new Error('Permission denied: Cannot read client maintenance summaries');
                }
            }

            return getClientMaintenanceSummaryForTenant(trx, tenant, client_id, authorizedAssetIds);
        });
    } catch (error) {
        console.error('Error getting client maintenance summary:', error);
        const expected = expectedAssetActionError(error);
        if (expected) return expected;
        throw error;
    }
});

function projectAssetMaintenanceReport(
    report: AssetMaintenanceReport,
    redactedFields: readonly string[]
): AssetMaintenanceReport {
    const projected = projectAssetReadFields({ maintenanceReport: report }, redactedFields).maintenanceReport;
    return {
        ...projected,
        maintenance_history: projectAssetReadFields(
            { changes: projected.maintenance_history }, redactedFields
        ).changes,
    };
}

async function fetchAssetMaintenanceReport(
    db: Knex | Knex.Transaction,
    tenant: string,
    asset_id: string
): Promise<AssetMaintenanceReport> {
    const asset = await tenantScopedTable(db, 'assets', tenant)
        .where({ asset_id })
        .first();

    if (!asset) {
        throw new Error('Asset not found');
    }

    const stats = await tenantScopedTable(db, 'asset_maintenance_schedules', tenant)
        .where({ asset_id })
        .select(
            db.raw('COUNT(*) as total_schedules'),
            db.raw('SUM(CASE WHEN is_active THEN 1 ELSE 0 END) as active_schedules'),
            db.raw(`TO_CHAR(MAX(last_maintenance), 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as last_maintenance`),
            db.raw(`TO_CHAR(MIN(next_maintenance), 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as next_maintenance`)
        )
        .first() as unknown as { total_schedules: string; active_schedules: string; last_maintenance: string | null; next_maintenance: string | null } | undefined;

    const historyQuery = tenantScopedTable(db, 'asset_maintenance_history as h', tenant)
        .where({ 'h.asset_id': asset_id })
        .select(
            'h.*',
            db.raw("NULLIF(CONCAT_WS(' ', performed_by_user.first_name, performed_by_user.last_name), '') as performed_by_name")
        )
        .orderBy('h.performed_at', 'desc');
    tenantDb(db, tenant).tenantJoin(historyQuery, 'users as performed_by_user', 'h.performed_by', 'performed_by_user.user_id', { type: 'left' });
    const history = await historyQuery;

    const completed = await tenantScopedTable(db, 'asset_maintenance_history', tenant)
        .where({ asset_id })
        .count('* as count')
        .first();

    const scheduled = await tenantScopedTable(db, 'asset_maintenance_schedules', tenant)
        .where({ asset_id })
        .sum('frequency_interval as sum')
        .first();

    const upcomingCount = await tenantScopedTable(db, 'asset_maintenance_notifications', tenant)
        .where({ asset_id, is_sent: false })
        .count('* as count')
        .first()
        .then(result => Number(result?.count || 0));

    const completedCount = completed?.count ? Number(completed.count) : 0;
    const scheduledSum = scheduled?.sum ? Number(scheduled.sum) : 0;
    // Clamp: ad-hoc and corrective runs are counted as completed but were never
    // scheduled, so an unbounded ratio reports things like "133% compliant".
    const compliance_rate = scheduledSum > 0
      ? Math.min(100, (completedCount / scheduledSum) * 100)
      : 100;

    const report = {
        asset_id,
        asset_name: asset.name,
        total_schedules: Number(stats?.total_schedules || 0),
        active_schedules: Number(stats?.active_schedules || 0),
        completed_maintenances: completedCount,
        upcoming_maintenances: upcomingCount,
        last_maintenance: stats?.last_maintenance || undefined,
        next_maintenance: stats?.next_maintenance || undefined,
        compliance_rate,
        maintenance_history: history.map((record: any): AssetMaintenanceHistory => ({
            ...record,
            notes: record.description ?? record.notes,
            performed_at: typeof record.performed_at === 'string'
                ? record.performed_at
                : new Date(record.performed_at).toISOString(),
            created_at: typeof record.created_at === 'string'
                ? record.created_at
                : record.created_at instanceof Date
                    ? record.created_at.toISOString()
                    : new Date(record.created_at).toISOString()
        }))
    };

    return validateData(assetMaintenanceReportSchema, report) as AssetMaintenanceReport;
}

async function fetchAssetHistory(
    db: Knex | Knex.Transaction,
    tenant: string,
    asset_id: string,
    closedFields: readonly string[] = []
): Promise<AssetHistory[]> {
    const historyQuery = tenantScopedTable(db, 'asset_history as ah', tenant);
    tenantDb(db, tenant).tenantJoin(historyQuery, 'users as u', 'ah.changed_by', 'u.user_id', { type: 'left' });
    const history = await historyQuery
        .where({ 'ah.asset_id': asset_id })
        .select(
            'ah.*',
            db.raw("CONCAT(COALESCE(u.first_name, ''), ' ', COALESCE(u.last_name, '')) as changed_by_name")
        )
        // `changes` records the fields an update carried, so a closed field's old and new values are dropped in SQL.
        .modify((query: Knex.QueryBuilder) => {
            if (closedFields.length > 0) query.select(db.raw('ah.changes - ?::text[] as changes', [[...closedFields]]));
        })
        .orderBy('ah.changed_at', 'desc');

    return history.map((record: any): AssetHistory => ({
        tenant: record.tenant,
        history_id: record.history_id,
        asset_id: record.asset_id,
        changed_by: record.changed_by,
        changed_by_name: record.changed_by_name?.trim() || undefined,
        change_type: record.change_type,
        changes: record.changes,
        changed_at: typeof record.changed_at === 'string'
            ? record.changed_at
            : new Date(record.changed_at).toISOString()
    }));
}

async function fetchAssetLinkedTickets(
    db: Knex | Knex.Transaction,
    tenant: string,
    asset_id: string,
    authorizationContext?: AssetReadAuthorizationContext
): Promise<AssetTicketSummary[]> {
    const tenantFacade = tenantDb(db, tenant);
    const ticketQuery = tenantScopedTable(db, 'asset_associations as aa', tenant);
    tenantFacade.tenantJoin(ticketQuery, 'tickets as t', 'aa.entity_id', 't.ticket_id', { type: 'left' });
    tenantFacade.tenantJoin(ticketQuery, 'statuses as s', 't.status_id', 's.status_id', { type: 'left' });
    tenantFacade.tenantJoin(ticketQuery, 'priorities as p', 't.priority_id', 'p.priority_id', { type: 'left' });
    tenantFacade.tenantJoin(ticketQuery, 'users as u', 't.assigned_to', 'u.user_id', { type: 'left' });
    tenantFacade.tenantJoin(ticketQuery, 'clients as c', 't.client_id', 'c.client_id', { type: 'left' });
    const rows = await ticketQuery
        .where({
            'aa.asset_id': asset_id,
            'aa.entity_type': 'ticket'
        })
        .orderBy('aa.created_at', 'desc')
        .select<RawLinkedTicket[]>(
            'aa.entity_id',
            'aa.relationship_type',
            'aa.created_at as linked_at',
            't.ticket_id',
            't.entered_by',
            't.assigned_to',
            't.assigned_team_id',
            't.client_id',
            't.board_id',
            't.title',
            't.status_id',
            's.name as status_name',
            't.priority_id',
            'p.priority_name',
            't.updated_at',
            'u.first_name as assigned_first_name',
            'u.last_name as assigned_last_name',
            'c.client_name'
        );

    const rowsAfterIntersection = authorizationContext
        ? (await Promise.all(rows.map(async (row) => {
            if (!row.ticket_id) {
                return null;
            }

            const decision = await authorizationContext.authorizationKernel.authorizeResource({
                subject: authorizationContext.subject,
                resource: { type: 'ticket', action: 'read', id: row.ticket_id },
                record: {
                    id: row.ticket_id,
                    ownerUserId: row.entered_by ?? null,
                    assignedUserIds: row.assigned_to ? [row.assigned_to] : [],
                    clientId: row.client_id ?? null,
                    boardId: row.board_id ?? undefined,
                    teamIds: row.assigned_team_id ? [row.assigned_team_id] : [],
                    statusId: row.status_id,
                },
                requestCache: authorizationContext.requestCache,
                knex: db as Knex.Transaction,
            });

            return decision.allowed ? row : null;
        }))).filter((row): row is RawLinkedTicket => Boolean(row))
        : rows;

    return rowsAfterIntersection.map((row): AssetTicketSummary => {
        const ticketId = row.ticket_id || row.entity_id;
        const assigned_to_name = [row.assigned_first_name, row.assigned_last_name]
            .filter(Boolean)
            .join(' ')
            .trim();

        return {
            ticket_id: ticketId,
            title: row.title || 'Linked ticket unavailable',
            status_id: row.status_id || 'unknown',
            status_name: row.status_name || 'Unknown',
            priority_id: row.priority_id || undefined,
            priority_name: row.priority_name || undefined,
            linked_at: typeof row.linked_at === 'string'
                ? row.linked_at
                : row.linked_at.toISOString(),
            updated_at: row.updated_at
                ? (row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at)
                : undefined,
            client_name: row.client_name || undefined,
            assigned_to_name: assigned_to_name.length > 0 ? assigned_to_name : undefined,
            relationship_type: row.relationship_type || undefined
        };
    });
}

async function fetchAssetDocuments(
    db: Knex | Knex.Transaction,
    tenant: string,
    asset_id: string,
    asset_client_id: string | null,
    limit = 15,
    authorizationContext?: AssetReadAuthorizationContext
): Promise<IDocument[]> {
    const documentQuery = tenantScopedTable(db, 'documents', tenant);
    const tenantFacade = tenantDb(db, tenant);
    tenantFacade.tenantJoin(documentQuery, 'document_associations', 'documents.document_id', 'document_associations.document_id');
    tenantFacade.tenantJoin(documentQuery, 'users', 'documents.created_by', 'users.user_id', { type: 'left' });
    const records = await documentQuery
        .where('document_associations.entity_id', asset_id)
        .andWhere('document_associations.entity_type', 'asset')
        .orderBy('documents.updated_at', 'desc')
        .limit(limit)
        .select(
            'documents.*',
            db.raw("CONCAT(users.first_name, ' ', users.last_name) as created_by_full_name")
        );

    // The document's client linkage in this view is the asset's owning client
    // (we already filtered to documents associated with this asset). `documents`
    // has no `client_id` column of its own, so without this the kernel always
    // saw clientId=null and portal users from the asset's client failed
    // `same_client`.
    const recordsAfterIntersection = authorizationContext
        ? (await Promise.all(records.map(async (record: any) => {
            const decision = await authorizationContext.authorizationKernel.authorizeResource({
                subject: authorizationContext.subject,
                resource: { type: 'document', action: 'read', id: record.document_id },
                record: {
                    id: record.document_id,
                    ownerUserId: record.created_by ?? null,
                    clientId: asset_client_id,
                    is_client_visible: record.is_client_visible === true,
                },
                requestCache: authorizationContext.requestCache,
                knex: db as Knex.Transaction,
            });

            return decision.allowed ? record : null;
        }))).filter((record): record is any => Boolean(record))
        : records;

    return recordsAfterIntersection.map((record: any) => ({
        document_id: record.document_id,
        document_name: record.document_name,
        type_id: record.type_id,
        shared_type_id: record.shared_type_id,
        user_id: record.created_by,
        order_number: record.order_number || 0,
        created_by: record.created_by,
        tenant: record.tenant,
        file_id: record.file_id,
        storage_path: record.storage_path,
        mime_type: record.mime_type,
        file_size: record.file_size,
        created_by_full_name: record.created_by_full_name,
        entered_at: record.entered_at,
        updated_at: record.updated_at
    }));
}

async function countAssetsForClient(
    db: Knex | Knex.Transaction,
    tenant: string,
    client_id: string
): Promise<number> {
    const result = await tenantScopedTable(db, 'assets', tenant)
        .where({ client_id })
        .count<{ count: string }>('asset_id as count')
        .first();

    return Number(result?.count || 0);
}

async function getClientMaintenanceSummaryForTenant(
    db: Knex | Knex.Transaction,
    tenant: string,
    client_id: string,
    authorizedAssetIds?: string[]
): Promise<ClientMaintenanceSummary> {
    const client = await tenantScopedTable(db, 'clients', tenant)
        .where({ client_id })
        .first();

    if (!client) {
        throw new Error('Client not found');
    }

    const clientAssetIds = authorizedAssetIds !== undefined
        ? authorizedAssetIds
        : await tenantScopedTable(db, 'assets', tenant)
            .where({ client_id })
            .pluck<string[]>('asset_id');

    if (clientAssetIds.length === 0) {
        return validateData(clientMaintenanceSummarySchema, {
            client_id,
            client_name: client.client_name,
            total_assets: 0,
            assets_with_maintenance: 0,
            total_schedules: 0,
            overdue_maintenances: 0,
            upcoming_maintenances: 0,
            compliance_rate: 100,
            maintenance_by_type: {},
        }) as ClientMaintenanceSummary;
    }

    const assetStatsQuery = tenantScopedTable(db, 'assets', tenant)
        .where({ client_id })
        .whereIn('assets.asset_id', clientAssetIds)
        .select(
            db.raw('COUNT(DISTINCT assets.asset_id) as total_assets'),
            db.raw(`
                COUNT(DISTINCT CASE
                    WHEN asset_maintenance_schedules.asset_id IS NOT NULL
                    THEN assets.asset_id
                END) as assets_with_maintenance
            `)
        );
    tenantDb(db, tenant).tenantJoin(
        assetStatsQuery,
        'asset_maintenance_schedules',
        'assets.asset_id',
        'asset_maintenance_schedules.asset_id',
        { type: 'left' }
    );
    const assetStats = await assetStatsQuery
        .first() as unknown as { total_assets: string; assets_with_maintenance: string } | undefined;

    const maintenanceStats = await tenantScopedTable(db, 'asset_maintenance_schedules', tenant)
        .whereIn('asset_id', clientAssetIds)
        .select(
            db.raw('COUNT(*) as total_schedules'),
            db.raw(`
                COUNT(CASE
                    WHEN next_maintenance < NOW() AND is_active
                    THEN 1
                END) as overdue_maintenances
            `),
            db.raw(`
                COUNT(CASE
                    WHEN next_maintenance > NOW() AND is_active
                    THEN 1
                END) as upcoming_maintenances
            `)
        )
        .first() as unknown as { total_schedules: string; overdue_maintenances: string; upcoming_maintenances: string } | undefined;

    const typeBreakdown = await tenantScopedTable(db, 'asset_maintenance_schedules', tenant)
        .whereIn('asset_id', clientAssetIds)
        .select('maintenance_type')
        .count('* as count')
        .groupBy('maintenance_type')
        .then((results: Array<{ maintenance_type: string; count: string | number }>) =>
            results.reduce((acc: Record<string, number>, { maintenance_type, count }) => ({
                ...acc,
                [maintenance_type]: Number(count)
            }), {} as Record<string, number>)
        );

    const completed = await tenantScopedTable(db, 'asset_maintenance_history', tenant)
        .whereIn('asset_id', clientAssetIds)
        .count('* as count')
        .first();

    const scheduled = await tenantScopedTable(db, 'asset_maintenance_schedules', tenant)
        .whereIn('asset_id', clientAssetIds)
        .sum('frequency_interval as sum')
        .first();

    const completedCount = completed?.count ? Number(completed.count) : 0;
    const scheduledSum = scheduled?.sum ? Number(scheduled.sum) : 0;
    // Clamp: ad-hoc and corrective runs are counted as completed but were never
    // scheduled, so an unbounded ratio reports things like "133% compliant".
    const compliance_rate = scheduledSum > 0
      ? Math.min(100, (completedCount / scheduledSum) * 100)
      : 100;

    const summary = {
        client_id,
        client_name: client.client_name,
        total_assets: Number(assetStats?.total_assets || 0),
        assets_with_maintenance: Number(assetStats?.assets_with_maintenance || 0),
        total_schedules: Number(maintenanceStats?.total_schedules || 0),
        overdue_maintenances: Number(maintenanceStats?.overdue_maintenances || 0),
        upcoming_maintenances: Number(maintenanceStats?.upcoming_maintenances || 0),
        compliance_rate,
        maintenance_by_type: typeBreakdown || {}
    };

    return validateData(clientMaintenanceSummarySchema, summary) as ClientMaintenanceSummary;
}

export const getClientMaintenanceSummaries = withAuth(async (user, { tenant }, client_ids: string[]): Promise<Record<string, ClientMaintenanceSummary> | AssetActionError> => {
    if (client_ids.length === 0) {
        return {};
    }

    const { knex } = await createTenantKnex();

    if (!await hasPermission(user, 'asset', 'read')) {
        return expectedAssetActionError(new Error('Permission denied: Cannot read client maintenance summaries'))!;
    }

    try {
        return await withTransaction(knex, async (trx: Knex.Transaction): Promise<Record<string, ClientMaintenanceSummary>> => {
            const context = await createAssetReadAuthorizationContext(trx, tenant, user as AssetAuthUser);
            const entries = await Promise.all(
                client_ids.map(async (clientId) => {
                    try {
                        const authorizedAssetIds = await getAuthorizedAssetIdsForClient(trx, tenant, context, clientId);
                        if (authorizedAssetIds.length === 0) {
                            const clientAssetCount = await countAssetsForClient(trx, tenant, clientId);
                            if (clientAssetCount > 0) {
                                return null;
                            }
                        }
                        const summary = await getClientMaintenanceSummaryForTenant(trx, tenant, clientId, authorizedAssetIds);
                        return [clientId, summary] as const;
                    } catch (error) {
                        console.error('Failed to load maintenance summary for client', clientId, error);
                        return null;
                    }
                })
            );

            return entries.reduce<Record<string, ClientMaintenanceSummary>>((acc, entry) => {
                if (entry) {
                    acc[entry[0]] = entry[1];
                }
                return acc;
            }, {});
        });
    } catch (error) {
        console.error('Error getting client maintenance summaries:', error);
        const expected = expectedAssetActionError(error);
        if (expected) return expected;
        throw error;
    }
});

// Asset Association Functions
// Update only the map callback in listEntityAssets function
export const listEntityAssets = withAuth(async (user, { tenant }, entity_id: string, entity_type: 'ticket' | 'project'): Promise<Asset[] | AssetActionError> => {
    const { knex } = await createTenantKnex();

    // Check permission for asset reading
    if (!await hasPermission(user, 'asset', 'read')) {
        return expectedAssetActionError(new Error('Permission denied: Cannot read asset associations'))!;
    }

    try {
        return await withTransaction(knex, async (trx: Knex.Transaction): Promise<Asset[]> => {
            const context = await createAssetReadAuthorizationContext(trx, tenant, user as AssetAuthUser);

            // Get asset associations
            const associations = await tenantScopedTable(trx, 'asset_associations', tenant)
                .where({
                    entity_id,
                    entity_type
                })
                .select('asset_id', 'created_at')
                .orderBy([{ column: 'created_at', order: 'desc' }, { column: 'asset_id', order: 'asc' }]);

            const candidateAssetIds = associations.map((association: { asset_id: string }) => association.asset_id);
            const uniqueAssetIds: string[] = Array.from(new Set<string>(candidateAssetIds));
            if (uniqueAssetIds.length === 0) {
                return [];
            }

            const candidateAssets = await tenantScopedTable(trx, 'assets', tenant)
                .whereIn('asset_id' as any, uniqueAssetIds)
                .select('asset_id', 'client_id') as AssetAuthorizationInput[];

            const decisions = await Promise.all(
                candidateAssets.map((asset) => authorizeAssetReadDecision(trx, tenant, context, asset))
            );

            // Newest association first, so the panel's collapsed rows include a just-received item.
            const decisionsByAssetId = new Map<string, Awaited<ReturnType<typeof authorizeAssetReadDecision>>>();
            candidateAssets.forEach((asset, index) => {
                const decision = decisions[index];
                if (decision?.allowed && projectReadableRecord('asset', asset, decision.redactedFields)) {
                    decisionsByAssetId.set(asset.asset_id, decision);
                }
            });
            const authorizedAssetIds = orderEntityAssetIds(
                associations as EntityAssociationRow[],
                [...decisionsByAssetId.keys()]
            );

            if (authorizedAssetIds.length === 0) {
                return [];
            }

            const assets = await Promise.all(
                authorizedAssetIds.map(async (authorizedAssetId): Promise<Asset> =>
                    projectAssetReadFields(
                        formatAssetForOutput(await getAssetWithExtensions(trx, tenant, authorizedAssetId, user as AssetAuthUser, false, assetClosedFields(context.subject))),
                        decisionsByAssetId.get(authorizedAssetId)?.redactedFields
                    )
                )
            );

            return assets;
        });
    } catch (error) {
        console.error('Error listing entity assets:', error);
        const expected = expectedAssetActionError(error);
        if (expected) return expected;
        throw error;
    }
});

/**
 * Writes one asset association and tells the world about it. The caller has already decided that the actor may:
 * `authorize` runs first inside the write transaction, so a refusal writes nothing. Shared by
 * `createAssetAssociation` (the MSP path, authorized as an asset update) and `linkAssetToTicket` (a ticket
 * link, authorized from the asset read and the ticket), so the row, the event and the revalidation stay one thing.
 */
async function persistAssetAssociation(
    knex: Knex,
    tenant: string,
    user: { user_id: string },
    data: { asset_id: string; entity_id: string; entity_type: 'ticket' | 'project'; relationship_type: string },
    authorize: (trx: Knex.Transaction) => Promise<void>
): Promise<AssetAssociation> {
    const association = await withTransaction(knex, async (trx: Knex.Transaction) => {
        await authorize(trx);

        // Create the association
        const [createdAssociation] = await tenantScopedTable(trx, 'asset_associations', tenant)
            .insert({
                tenant,
                ...data,
                created_by: user.user_id,
                created_at: trx.fn.now()
            })
            .returning('*');

        const occurredAt = new Date().toISOString();
        registerAfterCommit(trx, () => publishWorkflowEvent({
            eventType: 'ASSET_ASSIGNED',
            payload: buildAssetAssignedPayload({
                assetId: data.asset_id,
                newOwnerType: data.entity_type,
                newOwnerId: data.entity_id,
                assignedAt: occurredAt,
            }),
            ctx: {
                tenantId: tenant,
                occurredAt,
                actor: { actorType: 'USER', actorUserId: user.user_id },
            },
        }), 'ASSET_ASSIGNED');

        return createdAssociation;
    });

    // Revalidate paths
    revalidatePath('/assets');
    revalidatePath(`/assets/${data.asset_id}`);
    if (data.entity_type === 'ticket') {
        revalidatePath(`/tickets/${data.entity_id}`);
    } else {
        revalidatePath(`/projects/${data.entity_id}`);
    }

    // Convert Date to ISO string for schema validation
    const sanitizedAssociation = {
        ...association,
        created_at: association.created_at instanceof Date
            ? association.created_at.toISOString()
            : association.created_at
    };

    return validateData(assetAssociationSchema, sanitizedAssociation) as AssetAssociation;
}

export const createAssetAssociation = withAuth(async (user, { tenant }, data: CreateAssetAssociationRequest): Promise<AssetAssociation | AssetActionError> => {
    const { knex } = await createTenantKnex();

    // Check permission for asset updating (associations are considered update operations)
    if (!await hasPermission(user, 'asset', 'update')) {
        return expectedAssetActionError(new Error('Permission denied: Cannot create asset associations'))!;
    }

    try {
        // Validate the input data
        const validatedData = validateData(createAssetAssociationSchema, data);

        return await persistAssetAssociation(knex, tenant, user, validatedData, async (trx) => {
            // Ticket asset links are for internal users, and stay within one client.
            if (validatedData.entity_type === 'ticket' && user.user_type !== 'internal') {
                throw new Error('Permission denied: Cannot create asset associations');
            }
            await authorizeAssetLinkedRecord(trx, tenant, user, {
                assetId: validatedData.asset_id, assetAction: 'update', entityType: validatedData.entity_type,
                entityId: validatedData.entity_id, entityAction: 'update',
            });
            // Compared only after both records are authorized, so a mismatch reveals nothing hidden.
            if (validatedData.entity_type === 'ticket') {
                const asset = await tenantScopedTable(trx, 'assets', tenant)
                    .where({ asset_id: validatedData.asset_id })
                    .first('client_id');
                const ticket = await tenantScopedTable(trx, 'tickets', tenant)
                    .where({ ticket_id: validatedData.entity_id })
                    .first('client_id');
                if (!ticket?.client_id || !asset?.client_id || ticket.client_id !== asset.client_id) {
                    throw new Error('Asset does not belong to the ticket\'s client');
                }
            }
        });
    } catch (error) {
        console.error('Error creating asset association:', error);
        const expected = expectedAssetActionError(error);
        if (expected) return expected;
        throw error;
    }
});

/**
 * Links an asset to a ticket for someone who may read the asset and work the ticket, without being able to edit
 * the asset: a seat technician linking their own client's device to a ticket on a board in their scope.
 *
 * Authority comes from two decisions the kernel already makes, so the seat policy needs no grant of its own
 * (a grant would have to be `asset:update`, which would open every asset write to the seat):
 *   - the asset: `asset:read`, which for a seat subject is own-client only. An asset the subject may not read
 *     answers 'Asset not found', as everywhere else on the asset surface;
 *   - the ticket: `ticket:update`, which for a seat subject is own-client and in-scope board, and which the
 *     kernel only grants for a ticket the subject may read. A hidden ticket answers 'Ticket not found'.
 * The link is a change to the ticket (it gains a linked device), which is why the ticket side asks for update.
 * Behind `co-managed-seat`: with the capability not admitted nothing is linked and nothing is revealed.
 * LEVERAGE: pattern ticket-asset-association-insert — same asset_associations row as linkAssetsToNewTicket and TicketService.linkAsset
 */
export const linkAssetToTicket = withAuth(async (
    user,
    { tenant },
    data: { asset_id: string; ticket_id: string; relationship_type?: string }
): Promise<AssetAssociation | AssetActionError> => {
    const { knex } = await createTenantKnex();

    try {
        if (!(await admitsCapability('co-managed-seat', tenant)).admitted) {
            throw new Error('Asset not found');
        }
        const validated = validateData(createAssetAssociationSchema, {
            asset_id: data.asset_id,
            entity_id: data.ticket_id,
            entity_type: 'ticket',
            relationship_type: data.relationship_type ?? 'affected',
        });

        return await persistAssetAssociation(knex, tenant, user, validated, async (trx) => {
            if (!await hasPermission(user, 'asset', 'read', trx) || !await hasPermission(user, 'ticket', 'update', trx)) {
                throw new Error('Permission denied: Cannot link assets to tickets');
            }
            await authorizeAssetLinkedRecord(trx, tenant, user, {
                assetId: validated.asset_id, assetAction: 'read', entityType: 'ticket',
                entityId: validated.entity_id, entityAction: 'update',
            });
            const existing = await tenantScopedTable(trx, 'asset_associations', tenant)
                .where({ asset_id: validated.asset_id, entity_id: validated.entity_id, entity_type: 'ticket' })
                .first('asset_id');
            if (existing) throw new Error('Asset is already linked to this ticket');
        });
    } catch (error) {
        const expected = expectedAssetActionError(error);
        if (expected) return expected;
        throw error;
    }
});

/**
 * Removes one asset association. The linked ticket or project always needs its record-level update decision.
 * `asset:delete` then decides the asset side. Without it, an internal user may still unlink an asset from a ticket
 * they work: `ticket:update` plus the record-level read of the asset, as `linkAssetToTicket` decides the link. Ticket
 * staff need this to move a ticket to another client, which is refused while the old client's assets are linked.
 */
export const removeAssetAssociation = withAuth(async (
    user,
    { tenant },
    asset_id: string,
    entity_id: string,
    entity_type: 'ticket' | 'project'
): Promise<void | AssetActionError> => {
    const { knex } = await createTenantKnex();

    try {
        const announce = await withTransaction(knex, async (trx: Knex.Transaction) => {
            const mayDeleteAssets = await hasPermission(user, 'asset', 'delete', trx);
            if (!mayDeleteAssets && (entity_type !== 'ticket' || user.user_type !== 'internal'
                || !await hasPermission(user, 'asset', 'read', trx)
                || !await hasPermission(user, 'ticket', 'update', trx))) {
                throw removeLinkDenied('Permission denied: Cannot remove asset associations');
            }
            await authorizeAssetLinkedRecord(trx, tenant, user, {
                assetId: asset_id, assetAction: mayDeleteAssets ? 'delete' : 'read', entityType: entity_type,
                entityId: entity_id, entityAction: 'update',
            });

            const removed = await tenantScopedTable(trx, 'asset_associations', tenant)
                .where({
                    asset_id,
                    entity_id,
                    entity_type
                })
                .delete();
            // Without `asset:delete`, a link that was not there announces nothing.
            return mayDeleteAssets || removed > 0;
        });
        if (!announce) return;

        const occurredAt = new Date().toISOString();
        await publishWorkflowEvent({
            eventType: 'ASSET_UNASSIGNED',
            payload: buildAssetUnassignedPayload({
                assetId: asset_id,
                previousOwnerType: entity_type,
                previousOwnerId: entity_id,
                unassignedAt: occurredAt,
                reason: 'manual_detach',
            }),
            ctx: {
                tenantId: tenant,
                occurredAt,
                actor: { actorType: 'USER', actorUserId: user.user_id },
            },
        });

        // Revalidate paths
        revalidatePath('/assets');
        revalidatePath(`/assets/${asset_id}`);
        if (entity_type === 'ticket') {
            revalidatePath(`/tickets/${entity_id}`);
        } else {
            revalidatePath(`/projects/${entity_id}`);
        }
    } catch (error) {
        console.error('Error removing asset association:', error);
        const expected = expectedAssetActionError(error);
        if (expected) return expected;
        throw error;
    }
});

export const getAssetSummaryMetrics = withAuth(async (user, { tenant }, asset_id: string): Promise<AssetSummaryMetrics | AssetActionError> => {
    const { knex } = await createTenantKnex();
    if (!await hasPermission(user, 'asset', 'read', knex)) {
        return expectedAssetActionError(new Error('Permission denied: Cannot read assets'))!;
    }
    try {
        return await withTransaction(knex, async (trx: Knex.Transaction): Promise<AssetSummaryMetrics> => {
            const context = await createAssetReadAuthorizationContext(trx, tenant, user);
            const asset = await resolveAssetAuthorizationInputById(trx, tenant, asset_id);
            const decision = await authorizeAssetReadDecision(trx, tenant, context, asset);
            if (!decision.allowed) throw new Error('Asset not found');

            const facts = await loadAssetSummaryFacts(trx, tenant, asset_id);
            const authorizeTicket = await createAssetLinkedTicketReader(trx, tenant, user);
            const tickets = await loadAssetSummaryTickets(trx, tenant, asset_id);
            let count = 0;
            for (const ticket of tickets) {
                const ticketDecision = await authorizeTicket(ticket as Parameters<typeof authorizeTicket>[0]);
                const projected = ticketDecision && projectReadableRecord('ticket', {
                    ticket_id: ticket.ticket_id, is_closed: ticket.status_is_closed,
                }, ticketDecision.redactedFields);
                if (projected?.is_closed === false) count++;
            }
            const summary = projectRecordByRedactions(
                decision.redactedFields ?? [], calculateAssetSummaryMetrics(facts, count), assetSummaryRecordSource(facts.asset.asset_type)
            );
            if (!summary) throw new Error('Asset not found');
            return summary as AssetSummaryMetrics;
        });
    } catch (error) {
        console.error('Error getting asset summary metrics:', error);
        const expected = expectedAssetActionError(error);
        if (expected) return expected;
        throw error;
    }
});

/** Transactional creation shared with background migration workers. */
export async function createAssetInTransaction(
    trx: Knex.Transaction, tenant: string, actorUserId: string, data: CreateAssetInput,
    options?: { requireCustomAttributes?: boolean; assignmentSource?: AssetAssignmentSource },
    hooks?: AssetCreateHooks
): Promise<Asset> {
    return createAssetCore(trx, tenant, actorUserId, data, options, hooks);
}
