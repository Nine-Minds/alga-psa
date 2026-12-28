'use server'

import { Knex } from 'knex';
import { createAssetReadContext, type AssetAuthUser } from '@alga-psa/authorization/assetReadAuthorization';
import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import { getApiKeyUserOverride, withAuth } from '@alga-psa/auth';
import { publishWorkflowEvent } from '@alga-psa/event-bus/publishers';
import { buildClientMergedPayload } from '@alga-psa/workflow-streams';
import {
  actionError,
  permissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { assertMspPermission, getAnalyticsAsync } from '../lib/authHelpers';
import {
  ClientMergeBlockedError,
  applyExternalRemaps,
  executeClientMerge,
  previewClientMerge as previewClientMergeInternal,
  type ClientMergeInput,
  type ContactLocationAssignment,
  type ClientMergePreview,
  type ClientMergeResult,
  type ExternalMappingRemapChoice,
} from '../lib/clientMergeEngine';

/**
 * Merging a client into a parent as a billing profile.
 *
 * Absorbing a client is the most destructive non-deletion operation in the
 * product — it moves every ticket, contact, contract and invoice a client has —
 * so it is gated on both `client:update` (it writes to the target) and
 * `client:delete` (it retires the source), and it always offers a dry run
 * first.
 */

export type ClientMergeActionError = ActionMessageError | ActionPermissionError;

// Re-exported with the from-clause on purpose: in a 'use server' module the
// server-actions transform turns `export type { X }` over an imported binding
// into a value reference, which breaks every page that loads this module.
export type {
  ClientMergePreview,
  ClientMergeResult,
  ClientMergeInput,
} from '../lib/clientMergeEngine';

function mergeActionErrorFrom(error: unknown): ClientMergeActionError | null {
  if (error instanceof ClientMergeBlockedError) {
    const first = error.blockers[0];
    return actionError(
      error.message,
      first?.i18nKey ?? 'msp/clients:errors.clientMerge.blocked',
    );
  }
  if (error instanceof Error) {
    if (error.message.includes('Permission denied')) {
      return permissionError(error.message);
    }
    if (/unauthorized|not authenticated|must sign in/i.test(error.message)) {
      return permissionError(
        'You must be signed in to merge clients.',
        'msp/clients:errors.clientMerge.signInRequired',
      );
    }
  }
  return null;
}

async function assertCanMerge(user: any): Promise<void> {
  await assertMspPermission(user, 'client', 'update', 'Permission denied: Cannot merge clients');
  await assertMspPermission(user, 'client', 'delete', 'Permission denied: Cannot merge clients');
}

/** A bulk merge cannot apply per-device scope to a partial RMM organization. */
async function assertCanMergeRmmRecords(
  trx: Knex.Transaction,
  tenant: string,
  user: AssetAuthUser,
  sourceClientId: string
): Promise<void> {
  const db = tenantDb(trx, tenant);
  const mappings = await db.table('rmm_organization_mappings')
    .where({ client_id: sourceClientId }).select('integration_id');
  const device = await db.table('assets').where({ client_id: sourceClientId })
    .whereNotNull('rmm_provider').first('asset_id');
  if (!mappings.length && !device) return;

  const message = 'Permission denied: Cannot merge RMM records';
  await assertMspPermission(user as any, 'system_settings', 'update', message);
  await assertMspPermission(user as any, 'asset', 'read', message);
  await assertMspPermission(user as any, 'asset', 'update', message);
  const apiKeyId = (getApiKeyUserOverride() as AssetAuthUser | undefined)?.apiKeyId ?? user.apiKeyId;
  const { subject, authorizationKernel, requestCache } = await createAssetReadContext(trx, tenant, { ...user, apiKeyId });
  const resources = [
    { type: 'client', action: 'read' },
    { type: 'client', action: 'update' },
    { type: 'client', action: 'delete' },
    { type: 'asset', action: 'read' },
    { type: 'asset', action: 'update' },
    { type: 'rmm_integration', action: 'update' },
    ...mappings.map(({ integration_id }) => ({ type: 'rmm_integration', action: 'update', id: integration_id })),
  ];
  for (const resource of resources) {
    const decision = await authorizationKernel.authorizeResource({
      subject, resource, record: { clientId: null }, requestCache, knex: trx,
    });
    if (!decision.allowed) throw new Error(message);
  }
}

/**
 * A dry run. Returns the counts, the profiles that would move, the contracts
 * with their suggested date treatment and any blockers, and writes nothing —
 * the transaction exists only to give the reads a consistent snapshot.
 */
export const previewClientMerge = withAuth(async (
  user,
  { tenant },
  input: {
    sourceClientId: string;
    targetClientId: string;
    /** Chosen location sets, so the dry run applies the engine's own guard to them. */
    contactLocationAssignments?: ContactLocationAssignment[];
  },
): Promise<ClientMergePreview | ClientMergeActionError> => {
  try {
    await assertCanMerge(user);
    const { knex } = await createTenantKnex();
    return await withTransaction(knex, async (trx: Knex.Transaction) => {
      await assertCanMergeRmmRecords(trx, tenant, user, input.sourceClientId);
      return previewClientMergeInternal(trx, tenant, input);
    });
  } catch (error) {
    const expected = mergeActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});

export const mergeClientIntoParent = withAuth(async (
  user,
  { tenant },
  input: ClientMergeInput,
): Promise<ClientMergeResult | ClientMergeActionError> => {
  try {
    await assertCanMerge(user);
    const { knex } = await createTenantKnex();
    const result = await withTransaction(knex, async (trx: Knex.Transaction) => {
      await assertCanMergeRmmRecords(trx, tenant, user, input.sourceClientId);
      return executeClientMerge(trx, tenant, user.user_id, input);
    });

    // Published after the transaction commits: a subscriber that reacted to a
    // merge that then rolled back would be acting on a client that still exists.
    const mergedAt = new Date().toISOString();
    await publishWorkflowEvent({
      eventType: 'CLIENT_MERGED',
      payload: buildClientMergedPayload({
        sourceClientId: result.sourceClientId,
        targetClientId: result.targetClientId,
        mergedByUserId: user.user_id,
        mergedAt,
        strategy: 'merge_into_billing_profile',
      }),
      ctx: {
        tenantId: tenant,
        occurredAt: mergedAt,
        actor: { actorType: 'USER' as const, actorUserId: user.user_id },
      },
      idempotencyKey: `client_merged:${result.mergeId}`,
    });

    // Telemetry, not a record: the durable account of a merge is the
    // client_merges row and the workflow event above. Counts are sent so the
    // shape of real merges (how many profiles, how much history) is visible
    // without reading any tenant's data.
    try {
      const { analytics, AnalyticsEvents } = await getAnalyticsAsync();
      analytics.capture(AnalyticsEvents.CLIENT_MERGED, {
        merge_id: result.mergeId,
        source_client_id: result.sourceClientId,
        target_client_id: result.targetClientId,
        moved_profile_count: result.movedProfileIds.length,
        moved_counts: result.counts,
        pinned_portal_grants: input.pinPortalGrants !== false,
        contract_decision_count: input.contractDecisions?.length ?? 0,
      }, user.user_id);
    } catch {
      // The merge has committed; failing telemetry must not fail the action.
    }

    return result;
  } catch (error) {
    const expected = mergeActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});

/**
 * Re-points the accounting mappings the operator ticked after a merge has
 * already committed.
 *
 * Separate from the merge itself because Q8 says the user decides, and a
 * decision they have not made yet cannot be part of an atomic operation that
 * has to complete. Running it later also means a mistake here is a mapping to
 * fix rather than a merge to unpick.
 */
export const applyClientMergeAccountingRemap = withAuth(async (
  user,
  { tenant },
  input: {
    sourceClientId: string;
    targetClientId: string;
    choices: ExternalMappingRemapChoice[];
  },
): Promise<{ remapped: string[]; skipped: string[] } | ClientMergeActionError> => {
  try {
    await assertCanMerge(user);
    const { knex } = await createTenantKnex();
    return await withTransaction(knex, async (trx: Knex.Transaction) =>
      applyExternalRemaps(trx, tenant, input.sourceClientId, input.targetClientId, input.choices));
  } catch (error) {
    const expected = mergeActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});
