import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const readActionSource = () => readFileSync(path.resolve(__dirname, 'assetActions.ts'), 'utf8').replace(/\r\n/g, '\n');

describe('asset authorization kernel contracts', () => {
  const source = readActionSource();

  it('T021: keeps selected asset surfaces on shared kernel with baseline + bundle narrowing composition', () => {
    expect(source).toContain('async function resolveAssetAuthorizationRecords(');
    expect(source).toContain('const createAssetReadAuthorizationContext = createSharedAssetReadContext;');
    expect(source).toContain('async function authorizeAssetReadDecision(');
    expect(source).toContain('async function assertAssetReadAllowed(');
    expect(source).toContain('export const getAsset = withAuth(async (user, { tenant }, asset_id: string)');
    expect(source).toContain('export const getAssetDetailBundle = withAuth(async (user, { tenant }, asset_id: string)');
    expect(source).toContain('export const listAssets = withAuth(async (user, { tenant }, params: AssetQueryParams)');
    expect(source).toContain('buildAuthorizationAwarePage<AssetListScanRow>({');
    expect(source).toContain('const listQuery = requiresRecordAuthorization');
    // A registered built-in rule resolver restricts the list like a bundle does.
    expect(source).toMatch(/requiresRecordAuthorization = [^;]*builtinResolversRestrict\(\{ subject: context\.subject, resource: \{ type: 'asset', action: 'read' \} \}\)/);
    expect(source).toContain(': applyAssetTypeFilter(facetQuery.clone(), assetTypeFilter);');
    expect(source).toContain('const countRow = await listQuery.clone()');
    expect(source).toContain(".count<{ count: string }>('assets.asset_id as count')");
    // List authorization, batching, pagination and redaction are exercised against the real kernel
    // and database in server/src/test/integration/assetTypeCounts.integration.test.ts.
    expect(source).toContain('resolveMultiUserOwnersIndividually: requiresIndividualOwnerResolution,');
    expect(source).toContain('const sourceTotal = Number(countRow.count);');
    expect(source).toContain('total: authorizedPage.total,');
    expect(source).toContain('builtinProvider: new BuiltinAuthorizationKernelProvider(),');
    expect(source).toContain('bundleProvider: new BundleAuthorizationKernelProvider({');
    expect(source).toContain('return await resolveBundleNarrowingRulesForEvaluation(trx, input);');
  });

  it('T016: applies asset-level read authorization to relationship, maintenance, history, linked-ticket, entity-list, and summary-metric surfaces', () => {
    expect(source).toContain('async function resolveAssetAuthorizationInputById(');
    expect(source).toContain('async function assertAssetReadAllowedById(');
    expect(source).toContain('async function createAuthorizedAssetContextForUser(');
    expect(source).toContain('export const getAssetRelationships = withAuth(async (user, { tenant }, asset_id: string)');
    expect(source).toContain('export const getAssetMaintenanceSchedules = withAuth(async (user, { tenant }, asset_id: string)');
    expect(source).toContain('export const getAssetMaintenanceReport = withAuth(async (user, { tenant }, asset_id: string)');
    expect(source).toContain('export const getAssetHistory = withAuth(async (user, { tenant }, asset_id: string)');
    expect(source).toContain('export const getAssetLinkedTickets = withAuth(async (user, { tenant }, asset_id: string)');
    expect(source).toContain('export const listEntityAssets = withAuth(async (user, { tenant }, entity_id: string, entity_type: \'ticket\' | \'project\')');
    expect(source).toContain('export const getAssetSummaryMetrics = withAuth(async (user, { tenant }, asset_id: string)');
    expect(source).toContain('const context = await createAssetReadAuthorizationContext(trx, tenant, user as AssetAuthUser);');
    expect(source).toContain('const authorizedAssetIds = await getAuthorizedAssetIdsForClient(trx, tenant, context, client_id);');
    expect(source).toContain('async function countAssetsForClient(');
    expect(source).toContain('const clientAssetCount = await countAssetsForClient(trx, tenant, client_id);');
    expect(source).toContain('const clientAssetIds = authorizedAssetIds !== undefined');
    expect(source).toContain('return getClientMaintenanceSummaryForTenant(trx, tenant, client_id, authorizedAssetIds);');
  });

  it('T017: enforces asset-level authorization across update/delete, relationship, association, and maintenance mutations', () => {
    expect(source).toContain('export const updateAsset = withAuth(async (');
    expect(source).toContain('asset_id: string,\n    data: UpdateAssetRequest,');
    expect(source).toContain('export const deleteAsset = withAuth(async (');
    expect(source).toContain('export const createAssetRelationship = withAuth(async (user, { tenant }, data: CreateAssetRelationshipRequest)');
    expect(source).toContain('export const deleteAssetRelationship = withAuth(async (user, { tenant }, parent_asset_id: string, child_asset_id: string)');
    expect(source).toContain('export const createAssetAssociation = withAuth(async (user, { tenant }, data: CreateAssetAssociationRequest)');
    expect(source).toContain('export const removeAssetAssociation = withAuth(async (');
    expect(source).toContain('export const createMaintenanceSchedule = withAuth(async (user, { tenant }, data: CreateMaintenanceScheduleRequest)');
    expect(source).toContain('export const updateMaintenanceSchedule = withAuth(async (');
    expect(source).toContain('export const deleteMaintenanceSchedule = withAuth(async (user, { tenant }, schedule_id: string)');
    expect(source).toContain('export const recordMaintenanceHistory = withAuth(async (user, { tenant }, data: CreateMaintenanceHistoryRequest)');
    expect(source).toContain('if (!await hasPermission(user, \'asset\', \'delete\')) {');
    expect(source).toContain('if (schedule.asset_id !== validatedData.asset_id) {');
  });

  it('requires record-level update authorization for maintenance mutations', () => {
    const updateGuard = source.slice(
      source.indexOf('async function createAuthorizedAssetUpdateContextForUser('),
      source.indexOf('async function getAuthorizedAssetIdsForClient(')
    );
    expect(updateGuard).toContain('isSharedAssetReadAllowed(trx, tenant, context, asset)');
    expect(updateGuard).toContain("isSharedAssetActionAllowed(trx, tenant, context, asset, 'update')");

    const occurrenceGuard = source.slice(
      source.indexOf('async function getOccurrenceForMutation('),
      source.indexOf('async function loadVisibleMaintenanceOccurrences(')
    );
    expect(occurrenceGuard).toContain('createAuthorizedAssetUpdateContextForUser');

    for (const action of [
      'createMaintenanceSchedule',
      'updateMaintenanceSchedule',
      'setSchedulePaused',
      'recordMaintenanceHistory',
    ]) {
      const start = source.indexOf(`export const ${action} = withAuth(`);
      expect(start, action).toBeGreaterThan(-1);
      const end = source.indexOf('export const ', start + 1);
      expect(source.slice(start, end === -1 ? undefined : end), action)
        .toContain('createAuthorizedAssetUpdateContextForUser');
    }

    const removal = source.slice(source.indexOf('export const deleteMaintenanceSchedule'), source.indexOf('function asOccurrence'));
    expect(removal).toContain("existingSchedule.asset_id, 'delete'");
    const assignment = source.slice(source.indexOf('export const setOccurrenceTicketAssignee'), source.indexOf('export const recordMaintenanceHistory'));
    expect(assignment).toContain('authorizeAssetLinkedRecord');
    expect(assignment).toContain("assetAction: 'update'");
    expect(assignment).toContain("entityAction: 'update'");
    expect(assignment).toMatch(/authorizeAssetLinkedRecord\([\s\S]*?await setPrimaryTicketAssignee\(/);
  });

  it('returns read denials as permission errors instead of letting them escape the action catch', () => {
    // An unawaited `return withTransaction(...)` inside `try` lets the rejection skip the
    // catch that maps it to a permissionError; the asset page then showed its generic
    // "An error occurred" instead of the denial.
    const actionStarts = [...source.matchAll(/^export const (\w+) = withAuth\(/gm)];
    expect(actionStarts.length).toBeGreaterThan(0);
    const offenders = actionStarts.flatMap((match, index) => {
      const body = source.slice(match.index, actionStarts[index + 1]?.index ?? source.length);
      const mapsCaughtErrors = /try \{/.test(body) && body.includes('expectedAssetActionError(error)');
      return mapsCaughtErrors && /^\s*return withTransaction\(/m.test(body) ? [match[1]] : [];
    });
    expect(offenders).toEqual([]);
    expect(source).toContain('return await withTransaction(knex, async (trx: Knex.Transaction): Promise<AssetDetailBundle> => {');
  });

  it('T018: enforces linked-child intersection semantics in asset detail bundles for linked ticket/document payloads', () => {
    expect(source).toContain('export const getAssetDetailBundle = withAuth(async (user, { tenant }, asset_id: string)');
    expect(source).toContain('canReadTickets ? fetchAssetLinkedTickets(trx, tenant, asset_id, context) : Promise.resolve([])');
    expect(source).toContain('canReadDocuments ? fetchAssetDocuments(trx, tenant, asset_id, assetRecord.client_id ?? null, 15, context) : Promise.resolve([])');
    expect(source).toContain("resource: { type: 'ticket', action: 'read', id: row.ticket_id }");
    expect(source).toContain("resource: { type: 'document', action: 'read', id: record.document_id }");
    expect(source).toContain('const rowsAfterIntersection = authorizationContext');
    expect(source).toContain('const recordsAfterIntersection = authorizationContext');
    expect(source).toContain('// Structural child data inherits parent-asset authorization. Linked ticket/document data');
  });
});
