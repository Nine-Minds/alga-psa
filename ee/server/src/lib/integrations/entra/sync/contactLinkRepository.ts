import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import type { EntraSyncUser } from './types';
import {
  EntraContactLinkGuardError,
  type EntraContactLinkGuardErrorCode,
  type EntraExpectedSiblingMapping,
  type EntraSnapshotFreshnessGuard,
  type ExistingCanonicalEntraContactLinkRow,
  acquireEntraIdentityTransitionLock,
  assertNotPendingReconciliation,
  assertSnapshotFreshness,
  isEntraContactLinkGuardError,
  isKnexTransaction,
  lockAndValidateManagedDirectoryMappings,
  mergeSnapshotWatermarkIntoLinkMetadata,
  selectCanonicalEntraLinkForUpdate,
} from './transitionCommitGuards';
import {
  type EntraTransitionEffectRegistry,
  defaultEntraTransitionEffectRegistry,
  persistPlannedEntraTransitionEffectsInTrx,
} from './transitionEffectsLedger';

export {
  EntraContactLinkGuardError,
  isEntraContactLinkGuardError,
  type EntraContactLinkGuardErrorCode,
};

export interface EntraContactLinkWriteGuard {
  managedTenantId?: string | null;
  mappingId?: string | null;
  expectedMappingRevision?: number;
  expectedPriorClientId?: string | null;
  expectedPriorContactNameId?: string | null;
  expectedPriorLinkId?: string | null;
  expectedPriorIsActive?: boolean;
  expectedPriorLinkStatus?: string | null;
  expectedSiblingMappings?: readonly EntraExpectedSiblingMapping[];
  snapshotFreshness?: EntraSnapshotFreshnessGuard;
  transitionKind?: 'join' | 'same_owner';
  effectRegistry?: EntraTransitionEffectRegistry;
  syncRunId?: string | null;
  checkPendingEffects?: boolean;
}

export interface UpsertEntraContactLinkInput extends EntraContactLinkWriteGuard {
  tenantId: string;
  clientId: string;
  contactNameId: string;
  user: EntraSyncUser;
}

function assertExistingOwnerAllowed(
  existing: ExistingCanonicalEntraContactLinkRow | undefined,
  clientId: string,
  input: UpsertEntraContactLinkInput
): void {
  const existingClientId = existing?.client_id ? String(existing.client_id) : null;
  const existingContactNameId = existing?.contact_name_id
    ? String(existing.contact_name_id)
    : null;
  const existingLinkId = existing?.link_id ? String(existing.link_id) : null;
  const existingIsActive = existing ? Boolean(existing.is_active) : false;
  const existingLinkStatus = existing?.link_status ? String(existing.link_status) : null;

  if (existing && existingClientId !== null && existingClientId !== clientId) {
    throw new EntraContactLinkGuardError(
      'FOREIGN_OWNER',
      `Entra identity ${input.user.entraObjectId} is owned by client ${existingClientId} and cannot be overwritten by client ${clientId}.`,
      {
        clientId,
        existingClientId,
        existingContactNameId,
        entraTenantId: input.user.entraTenantId,
        entraObjectId: input.user.entraObjectId,
      }
    );
  }

  if (
    input.expectedPriorClientId !== undefined &&
    existingClientId !== input.expectedPriorClientId
  ) {
    throw new EntraContactLinkGuardError(
      'PRIOR_OWNER_MISMATCH',
      `Expected prior Entra link owner client ${input.expectedPriorClientId ?? 'none'}, found ${existingClientId ?? 'none'}.`,
      {
        clientId,
        expectedPriorClientId: input.expectedPriorClientId,
        actualPriorClientId: existingClientId,
      }
    );
  }

  if (
    input.expectedPriorContactNameId !== undefined &&
    existingContactNameId !== input.expectedPriorContactNameId
  ) {
    throw new EntraContactLinkGuardError(
      'PRIOR_OWNER_MISMATCH',
      `Expected prior Entra link contact ${input.expectedPriorContactNameId ?? 'none'}, found ${existingContactNameId ?? 'none'}.`,
      {
        clientId,
        expectedPriorContactNameId: input.expectedPriorContactNameId,
        actualPriorContactNameId: existingContactNameId,
      }
    );
  }

  if (
    input.expectedPriorLinkId !== undefined &&
    existingLinkId !== input.expectedPriorLinkId
  ) {
    throw new EntraContactLinkGuardError(
      'PRIOR_OWNER_MISMATCH',
      `Expected prior Entra link ${input.expectedPriorLinkId ?? 'none'}, found ${existingLinkId ?? 'none'}.`,
      {
        clientId,
        expectedPriorLinkId: input.expectedPriorLinkId,
        actualPriorLinkId: existingLinkId,
      }
    );
  }

  if (
    input.expectedPriorIsActive !== undefined &&
    (!existing || existingIsActive !== input.expectedPriorIsActive)
  ) {
    throw new EntraContactLinkGuardError(
      'PRIOR_OWNER_MISMATCH',
      `Expected prior Entra link active=${String(input.expectedPriorIsActive)}, found ${existing ? String(existingIsActive) : 'none'}.`,
      {
        clientId,
        expectedPriorIsActive: input.expectedPriorIsActive,
        actualPriorIsActive: existing ? existingIsActive : null,
      }
    );
  }

  if (
    input.expectedPriorLinkStatus !== undefined &&
    existingLinkStatus !== input.expectedPriorLinkStatus
  ) {
    throw new EntraContactLinkGuardError(
      'PRIOR_OWNER_MISMATCH',
      `Expected prior Entra link status ${input.expectedPriorLinkStatus ?? 'none'}, found ${existingLinkStatus ?? 'none'}.`,
      {
        clientId,
        expectedPriorLinkStatus: input.expectedPriorLinkStatus,
        actualPriorLinkStatus: existingLinkStatus,
      }
    );
  }
}

export async function upsertEntraContactLinkActive(
  trx: Knex.Transaction,
  input: UpsertEntraContactLinkInput
): Promise<void> {
  const clientId = typeof input.clientId === 'string' ? input.clientId.trim() : '';
  if (!clientId) {
    throw new EntraContactLinkGuardError(
      'MISSING_CLIENT_ID',
      'A valid owning clientId is required to write an Entra contact link.'
    );
  }

  const db = tenantDb(trx, input.tenantId);

  // Unlocked ownership validation before acquiring row locks.
  const contactRow = await db
    .table('contacts')
    .where({
      contact_name_id: input.contactNameId,
      client_id: clientId,
    })
    .first(['contact_name_id', 'client_id']);

  if (!contactRow?.contact_name_id) {
    throw new EntraContactLinkGuardError(
      'CONTACT_CLIENT_MISMATCH',
      `Contact ${input.contactNameId} does not belong to client ${clientId} in this tenant.`,
      {
        clientId,
        contactNameId: input.contactNameId,
      }
    );
  }

  const mappingId = typeof input.mappingId === 'string' ? input.mappingId.trim() : '';
  const hasMappingId = mappingId.length > 0;
  const hasExpectedRevision = input.expectedMappingRevision !== undefined;

  // Strict total lock order Steps 1 & 2: lock entra_managed_tenants (FOR SHARE) and
  // active confirmed entra_client_tenant_mappings (ORDER BY mapping_id ASC, FOR SHARE)
  // BEFORE the per-identity advisory lock and entra_contact_links (FOR UPDATE).
  let resolvedManagedTenantId: string | null = input.managedTenantId ?? null;
  let resolvedMappingId: string | null = hasMappingId ? mappingId : null;

  if (input.expectedSiblingMappings !== undefined || isKnexTransaction(trx)) {
    const { managedTenantId, activeMappings } = await lockAndValidateManagedDirectoryMappings(
      trx,
      {
        tenantId: input.tenantId,
        managedTenantId: input.managedTenantId,
        entraTenantId: input.user.entraTenantId,
        expectedSiblingMappings: input.expectedSiblingMappings,
      }
    );
    resolvedManagedTenantId = managedTenantId;

    const matchingMapping = activeMappings.find(
      (row) => row.clientId === clientId && (!hasMappingId || row.mappingId === mappingId)
    );
    if (!matchingMapping) {
      throw new EntraContactLinkGuardError(
        'INACTIVE_MAPPING',
        'No active confirmed Entra mapping matches this client and directory.',
        {
          clientId,
          managedTenantId,
          mappingId: hasMappingId ? mappingId : null,
          entraTenantId: input.user.entraTenantId,
        }
      );
    }

    resolvedMappingId = matchingMapping.mappingId;
    const actualRevision = matchingMapping.revision;
    if (hasExpectedRevision) {
      if (!Number.isInteger(actualRevision) || actualRevision !== input.expectedMappingRevision) {
        throw new EntraContactLinkGuardError(
          'STALE_MAPPING_REVISION',
          `Entra mapping revision ${actualRevision} does not match expected revision ${input.expectedMappingRevision}.`,
          {
            clientId,
            mappingId: matchingMapping.mappingId,
            expectedMappingRevision: input.expectedMappingRevision,
            actualMappingRevision: actualRevision,
          }
        );
      }
    } else if (!Number.isInteger(actualRevision) || actualRevision < 1) {
      throw new EntraContactLinkGuardError(
        'INACTIVE_MAPPING',
        `Entra mapping ${matchingMapping.mappingId} has an invalid revision.`,
        {
          clientId,
          mappingId: matchingMapping.mappingId,
          actualMappingRevision: actualRevision,
        }
      );
    }
  } else {
    // Backward-compatible path for lightweight unit-test mocks without full
    // transaction semantics or expectedSiblingMappings. Still runs before
    // advisory/link locks to preserve total lock order.
    const mappingQuery = db
      .table('entra_client_tenant_mappings as m')
      .where({
        'm.client_id': clientId,
        'm.is_active': true,
        'm.mapping_state': 'mapped',
        't.entra_tenant_id': input.user.entraTenantId,
      })
      .select({
        mapping_id: 'm.mapping_id',
        managed_tenant_id: 'm.managed_tenant_id',
        client_id: 'm.client_id',
        revision: 'm.revision',
      });
    db.tenantJoin(
      mappingQuery,
      'entra_managed_tenants as t',
      'm.managed_tenant_id',
      't.managed_tenant_id'
    );

    if (hasMappingId) {
      mappingQuery.andWhere('m.mapping_id', mappingId);
    }
    if (input.managedTenantId) {
      mappingQuery.andWhere('m.managed_tenant_id', input.managedTenantId);
    }

    const lockable = mappingQuery as Knex.QueryBuilder & {
      forShare?: () => Knex.QueryBuilder;
      forUpdate?: () => Knex.QueryBuilder;
    };
    const lockedMappingQuery =
      typeof lockable.forShare === 'function'
        ? lockable.forShare()
        : typeof lockable.forUpdate === 'function'
          ? lockable.forUpdate()
          : mappingQuery;
    const mappingRow = await lockedMappingQuery.first();
    if (!mappingRow?.mapping_id) {
      throw new EntraContactLinkGuardError(
        'INACTIVE_MAPPING',
        'No active confirmed Entra mapping matches this client and directory.',
        {
          clientId,
          managedTenantId: input.managedTenantId ?? null,
          mappingId: hasMappingId ? mappingId : null,
          entraTenantId: input.user.entraTenantId,
        }
      );
    }

    resolvedManagedTenantId = mappingRow.managed_tenant_id
      ? String(mappingRow.managed_tenant_id)
      : resolvedManagedTenantId;
    resolvedMappingId = String(mappingRow.mapping_id);

    const actualRevision = Number(mappingRow.revision);
    if (hasExpectedRevision) {
      if (!Number.isInteger(actualRevision) || actualRevision !== input.expectedMappingRevision) {
        throw new EntraContactLinkGuardError(
          'STALE_MAPPING_REVISION',
          `Entra mapping revision ${actualRevision} does not match expected revision ${input.expectedMappingRevision}.`,
          {
            clientId,
            mappingId: resolvedMappingId,
            expectedMappingRevision: input.expectedMappingRevision,
            actualMappingRevision: actualRevision,
          }
        );
      }
    } else if (!Number.isInteger(actualRevision) || actualRevision < 1) {
      throw new EntraContactLinkGuardError(
        'INACTIVE_MAPPING',
        `Entra mapping ${resolvedMappingId} has an invalid revision.`,
        {
          clientId,
          mappingId: resolvedMappingId,
          actualMappingRevision: actualRevision,
        }
      );
    }
  }

  // Strict total lock order Step 3: per-identity transaction-scoped advisory lock.
  await acquireEntraIdentityTransitionLock(trx, {
    tenantId: input.tenantId,
    entraTenantId: input.user.entraTenantId,
    entraObjectId: input.user.entraObjectId,
  });

  // Strict total lock order Step 4: lock canonical entra_contact_links row (FOR UPDATE).
  let existing = await selectCanonicalEntraLinkForUpdate(
    trx,
    input.tenantId,
    input.user.entraTenantId,
    input.user.entraObjectId
  );

  // Refuse normal transitions while identity is mid-recovery.
  await assertNotPendingReconciliation(trx, {
    tenantId: input.tenantId,
    entraTenantId: input.user.entraTenantId,
    entraObjectId: input.user.entraObjectId,
    existingLink: existing,
    checkPendingEffectsTable: input.checkPendingEffects,
  });

  // Verify snapshot freshness against committed watermark before mutating.
  assertSnapshotFreshness({
    existingMetadata: existing?.metadata,
    freshness: input.snapshotFreshness,
    entraTenantId: input.user.entraTenantId,
    entraObjectId: input.user.entraObjectId,
  });

  assertExistingOwnerAllowed(existing, clientId, input);

  const now = new Date().toISOString();
  const hasSnapshotWatermark = Boolean(
    input.snapshotFreshness &&
      (input.snapshotFreshness.snapshotId ||
        input.snapshotFreshness.snapshotRevision ||
        input.snapshotFreshness.snapshotCollectedAt)
  );
  const nextMetadata = hasSnapshotWatermark
    ? mergeSnapshotWatermarkIntoLinkMetadata(existing?.metadata, input.snapshotFreshness)
    : null;

  let resolvedLinkId: string | null = existing?.link_id ? String(existing.link_id) : null;
  const resolvedTransitionKind = input.transitionKind ?? (existing ? 'same_owner' : 'join');

  if (!existing) {
    const inserted = await db
      .table('entra_contact_links')
      .insert({
        tenant: input.tenantId,
        contact_name_id: input.contactNameId,
        client_id: clientId,
        entra_tenant_id: input.user.entraTenantId,
        entra_object_id: input.user.entraObjectId,
        link_status: 'active',
        is_active: true,
        last_seen_at: now,
        last_synced_at: now,
        metadata: nextMetadata
          ? trx.raw('?::jsonb', [JSON.stringify(nextMetadata)])
          : trx.raw(`'{}'::jsonb`),
        created_at: now,
        updated_at: now,
      })
      .onConflict(['tenant', 'entra_tenant_id', 'entra_object_id'])
      .ignore()
      .returning(['link_id']);

    if (Array.isArray(inserted) && inserted.length > 0) {
      resolvedLinkId = inserted[0]?.link_id ? String(inserted[0].link_id) : null;
    } else {
      // A concurrent transaction inserted this Entra identity first. Lock the
      // committed row and validate ownership and snapshot freshness before mutating.
      existing = await selectCanonicalEntraLinkForUpdate(
        trx,
        input.tenantId,
        input.user.entraTenantId,
        input.user.entraObjectId
      );
      await assertNotPendingReconciliation(trx, {
        tenantId: input.tenantId,
        entraTenantId: input.user.entraTenantId,
        entraObjectId: input.user.entraObjectId,
        existingLink: existing,
        checkPendingEffectsTable: input.checkPendingEffects,
      });
      assertSnapshotFreshness({
        existingMetadata: existing?.metadata,
        freshness: input.snapshotFreshness,
        entraTenantId: input.user.entraTenantId,
        entraObjectId: input.user.entraObjectId,
      });
      assertExistingOwnerAllowed(existing, clientId, input);

      if (!existing) {
        throw new EntraContactLinkGuardError(
          'PRIOR_OWNER_MISMATCH',
          `Entra contact link for ${input.user.entraObjectId} could not be locked after concurrent insert conflict.`
        );
      }

      resolvedLinkId = String(existing.link_id);
      const concurrentMergedMetadata = hasSnapshotWatermark
        ? mergeSnapshotWatermarkIntoLinkMetadata(existing.metadata, input.snapshotFreshness)
        : null;

      await db
        .table('entra_contact_links')
        .where({
          link_id: existing.link_id,
          entra_tenant_id: input.user.entraTenantId,
          entra_object_id: input.user.entraObjectId,
        })
        .update({
          contact_name_id: input.contactNameId,
          client_id: clientId,
          link_status: 'active',
          is_active: true,
          last_seen_at: now,
          last_synced_at: now,
          ...(concurrentMergedMetadata
            ? { metadata: trx.raw('?::jsonb', [JSON.stringify(concurrentMergedMetadata)]) }
            : {}),
          updated_at: now,
        });
    }
  } else {
    await db
      .table('entra_contact_links')
      .where({
        link_id: existing.link_id,
        entra_tenant_id: input.user.entraTenantId,
        entra_object_id: input.user.entraObjectId,
      })
      .update({
        contact_name_id: input.contactNameId,
        client_id: clientId,
        link_status: 'active',
        is_active: true,
        last_seen_at: now,
        last_synced_at: now,
        ...(nextMetadata
          ? { metadata: trx.raw('?::jsonb', [JSON.stringify(nextMetadata)]) }
          : {}),
        updated_at: now,
      });
  }

  // Atomically persist any cross-boundary effects planned by registered handlers.
  const effectRegistry = input.effectRegistry ?? defaultEntraTransitionEffectRegistry;
  if (effectRegistry.size > 0) {
    const planContext = {
      tenantId: input.tenantId,
      managedTenantId: resolvedManagedTenantId,
      entraTenantId: input.user.entraTenantId,
      entraObjectId: input.user.entraObjectId,
      transitionKind: resolvedTransitionKind,
      transitionId: null,
      linkId: resolvedLinkId,
      sourceClientId: existing?.client_id ? String(existing.client_id) : null,
      sourceContactNameId: existing?.contact_name_id ? String(existing.contact_name_id) : null,
      sourceMappingId: null,
      destinationClientId: clientId,
      destinationContactNameId: input.contactNameId,
      destinationMappingId: resolvedMappingId,
      snapshotId: input.snapshotFreshness?.snapshotId ?? null,
      snapshotRevision: input.snapshotFreshness?.snapshotRevision ?? null,
      syncRunId: input.syncRunId ?? null,
    };
    const plannedEffects = effectRegistry.planEffects(planContext);
    await persistPlannedEntraTransitionEffectsInTrx(trx, {
      context: planContext,
      plannedEffects,
    });
  }
}
