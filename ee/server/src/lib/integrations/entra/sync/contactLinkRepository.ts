import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { lockEntraIdentityAdvisoryInTrx } from './identityLock';
import type { EntraSyncUser } from './types';

export type EntraContactLinkGuardErrorCode =
  | 'MISSING_CLIENT_ID'
  | 'CONTACT_CLIENT_MISMATCH'
  | 'INACTIVE_MAPPING'
  | 'STALE_MAPPING_REVISION'
  | 'FOREIGN_OWNER'
  | 'PRIOR_OWNER_MISMATCH';

export class EntraContactLinkGuardError extends Error {
  public readonly code: EntraContactLinkGuardErrorCode;
  public readonly details?: Record<string, unknown>;

  constructor(
    code: EntraContactLinkGuardErrorCode,
    message: string,
    details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'EntraContactLinkGuardError';
    this.code = code;
    this.details = details;
  }
}

export function isEntraContactLinkGuardError(
  error: unknown
): error is EntraContactLinkGuardError {
  return (
    error instanceof Error &&
    (error as { name?: string }).name === 'EntraContactLinkGuardError' &&
    typeof (error as { code?: unknown }).code === 'string'
  );
}

export interface EntraContactLinkWriteGuard {
  managedTenantId?: string | null;
  mappingId?: string | null;
  expectedMappingRevision?: number;
  expectedPriorClientId?: string | null;
  expectedPriorContactNameId?: string | null;
}

export interface UpsertEntraContactLinkInput extends EntraContactLinkWriteGuard {
  tenantId: string;
  clientId: string;
  contactNameId: string;
  user: EntraSyncUser;
}

interface ExistingEntraContactLinkRow {
  link_id: string;
  client_id: string | null;
  contact_name_id: string;
  is_active: boolean;
  link_status: string;
}

async function selectLinkForUpdate(
  db: ReturnType<typeof tenantDb>,
  user: EntraSyncUser
): Promise<ExistingEntraContactLinkRow | undefined> {
  const query = db.table('entra_contact_links').where({
    entra_tenant_id: user.entraTenantId,
    entra_object_id: user.entraObjectId,
  });
  return (typeof query.forUpdate === 'function' ? query.forUpdate() : query).first([
    'link_id',
    'client_id',
    'contact_name_id',
    'is_active',
    'link_status',
  ]);
}

function assertExistingOwnerAllowed(
  existing: ExistingEntraContactLinkRow | undefined,
  clientId: string,
  input: UpsertEntraContactLinkInput
): void {
  const existingClientId = existing?.client_id ? String(existing.client_id) : null;
  const existingContactNameId = existing?.contact_name_id
    ? String(existing.contact_name_id)
    : null;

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
  const requestedManagedTenantId =
    typeof input.managedTenantId === 'string' ? input.managedTenantId.trim() : '';

  // Canonical lock order step 1: explicitly lock entra_managed_tenants FOR UPDATE
  // before entra_client_tenant_mappings (never rely on JOIN ... FOR UPDATE scan order).
  const managedTenantQuery = db.table('entra_managed_tenants').where({
    entra_tenant_id: input.user.entraTenantId,
  });
  if (requestedManagedTenantId) {
    managedTenantQuery.andWhere('managed_tenant_id', requestedManagedTenantId);
  }
  if (typeof managedTenantQuery.orderBy === 'function') {
    managedTenantQuery.orderBy('managed_tenant_id', 'asc');
  }
  const lockedManagedTenants = (await (
    typeof managedTenantQuery.forUpdate === 'function'
      ? managedTenantQuery.forUpdate()
      : managedTenantQuery
  ).select(['managed_tenant_id', 'entra_tenant_id'])) as Array<{
    managed_tenant_id?: string;
  }>;

  const managedTenantIds = lockedManagedTenants
    .map((row) => (row.managed_tenant_id ? String(row.managed_tenant_id) : ''))
    .filter(Boolean);

  if (managedTenantIds.length === 0) {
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

  // Canonical lock order step 2: lock entra_client_tenant_mappings in mapping_id ASC order.
  const mappingQuery = db
    .table('entra_client_tenant_mappings')
    .where({
      client_id: clientId,
      is_active: true,
      mapping_state: 'mapped',
    });
  if (managedTenantIds.length === 1) {
    mappingQuery.andWhere('managed_tenant_id', managedTenantIds[0]);
  } else {
    mappingQuery.whereIn('managed_tenant_id', managedTenantIds);
  }
  if (hasMappingId) {
    mappingQuery.andWhere('mapping_id', mappingId);
  }
  if (typeof mappingQuery.orderBy === 'function') {
    mappingQuery.orderBy('mapping_id', 'asc');
  }

  const lockedMappingQuery =
    typeof (mappingQuery as { forUpdate?: unknown }).forUpdate === 'function'
      ? (mappingQuery as Knex.QueryBuilder).forUpdate()
      : mappingQuery;
  const mappingRow = await lockedMappingQuery.first([
    'mapping_id',
    'managed_tenant_id',
    'client_id',
    'revision',
  ]);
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

  const actualRevision = Number(mappingRow.revision);
  if (hasExpectedRevision) {
    if (!Number.isInteger(actualRevision) || actualRevision !== input.expectedMappingRevision) {
      throw new EntraContactLinkGuardError(
        'STALE_MAPPING_REVISION',
        `Entra mapping revision ${actualRevision} does not match expected revision ${input.expectedMappingRevision}.`,
        {
          clientId,
          mappingId: String(mappingRow.mapping_id),
          expectedMappingRevision: input.expectedMappingRevision,
          actualMappingRevision: actualRevision,
        }
      );
    }
  } else if (!Number.isInteger(actualRevision) || actualRevision < 1) {
    throw new EntraContactLinkGuardError(
      'INACTIVE_MAPPING',
      `Entra mapping ${String(mappingRow.mapping_id)} has an invalid revision.`,
      {
        clientId,
        mappingId: String(mappingRow.mapping_id),
        actualMappingRevision: actualRevision,
      }
    );
  }

  // Canonical lock order step 3: acquire per-identity advisory lock before
  // inspecting, locking, or inserting entra_contact_links (step 4).
  await lockEntraIdentityAdvisoryInTrx(trx, {
    tenantId: input.tenantId,
    entraTenantId: input.user.entraTenantId,
    entraObjectId: input.user.entraObjectId,
  });

  // Canonical lock order step 4: lock/insert/update entra_contact_links.
  const now = new Date().toISOString();
  let existing = await selectLinkForUpdate(db, input.user);
  assertExistingOwnerAllowed(existing, clientId, input);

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
        metadata: trx.raw(`'{}'::jsonb`),
        created_at: now,
        updated_at: now,
      })
      .onConflict(['tenant', 'entra_tenant_id', 'entra_object_id'])
      .ignore()
      .returning(['link_id']);

    if (Array.isArray(inserted) && inserted.length > 0) {
      return;
    }

    // A concurrent transaction inserted this Entra identity first. Lock the
    // committed row and validate ownership before mutating or refusing.
    existing = await selectLinkForUpdate(db, input.user);
    assertExistingOwnerAllowed(existing, clientId, input);

    if (!existing) {
      throw new EntraContactLinkGuardError(
        'PRIOR_OWNER_MISMATCH',
        `Entra contact link for ${input.user.entraObjectId} could not be locked after concurrent insert conflict.`
      );
    }
  }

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
      updated_at: now,
    });
}
