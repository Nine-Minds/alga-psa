import { createTenantKnex, runWithTenant } from '@/lib/db';
import { addUserRoles } from '@alga-psa/db';
import { upsertOAuthAccountLink } from '@ee/lib/auth/oauthAccountLinks';
import type { EntraSyncUser } from './types';
import {
  handleEligibleClientPortalProvisioning,
  revokeClientPortalUserSessionsInTrx,
  type ClientPortalProvisioningResult,
} from './clientPortalProvisioning';

export async function workflowCreateOrLinkClientPortalUser(params: {
  tenantId: string;
  clientId: string;
  managedTenantId: string | null;
  mappingId?: string | null;
  contactNameId: string;
  defaultRoleName?: string;
  user: EntraSyncUser;
}): Promise<ClientPortalProvisioningResult> {
  return handleEligibleClientPortalProvisioning(
    {
      tenantId: params.tenantId,
      clientId: params.clientId,
      managedTenantId: params.managedTenantId,
      mappingId: params.mappingId ?? null,
      contactNameId: params.contactNameId,
      defaultRoleName: params.defaultRoleName || 'User',
    },
    params.user
  );
}

export async function workflowAssignClientPortalRole(params: {
  tenantId: string;
  userId: string;
  roleName: string;
}): Promise<{ assigned: boolean; roleId: string | null }> {
  return runWithTenant(params.tenantId, async () => {
    const { knex } = await createTenantKnex();
    return knex.transaction(async (trx) => {
      const role = await trx('roles')
        .where({ tenant: params.tenantId, client: true })
        .andWhereRaw('lower(role_name) = lower(?)', [params.roleName || 'User'])
        .first(['role_id']);
      if (!role?.role_id) {
        return { assigned: false, roleId: null };
      }

      const roleId = String(role.role_id);
      const existing = await trx('user_roles')
        .where({ tenant: params.tenantId, user_id: params.userId, role_id: roleId })
        .first(['tenant']);
      if (existing) {
        return { assigned: false, roleId };
      }

      // Re-derives the linked contact's portal-admin flag from the role set.
      // LEVERAGE: pattern user-roles-write — every user_roles writer goes through @alga-psa/db
      await addUserRoles(trx, params.tenantId, params.userId, [roleId]);
      return { assigned: true, roleId };
    });
  });
}

export async function workflowUpsertMicrosoftOAuthLink(params: {
  tenantId: string;
  userId: string;
  entraObjectId: string;
  entraTenantId: string;
  clientId?: string | null;
  mappingId?: string | null;
  managedTenantId?: string | null;
  email?: string | null;
}): Promise<void> {
  await upsertOAuthAccountLink({
    tenant: params.tenantId,
    userId: params.userId,
    provider: 'microsoft',
    providerAccountId: params.entraObjectId,
    providerEmail: params.email || null,
    metadata: {
      source: 'workflow_managed_entra',
      ...(params.clientId ? { clientId: params.clientId } : {}),
      ...(params.mappingId ? { mappingId: params.mappingId } : {}),
      entraTenantId: params.entraTenantId,
      managedTenantId: params.managedTenantId || null,
    },
    lastUsedAt: new Date(),
  });
}

function parseMetadata(value: unknown): Record<string, any> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {};
  }
  return value as Record<string, any>;
}

function normalizeOptionalId(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export async function workflowSetEntraManagedPortalAccessState(params: {
  tenantId: string;
  entraTenantId: string;
  entraObjectId: string;
  clientId?: string | null;
  contactNameId?: string | null;
  active: boolean;
  reason: string;
}): Promise<{ outcome: 'none' | 'deactivated' | 'reactivated' }> {
  const expectedClientId = normalizeOptionalId(params.clientId);
  const expectedContactId = normalizeOptionalId(params.contactNameId);

  return runWithTenant(params.tenantId, async () => {
    const { knex } = await createTenantKnex();
    return knex.transaction(async (trx) => {
      const existingQuery = trx('users')
        .where({
          tenant: params.tenantId,
          user_type: 'client',
        })
        .andWhereRaw("client_portal_entra_metadata->>'managed' = 'true'")
        .andWhereRaw("lower(client_portal_entra_metadata->>'entraTenantId') = lower(?)", [
          params.entraTenantId,
        ])
        .andWhereRaw("lower(client_portal_entra_metadata->>'entraObjectId') = lower(?)", [
          params.entraObjectId,
        ]);

      if (expectedClientId || expectedContactId) {
        existingQuery.andWhereRaw(
          `(
            (COALESCE(client_portal_entra_metadata->>'clientId', '') = ? AND ? <> '')
            OR (
              COALESCE(client_portal_entra_metadata->>'clientId', '') = ''
              AND (
                (? <> '' AND contact_id::text = ?)
                OR (
                  ? = ''
                  AND (
                    contact_id IS NULL
                    OR EXISTS (
                      SELECT 1 FROM contacts c
                      WHERE c.tenant = users.tenant
                        AND c.contact_name_id = users.contact_id
                        AND c.client_id::text = ?
                    )
                  )
                )
              )
            )
          )`,
          [
            expectedClientId ?? '',
            expectedClientId ?? '',
            expectedContactId ?? '',
            expectedContactId ?? '',
            expectedContactId ?? '',
            expectedClientId ?? '',
          ]
        );
      }

      const existing = await existingQuery.first([
        'user_id',
        'contact_id',
        'is_inactive',
        'client_portal_entra_metadata',
      ]);

      if (!existing?.user_id) {
        return { outcome: 'none' as const };
      }

      const metadata = parseMetadata(existing.client_portal_entra_metadata);
      const metadataClientId = normalizeOptionalId(metadata.clientId);
      const rowContactId = normalizeOptionalId(existing.contact_id);
      if (expectedClientId && metadataClientId && metadataClientId !== expectedClientId) {
        return { outcome: 'none' as const };
      }
      if (expectedContactId && rowContactId && rowContactId !== expectedContactId) {
        return { outcome: 'none' as const };
      }
      if (!params.active) {
        if (existing.is_inactive) {
          return { outcome: 'none' as const };
        }
        await revokeClientPortalUserSessionsInTrx(trx, params.tenantId, String(existing.user_id));
        await trx('users')
          .where({ tenant: params.tenantId, user_id: String(existing.user_id) })
          .update({
            is_inactive: true,
            client_portal_entra_metadata: {
              ...metadata,
              lifecycle: {
                state: 'deactivated',
                owner: 'entra_sync',
                reason: params.reason,
                updatedAt: new Date().toISOString(),
              },
            },
            updated_at: trx.fn.now(),
          });
        return { outcome: 'deactivated' as const };
      }

      const lifecycle = metadata.lifecycle || {};
      if (!existing.is_inactive || lifecycle.owner !== 'entra_sync' || lifecycle.state !== 'deactivated') {
        return { outcome: 'none' as const };
      }

      await trx('users')
        .where({ tenant: params.tenantId, user_id: String(existing.user_id) })
        .update({
          is_inactive: false,
          client_portal_entra_metadata: {
            ...metadata,
            lifecycle: {
              state: 'active',
              owner: 'entra_sync',
              reason: params.reason,
              updatedAt: new Date().toISOString(),
            },
          },
          updated_at: trx.fn.now(),
        });
      return { outcome: 'reactivated' as const };
    });
  });
}
