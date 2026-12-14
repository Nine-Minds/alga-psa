import type { EmulatorCore, HostEnv } from '@alga-psa/emulator-host';

/**
 * Action1-shaped error the wire shell serializes. Action1's v3 spec documents
 * an error object with `message` and an optional `details` map (the 429 carries
 * `details.retry_after`); the envelope below follows that shape — see
 * PROTOCOL_PARITY.md for what is documented and what is an emulator choice.
 */
export class Action1WireError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly headers: Record<string, string> = {},
    public readonly details: Record<string, unknown> = {},
    public readonly code?: string,
  ) {
    super(message);
    this.name = 'Action1WireError';
  }

  toEnvelope(): Record<string, unknown> {
    return {
      message: this.message,
      ...(this.code ? { code: this.code } : {}),
      ...(Object.keys(this.details).length ? { details: this.details } : {}),
    };
  }
}

// ── Documented enums and constants ───────────────────────────────────────

/** `Connected` / `Disconnected` / `Pending Uninstall`. */
export const ACTION1_ENDPOINT_STATUSES = ['Connected', 'Disconnected', 'Pending Uninstall'] as const;
export type Action1EndpointStatus = (typeof ACTION1_ENDPOINT_STATUSES)[number];

/** `SUCCESS` ≤ 7 days, `WARNING` 8–30, `ERROR` > 30 since `last_seen`. */
export const ACTION1_ONLINE_STATUSES = ['SUCCESS', 'WARNING', 'ERROR'] as const;

/** The four platform families the endpoint listing reports. */
export const ACTION1_PLATFORMS = ['Windows', 'Windows Server', 'macOS', 'Linux'] as const;
export type Action1Platform = (typeof ACTION1_PLATFORMS)[number];

/** `/api/3.0` is the only version with a public spec. */
export const ACTION1_API_PATH = '/api/3.0';

export const ACTION1_DEFAULT_CLIENT_ID = 'algasim-action1-client';
export const ACTION1_DEFAULT_CLIENT_SECRET = 'algasim-action1-secret';

/** Action1 "recommends keeping request rates below 30 requests per minute per
 * Action1 Enterprise"; the emulator answers 429 past the configured ceiling. */
export const ACTION1_DEFAULT_REQUESTS_PER_MINUTE = 0; // 0 = no ceiling until configured
export const ACTION1_DEFAULT_RETRY_AFTER_SECONDS = 30;

/** `expires_in` from the documented token response. */
export const ACTION1_TOKEN_TTL_SECONDS = 3600;

/** The maximum `limit` the emulator serves. Undocumented upstream; PSAction1
 * caps at 200 and Action1's own Halo connector asks for 100. */
export const ACTION1_MAX_LIMIT = 200;
export const ACTION1_DEFAULT_LIMIT = 100;

// ── Vendor resources ──────────────────────────────────────────────────────

export interface Action1OrganizationRecord {
  id: string;
  type: 'organization';
  name: string;
  description: string;
  [key: string]: unknown;
}

export interface Action1UpdateCounts {
  critical: number;
  other: number;
}

export interface Action1EndpointRecord {
  id: string;
  organization_id: string;
  name: string;
  device_name: string;
  comment: string;
  address: string;
  MAC: string;
  OS: string;
  platform: Action1Platform;
  architecture: string;
  manufacturer: string;
  serial: string;
  CPU_model: string;
  CPU_name: string;
  CPU_size: string;
  RAM: string;
  disk: string;
  video: string;
  NIC: string;
  WiFi: string;
  agent_version: string;
  agent_install_date: string;
  last_seen: string;
  last_boot_time: string;
  status: Action1EndpointStatus;
  subscription_status: string;
  user: string;
  AD_organization_unit: string;
  AD_security_groups: string[];
  /** Serialized as the strings `Yes` / `No`, as Action1 does. */
  reboot_required: boolean;
  missing_updates: Action1UpdateCounts;
  vulnerabilities: Action1UpdateCounts;
  custom: Array<{ name: string; value: string }>;
  [key: string]: unknown;
}

/** Installed-software rows key on display names with spaces. */
export interface Action1SoftwareRecord {
  Name: string;
  Vendor: string;
  Version: string;
  'Install Type': string;
  Platform: string;
  'Update Status': string;
  'Install Location': string;
  'Installed For': string;
  'Install Date': string;
  [key: string]: unknown;
}

export interface Action1RemoteSessionRecord {
  id: string;
  organization_id: string;
  endpoint_id: string;
  endpoint_name: string;
  connection_type: string;
  current_ip: string;
  user_id: string;
  enterprise_id: string;
  monitor_count: number;
  current_monitor: number;
  /** Polls remaining before `connected` flips to yes. */
  pollsRemaining: number;
  connected: boolean;
  created_at: string;
}

export interface Action1TokenRecord {
  access_token: string;
  refresh_token: string;
  client_id: string;
  /** Epoch milliseconds on the virtual clock. */
  expiresAt: number;
  revoked: boolean;
}

export interface Action1AutomationRecord {
  id: string;
  organization_id: string;
  template_id: string;
  status: string;
  created_at: string;
}

export interface OperationFault {
  /** `GET /endpoints/managed/all`, a trailing-`*` prefix, or `*`. */
  operation: string;
  status: number;
  message: string;
  retryAfterSeconds: number | null;
  remaining: number;
}

export interface ListingFaults {
  /** Milliseconds of delay added to every paged listing response. */
  slowListingMs: number;
  /** Adds this much to `total_items` from the second page onwards. */
  totalItemsDrift: number;
  /** Repeats the first item of each page after the first. */
  duplicateIds: boolean;
  /** Serves a page whose `items` is not an array. */
  malformedPage: boolean;
  /** Remote sessions never report `connected: yes`. */
  remoteSessionStuck: boolean;
  /** Remote-session creation is refused (ETP / missing `remote_connect`). */
  remoteSessionRefused: { status: number; message: string } | null;
}

export interface Action1Config {
  clientId: string;
  clientSecret: string;
  enterpriseId: string;
  /** Requests per minute before a 429; 0 disables the ceiling. */
  requestsPerMinute: number;
  retryAfterSeconds: number;
  /** Documented bearer lifetime. Shorten it to exercise a consumer's
   * refresh-before-expiry margin without moving the clock. */
  tokenTtlSeconds: number;
  /**
   * Largest page the emulator will serve, whatever `limit` was asked for; 0
   * serves the requested limit. The maximum `limit` Action1 honours is
   * undocumented, so a consumer must cope with a page shorter than the one it
   * asked for and still walk the whole listing.
   */
  maxPageSize: number;
}

export interface Action1Snapshot {
  config: Action1Config;
  organizations: Action1OrganizationRecord[];
  endpoints: Action1EndpointRecord[];
  software: Array<{ endpointId: string; rows: Action1SoftwareRecord[] }>;
  sessions: Action1RemoteSessionRecord[];
  automations: Action1AutomationRecord[];
  counters: Counters;
}

interface Counters {
  organization: number;
  endpoint: number;
  session: number;
  token: number;
  automation: number;
}

function zeroCounters(): Counters {
  return { organization: 0, endpoint: 0, session: 0, token: 0, automation: 0 };
}

function defaultConfig(): Action1Config {
  return {
    clientId: ACTION1_DEFAULT_CLIENT_ID,
    clientSecret: ACTION1_DEFAULT_CLIENT_SECRET,
    enterpriseId: 'algasim-enterprise',
    requestsPerMinute: ACTION1_DEFAULT_REQUESTS_PER_MINUTE,
    retryAfterSeconds: ACTION1_DEFAULT_RETRY_AFTER_SECONDS,
    tokenTtlSeconds: ACTION1_TOKEN_TTL_SECONDS,
    maxPageSize: 0,
  };
}

function defaultListingFaults(): ListingFaults {
  return {
    slowListingMs: 0,
    totalItemsDrift: 0,
    duplicateIds: false,
    malformedPage: false,
    remoteSessionStuck: false,
    remoteSessionRefused: null,
  };
}

/** Action1 renders timestamps as `YYYY-MM-DD_HH-mm-ss`. The timezone is not
 * documented; the emulator uses UTC and says so in PROTOCOL_PARITY.md. */
export function action1Timestamp(date: Date): string {
  const iso = date.toISOString();
  return `${iso.slice(0, 10)}_${iso.slice(11, 19).replace(/:/g, '-')}`;
}

/** Deterministic GUID-shaped ids, so a replayed scenario produces the same
 * external ids an asset mapping is keyed on. */
function guid(prefix: number, index: number): string {
  const tail = index.toString(16).padStart(12, '0');
  const block = prefix.toString(16).padStart(4, '0');
  return `a1${block.slice(0, 2)}${block.slice(2)}-0000-4000-8000-${tail}`;
}

export interface SeedOrganizationInput {
  id?: string;
  name: string;
  description?: string;
}

export interface SeedEndpointInput {
  id?: string;
  organization_id: string;
  name: string;
  platform?: Action1Platform;
  OS?: string;
  status?: Action1EndpointStatus;
  serial?: string;
  manufacturer?: string;
  address?: string;
  MAC?: string;
  user?: string;
  RAM?: string;
  disk?: string;
  CPU_name?: string;
  agent_version?: string;
  architecture?: string;
  reboot_required?: boolean;
  missing_updates?: Action1UpdateCounts;
  vulnerabilities?: Action1UpdateCounts;
  custom?: Array<{ name: string; value: string }>;
  /** Minutes since the endpoint was last seen; defaults to 0 (just now). */
  lastSeenMinutesAgo?: number;
  software?: Action1SoftwareRecord[];
}

const OS_BY_PLATFORM: Record<Action1Platform, string> = {
  Windows: 'Windows 11 Pro 24H2 (build 26100)',
  'Windows Server': 'Windows Server 2022 Standard (build 20348)',
  macOS: 'macOS 15.2 Sequoia',
  Linux: 'Ubuntu 24.04.1 LTS',
};

/**
 * Deterministic Action1-shaped state machine. No I/O, no wall time
 * (`env.clock`), no `Math.random()` (`env.rng`). The wire shell adapts these
 * operations to the documented `/api/3.0` REST surface.
 */
export class Action1EmulatorCore implements EmulatorCore {
  readonly env: HostEnv;
  config: Action1Config = defaultConfig();

  readonly organizations = new Map<string, Action1OrganizationRecord>();
  readonly endpoints = new Map<string, Action1EndpointRecord>();
  readonly software = new Map<string, Action1SoftwareRecord[]>();
  readonly sessions = new Map<string, Action1RemoteSessionRecord>();
  readonly automations = new Map<string, Action1AutomationRecord>();
  readonly tokens = new Map<string, Action1TokenRecord>();

  readonly operationFaults: OperationFault[] = [];
  listingFaults: ListingFaults = defaultListingFaults();

  /** Sliding one-minute window of request times, for the rate-limit ceiling. */
  private requestWindow: number[] = [];
  private counters: Counters = zeroCounters();

  constructor(env: HostEnv) {
    this.env = env;
    this.seedDefaults();
  }

  reset(): void {
    this.config = defaultConfig();
    this.organizations.clear();
    this.endpoints.clear();
    this.software.clear();
    this.sessions.clear();
    this.automations.clear();
    this.tokens.clear();
    this.operationFaults.length = 0;
    this.listingFaults = defaultListingFaults();
    this.requestWindow = [];
    this.counters = zeroCounters();
    this.seedDefaults();
  }

  snapshot(): Action1Snapshot {
    return structuredClone({
      config: this.config,
      organizations: [...this.organizations.values()],
      endpoints: [...this.endpoints.values()],
      software: [...this.software.entries()].map(([endpointId, rows]) => ({ endpointId, rows })),
      sessions: [...this.sessions.values()],
      automations: [...this.automations.values()],
      counters: this.counters,
    });
  }

  restore(state: unknown): void {
    const snap = structuredClone(state) as Action1Snapshot;
    this.reset();
    this.organizations.clear();
    this.endpoints.clear();
    this.software.clear();
    this.config = { ...defaultConfig(), ...snap.config };
    for (const organization of snap.organizations ?? []) this.organizations.set(organization.id, organization);
    for (const endpoint of snap.endpoints ?? []) this.endpoints.set(endpoint.id, endpoint);
    for (const entry of snap.software ?? []) this.software.set(entry.endpointId, entry.rows);
    for (const session of snap.sessions ?? []) this.sessions.set(session.id, session);
    for (const automation of snap.automations ?? []) this.automations.set(automation.id, automation);
    this.counters = { ...zeroCounters(), ...snap.counters };
  }

  now(): Date {
    return this.env.clock.now();
  }

  // ── Default MSP dataset ─────────────────────────────────────────────────

  /**
   * The emulator comes up holding a usable MSP dataset so a tester can connect
   * and map organizations without a single control call. Four organizations —
   * one deliberately left unmapped for the "Add new client" path — and 25
   * endpoints across Windows, Windows Server, macOS and Linux, some offline,
   * some reboot-required, some with critical updates and vulnerabilities.
   */
  private seedDefaults(): void {
    const orgs = [
      this.createOrganization({ name: 'Northwind Traders', description: 'Seeded Action1 organization' }),
      this.createOrganization({ name: 'Emerald City Dental', description: 'Seeded Action1 organization' }),
      this.createOrganization({ name: 'Tin Man Manufacturing', description: 'Seeded Action1 organization' }),
      this.createOrganization({ name: 'Rabbit Hole Logistics', description: 'Left unmapped: map it with Add new client' }),
    ];
    const plan: Array<[number, Action1Platform, number]> = [
      [0, 'Windows', 5],
      [0, 'Windows Server', 2],
      [0, 'macOS', 1],
      [1, 'Windows', 4],
      [1, 'macOS', 2],
      [1, 'Linux', 1],
      [2, 'Windows', 4],
      [2, 'Windows Server', 1],
      [2, 'Linux', 1],
      [3, 'Windows', 3],
      [3, 'macOS', 1],
    ];
    let index = 0;
    for (const [orgIndex, platform, count] of plan) {
      for (let n = 1; n <= count; n += 1) {
        index += 1;
        const offline = index % 7 === 0;
        const rebootRequired = index % 5 === 0;
        const criticalUpdates = index % 4 === 0 ? 3 : 0;
        const criticalVulns = index % 6 === 0 ? 2 : 0;
        const prefix = platform === 'Windows Server' ? 'SRV' : platform === 'macOS' ? 'MAC' : platform === 'Linux' ? 'LNX' : 'WS';
        this.createEndpoint({
          organization_id: orgs[orgIndex].id,
          name: `${prefix}-${String(index).padStart(3, '0')}`,
          platform,
          status: offline ? 'Disconnected' : 'Connected',
          // Offline endpoints are five days stale, which is past the
          // ENDPOINT_OFFLINE default grace of 24 hours.
          lastSeenMinutesAgo: offline ? 5 * 24 * 60 : index % 3,
          reboot_required: rebootRequired,
          missing_updates: { critical: criticalUpdates, other: index % 9 },
          vulnerabilities: { critical: criticalVulns, other: index % 3 },
          user: `${['ada', 'grace', 'alan', 'edsger', 'barbara'][index % 5]}@${['northwind', 'emeraldcity', 'tinman', 'rabbithole'][orgIndex]}.test`,
        });
      }
    }
  }

  // ── Configuration and auth ──────────────────────────────────────────────

  configure(patch: {
    clientId?: string;
    clientSecret?: string;
    enterpriseId?: string;
    requestsPerMinute?: number;
    retryAfterSeconds?: number;
    tokenTtlSeconds?: number;
    maxPageSize?: number;
  }): Action1Config {
    if (patch.clientId !== undefined) this.config.clientId = patch.clientId;
    if (patch.clientSecret !== undefined) this.config.clientSecret = patch.clientSecret;
    if (patch.enterpriseId !== undefined) this.config.enterpriseId = patch.enterpriseId;
    if (patch.requestsPerMinute !== undefined) this.config.requestsPerMinute = patch.requestsPerMinute;
    if (patch.retryAfterSeconds !== undefined) this.config.retryAfterSeconds = patch.retryAfterSeconds;
    if (patch.tokenTtlSeconds !== undefined) this.config.tokenTtlSeconds = patch.tokenTtlSeconds;
    if (patch.maxPageSize !== undefined) this.config.maxPageSize = patch.maxPageSize;
    return this.config;
  }

  /**
   * The documented client-credentials grant. Action1's authentication page
   * shows form encoding while the spec declares JSON; the emulator accepts
   * both, because which one a live tenant takes is unverified.
   */
  issueToken(clientId: string | undefined, clientSecret: string | undefined): Action1TokenRecord {
    if (!clientId || !clientSecret || clientId !== this.config.clientId || clientSecret !== this.config.clientSecret) {
      throw new Action1WireError(401, 'Invalid client credentials.');
    }
    const serial = (this.counters.token += 1);
    const record: Action1TokenRecord = {
      access_token: `a1-access-${serial}-${Math.floor(this.env.rng() * 1_000_000)}`,
      refresh_token: `a1-refresh-${serial}`,
      client_id: clientId,
      expiresAt: this.now().getTime() + this.config.tokenTtlSeconds * 1000,
      revoked: false,
    };
    this.tokens.set(record.access_token, record);
    return record;
  }

  /** An expired or revoked bearer answers 401, as the spec documents. */
  authenticate(authorization: string | undefined): Action1TokenRecord {
    const match = /^Bearer\s+(\S+)$/i.exec((authorization ?? '').trim());
    if (!match) throw new Action1WireError(401, 'Authorization header is missing or malformed.');
    const token = this.tokens.get(match[1]);
    if (!token || token.revoked) throw new Action1WireError(401, 'The access token is not valid.');
    if (token.expiresAt <= this.now().getTime()) throw new Action1WireError(401, 'The access token has expired.');
    return token;
  }

  revokeTokens(): number {
    let revoked = 0;
    for (const token of this.tokens.values()) {
      if (!token.revoked) {
        token.revoked = true;
        revoked += 1;
      }
    }
    return revoked;
  }

  // ── Rate limiting ───────────────────────────────────────────────────────

  /**
   * Counts this request against the sliding one-minute window and throws the
   * documented 429 (`details.retry_after`, plus a `Retry-After` header) once
   * the configured ceiling is passed. Counted across every path, as Action1
   * documents it per enterprise.
   */
  countRequest(): void {
    const ceiling = this.config.requestsPerMinute;
    if (!ceiling || ceiling <= 0) return;
    const now = this.now().getTime();
    this.requestWindow = this.requestWindow.filter((at) => now - at < 60_000);
    if (this.requestWindow.length >= ceiling) {
      const retryAfter = this.config.retryAfterSeconds;
      throw new Action1WireError(
        429,
        'Too many requests.',
        { 'retry-after': String(retryAfter) },
        { retry_after: retryAfter },
      );
    }
    this.requestWindow.push(now);
  }

  // ── Operation faults ────────────────────────────────────────────────────

  armOperationFault(fault: OperationFault): OperationFault {
    this.operationFaults.push({ ...fault });
    return fault;
  }

  disarmOperationFaults(): void {
    this.operationFaults.length = 0;
  }

  consumeOperationFault(operation: string): OperationFault | null {
    const index = this.operationFaults.findIndex(
      (fault) =>
        fault.operation === '*' ||
        fault.operation === operation ||
        (fault.operation.endsWith('*') && operation.startsWith(fault.operation.slice(0, -1))),
    );
    if (index < 0) return null;
    const fault = this.operationFaults[index];
    fault.remaining -= 1;
    if (fault.remaining <= 0) this.operationFaults.splice(index, 1);
    return fault;
  }

  armListingFaults(patch: Partial<ListingFaults>): ListingFaults {
    this.listingFaults = { ...this.listingFaults, ...patch };
    return this.listingFaults;
  }

  disarmListingFaults(): ListingFaults {
    this.listingFaults = defaultListingFaults();
    return this.listingFaults;
  }

  // ── Organizations ───────────────────────────────────────────────────────

  createOrganization(input: SeedOrganizationInput): Action1OrganizationRecord {
    const id = input.id ?? guid(1, (this.counters.organization += 1));
    const record: Action1OrganizationRecord = {
      id,
      type: 'organization',
      name: input.name,
      description: input.description ?? '',
    };
    this.organizations.set(id, record);
    return record;
  }

  renameOrganization(organizationId: string, name: string): Action1OrganizationRecord {
    const organization = this.getOrganization(organizationId);
    organization.name = name;
    return organization;
  }

  /** Removing an organization removes its endpoints too — the "customer left"
   * path a rediscovery has to survive. */
  removeOrganization(organizationId: string): { organization: Action1OrganizationRecord; endpoints: number } {
    const organization = this.getOrganization(organizationId);
    let removed = 0;
    for (const endpoint of [...this.endpoints.values()]) {
      if (endpoint.organization_id === organizationId) {
        this.endpoints.delete(endpoint.id);
        this.software.delete(endpoint.id);
        removed += 1;
      }
    }
    this.organizations.delete(organizationId);
    return { organization, endpoints: removed };
  }

  getOrganization(organizationId: string): Action1OrganizationRecord {
    const organization = this.organizations.get(organizationId);
    if (!organization) throw new Action1WireError(404, 'Organization not found.');
    return organization;
  }

  // ── Endpoints ───────────────────────────────────────────────────────────

  createEndpoint(input: SeedEndpointInput): Action1EndpointRecord {
    this.getOrganization(input.organization_id);
    const serial = (this.counters.endpoint += 1);
    const id = input.id ?? guid(2, serial);
    const platform = input.platform ?? 'Windows';
    const now = this.now();
    const lastSeen = new Date(now.getTime() - (input.lastSeenMinutesAgo ?? 0) * 60_000);
    const record: Action1EndpointRecord = {
      id,
      organization_id: input.organization_id,
      name: input.name,
      device_name: input.name.toLowerCase(),
      comment: '',
      address: input.address ?? `10.${(serial % 250) + 1}.0.${(serial % 200) + 10}`,
      MAC: input.MAC ?? `00:1B:44:${((serial * 7) % 256).toString(16).padStart(2, '0').toUpperCase()}:3A:${(serial % 256).toString(16).padStart(2, '0').toUpperCase()}`,
      OS: input.OS ?? OS_BY_PLATFORM[platform],
      platform,
      architecture: input.architecture ?? (platform === 'macOS' ? 'arm64' : 'x86_64'),
      manufacturer: input.manufacturer ?? (platform === 'macOS' ? 'Apple Inc.' : serial % 2 ? 'Dell Inc.' : 'LENOVO'),
      serial: input.serial ?? `A1SN${String(serial).padStart(6, '0')}`,
      CPU_model: 'GenuineIntel Family 6',
      CPU_name: input.CPU_name ?? (platform === 'macOS' ? 'Apple M3 Pro' : 'Intel(R) Core(TM) i7-1365U'),
      CPU_size: '2600 MHz',
      RAM: input.RAM ?? `${[8, 16, 32][serial % 3]}Gb`,
      disk: input.disk ?? `${[256, 512, 954][serial % 3]}Gb SSD`,
      video: 'Intel(R) Iris(R) Xe Graphics',
      NIC: 'Intel(R) Ethernet Connection',
      WiFi: platform === 'Windows Server' ? '' : 'Intel(R) Wi-Fi 6E AX211',
      agent_version: input.agent_version ?? '4.21.0.0',
      agent_install_date: action1Timestamp(new Date(now.getTime() - 90 * 24 * 60 * 60_000)),
      last_seen: action1Timestamp(lastSeen),
      last_boot_time: action1Timestamp(new Date(lastSeen.getTime() - 26 * 60 * 60_000)),
      status: input.status ?? 'Connected',
      subscription_status: 'Active',
      user: input.user ?? '',
      AD_organization_unit: '',
      AD_security_groups: [],
      reboot_required: input.reboot_required ?? false,
      missing_updates: input.missing_updates ?? { critical: 0, other: 0 },
      vulnerabilities: input.vulnerabilities ?? { critical: 0, other: 0 },
      custom: input.custom ?? [],
    };
    this.endpoints.set(id, record);
    this.software.set(id, input.software ?? this.defaultSoftware(platform, now));
    return record;
  }

  private defaultSoftware(platform: Action1Platform, now: Date): Action1SoftwareRecord[] {
    const installDate = action1Timestamp(new Date(now.getTime() - 30 * 24 * 60 * 60_000));
    const common = (Name: string, Vendor: string, Version: string, location: string): Action1SoftwareRecord => ({
      Name,
      Vendor,
      Version,
      'Install Type': 'Per machine',
      Platform: platform,
      'Update Status': 'Up to date',
      'Install Location': location,
      'Installed For': 'All users',
      'Install Date': installDate,
    });
    if (platform === 'macOS') {
      return [
        common('Google Chrome', 'Google LLC', '131.0.6778.86', '/Applications/Google Chrome.app'),
        common('Slack', 'Slack Technologies', '4.41.98', '/Applications/Slack.app'),
        common('Zoom', 'Zoom Video Communications', '6.2.11', '/Applications/zoom.us.app'),
      ];
    }
    if (platform === 'Linux') {
      return [
        common('openssh-server', 'Canonical', '1:9.6p1-3ubuntu13', '/usr/sbin'),
        common('nginx', 'Canonical', '1.24.0-2ubuntu7', '/usr/sbin'),
      ];
    }
    return [
      common('Google Chrome', 'Google LLC', '131.0.6778.86', 'C:\\Program Files\\Google\\Chrome\\Application'),
      common('7-Zip 24.09', 'Igor Pavlov', '24.09', 'C:\\Program Files\\7-Zip'),
      common('Microsoft 365 Apps for enterprise', 'Microsoft Corporation', '16.0.18227.20162', 'C:\\Program Files\\Microsoft Office'),
    ];
  }

  getEndpoint(endpointId: string): Action1EndpointRecord {
    const endpoint = this.endpoints.get(endpointId);
    if (!endpoint) throw new Action1WireError(404, 'Endpoint not found.');
    return endpoint;
  }

  updateEndpoint(endpointId: string, patch: Partial<Action1EndpointRecord>): Action1EndpointRecord {
    const endpoint = this.getEndpoint(endpointId);
    Object.assign(endpoint, patch);
    return endpoint;
  }

  /** Disconnects an endpoint and backdates `last_seen`, which is the evidence
   * the offline condition's grace period is measured from. */
  takeEndpointOffline(endpointId: string, minutesAgo: number): Action1EndpointRecord {
    const endpoint = this.getEndpoint(endpointId);
    endpoint.status = 'Disconnected';
    endpoint.last_seen = action1Timestamp(new Date(this.now().getTime() - minutesAgo * 60_000));
    return endpoint;
  }

  bringEndpointOnline(endpointId: string): Action1EndpointRecord {
    const endpoint = this.getEndpoint(endpointId);
    endpoint.status = 'Connected';
    endpoint.last_seen = action1Timestamp(this.now());
    return endpoint;
  }

  setSoftware(endpointId: string, rows: Action1SoftwareRecord[]): Action1SoftwareRecord[] {
    this.getEndpoint(endpointId);
    this.software.set(endpointId, rows.map((row) => ({ ...row })));
    return this.software.get(endpointId)!;
  }

  listSoftware(endpointId: string): Action1SoftwareRecord[] {
    return this.software.get(endpointId) ?? [];
  }

  // ── Remote sessions ─────────────────────────────────────────────────────

  /**
   * "Mac and Linux endpoints are currently not supported" — the emulator
   * refuses a session on anything but Windows, which is the rule Alga's
   * Windows-only gate is written against.
   */
  startRemoteSession(organizationId: string, endpointId: string, currentIp: string): Action1RemoteSessionRecord {
    const endpoint = this.getEndpoint(endpointId);
    if (endpoint.organization_id !== organizationId) throw new Action1WireError(404, 'Endpoint not found.');
    const refused = this.listingFaults.remoteSessionRefused;
    if (refused) throw new Action1WireError(refused.status, refused.message);
    if (endpoint.platform === 'macOS' || endpoint.platform === 'Linux') {
      throw new Action1WireError(400, 'Remote desktop supports Windows endpoints only.');
    }
    const id = guid(3, (this.counters.session += 1));
    const record: Action1RemoteSessionRecord = {
      id,
      organization_id: organizationId,
      endpoint_id: endpointId,
      endpoint_name: endpoint.name,
      connection_type: 'assistance',
      current_ip: currentIp,
      user_id: 'api-credential',
      enterprise_id: this.config.enterpriseId,
      monitor_count: 1,
      current_monitor: 1,
      pollsRemaining: this.listingFaults.remoteSessionStuck ? Number.MAX_SAFE_INTEGER : 2,
      connected: false,
      created_at: action1Timestamp(this.now()),
    };
    this.sessions.set(id, record);
    return record;
  }

  /** Each poll spends one of the remaining waits; after them `connected` is yes. */
  pollRemoteSession(organizationId: string, endpointId: string, sessionId: string): Action1RemoteSessionRecord {
    const session = this.sessions.get(sessionId);
    if (!session || session.organization_id !== organizationId || session.endpoint_id !== endpointId) {
      throw new Action1WireError(404, 'Remote session not found.');
    }
    if (!session.connected) {
      if (session.pollsRemaining > 0) session.pollsRemaining -= 1;
      if (session.pollsRemaining <= 0) session.connected = true;
    }
    return session;
  }

  remoteSessionUrl(session: Action1RemoteSessionRecord): string | null {
    if (!session.connected) return null;
    return `https://remote.action1.com/remote?id=${session.enterprise_id}~${session.endpoint_id}~${session.id}`;
  }

  // ── Automations (modeled for phase 4, unused by Alga) ───────────────────

  /**
   * Endpoint Takeover Prevention: an ETP tenant rejects an unsigned automation
   * body. Alga never calls this; it is modeled so the signed-action phase can
   * be tested against the same emulator.
   */
  createAutomation(organizationId: string, body: Record<string, unknown>): Action1AutomationRecord {
    this.getOrganization(organizationId);
    const signatures = body.signatures;
    if (!Array.isArray(signatures) || signatures.length === 0) {
      throw new Action1WireError(
        403,
        'Endpoint Takeover Prevention requires this request to be signed by an Enterprise Admin key.',
        {},
        { etp: 'signature_required' },
        'ETP_SIGNATURE_REQUIRED',
      );
    }
    const id = guid(4, (this.counters.automation += 1));
    const record: Action1AutomationRecord = {
      id,
      organization_id: organizationId,
      template_id: String(body.template_id ?? 'unknown'),
      status: 'Running',
      created_at: action1Timestamp(this.now()),
    };
    this.automations.set(id, record);
    return record;
  }

  // ── Presentation ────────────────────────────────────────────────────────

  presentOrganization(organization: Action1OrganizationRecord): Record<string, unknown> {
    return {
      id: organization.id,
      type: organization.type,
      self: `/API/3.0/organizations/${organization.id}`,
      name: organization.name,
      description: organization.description,
    };
  }

  /**
   * `missing_updates` and `vulnerabilities` "take a lot more time to calculate
   * (sometimes 10-20x longer)" and come back only when `fields=*` or the named
   * fields are requested, so the emulator omits them otherwise.
   */
  presentEndpoint(endpoint: Action1EndpointRecord, fields: string[]): Record<string, unknown> {
    const wants = (name: string) => fields.includes('*') || fields.includes(name);
    const seenAt = this.parseTimestamp(endpoint.last_seen);
    const ageDays = seenAt ? (this.now().getTime() - seenAt.getTime()) / 86_400_000 : 0;
    const body: Record<string, unknown> = {
      id: endpoint.id,
      organization_id: endpoint.organization_id,
      self: `/API/3.0/endpoints/managed/${endpoint.organization_id}/${endpoint.id}`,
      name: endpoint.name,
      device_name: endpoint.device_name,
      comment: endpoint.comment,
      address: endpoint.address,
      MAC: endpoint.MAC,
      OS: endpoint.OS,
      platform: endpoint.platform,
      architecture: endpoint.architecture,
      manufacturer: endpoint.manufacturer,
      serial: endpoint.serial,
      CPU_model: endpoint.CPU_model,
      CPU_name: endpoint.CPU_name,
      CPU_size: endpoint.CPU_size,
      RAM: endpoint.RAM,
      disk: endpoint.disk,
      video: endpoint.video,
      NIC: endpoint.NIC,
      WiFi: endpoint.WiFi,
      agent_version: endpoint.agent_version,
      agent_install_date: endpoint.agent_install_date,
      last_seen: endpoint.last_seen,
      last_boot_time: endpoint.last_boot_time,
      status: endpoint.status,
      online_status: ageDays <= 7 ? 'SUCCESS' : ageDays <= 30 ? 'WARNING' : 'ERROR',
      subscription_status: endpoint.subscription_status,
      user: endpoint.user,
      AD_organization_unit: endpoint.AD_organization_unit,
      AD_security_groups: endpoint.AD_security_groups,
      // Yes/No strings, not booleans.
      reboot_required: endpoint.reboot_required ? 'Yes' : 'No',
      update_status: endpoint.missing_updates.critical > 0 ? 'ERROR' : endpoint.missing_updates.other > 0 ? 'WARNING' : 'SUCCESS',
      vulnerability_status: endpoint.vulnerabilities.critical > 0 ? 'ERROR' : endpoint.vulnerabilities.other > 0 ? 'WARNING' : 'SUCCESS',
      custom: endpoint.custom,
    };
    if (wants('missing_updates')) body.missing_updates = { ...endpoint.missing_updates };
    if (wants('vulnerabilities')) body.vulnerabilities = { ...endpoint.vulnerabilities };
    return body;
  }

  presentRemoteSession(session: Action1RemoteSessionRecord): Record<string, unknown> {
    const url = this.remoteSessionUrl(session);
    return {
      id: session.id,
      connected: session.connected ? 'yes' : 'no',
      current_ip: session.current_ip,
      user_id: session.user_id,
      endpoint_name: session.endpoint_name,
      connection_type: session.connection_type,
      customer_email: '',
      enterprise_id: session.enterprise_id,
      monitor_count: session.monitor_count,
      current_monitor: session.current_monitor,
      ...(url ? { remote_session: url } : {}),
    };
  }

  parseTimestamp(value: string): Date | null {
    const match = /^(\d{4})-(\d{2})-(\d{2})_(\d{2})-(\d{2})-(\d{2})$/.exec(value);
    if (!match) return null;
    const parsed = new Date(`${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}Z`);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }

  // ── Paging ──────────────────────────────────────────────────────────────

  /**
   * Offset paging: `from` / `limit`, envelope `items`, `total_items`, `limit`,
   * `next_page`, `prev_page`. The listing faults inject the three ways a walk
   * can become untrustworthy — a drifting `total_items`, a repeated id and a
   * page that will not parse.
   *
   * `config.maxPageSize` caps the page below the requested `limit`; the
   * envelope then reports the size actually served, which is an emulator
   * choice (PROTOCOL_PARITY.md) because Action1 does not document what `limit`
   * echoes back when the server serves fewer.
   */
  paginate<T>(items: T[], query: Record<string, unknown>, path: string): Record<string, unknown> {
    const from = this.intParam(query.from, 0, 0, 1_000_000, 'from');
    const limit = this.intParam(query.limit, ACTION1_DEFAULT_LIMIT, 1, ACTION1_MAX_LIMIT, 'limit');
    const served = this.config.maxPageSize > 0 ? Math.min(limit, this.config.maxPageSize) : limit;
    const faults = this.listingFaults;
    const page = items.slice(from, from + served);
    if (faults.duplicateIds && from > 0 && page.length > 0) page[page.length - 1] = page[0];
    const total = items.length + (faults.totalItemsDrift && from > 0 ? faults.totalItemsDrift : 0);
    const nextFrom = from + served;
    const body: Record<string, unknown> = {
      items: faults.malformedPage ? 'not-an-array' : page,
      total_items: total,
      limit: served,
      ...(nextFrom < items.length ? { next_page: `${path}?from=${nextFrom}&limit=${limit}` } : {}),
      ...(from > 0 ? { prev_page: `${path}?from=${Math.max(0, from - served)}&limit=${limit}` } : {}),
    };
    return body;
  }

  intParam(value: unknown, fallback: number, min: number, max: number, name: string): number {
    if (value === undefined || value === '') return fallback;
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
      throw new Action1WireError(400, `Parameter "${name}" must be an integer between ${min} and ${max}.`);
    }
    return parsed;
  }

  /** `fields=*` or a comma-separated list; absent means the default projection. */
  parseFields(value: unknown): string[] {
    if (typeof value !== 'string' || value.trim() === '') return [];
    return value.split(',').map((field) => field.trim()).filter(Boolean);
  }
}
