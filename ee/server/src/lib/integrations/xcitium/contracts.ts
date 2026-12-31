import { z } from 'zod';
import { xcitiumId, xcitiumUuid } from './deviceIdentity';
export { xcitiumId } from './deviceIdentity';

// Public v1 contracts, not captured customer payloads. Unknown fields (including
// enrollment tokens and HTML) are deliberately discarded at this boundary.
export const companySchema = z.object({ id: xcitiumId, name: z.string().trim().min(1).max(255) });
const optionalField = <T extends z.ZodTypeAny>(schema: T) => schema.optional().catch(undefined);
const textField = optionalField(z.string().trim().min(1));
const numberField = optionalField(z.number().finite().nonnegative());
const timestampField = optionalField(z.number().nonnegative().max(8.64e12));
const ipAddresses = optionalField(z.array(optionalField(z.string().trim().pipe(z.union([z.ipv4(), z.ipv6()]))))
  .transform(values => values.filter((value): value is string => value !== undefined)));
export const deviceSchema = z.object({
  id: xcitiumId,
  uuid: xcitiumUuid.optional(),
  name: z.string().trim().min(1).max(255),
  friendly_name: z.string().optional(),
  company: z.object({ id: xcitiumId }),
  owner: z.object({ id: xcitiumId.optional(), username: z.string().optional(), email: z.string().optional() }).optional(),
  model: textField,
  hardware: optionalField(z.object({
    serial_number: textField, system_model: textField, system_manufacturer: textField, processor: textField,
  })),
  cpu: optionalField(z.object({ total: numberField, frequency: numberField })),
  ram: optionalField(z.object({ usage_percent: optionalField(z.number().min(0).max(100)), usage_mb: numberField, total: numberField })),
  disks: optionalField(z.array(optionalField(z.object({ name: textField, size: numberField, free: numberField })))
    .transform(values => values.filter((value): value is NonNullable<typeof value> => value !== undefined))),
  net: optionalField(z.object({ external_ip_addresses: ipAddresses, internal_ip_addresses: ipAddresses })),
  logged_in_user: textField,
  last_logged_at: timestampField,
  os_type: optionalField(z.number().int().min(1).max(4)),
  os_name: textField,
  os_version: textField,
  agent_version: z.string().optional(),
  is_online: z.boolean().optional(),
  is_deleted: z.boolean().optional(),
  was_active_at: timestampField,
  added_at: timestampField,
  patches_available_count: optionalField(z.number().int().nonnegative()),
  third_party_upgradable_count: optionalField(z.number().int().nonnegative()),
  // Vendor documentation publishes no value tables for these codes, so they are
  // kept raw for diagnostics and never translated into a health status.
  patches_status: optionalField(z.number().int()),
  third_party_patch_status: optionalField(z.number().int()),
  securityClientStatus: optionalField(z.number().int()),
  formfactor: optionalField(z.number().int()),
  active_components: optionalField(z.record(z.string().regex(/^[A-Za-z0-9_-]{1,32}$/), optionalField(z.number().int()))),
  ccs_version: textField,
  is_ces_installed: optionalField(z.boolean()),
  is_edr_installed: optionalField(z.boolean()),
  is_edr_available: optionalField(z.boolean()),
});
export type XcitiumCompany = z.infer<typeof companySchema>;
export type XcitiumDevice = z.infer<typeof deviceSchema>;

/** Identity-verified v2 device summary (`GET /devices/{id}/summary`). */
export interface XcitiumDeviceSummary {
  id: number;
  uuid: string;
  osType: number;
  rebootRequired?: boolean;
  lastRebootAt?: string;
  lastRebootReason?: string;
}

// v2 specification code tables, decoded to readable names. Codes outside the
// tables decode to 'unknown' and are never guessed.
export const XCITIUM_COMPONENT_STATES = { [-1]: 'error', 1: 'active', 2: 'not_active', 3: 'not_installed', 4: 'sandbox_with_baseline' } as const;
export const XCITIUM_MALWARE_STATUSES = { 1: 'unknown', 2: 'requires_attention', 3: 'none_detected' } as const;
export const XCITIUM_VIRUS_DB_STATES = { 0: 'unknown', 1: 'complete', 2: 'updating', 3: 'sent', 4: 'aborted', 5: 'failed', 6: 'empty_db' } as const;
export const XCITIUM_SCAN_STATES = { 0: 'unknown', 1: 'complete', 2: 'in_progress', 3: 'failed', 5: 'canceled', 7: 'starting' } as const;
type Decoded<T> = T[keyof T] | 'unknown';

/** One device's Client Security state (`POST /devices/load-with-ccs-details`). */
export interface XcitiumSecurityStatus {
  antivirusInstalled?: boolean;
  antivirus: Decoded<typeof XCITIUM_COMPONENT_STATES>;
  firewall: Decoded<typeof XCITIUM_COMPONENT_STATES>;
  containment: Decoded<typeof XCITIUM_COMPONENT_STATES>;
  malware: Decoded<typeof XCITIUM_MALWARE_STATUSES>;
  virusDb: Decoded<typeof XCITIUM_VIRUS_DB_STATES>;
  lastScanState: Decoded<typeof XCITIUM_SCAN_STATES>;
  lastScanAt?: string;
}

export class XcitiumError extends Error {
  constructor(message: string) { super(message); this.name = 'XcitiumError'; }
}
export function xcitiumErrorMessage(error: unknown): string {
  return error instanceof XcitiumError ? error.message : 'The Xcitium operation failed. Please try again.';
}

export const XCITIUM_TOKEN_SECRET = 'xcitium_api_token';
export function validateXcitiumToken(value: string | null | undefined): string {
  const token = value?.trim();
  if (!token || token.length > 4096 || !/^[!-~]+$/.test(token)) throw new XcitiumError('Enter a valid Xcitium API token.');
  return token;
}
