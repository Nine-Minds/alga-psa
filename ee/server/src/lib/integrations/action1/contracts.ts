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

/**
 * Deployment-level override for the Action1 origin, following the convention
 * LEVELIO_API_BASE_URL and HUNTRESS_API_BASE_URL already set. It is read from
 * the server environment only: never tenant input, never stored in
 * `rmm_integrations`, never shown or editable in the settings UI, so no
 * customer-supplied value can redirect a credential. When it is set, the token
 * call, every API call and the remote-session URL check accept that origin
 * (plain http included, for a local emulator). When it is unset — which is
 * every production deployment — the only reachable hosts are the five fixed
 * https action1.com origins above.
 */
export function action1BaseUrlOverride(): string | null {
  const raw = process.env.ACTION1_API_BASE_URL?.trim();
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url.origin;
  } catch {
    return null;
  }
}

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
 * throttle is held per tenant per process, and the web server and the job
 * worker each hold one. */
export const ACTION1_REQUESTS_PER_MINUTE_DEFAULT = 20;
export const ACTION1_REQUESTS_PER_MINUTE_MIN = 5;
export const ACTION1_REQUESTS_PER_MINUTE_MAX = 30;
export const ACTION1_SOFTWARE_PER_RUN_DEFAULT = 50;

/**
 * Software calls one request-bound "Sync endpoints now" may make inline.
 *
 * A software pull is one throttled call per endpoint, so the scheduled
 * rotation's 50 would be at least 150 seconds at the default 20 requests a
 * minute — long past the proxy budget of the server action an admin is waiting
 * on. Listing and ingest stay inline (that is the feedback the button exists
 * for: a 1,000-endpoint estate is about ten listing calls, ~30 s), and the
 * software rotation is capped to this many endpoints, roughly ten more
 * seconds. The rest arrives from the scheduled rotation, from the next manual
 * sync — the rotation is oldest-first, so repeats make progress — or at once
 * from an asset's own Refresh.
 */
export const ACTION1_INLINE_SOFTWARE_LIMIT = 3;

/**
 * The four condition signals derived by polling the endpoint listing — the
 * same five-signal family Action1's own Jira and HaloPSA connectors derive,
 * minus failed automations, which needs extra fan-out calls. Every signal is
 * off by default because workstation-offline tickets are noise for most MSPs.
 */
export const ACTION1_ALERT_SIGNALS = [
  { id: 'ENDPOINT_OFFLINE', conditionKey: 'action1_endpoint_offline', defaultGraceMinutes: 24 * 60, requiresPatchCounts: false },
  { id: 'REBOOT_REQUIRED', conditionKey: 'action1_reboot_required', defaultGraceMinutes: 72 * 60, requiresPatchCounts: false },
  { id: 'MISSING_CRITICAL_UPDATES', conditionKey: 'action1_missing_critical_updates', defaultGraceMinutes: 0, requiresPatchCounts: true },
  { id: 'CRITICAL_VULNERABILITIES', conditionKey: 'action1_critical_vulnerabilities', defaultGraceMinutes: 0, requiresPatchCounts: true },
] as const satisfies ReadonlyArray<{ id: string; conditionKey: string; defaultGraceMinutes: number; requiresPatchCounts: boolean }>;

export type Action1AlertSignalId = (typeof ACTION1_ALERT_SIGNALS)[number]['id'];
export const ACTION1_ALERT_SIGNAL_IDS = ACTION1_ALERT_SIGNALS.map(signal => signal.id) as Action1AlertSignalId[];

export interface Action1AlertSignalSettings {
  enabled: boolean;
  graceMinutes: number;
}

/** A week is the longest grace a condition can usefully carry; past that the
 * reconciliation window and the alert-poll interval stop lining up. */
const ACTION1_MAX_GRACE_MINUTES = 7 * 24 * 60;

export interface Action1Settings {
  requestsPerMinute: number;
  softwarePerRun: number;
  includePatchCounts: boolean;
  /** Set when a live tenant shows the session URL is unusable without a
   * console login; remote launch then returns the console deep link. */
  consoleDeepLinkFallback: boolean;
  alerts: Record<Action1AlertSignalId, Action1AlertSignalSettings>;
  /** Mirrors the shared alert-polling schedule, clamped by the job. */
  alertPollingIntervalMinutes: number;
}

export function parseAction1Settings(raw: unknown): Action1Settings {
  const settings = typeof raw === 'string' ? safeJson(raw) : ((raw ?? {}) as Record<string, unknown>);
  const own = (settings.action1 ?? {}) as Record<string, unknown>;
  const rpm = Number(own.requestsPerMinute);
  const perRun = Number(own.softwarePerRun);
  const rawAlerts = (own.alerts ?? {}) as Record<string, unknown>;
  const alerts = {} as Record<Action1AlertSignalId, Action1AlertSignalSettings>;
  for (const signal of ACTION1_ALERT_SIGNALS) {
    const configured = (rawAlerts[signal.id] ?? {}) as Record<string, unknown>;
    const grace = Number(configured.graceMinutes);
    alerts[signal.id] = {
      enabled: configured.enabled === true,
      graceMinutes: Number.isFinite(grace)
        ? Math.min(ACTION1_MAX_GRACE_MINUTES, Math.max(0, Math.round(grace)))
        : signal.defaultGraceMinutes,
    };
  }
  const pollInterval = Number((settings.alertPolling as Record<string, unknown> | undefined)?.intervalMinutes);
  return {
    requestsPerMinute: Number.isFinite(rpm)
      ? Math.min(ACTION1_REQUESTS_PER_MINUTE_MAX, Math.max(ACTION1_REQUESTS_PER_MINUTE_MIN, Math.round(rpm)))
      : ACTION1_REQUESTS_PER_MINUTE_DEFAULT,
    softwarePerRun: Number.isFinite(perRun) ? Math.min(500, Math.max(0, Math.round(perRun))) : ACTION1_SOFTWARE_PER_RUN_DEFAULT,
    includePatchCounts: own.includePatchCounts !== false,
    consoleDeepLinkFallback: own.consoleDeepLinkFallback === true,
    alerts,
    alertPollingIntervalMinutes: Number.isFinite(pollInterval) && pollInterval > 0 ? Math.round(pollInterval) : 15,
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
