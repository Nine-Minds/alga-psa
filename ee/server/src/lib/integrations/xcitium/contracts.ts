import { z } from 'zod';
import process from 'node:process';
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
  patches_available_count: z.number().int().nonnegative().optional(),
});
export type XcitiumCompany = z.infer<typeof companySchema>;
export type XcitiumDevice = z.infer<typeof deviceSchema>;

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
export function xcitiumPreviewEnabled(): boolean {
  return process.env.XCITIUM_API_PREVIEW_ENABLED === 'true';
}
export function assertXcitiumPreviewEnabled(): void {
  if (!xcitiumPreviewEnabled()) throw new XcitiumError('Xcitium API access is disabled for this preview.');
}
