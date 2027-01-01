import { createTenantKnex, runWithTenant } from '@/lib/db';
import { tenantDb } from '@alga-psa/db';
import type { EntraSyncUser } from './types';

export interface EntraContactMatchCandidate {
  contactNameId: string;
  clientId: string | null;
  email: string | null;
  fullName: string | null;
  isInactive: boolean;
}

function normalizeEmail(value: string | null | undefined): string | null {
  if (typeof value !== 'string') {
    return null;
  }

  const normalized = value.trim().toLowerCase();
  return normalized.length > 0 ? normalized : null;
}

function isValidEmailLike(value: string | null): value is string {
  if (!value) {
    return false;
  }

  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

export function canAutoLinkEntraUserByEmail(user: EntraSyncUser): boolean {
  const normalized = normalizeEmail(user.email || user.userPrincipalName);
  return isValidEmailLike(normalized);
}

export async function findExistingLinkedContactForClient(
  tenantId: string,
  clientId: string,
  user: EntraSyncUser
): Promise<EntraContactMatchCandidate | null> {
  const scopedClientId = typeof clientId === 'string' ? clientId.trim() : '';
  if (!scopedClientId) {
    return null;
  }

  return runWithTenant(tenantId, async () => {
    const { knex } = await createTenantKnex();
    const db = tenantDb(knex, tenantId);
    const query = db.table('entra_contact_links as link');
    db.tenantJoin(query, 'contacts as contact', 'link.contact_name_id', 'contact.contact_name_id');

    const row = await query
      .where({
        'link.client_id': scopedClientId,
        'contact.client_id': scopedClientId,
        'link.entra_tenant_id': user.entraTenantId,
        'link.entra_object_id': user.entraObjectId,
      })
      .orderBy('link.is_active', 'desc')
      .orderBy('link.updated_at', 'desc')
      .first({
        contact_name_id: 'contact.contact_name_id',
        client_id: 'contact.client_id',
        email: 'contact.email',
        full_name: 'contact.full_name',
        is_inactive: 'contact.is_inactive',
      });

    if (!row?.contact_name_id) {
      return null;
    }

    return {
      contactNameId: String(row.contact_name_id),
      clientId: row.client_id ? String(row.client_id) : null,
      email: row.email ? String(row.email) : null,
      fullName: row.full_name ? String(row.full_name) : null,
      isInactive: Boolean(row.is_inactive),
    };
  });
}

export async function findContactMatchesByEmail(
  tenantId: string,
  clientId: string,
  user: EntraSyncUser
): Promise<EntraContactMatchCandidate[]> {
  const scopedClientId = typeof clientId === 'string' ? clientId.trim() : '';
  if (!scopedClientId || !canAutoLinkEntraUserByEmail(user)) {
    return [];
  }
  const normalizedEmail = normalizeEmail(user.email || user.userPrincipalName) as string;

  return runWithTenant(tenantId, async () => {
    const { knex } = await createTenantKnex();
    const rows = await tenantDb(knex, tenantId).table('contacts')
      .where({
        client_id: scopedClientId,
      })
      .andWhereRaw('lower(email) = ?', [normalizedEmail])
      .select(['contact_name_id', 'client_id', 'email', 'full_name', 'is_inactive'])
      .orderBy('updated_at', 'desc');

    return rows.map((row: any) => ({
      contactNameId: String(row.contact_name_id),
      clientId: row.client_id ? String(row.client_id) : null,
      email: row.email ? String(row.email) : null,
      fullName: row.full_name ? String(row.full_name) : null,
      isInactive: Boolean(row.is_inactive),
    }));
  });
}
