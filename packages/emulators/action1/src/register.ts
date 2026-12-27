import { z } from 'zod';
import type { ControlRegistry } from '@alga-psa/emulator-host';
import { ControlError } from '@alga-psa/emulator-host';
import { ACTION1_ENDPOINT_STATUSES, ACTION1_PLATFORMS, Action1WireError } from './core';
import type { Action1EmulatorCore } from './core';

/**
 * Control inputs are typed from the core methods they feed rather than from
 * the zod schemas: EE's tsc compiles this package's sources without
 * strictNullChecks, where every z.infer key reads as optional.
 */
// LEVERAGE: friction ee-tsc-compiles-foreign-package-sources-nonstrict — ee/server/tsconfig.json (strict:false) type-checks emulator src through package `types`, so zod inference cannot be the control signature.
type OrganizationSeedInput = Parameters<Action1EmulatorCore['createOrganization']>[0];
type EndpointSeedInput = Parameters<Action1EmulatorCore['createEndpoint']>[0];
type SoftwareRows = Parameters<Action1EmulatorCore['setSoftware']>[1];
type ConfigurePatch = Parameters<Action1EmulatorCore['configure']>[0];

function mask(value: string): string {
  return value.length <= 8 ? '••••' : `${value.slice(0, 4)}…${value.slice(-4)}`;
}

/** Core errors surface as control errors with the same status. */
async function control<T>(fn: () => T | Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof Action1WireError) throw new ControlError(error.status, error.message);
    throw error;
  }
}

const Counts = z.object({
  critical: z.number().int().min(0).default(0),
  other: z.number().int().min(0).default(0),
});

const SoftwareRow = z
  .object({
    Name: z.string(),
    Vendor: z.string().default(''),
    Version: z.string().default(''),
    'Install Type': z.string().default('Per machine'),
    Platform: z.string().default('Windows'),
    'Update Status': z.string().default('Up to date'),
    'Install Location': z.string().default(''),
    'Installed For': z.string().default('All users'),
    'Install Date': z.string().default(''),
  })
  .passthrough();

export function register(reg: ControlRegistry, core: Action1EmulatorCore): void {
  // ── Configuration and credentials ──────────────────────────────────────

  reg.action({
    name: 'configure',
    description:
      'Set the accepted client id/secret, the enterprise id used in remote-session URLs, the requests-per-minute ceiling (0 disables it) with its retry_after, the bearer lifetime in seconds, and maxPageSize — the largest page served whatever limit was asked for (0 serves the requested limit), which is how a consumer\'s paging is checked against a server that serves short pages',
    params: z.object({
      clientId: z.string().min(1).optional(),
      clientSecret: z.string().min(1).optional(),
      enterpriseId: z.string().min(1).optional(),
      requestsPerMinute: z.number().int().min(0).max(1000).optional(),
      retryAfterSeconds: z.number().int().min(0).max(3600).optional(),
      tokenTtlSeconds: z.number().int().min(1).max(86_400).optional(),
      maxPageSize: z.number().int().min(0).max(1000).optional(),
    }),
    run: (patch) => {
      const config = core.configure(patch as ConfigurePatch);
      return { ...config, clientSecret: mask(config.clientSecret) };
    },
  });

  reg.action({
    name: 'revoke-tokens',
    description: 'Revoke every issued bearer token; the next API call answers 401 and the client has to re-authenticate',
    params: z.object({}),
    run: () => ({ revoked: core.revokeTokens() }),
  });

  // ── Organizations ──────────────────────────────────────────────────────

  reg.seeder({
    name: 'organization',
    description: 'Create an Action1 organization (name, description); `count` seeds that many numbered organizations for multi-page walks',
    params: z.object({
      id: z.string().optional(),
      name: z.string().min(1),
      description: z.string().optional(),
      count: z.number().int().min(1).max(2000).optional(),
    }),
    run: (raw) =>
      control(() => {
        const { count, ...input } = raw as OrganizationSeedInput & { count?: number };
        if (!count || count === 1) return { created: 1, organizations: [core.createOrganization(input)] };
        const organizations = [];
        for (let index = 1; index <= count; index += 1) {
          organizations.push(core.createOrganization({ ...input, id: undefined, name: `${input.name} ${index}` }));
        }
        return { created: organizations.length, organizations };
      }),
  });

  reg.action({
    name: 'rename-organization',
    description: 'Rename an organization — the drift a rediscovery has to pick up without losing its client mapping',
    params: z.object({ organizationId: z.string().min(1), name: z.string().min(1) }),
    run: ({ organizationId, name }) => control(() => ({ organization: core.renameOrganization(organizationId, name) })),
  });

  reg.action({
    name: 'remove-organization',
    description: 'Remove an organization and its endpoints (the "customer left" path); GET /organizations no longer lists it',
    params: z.object({ organizationId: z.string().min(1) }),
    run: ({ organizationId }) => control(() => core.removeOrganization(organizationId)),
  });

  // ── Endpoints ──────────────────────────────────────────────────────────

  reg.seeder({
    name: 'endpoint',
    description:
      'Create a managed endpoint (organization_id, name, platform Windows|Windows Server|macOS|Linux, status Connected|Disconnected|Pending Uninstall, serial/manufacturer/OS/RAM/disk/user, reboot_required, missing_updates, vulnerabilities, custom, lastSeenMinutesAgo, software)',
    params: z.object({
      id: z.string().optional(),
      organization_id: z.string().min(1),
      name: z.string().min(1),
      platform: z.enum(ACTION1_PLATFORMS).optional(),
      OS: z.string().optional(),
      status: z.enum(ACTION1_ENDPOINT_STATUSES).optional(),
      serial: z.string().optional(),
      manufacturer: z.string().optional(),
      address: z.string().optional(),
      MAC: z.string().optional(),
      user: z.string().optional(),
      RAM: z.string().optional(),
      disk: z.string().optional(),
      CPU_name: z.string().optional(),
      agent_version: z.string().optional(),
      architecture: z.string().optional(),
      reboot_required: z.boolean().optional(),
      missing_updates: Counts.optional(),
      vulnerabilities: Counts.optional(),
      custom: z.array(z.object({ name: z.string(), value: z.string() })).optional(),
      lastSeenMinutesAgo: z.number().int().min(0).optional(),
      software: z.array(SoftwareRow).optional(),
    }),
    run: (input) => control(() => ({ endpoint: core.createEndpoint(input as EndpointSeedInput) })),
  });

  reg.action({
    name: 'endpoint-offline',
    description: 'Disconnect an endpoint and backdate last_seen by minutesAgo — the evidence the offline grace period is measured from',
    params: z.object({ endpointId: z.string().min(1), minutesAgo: z.number().int().min(0).default(1440) }),
    run: ({ endpointId, minutesAgo }) =>
      control(() => ({ endpoint: core.takeEndpointOffline(endpointId, minutesAgo ?? 1440) })),
  });

  reg.action({
    name: 'endpoint-online',
    description: 'Reconnect an endpoint and stamp last_seen now — the recovery that auto-resolves an offline ticket',
    params: z.object({ endpointId: z.string().min(1) }),
    run: ({ endpointId }) => control(() => ({ endpoint: core.bringEndpointOnline(endpointId) })),
  });

  reg.action({
    name: 'set-reboot-required',
    description: 'Set or clear reboot_required (serialized as the strings Yes/No)',
    params: z.object({ endpointId: z.string().min(1), rebootRequired: z.boolean().default(true) }),
    run: ({ endpointId, rebootRequired }) =>
      control(() => ({ endpoint: core.updateEndpoint(endpointId, { reboot_required: rebootRequired ?? true }) })),
  });

  reg.action({
    name: 'set-patch-state',
    description: 'Set an endpoint\'s missing_updates and/or vulnerabilities counts; zeros clear the condition',
    params: z.object({
      endpointId: z.string().min(1),
      missing_updates: Counts.optional(),
      vulnerabilities: Counts.optional(),
    }),
    run: ({ endpointId, missing_updates: missingUpdates, vulnerabilities }) =>
      control(() => ({
        endpoint: core.updateEndpoint(endpointId, {
          ...(missingUpdates ? { missing_updates: { critical: missingUpdates.critical ?? 0, other: missingUpdates.other ?? 0 } } : {}),
          ...(vulnerabilities ? { vulnerabilities: { critical: vulnerabilities.critical ?? 0, other: vulnerabilities.other ?? 0 } } : {}),
        }),
      })),
  });

  reg.action({
    name: 'update-endpoint',
    description: 'Patch any endpoint field (name, OS, platform, serial, user, address, RAM, status …)',
    params: z.object({ endpointId: z.string().min(1), patch: z.record(z.string(), z.unknown()) }),
    run: ({ endpointId, patch }) => control(() => ({ endpoint: core.updateEndpoint(endpointId, patch) })),
  });

  reg.action({
    name: 'remove-endpoint',
    description: 'Drop an endpoint from the listing — Alga must leave its asset alone rather than delete it',
    params: z.object({ endpointId: z.string().min(1) }),
    run: ({ endpointId }) =>
      control(() => {
        const endpoint = core.getEndpoint(endpointId);
        core.endpoints.delete(endpointId);
        core.software.delete(endpointId);
        return { endpoint };
      }),
  });

  reg.seeder({
    name: 'software',
    description: 'Replace one endpoint\'s installed-software rows (Name, Vendor, Version, Install Location, …)',
    params: z.object({ endpointId: z.string().min(1), rows: z.array(SoftwareRow) }),
    run: ({ endpointId, rows }) =>
      control(() => ({ software: core.setSoftware(endpointId, (rows ?? []) as SoftwareRows) })),
  });

  // ── Faults ─────────────────────────────────────────────────────────────

  reg.fault({
    name: 'operation-fault',
    description:
      'Fail one operation ("GET /endpoints/managed/:orgId", "POST /oauth2/token", a trailing-* prefix, or "*") N times with a status and the emulator\'s error envelope',
    params: z.object({
      operation: z.string(),
      status: z.number().int().min(400).max(599).default(500),
      message: z.string().default('Internal Server Error'),
      retryAfterSeconds: z.number().int().min(0).nullable().optional(),
      remaining: z.number().int().positive().default(1),
    }),
    arm: ({ operation, status, message, retryAfterSeconds, remaining }) =>
      void core.armOperationFault({
        operation,
        status: status ?? 500,
        message: message ?? 'Internal Server Error',
        retryAfterSeconds: retryAfterSeconds ?? null,
        remaining: remaining ?? 1,
      }),
    disarm: () => core.disarmOperationFaults(),
  });

  reg.fault({
    name: 'rate-limit',
    description:
      'Answer the next N requests with 429, details.retry_after and Retry-After — Action1 recommends staying under 30 requests/minute per enterprise',
    params: z.object({
      remaining: z.number().int().positive().default(1),
      retryAfterSeconds: z.number().int().min(0).default(1),
    }),
    arm: ({ remaining, retryAfterSeconds }) =>
      void core.armOperationFault({
        operation: '*',
        status: 429,
        message: 'Too many requests.',
        retryAfterSeconds: retryAfterSeconds ?? 1,
        remaining: remaining ?? 1,
      }),
    disarm: () => core.disarmOperationFaults(),
  });

  reg.fault({
    name: 'slow-listing',
    description: 'Delay every paged listing response by N milliseconds, to exercise the client\'s request timeout',
    params: z.object({ ms: z.number().int().min(0).max(120_000).default(1000) }),
    arm: ({ ms }) => void core.armListingFaults({ slowListingMs: ms ?? 1000 }),
    disarm: () => void core.armListingFaults({ slowListingMs: 0 }),
  });

  reg.fault({
    name: 'total-items-drift',
    description: 'Inflate total_items from the second page onwards, so a walk cannot prove it read everything',
    params: z.object({ by: z.number().int().min(1).max(10_000).default(1) }),
    arm: ({ by }) => void core.armListingFaults({ totalItemsDrift: by ?? 1 }),
    disarm: () => void core.armListingFaults({ totalItemsDrift: 0 }),
  });

  reg.fault({
    name: 'duplicate-ids',
    description: 'Repeat the first item of every page after the first, so a walk sees the same id twice',
    params: z.object({}),
    arm: () => void core.armListingFaults({ duplicateIds: true }),
    disarm: () => void core.armListingFaults({ duplicateIds: false }),
  });

  reg.fault({
    name: 'malformed-page',
    description: 'Serve a listing whose `items` is a string rather than an array',
    params: z.object({}),
    arm: () => void core.armListingFaults({ malformedPage: true }),
    disarm: () => void core.armListingFaults({ malformedPage: false }),
  });

  reg.fault({
    name: 'remote-session-stuck',
    description: 'Remote sessions are created but never report connected = yes, so the consumer hits its own timeout',
    params: z.object({}),
    arm: () => void core.armListingFaults({ remoteSessionStuck: true }),
    disarm: () => void core.armListingFaults({ remoteSessionStuck: false }),
  });

  reg.fault({
    name: 'remote-session-refused',
    description:
      'Refuse remote-session creation the way an ETP tenant or a credential without remote_connect does (403 by default)',
    params: z.object({
      status: z.number().int().min(400).max(599).default(403),
      message: z.string().default('Endpoint Takeover Prevention blocked this remote session.'),
    }),
    arm: ({ status, message }) =>
      void core.armListingFaults({
        remoteSessionRefused: {
          status: status ?? 403,
          message: message ?? 'Endpoint Takeover Prevention blocked this remote session.',
        },
      }),
    disarm: () => void core.armListingFaults({ remoteSessionRefused: null }),
  });

  // ── State views ────────────────────────────────────────────────────────

  reg.stateView({
    name: 'config',
    description: 'The accepted client id (secret masked), enterprise id and rate-limit ceiling',
    get: () => ({ ...core.config, clientSecret: mask(core.config.clientSecret) }),
  });
  reg.stateView({
    name: 'organizations',
    description: 'Organizations as GET /organizations serves them',
    get: () => [...core.organizations.values()].map((organization) => core.presentOrganization(organization)),
  });
  reg.stateView({
    name: 'endpoints',
    description: 'Managed endpoints with their update and vulnerability counts (which the listing hides without fields=)',
    get: () => [...core.endpoints.values()].map((endpoint) => core.presentEndpoint(endpoint, ['*'])),
  });
  reg.stateView({
    name: 'software',
    description: 'Installed-software rows per endpoint',
    get: () => [...core.software.entries()].map(([endpointId, rows]) => ({ endpointId, rows })),
  });
  reg.stateView({
    name: 'remote-sessions',
    description: 'Remote sessions, their connected flag and the URL they hand out once connected',
    get: () => [...core.sessions.values()].map((session) => ({ ...core.presentRemoteSession(session), endpoint_id: session.endpoint_id })),
  });
  reg.stateView({
    name: 'automations',
    description: 'Automation instances accepted after an ETP signature (Alga never creates one)',
    get: () => [...core.automations.values()],
  });
  reg.stateView({
    name: 'tokens',
    description: 'Issued bearer tokens (masked) with their expiry and revocation state',
    get: () =>
      [...core.tokens.values()].map((token) => ({
        access_token: mask(token.access_token),
        client_id: token.client_id,
        expiresAt: new Date(token.expiresAt).toISOString(),
        revoked: token.revoked,
      })),
  });
  reg.stateView({ name: 'operation-faults', description: 'Armed REST faults', get: () => core.operationFaults });
  reg.stateView({ name: 'listing-faults', description: 'Armed listing and remote-session faults', get: () => core.listingFaults });
}
