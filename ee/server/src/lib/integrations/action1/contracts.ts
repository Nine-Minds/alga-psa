import { z } from 'zod';

/**
 * Public v3 contracts read from Action1's OpenAPI spec and API documentation,
 * not from captured customer payloads. Unknown fields are discarded at this
 * boundary; nothing raw is carried into assets.
 */

/** The five documented regional deployments. There is no free-form host, so
 * credentials can only ever be sent to an Action1 origin. */
export const ACTION1_REGION_ORIGINS = {
  na: 'https://app.action1.com',
  'na-2': 'https://app.na-2.action1.com',
  eu: 'https://app.eu.action1.com',
  uk: 'https://app.uk.action1.com',
  au: 'https://app.au.action1.com',
} as const satisfies Record<string, string>;

export type Action1Region = keyof typeof ACTION1_REGION_ORIGINS;
export const action1RegionSchema = z.enum(Object.keys(ACTION1_REGION_ORIGINS) as [Action1Region, ...Action1Region[]]);
export const ACTION1_REGIONS = action1RegionSchema.options;

/** v3 is the only version with a public spec; v4 lives at /api/4.0 on the same hosts. */
export const ACTION1_API_PATH = '/api/3.0';

export class Action1Error extends Error {
  /** HTTP status behind the failure, when there was one. Lets a caller branch
   * (a permission refusal falls back to the console deep link) without any
   * response body reaching the message. */
  readonly status?: number;
  constructor(message: string, status?: number) { super(message); this.name = 'Action1Error'; this.status = status; }
}
export function action1ErrorMessage(error: unknown): string {
  return error instanceof Action1Error ? error.message : 'The Action1 operation failed. Please try again.';
}

export function action1RegionOrigin(region: string | null | undefined): string {
  const parsed = action1RegionSchema.safeParse(region);
  if (!parsed.success) throw new Action1Error('Select an Action1 region before connecting.');
  return ACTION1_REGION_ORIGINS[parsed.data];
}

/** The stored instance_url is a region origin; recover the region for the UI. */
export function action1RegionForOrigin(origin: string | null | undefined): Action1Region | null {
  const entry = Object.entries(ACTION1_REGION_ORIGINS).find(([, value]) => value === origin?.trim());
  return entry ? (entry[0] as Action1Region) : null;
}

export const ACTION1_CLIENT_ID_SECRET = 'action1_client_id';
export const ACTION1_CLIENT_SECRET_SECRET = 'action1_client_secret';

/** Credentials are opaque printable strings; reject anything that could not be
 * sent as a header or form value. */
function credential(value: string | null | undefined, label: string): string {
  const trimmed = value?.trim();
  if (!trimmed || trimmed.length > 1024 || !/^[!-~]+$/.test(trimmed)) throw new Action1Error(`Enter a valid Action1 ${label}.`);
  return trimmed;
}
export const validateAction1ClientId = (value: string | null | undefined) => credential(value, 'client ID');
export const validateAction1ClientSecret = (value: string | null | undefined) => credential(value, 'client secret');

/** Many Action1 flags are the strings Yes/No rather than booleans, and the
 * casing differs between objects. */
export const action1YesNo = z.union([z.boolean(), z.string()]).transform(value => {
  if (typeof value === 'boolean') return value;
  const normalized = value.trim().toLowerCase();
  return normalized === 'yes' || normalized === 'true' || normalized === '1';
});

const optionalField = <T extends z.ZodTypeAny>(schema: T) => schema.optional().catch(undefined);
const textField = optionalField(z.string().trim().min(1).max(1024));
const countField = optionalField(z.coerce.number().int().min(0).max(1_000_000));
export const action1Id = z.string().trim().min(1).max(255);

export const action1OrganizationSchema = z.object({
  id: action1Id,
  name: z.string().trim().min(1).max(255),
  description: textField,
});
export type Action1Organization = z.infer<typeof action1OrganizationSchema>;

export const action1EndpointSchema = z.object({
  id: action1Id,
  organization_id: optionalField(action1Id),
  name: textField,
  device_name: textField,
  serial: textField,
  manufacturer: textField,
  OS: textField,
  platform: textField,
  architecture: textField,
  address: textField,
  MAC: textField,
  user: textField,
  last_seen: textField,
  last_boot_time: textField,
  status: textField,
  reboot_required: optionalField(action1YesNo),
  agent_version: textField,
  CPU_name: textField,
  RAM: textField,
  disk: textField,
  missing_updates: optionalField(z.object({ critical: countField, other: countField })),
  vulnerabilities: optionalField(z.object({ critical: countField, other: countField })),
  custom: optionalField(z.array(z.object({ name: textField, value: textField })).max(100)),
});
export type Action1Endpoint = z.infer<typeof action1EndpointSchema>;

/** Installed-software rows use display names with spaces as keys. */
export const action1SoftwareRowSchema = z.object({
  Name: z.string().trim().min(1).max(1024),
  Vendor: optionalField(z.string().trim().max(1024)),
  Version: optionalField(z.string().trim().max(1024)),
  'Install Location': optionalField(z.string().trim().max(1024)),
});
export type Action1SoftwareRow = z.infer<typeof action1SoftwareRowSchema>;

export const action1RemoteSessionSchema = z.object({
  id: optionalField(action1Id),
  connected: optionalField(action1YesNo),
  remote_session: optionalField(z.string().trim().max(4096)),
  endpoint_name: textField,
});
export type Action1RemoteSession = z.infer<typeof action1RemoteSessionSchema>;

/** Offset-paged envelope. The abridged form omits next_page. */
export const action1PageSchema = z.object({
  items: z.array(z.unknown()).max(1000),
  total_items: optionalField(z.coerce.number().int().min(0).max(1_000_000)),
  limit: optionalField(z.coerce.number().int().min(1).max(1000)),
  next_page: optionalField(z.string().max(4096)),
});

/** Tunables stored in rmm_integrations.settings.action1. The request ceiling
 * stays below Action1's recommended 30 per minute per enterprise because the
 * throttle is per process and the web server and worker each hold one. */
export const ACTION1_REQUESTS_PER_MINUTE_DEFAULT = 20;
export const ACTION1_REQUESTS_PER_MINUTE_MIN = 5;
export const ACTION1_REQUESTS_PER_MINUTE_MAX = 30;
export const ACTION1_SOFTWARE_PER_RUN_DEFAULT = 50;

export interface Action1Settings {
  requestsPerMinute: number;
  softwarePerRun: number;
  includePatchCounts: boolean;
  /** Set when a live tenant shows the session URL is unusable without a
   * console login; remote launch then returns the console deep link. */
  consoleDeepLinkFallback: boolean;
}

export function parseAction1Settings(raw: unknown): Action1Settings {
  const settings = typeof raw === 'string' ? safeJson(raw) : ((raw ?? {}) as Record<string, unknown>);
  const own = (settings.action1 ?? {}) as Record<string, unknown>;
  const rpm = Number(own.requestsPerMinute);
  const perRun = Number(own.softwarePerRun);
  return {
    requestsPerMinute: Number.isFinite(rpm)
      ? Math.min(ACTION1_REQUESTS_PER_MINUTE_MAX, Math.max(ACTION1_REQUESTS_PER_MINUTE_MIN, Math.round(rpm)))
      : ACTION1_REQUESTS_PER_MINUTE_DEFAULT,
    softwarePerRun: Number.isFinite(perRun) ? Math.min(500, Math.max(0, Math.round(perRun))) : ACTION1_SOFTWARE_PER_RUN_DEFAULT,
    includePatchCounts: own.includePatchCounts !== false,
    consoleDeepLinkFallback: own.consoleDeepLinkFallback === true,
  };
}

function safeJson(value: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}
