import { badRequest, dynamic, ok, runtime } from '../_responses';
import { requireEntraAccess } from '../_guards';
import { createTenantKnex, runWithTenant } from '@/lib/db';
import { createClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import { tenantDb } from '@alga-psa/db';
import type { IUserWithRoles } from '@alga-psa/types';
import { getActiveEntraPartnerConnection } from '@ee/lib/integrations/entra/connectionRepository';
import { normalizeEntraId } from '@ee/lib/integrations/entra/ownership/criteria';
import { getEntraProviderAdapter } from '@ee/lib/integrations/entra/providers';
import {
  ENTRA_OWNERSHIP_CONFLICT_REASON,
  listOpenEntraReconciliationQueue,
  type EntraReconciliationQueueItem,
} from '@ee/lib/integrations/entra/reconciliationQueueService';
import {
  listIncompleteEntraTransitionReconciliations,
  type IncompleteEntraTransitionReconciliationSummary,
} from '@ee/lib/integrations/entra/sync/transitionEffectsLedger';

export { dynamic, runtime };

function hasUnresolvedConflictGroups(item: EntraReconciliationQueueItem): boolean {
  if (item.reason !== ENTRA_OWNERSHIP_CONFLICT_REASON) {
    return false;
  }
  if (!item.managedTenantId || !Array.isArray(item.competingOwners)) {
    return false;
  }
  return item.competingOwners.some((owner) =>
    owner.matchedCriteria.groups.some((group) => !group.displayName)
  );
}

/**
 * Best-effort read-only hydration of missing Entra group display names for open
 * `ownership_conflict` queue items (real syncs run with `includeGroupCatalog: false`).
 * Batches at most one group-catalog call per distinct `managedTenantId` that has
 * unresolved group refs, and degrades gracefully if the provider is unavailable.
 */
async function hydrateMissingOwnershipConflictGroupNames(
  tenantId: string,
  items: readonly EntraReconciliationQueueItem[]
): Promise<EntraReconciliationQueueItem[]> {
  const managedTenantIds = new Set<string>();
  for (const item of items) {
    if (hasUnresolvedConflictGroups(item) && item.managedTenantId) {
      managedTenantIds.add(item.managedTenantId);
    }
  }
  if (managedTenantIds.size === 0) {
    return [...items];
  }

  const groupNameByManagedTenant = new Map<string, Map<string, string>>();
  try {
    const connection = await getActiveEntraPartnerConnection(tenantId);
    if (!connection?.connection_type) {
      return [...items];
    }
    const adapter = getEntraProviderAdapter(connection.connection_type);

    for (const managedTenantId of managedTenantIds) {
      try {
        const groups =
          typeof adapter.listDirectoryGroupsForTenant === 'function'
            ? await adapter.listDirectoryGroupsForTenant({
                tenant: tenantId,
                managedTenantId,
              })
            : await adapter.listSecurityGroupsForTenant({
                tenant: tenantId,
                managedTenantId,
              });

        const byId = new Map<string, string>();
        for (const group of Array.isArray(groups) ? groups : []) {
          const id = typeof group?.id === 'string' ? group.id.trim() : '';
          const displayName =
            typeof group?.displayName === 'string' ? group.displayName.trim() : '';
          if (!id || !displayName) {
            continue;
          }
          byId.set(id, displayName);
          const normalized = normalizeEntraId(id);
          if (normalized) {
            byId.set(normalized, displayName);
          }
        }
        if (byId.size > 0) {
          groupNameByManagedTenant.set(managedTenantId, byId);
        }
      } catch {
        // Best-effort read-only hydration: preserve items with fallback labels if lookup fails.
      }
    }
  } catch {
    return [...items];
  }

  if (groupNameByManagedTenant.size === 0) {
    return [...items];
  }

  return items.map((item) => {
    if (!hasUnresolvedConflictGroups(item) || !item.managedTenantId || !item.competingOwners) {
      return item;
    }
    const catalog = groupNameByManagedTenant.get(item.managedTenantId);
    if (!catalog || catalog.size === 0) {
      return item;
    }

    let hydratedAny = false;
    const mergedGroupDisplayNames: Record<string, string> = {
      ...(item.groupDisplayNames ?? {}),
    };

    const competingOwners = item.competingOwners.map((owner) => ({
      ...owner,
      matchedCriteria: {
        ...owner.matchedCriteria,
        groups: owner.matchedCriteria.groups.map((group) => {
          if (group.displayName) {
            return group;
          }
          const resolved =
            catalog.get(group.id) ?? catalog.get(normalizeEntraId(group.id)) ?? null;
          if (!resolved) {
            return group;
          }
          hydratedAny = true;
          mergedGroupDisplayNames[group.id] = resolved;
          return {
            ...group,
            displayName: resolved,
          };
        }),
      },
    }));

    if (!hydratedAny) {
      return item;
    }

    return {
      ...item,
      competingOwners,
      groupDisplayNames: mergedGroupDisplayNames,
    };
  });
}

async function enrichIncompleteReconciliationsForDisplay(
  tenantId: string,
  user: IUserWithRoles,
  items: readonly IncompleteEntraTransitionReconciliationSummary[]
): Promise<Array<IncompleteEntraTransitionReconciliationSummary & {
  personDisplayName?: string | null;
  personEmail?: string | null;
  directoryDisplayName?: string | null;
  directoryPrimaryDomain?: string | null;
}>> {
  if (items.length === 0) {
    return [];
  }

  const contactIds = new Set<string>();
  const managedTenantIds = new Set<string>();

  for (const item of items) {
    if (item.sourceContactNameId) contactIds.add(item.sourceContactNameId);
    if (item.destinationContactNameId) contactIds.add(item.destinationContactNameId);
    if (item.managedTenantId) managedTenantIds.add(item.managedTenantId);
  }

  const contactById = new Map<string, { fullName: string | null; email: string | null }>();
  const directoryById = new Map<string, { displayName: string | null; primaryDomain: string | null }>();

  await runWithTenant(tenantId, async () => {
    const { knex } = await createTenantKnex();
    const db = tenantDb(knex, tenantId);

    const contactIdList = Array.from(contactIds);
    if (contactIdList.length > 0) {
      try {
        const contactQuery = db
          .table('contacts')
          .whereIn('contact_name_id', contactIdList)
          .select(['contact_name_id', 'full_name', 'email']);
        const clientScope = await createClientScopeContext(knex, tenantId, user);
        const contactNarrowing = await clientScope.narrowing('contact', 'contacts');
        if (contactNarrowing.narrowed) {
          contactNarrowing.apply(contactQuery);
        }
        const contactRows = (await contactQuery) as Array<{
          contact_name_id?: unknown;
          full_name?: unknown;
          email?: unknown;
        }>;
        for (const row of Array.isArray(contactRows) ? contactRows : []) {
          const id = row?.contact_name_id ? String(row.contact_name_id).trim() : '';
          if (!id) continue;
          contactById.set(id, {
            fullName: row.full_name ? String(row.full_name).trim() || null : null,
            email: row.email ? String(row.email).trim() || null : null,
          });
        }
      } catch {
        // Read-only enrichment fallback.
      }
    }

    const managedTenantIdList = Array.from(managedTenantIds);
    if (managedTenantIdList.length > 0) {
      try {
        const dirRows = (await db
          .table('entra_managed_tenants')
          .whereIn('managed_tenant_id', managedTenantIdList)
          .select(['managed_tenant_id', 'display_name', 'primary_domain'])) as Array<{
          managed_tenant_id?: unknown;
          display_name?: unknown;
          primary_domain?: unknown;
        }>;
        for (const row of Array.isArray(dirRows) ? dirRows : []) {
          const id = row?.managed_tenant_id ? String(row.managed_tenant_id).trim() : '';
          if (!id) continue;
          directoryById.set(id, {
            displayName: row.display_name ? String(row.display_name).trim() || null : null,
            primaryDomain: row.primary_domain ? String(row.primary_domain).trim() || null : null,
          });
        }
      } catch {
        // Read-only enrichment fallback.
      }
    }
  });

  return items.map((item) => {
    const payload = item.payload ?? {};
    const payloadUser =
      payload.user && typeof payload.user === 'object'
        ? (payload.user as Record<string, unknown>)
        : null;
    const contact =
      (item.sourceContactNameId ? contactById.get(item.sourceContactNameId) : undefined) ??
      (item.destinationContactNameId ? contactById.get(item.destinationContactNameId) : undefined);

    const payloadDisplayName =
      (typeof payload.displayName === 'string' && payload.displayName.trim()) ||
      (typeof payloadUser?.displayName === 'string' && payloadUser.displayName.trim()) ||
      null;
    const payloadEmail =
      (typeof payload.matchedEmail === 'string' && payload.matchedEmail.trim()) ||
      (typeof payload.email === 'string' && payload.email.trim()) ||
      (typeof payload.userPrincipalName === 'string' && payload.userPrincipalName.trim()) ||
      (typeof payloadUser?.email === 'string' && payloadUser.email.trim()) ||
      (typeof payloadUser?.userPrincipalName === 'string' && payloadUser.userPrincipalName.trim()) ||
      null;

    const directory = item.managedTenantId ? directoryById.get(item.managedTenantId) : undefined;

    return {
      ...item,
      personDisplayName: payloadDisplayName || contact?.fullName || null,
      personEmail: payloadEmail || contact?.email || null,
      directoryDisplayName: directory?.displayName ?? null,
      directoryPrimaryDomain: directory?.primaryDomain ?? null,
    };
  });
}

export async function GET(request: Request): Promise<Response> {
  const accessGate = await requireEntraAccess('read');
  if (accessGate instanceof Response) {
    return accessGate;
  }

  const url = new URL(request.url);
  const rawLimit = url.searchParams.get('limit');
  const parsedLimit = rawLimit ? Number(rawLimit) : 50;
  if (!Number.isFinite(parsedLimit) || parsedLimit <= 0) {
    return badRequest('limit must be a positive number');
  }

  const [rawItems, rawIncomplete] = await Promise.all([
    listOpenEntraReconciliationQueue(accessGate.tenantId, parsedLimit, accessGate.user as IUserWithRoles),
    listIncompleteEntraTransitionReconciliations({
      tenantId: accessGate.tenantId,
      limit: parsedLimit,
    }),
  ]);

  const [items, incompleteReconciliations] = await Promise.all([
    hydrateMissingOwnershipConflictGroupNames(accessGate.tenantId, rawItems),
    enrichIncompleteReconciliationsForDisplay(
      accessGate.tenantId,
      accessGate.user as IUserWithRoles,
      rawIncomplete
    ),
  ]);

  return ok({ items, incompleteReconciliations });
}
