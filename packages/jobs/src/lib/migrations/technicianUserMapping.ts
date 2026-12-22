import type { TenantDb } from '@alga-psa/db';
import { extractCheckoutUserHolderIdentity } from './checkoutUserMapping';

export function extractTechnicianIdentity(payload: Record<string, unknown>) {
  return extractCheckoutUserHolderIdentity({
    holder_user_email: payload.technician_email,
    holder_external_identifier: payload.technician_external_identifier,
    holder_name: payload.technician_name,
  });
}

// Only the exact key shown in Configure can authorize attribution. A weaker
// identifier (e.g. a shared display name) must never override an unmapped email.
export function lookupMappedTechnicianUserId(mapping: Record<string, string> | undefined, payload: Record<string, unknown>) {
  const { key } = extractTechnicianIdentity(payload);
  if (!mapping || !key || !Object.prototype.hasOwnProperty.call(mapping, key)) return null;
  const value = mapping[key];
  return typeof value === 'string' ? value.trim() || null : null;
}

export const TECHNICIAN_WARNING = 'TIME_ENTRY_TECHNICIAN_UNMAPPED';

export class UnmappedTechnicianError extends Error {
  constructor() { super(TECHNICIAN_WARNING); }
}

// The resolver index retains seat identities even after revocation. Internal
// user type alone cannot distinguish customer technicians from MSP staff.
export function seatSubjects(db: TenantDb) {
  return db.table('authorization_resolver_subjects').where({ resolver_id: 'co-managed-seat' }).select('user_id');
}

export function activeMspTechnicians(db: TenantDb) {
  return db.table('users').where({ user_type: 'internal', is_inactive: false })
    .whereNotIn('user_id', seatSubjects(db));
}
