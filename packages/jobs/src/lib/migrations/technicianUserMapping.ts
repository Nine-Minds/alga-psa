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

export const TECHNICIAN_WARNING = 'TIME_ENTRY_TECHNICIAN_UNMAPPED: Map the technician to an active MSP user in Configure.';

export class UnmappedTechnicianError extends Error {
  constructor() { super(TECHNICIAN_WARNING); }
}
