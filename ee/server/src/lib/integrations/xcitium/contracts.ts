import { z } from 'zod';
import process from 'node:process';
import { xcitiumId, xcitiumUuid } from './deviceIdentity';
export { xcitiumId } from './deviceIdentity';

// Public v1 contracts, not captured customer payloads. Unknown fields (including
// enrollment tokens and HTML) are deliberately discarded at this boundary.
export const companySchema = z.object({ id: xcitiumId, name: z.string().trim().min(1).max(255) });
export const deviceSchema = z.object({
  id: xcitiumId,
  uuid: xcitiumUuid.optional(),
  name: z.string().trim().min(1).max(255),
  friendly_name: z.string().optional(),
  company: z.object({ id: xcitiumId }),
  owner: z.object({ id: xcitiumId.optional(), username: z.string().optional(), email: z.string().optional() }).optional(),
  model: z.preprocess(value => value === null ? undefined : value, z.string().optional()),
  os_name: z.preprocess(value => value === null ? undefined : value, z.string().trim().optional()),
  os_version: z.string().optional(),
  agent_version: z.string().optional(),
  is_online: z.boolean().optional(),
  is_deleted: z.boolean().optional(),
  was_active_at: z.number().nonnegative().optional(),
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
