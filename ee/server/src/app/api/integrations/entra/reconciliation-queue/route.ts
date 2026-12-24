import { badRequest, dynamic, ok, runtime } from '../_responses';
import { requireEntraAccess } from '../_guards';
import { createTenantKnex, runWithTenant } from '@/lib/db';
import { tenantDb } from '@alga-psa/db';
import { listOpenEntraReconciliationQueue } from '@ee/lib/integrations/entra/reconciliationQueueService';
import {
  listIncompleteEntraTransitionReconciliations,
  type IncompleteEntraTransitionReconciliationSummary,
} from '@ee/lib/integrations/entra/sync/transitionEffectsLedger';

export { dynamic, runtime };

async function enrichIncompleteReconciliationsForDisplay(
  tenantId: string,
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
        const contactRows = (await db
          .table('contacts')
          .whereIn('contact_name_id', contactIdList)
          .select(['contact_name_id', 'full_name', 'email'])) as Array<{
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

  const [items, rawIncomplete] = await Promise.all([
    listOpenEntraReconciliationQueue(accessGate.tenantId, parsedLimit),
    listIncompleteEntraTransitionReconciliations({
      tenantId: accessGate.tenantId,
      limit: parsedLimit,
    }),
  ]);

  const incompleteReconciliations = await enrichIncompleteReconciliationsForDisplay(
    accessGate.tenantId,
    rawIncomplete
  );

  return ok({ items, incompleteReconciliations });
}
