/**
 * Isolated PostgreSQL integration tests for the 5 S8+S14+S10 backend gap
 * closures verified and closed in Slice S16:
 *
 *   Gap 1: `applyEntraMappingRetirementLinkExclusionInTrx` enforces
 *          `assertNotPendingReconciliation`, plans portal + co-managed ledger
 *          effects on unmap/remap deactivation, and surfaces legacy seat
 *          reviews so live sessions, OTTs, reset tokens, roles, password login,
 *          and co-managed seats/invitations do not survive.
 *   Gap 2: `mappingLifecycleCommands.ts` surfaces & guards `pending_reconciliation`
 *          links (`inspectEntraMappingAffectedLinksWithDb`, `unmapEntraMappingWithDb`,
 *          `remapEntraMappingWithDb`), and `promotePendingLinkIfReady` refuses to
 *          promote a pending link whose target mapping was retired/replaced.
 *   Gap 3: `unmapEntraMappingWithDb` enforces `sharedDirectoryCapability.ts`
 *          (`SHARED_DIRECTORY_WRITES_DISABLED` when closed on multi-sibling
 *          directories, still allowing single-client unmap and allowing
 *          multi-sibling unmap when `allowSharedDirectoryWrites: true`).
 *   Gap 4: `remapEntraMappingWithDb` with `transfer_to_target` resolves & passes
 *          source/destination portal policies and destination entitlement
 *          (computed strictly outside the write transaction) so entitled moved
 *          users are enabled at the destination with destination default role
 *          and unentitled moved users stay denied.
 *   Gap 5: `unmapEntraMappingWithDb` and `remapEntraMappingWithDb` drain the
 *          effects ledger immediately post-commit on a pooled `Knex` handle
 *          without waiting for any subsequent directory sync.
 *
 * Runs against a throwaway PostgreSQL database with full CE + EE migrations.
 * Never touches or resets the shared development database.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import knexFactory, { type Knex } from 'knex';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { config as loadDotEnv } from 'dotenv';

const state = vi.hoisted(() => ({
  conn: null as unknown as Knex,
  activeTenantId: '' as string,
}));

vi.mock('@/lib/db', () => ({
  createTenantKnex: async () => ({ knex: state.conn, tenant: state.activeTenantId }),
  runWithTenant: async (_tenant: string, fn: () => Promise<unknown>) => fn(),
}));

vi.mock('@ee/lib/db', () => ({
  createTenantKnex: async () => ({ knex: state.conn, tenant: state.activeTenantId }),
  runWithTenant: async (_tenant: string, fn: () => Promise<unknown>) => fn(),
}));

vi.mock('@alga-psa/db/admin', () => ({
  getAdminConnection: async () => state.conn,
}));

vi.mock('@alga-psa/db/tenant', async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import('@alga-psa/db/tenant');
  return {
    ...actual,
    getConnection: async () => state.conn,
    createTenantKnex: async () => ({ knex: state.conn, tenant: state.activeTenantId }),
    requireTenantId: async () => state.activeTenantId,
    runWithTenant: async (_tenant: string, fn: () => Promise<unknown>) => fn(),
    withTransaction: async (
      tenantIdOrKnexOrTrx: string | Knex | Knex.Transaction,
      callback: (trx: Knex.Transaction) => Promise<unknown>
    ) => {
      if (typeof tenantIdOrKnexOrTrx === 'string') {
        return actual.withTransaction(state.conn, callback);
      }
      return actual.withTransaction(tenantIdOrKnexOrTrx, callback);
    },
  };
});

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import('@alga-psa/db');
  return {
    ...actual,
    getConnection: async () => state.conn,
    createTenantKnex: async () => ({ knex: state.conn, tenant: state.activeTenantId }),
    requireTenantId: async () => state.activeTenantId,
    runWithTenant: async (_tenant: string, fn: () => Promise<unknown>) => fn(),
    withTransaction: async (
      tenantIdOrKnexOrTrx: string | Knex | Knex.Transaction,
      callback: (trx: Knex.Transaction) => Promise<unknown>
    ) => {
      if (typeof tenantIdOrKnexOrTrx === 'string') {
        return actual.withTransaction(state.conn, callback);
      }
      return actual.withTransaction(tenantIdOrKnexOrTrx, callback);
    },
  };
});

vi.mock('server-only', () => ({}));

import { hashPassword, verifyPassword } from '@alga-psa/core/encryption';
import { UserSession } from '@alga-psa/db/models/UserSession';
import { upsertOAuthAccountLink } from '@ee/lib/auth/oauthAccountLinks';
import {
  acceptCoManagedSeatInvitation,
  createCoManagedSeatArrangement,
  inviteCoManagedSeatTechnician,
  setCoManagedSeatBoardScope,
} from '@alga-psa/co-managed';
import { PasswordResetService } from '../../../../../packages/auth/src/services/PasswordResetService';
import { PortalInvitationService } from '../../../../../packages/portal-shared/src/services/PortalInvitationService';
import { confirmEntraMappingsWithDb } from '@ee/lib/integrations/entra/mapping/confirmMappingsService';
import {
  inspectEntraMappingAffectedLinksWithDb,
  remapEntraMappingWithDb,
  unmapEntraMappingWithDb,
} from '@ee/lib/integrations/entra/mapping/mappingLifecycleCommands';
import { EntraMappingValidationError } from '@ee/lib/integrations/entra/mapping/validation';
import { applyEntraMappingRetirementLinkExclusionInTrx } from '@ee/lib/integrations/entra/sync/contactLifecycleTransitions';
import { EntraContactLinkGuardError } from '@ee/lib/integrations/entra/sync/contactLinkRepository';
import {
  drainAllPendingEntraTransitionEffectsWithDb,
  drainPendingEntraTransitionEffectsWithDb,
} from '@ee/lib/integrations/entra/sync/transitionEffectsLedger';
import { ENTRA_CLIENT_PORTAL_TRANSITION_EFFECT_TYPE } from '@ee/lib/integrations/entra/sync/clientPortalTransitionEffect';
import { ENTRA_CO_MANAGED_SEAT_RECONCILIATION_EFFECT_TYPE } from '@ee/lib/integrations/entra/sync/coManagedSeatTransitionEffect';
import { ENTRA_PENDING_RECONCILIATION_LINK_STATUS } from '@ee/lib/integrations/entra/sync/transitionCommitGuards';

const DAY_MS = 86_400_000;
const require = createRequire(import.meta.url);
const repoRoot = fs.existsSync(path.resolve(process.cwd(), 'server'))
  ? process.cwd()
  : path.resolve(process.cwd(), '..', '..');

loadDotEnv({ path: path.join(repoRoot, 'server', '.env.local'), override: false });

function readPostgresPassword(): string {
  const composeSecret = process.env.POSTGRES_PASSWORD_FILE?.startsWith('/run/secrets/')
    ? path.resolve(repoRoot, 'secrets', process.env.POSTGRES_PASSWORD_FILE.split('/').at(-1)!)
    : undefined;
  const configured = process.env.DB_PASSWORD_ADMIN;
  const secretPath = configured?.startsWith('/run/secrets/')
    ? path.resolve(repoRoot, 'secrets', configured.split('/').at(-1)!)
    : configured;
  const configuredFile = secretPath?.startsWith('/') ? secretPath : undefined;
  const candidates = [
    composeSecret,
    path.join(repoRoot, 'secrets', 'postgres_password'),
    configuredFile,
  ].filter(Boolean) as string[];
  for (const candidate of candidates) {
    try {
      return fs.readFileSync(candidate, 'utf8').trim();
    } catch {
      /* fallback */
    }
  }
  if (configured && !configured.startsWith('/')) {
    return configured;
  }
  return 'postpass123';
}

const POSTGRES_PORT = Number(process.env.DB_PORT_ADMIN || process.env.DB_PORT || '5432');

function connectTo(database: string, maxPool = 8): Knex {
  return knexFactory({
    client: 'pg',
    connection: {
      host: process.env.DB_HOST || '127.0.0.1',
      port: POSTGRES_PORT,
      user: process.env.DB_USER_ADMIN || 'postgres',
      password: readPostgresPassword(),
      database,
    },
    pool: { min: 1, max: maxPool },
  });
}

class OverlayMigrationSource {
  private readonly directories: string[];

  constructor(directories: string[]) {
    this.directories = directories;
  }

  async getMigrations(loadExtensions?: string[]): Promise<string[]> {
    const exts = loadExtensions && loadExtensions.length > 0 ? loadExtensions : ['.cjs', '.js'];
    const extSet = new Set(exts.map((e) => (e.startsWith('.') ? e : `.${e}`)));
    const byName = new Map<string, string>();
    for (const directory of this.directories) {
      const files = await fsp.readdir(directory).catch(() => [] as string[]);
      for (const file of files) {
        if (extSet.has(path.extname(file))) {
          byName.set(file, path.join(directory, file));
        }
      }
    }
    return [...byName.values()].sort((a, b) =>
      path.basename(a).localeCompare(path.basename(b))
    );
  }

  getMigrationName(migration: string): string {
    return path.basename(migration);
  }

  getMigration(migration: string): unknown {
    return require(migration);
  }
}

describe('S16: S8+S14+S10 lifecycle & capability gap closures (PostgreSQL)', () => {
  const HOOK_TIMEOUT = 180_000;

  let admin: Knex;
  let db: Knex;
  let dbName: string;

  beforeAll(async () => {
    dbName = `alga_entra_s16_gaps_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    admin = connectTo('postgres', 2);
    await admin.raw(`CREATE DATABASE "${dbName}"`);

    db = connectTo(dbName, 8);
    state.conn = db;

    const migrationSource = new OverlayMigrationSource([
      path.join(repoRoot, 'server', 'migrations'),
      path.join(repoRoot, 'ee', 'server', 'migrations'),
    ]);
    await db.migrate.latest({ migrationSource: migrationSource as any });
  }, HOOK_TIMEOUT);

  afterAll(async () => {
    if (db) {
      await db.destroy().catch(() => undefined);
    }
    if (admin && dbName) {
      await admin
        .raw(
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = ? AND pid <> pg_backend_pid()`,
          [dbName]
        )
        .catch(() => undefined);
      await admin.raw(`DROP DATABASE IF EXISTS "${dbName}"`).catch(() => undefined);
      await admin.destroy().catch(() => undefined);
    }
  }, HOOK_TIMEOUT);

  async function seedWorkspace(tag: string, clientNames: string[]) {
    const tenantId = randomUUID();
    state.activeTenantId = tenantId;
    const mspClientId = randomUUID();
    const adminUserId = randomUUID();
    const roleUserId = randomUUID();
    const roleApproverId = randomUUID();
    const roleAdminId = randomUUID();
    const portalDomainId = randomUUID();
    const managedTenantId = randomUUID();
    const entraTenantId = `entra-${tag}-${randomUUID().slice(0, 8)}`;

    await db('tenants').insert({
      tenant: tenantId,
      client_name: `S16 ${tag}`,
      email: `msp-${tag}-${tenantId.slice(0, 6)}@s16.test`,
      plan: 'pro',
      product_code: 'psa',
    });

    await db('tenant_settings').insert({
      tenant: tenantId,
      settings: JSON.stringify({
        supportEmail: `support-${tag}@s16.test`,
        sso: {
          clientPortalEntraProvisioningMode: 'disabled',
          clientPortalDefaultRoleName: 'User',
          deactivateEntraManagedPortalUsersOnEntitlementRemoval: true,
        },
      }),
    });

    await db('clients').insert({
      tenant: tenantId,
      client_id: mspClientId,
      client_name: `MSP Home ${tag}`,
      is_inactive: false,
    });
    await db('tenant_companies').insert({
      tenant: tenantId,
      client_id: mspClientId,
      is_default: true,
    });

    await db('roles').insert([
      { tenant: tenantId, role_id: roleUserId, role_name: 'User', description: 'Portal user', client: true },
      { tenant: tenantId, role_id: roleApproverId, role_name: 'Approver', description: 'Portal approver', client: true },
      { tenant: tenantId, role_id: roleAdminId, role_name: 'Admin', description: 'Portal admin', client: true },
    ]);

    await db('users').insert({
      tenant: tenantId,
      user_id: adminUserId,
      username: `admin-${tag}-${tenantId.slice(0, 6)}@s16.test`,
      email: `admin-${tag}-${tenantId.slice(0, 6)}@s16.test`,
      first_name: 'Admin',
      last_name: tag,
      hashed_password: await hashPassword('admin-secret-123'),
      user_type: 'internal',
      is_inactive: false,
      two_factor_enabled: false,
      is_google_user: false,
    });

    await db('portal_domains').insert({
      id: portalDomainId,
      tenant: tenantId,
      domain: `portal-${tag}-${tenantId.slice(0, 8)}.s16.test`,
      canonical_host: `canonical-${tag}-${tenantId.slice(0, 8)}.s16.test`,
      status: 'active',
    });

    const clientIds: string[] = [];
    for (const name of clientNames) {
      const clientId = randomUUID();
      clientIds.push(clientId);
      await db('clients').insert({
        tenant: tenantId,
        client_id: clientId,
        client_name: name,
        is_inactive: false,
      });
    }

    await db('entra_partner_connections').insert({
      tenant: tenantId,
      connection_id: randomUUID(),
      connection_type: 'direct',
      status: 'connected',
      is_active: true,
    });

    await db('entra_managed_tenants').insert({
      tenant: tenantId,
      managed_tenant_id: managedTenantId,
      entra_tenant_id: entraTenantId,
      display_name: `Dir ${tag}`,
      primary_domain: `${tag}.s16.test`,
    });

    await db('entra_sync_settings').insert({
      tenant: tenantId,
      settings_id: randomUUID(),
      sync_enabled: true,
      sync_interval_minutes: 1440,
      field_sync_config: JSON.stringify({ email: true, displayName: true, role: false }),
      user_filter_config: JSON.stringify({
        memberUsersOnly: true,
        deactivateExcludedContacts: true,
      }),
    });

    return {
      tenantId,
      adminUserId,
      roleUserId,
      roleApproverId,
      roleAdminId,
      portalDomainId,
      managedTenantId,
      entraTenantId,
      clientIds,
    };
  }

  async function seedLinkedContactWithPortalAndCoManaged(params: {
    tenantId: string;
    managedTenantId: string;
    entraTenantId: string;
    mappingId: string;
    clientId: string;
    portalDomainId: string;
    roleId: string;
    entraObjectId: string;
    fullName: string;
    email: string;
    initialPassword?: string;
    withCoManagedSeat?: 'active' | 'invited' | 'none';
    arrangementId?: string;
  }) {
    const contactNameId = randomUUID();
    const linkId = randomUUID();
    const portalUserId = randomUUID();
    const rawPassword = params.initialPassword ?? 'initial-portal-pass-123!';
    const hashedPassword = await hashPassword(rawPassword);

    await db('contacts').insert({
      tenant: params.tenantId,
      contact_name_id: contactNameId,
      client_id: params.clientId,
      full_name: params.fullName,
      email: params.email,
      entra_object_id: params.entraObjectId,
      entra_user_principal_name: params.email,
      entra_account_enabled: true,
      entra_sync_source: 'entra_sync',
      entra_sync_status: 'active',
      entra_sync_status_reason: null,
      is_inactive: false,
    });

    await db('entra_contact_links').insert({
      tenant: params.tenantId,
      link_id: linkId,
      contact_name_id: contactNameId,
      client_id: params.clientId,
      entra_tenant_id: params.entraTenantId,
      entra_object_id: params.entraObjectId,
      is_active: true,
      link_status: 'active',
      metadata: db.raw('?::jsonb', [
        JSON.stringify({
          email: params.email,
          userPrincipalName: params.email,
          displayName: params.fullName,
        }),
      ]),
    });

    const [firstName = params.fullName, ...restName] = params.fullName.split(' ');
    await db('users').insert({
      tenant: params.tenantId,
      user_id: portalUserId,
      username: params.email,
      email: params.email,
      first_name: firstName,
      last_name: restName.join(' ') || 'User',
      hashed_password: hashedPassword,
      user_type: 'client',
      contact_id: contactNameId,
      is_inactive: false,
      two_factor_enabled: false,
      is_google_user: false,
      client_portal_entra_metadata: db.raw('?::jsonb', [
        JSON.stringify({
          managed: true,
          clientId: params.clientId,
          mappingId: params.mappingId,
          managedTenantId: params.managedTenantId,
          entraTenantId: params.entraTenantId,
          entraObjectId: params.entraObjectId,
        }),
      ]),
    });

    await db('user_roles').insert({
      tenant: params.tenantId,
      user_id: portalUserId,
      role_id: params.roleId,
    });

    await upsertOAuthAccountLink(
      {
        tenant: params.tenantId,
        userId: portalUserId,
        provider: 'microsoft',
        providerAccountId: `${params.entraTenantId}:${params.entraObjectId}`,
        providerEmail: params.email,
      },
      db
    );

    const sessionId = await UserSession.create({
      tenant: params.tenantId,
      user_id: portalUserId,
      user_agent: 's16-gap-test',
      ip_address: '127.0.0.1',
      device_fingerprint: `fp-${randomUUID().slice(0, 8)}`,
      device_name: 'Test Browser',
      device_type: 'desktop',
      expires_at: new Date(Date.now() + 3_600_000),
      login_method: 'microsoft',
    });

    const ottId = randomUUID();
    await db('portal_domain_session_otts').insert({
      id: ottId,
      tenant: params.tenantId,
      portal_domain_id: params.portalDomainId,
      user_id: portalUserId,
      token_hash: createHash('sha256').update(randomUUID()).digest('hex'),
      expires_at: new Date(Date.now() + 90_000),
      consumed_at: null,
      metadata: JSON.stringify({ seeded: true }),
    });

    const resetToken = await PasswordResetService.issueToken({
      tenant: params.tenantId,
      user_id: portalUserId,
      email: params.email,
      user_type: 'client',
    });

    const portalInviteToken = `inv-${randomUUID().replace(/-/g, '')}`;
    await db('portal_invitations').insert({
      tenant: params.tenantId,
      invitation_id: randomUUID(),
      contact_id: contactNameId,
      token: portalInviteToken,
      email: params.email,
      expires_at: new Date(Date.now() + 3_600_000),
      used_at: null,
      metadata: JSON.stringify({ seeded: true }),
    });

    let seatAssignmentId: string | null = null;
    if (params.arrangementId && params.withCoManagedSeat && params.withCoManagedSeat !== 'none') {
      const invited = await inviteCoManagedSeatTechnician(db, {
        sponsorTenant: params.tenantId,
        arrangementId: params.arrangementId,
        contactId: contactNameId,
      });
      seatAssignmentId = invited.assignment_id;
      if (params.withCoManagedSeat === 'active') {
        await acceptCoManagedSeatInvitation(db, {
          token: invited.token,
          password: 'CoManagedSeatPassword123!',
        });
      }
    }

    return {
      contactNameId,
      linkId,
      portalUserId,
      rawPassword,
      sessionId,
      ottId,
      resetToken: resetToken!,
      portalInviteToken,
      seatAssignmentId,
    };
  }

  it('Gap 1 & Gap 5: unmap and remap (deactivate_links_and_contacts) plan and immediately drain portal & co-managed effects, revoking sessions, OTTs, reset tokens, roles, password login, and seats/invitations', async () => {
    const ws = await seedWorkspace('gap1-gap5', ['Alpha Gap1', 'Beta Gap1', 'Gamma Gap1']);
    const [clientA, clientB, clientC] = ws.clientIds;

    // Seed hosted co-managed entitlement + arrangement for Client A & Client B
    await db('co_managed_entitlements').insert({
      tenant: ws.tenantId,
      source: 'hosted',
      source_reference: `sub_${randomUUID()}`,
      capacity: 10,
      verified_at: new Date(Date.now() - 400 * DAY_MS),
      valid_until: new Date(Date.now() + 365 * DAY_MS),
    });
    const boardA = randomUUID();
    const boardB = randomUUID();
    await db('boards').insert([
      { tenant: ws.tenantId, board_id: boardA, board_name: 'Alpha Board', is_default: false },
      { tenant: ws.tenantId, board_id: boardB, board_name: 'Beta Board', is_default: false },
    ]);
    const arrA = await createCoManagedSeatArrangement(db, {
      sponsorTenant: ws.tenantId,
      clientId: clientA,
      operationId: randomUUID(),
      seats: 2,
    });
    await setCoManagedSeatBoardScope(db, {
      sponsorTenant: ws.tenantId,
      arrangementId: arrA.arrangement_id,
      boards: [{ boardId: boardA, canCreate: true }],
    });
    const arrB = await createCoManagedSeatArrangement(db, {
      sponsorTenant: ws.tenantId,
      clientId: clientB,
      operationId: randomUUID(),
      seats: 2,
    });
    await setCoManagedSeatBoardScope(db, {
      sponsorTenant: ws.tenantId,
      arrangementId: arrB.arrangement_id,
      boards: [{ boardId: boardB, canCreate: true }],
    });

    const confirmed = await confirmEntraMappingsWithDb(db, {
      tenant: ws.tenantId,
      userId: ws.adminUserId,
      allowSharedDirectoryWrites: true,
      mappings: [
        {
          managedTenantId: ws.managedTenantId,
          clientId: clientA,
          mappingState: 'mapped',
          partitionCriteria: { version: 1, emailDomains: ['alpha.gap1.test'] },
          clientPortalEntraProvisioningMode: 'built_in',
          clientPortalEntitlementGroupId: 'grp-portal-a',
          clientPortalDefaultRoleName: 'User',
        },
        {
          managedTenantId: ws.managedTenantId,
          clientId: clientB,
          mappingState: 'mapped',
          partitionCriteria: { version: 1, emailDomains: ['beta.gap1.test'] },
          clientPortalEntraProvisioningMode: 'built_in',
          clientPortalEntitlementGroupId: 'grp-portal-b',
          clientPortalDefaultRoleName: 'User',
        },
      ],
    });
    const mappingA = confirmed.mappings!.find((m) => m.clientId === clientA)!;
    const mappingB = confirmed.mappings!.find((m) => m.clientId === clientB)!;

    // Seed live portal + active co-managed seat on Client A (for unmap)
    const aliceA = await seedLinkedContactWithPortalAndCoManaged({
      tenantId: ws.tenantId,
      managedTenantId: ws.managedTenantId,
      entraTenantId: ws.entraTenantId,
      mappingId: mappingA.mappingId,
      clientId: clientA,
      portalDomainId: ws.portalDomainId,
      roleId: ws.roleUserId,
      entraObjectId: 'obj-gap1-alice',
      fullName: 'Alice Alpha',
      email: 'alice@alpha.gap1.test',
      withCoManagedSeat: 'active',
      arrangementId: arrA.arrangement_id,
    });

    // Seed live portal + invited co-managed seat on Client B (for remap deactivate)
    const bobB = await seedLinkedContactWithPortalAndCoManaged({
      tenantId: ws.tenantId,
      managedTenantId: ws.managedTenantId,
      entraTenantId: ws.entraTenantId,
      mappingId: mappingB.mappingId,
      clientId: clientB,
      portalDomainId: ws.portalDomainId,
      roleId: ws.roleUserId,
      entraObjectId: 'obj-gap1-bob',
      fullName: 'Bob Beta',
      email: 'bob@beta.gap1.test',
      withCoManagedSeat: 'invited',
      arrangementId: arrB.arrangement_id,
    });

    // Sanity check before unmap: tokens are valid
    expect((await PasswordResetService.verifyToken(aliceA.resetToken)).valid).toBe(true);
    expect((await PortalInvitationService.verifyToken(aliceA.portalInviteToken)).valid).toBe(true);

    // 1. Direct guard check: applyEntraMappingRetirementLinkExclusionInTrx rejects pending_reconciliation
    const pendingContactId = randomUUID();
    const pendingLinkId = randomUUID();
    await db('contacts').insert({
      tenant: ws.tenantId,
      contact_name_id: pendingContactId,
      client_id: clientA,
      full_name: 'Pending Guard',
      email: 'pending-guard@alpha.gap1.test',
      is_inactive: false,
    });
    await db('entra_contact_links').insert({
      tenant: ws.tenantId,
      link_id: pendingLinkId,
      contact_name_id: pendingContactId,
      client_id: clientA,
      entra_tenant_id: ws.entraTenantId,
      entra_object_id: 'obj-gap1-pending-direct',
      is_active: false,
      link_status: ENTRA_PENDING_RECONCILIATION_LINK_STATUS,
      metadata: db.raw('?::jsonb', [JSON.stringify({ pendingReconciliationTransitionId: randomUUID() })]),
    });

    await expect(
      db.transaction((trx) =>
        applyEntraMappingRetirementLinkExclusionInTrx(trx, {
          tenantId: ws.tenantId,
          managedTenantId: ws.managedTenantId,
          clientId: clientA,
          mappingId: mappingA.mappingId,
          linkId: pendingLinkId,
          contactNameId: pendingContactId,
          entraTenantId: ws.entraTenantId,
          entraObjectId: 'obj-gap1-pending-direct',
          reason: 'mapping_unmapped',
          deactivateContact: true,
        })
      )
    ).rejects.toMatchObject({ code: 'PENDING_RECONCILIATION' });

    // Remove the synthetic pending link so Client A can unmap Alice cleanly
    await db('entra_contact_links').where({ tenant: ws.tenantId, link_id: pendingLinkId }).del();

    // 2. Unmap Client A (deactivate_links_and_contacts) on pooled Knex -> immediate post-commit drain (NO sync run!)
    const unmapRes = await unmapEntraMappingWithDb(db, {
      tenant: ws.tenantId,
      userId: ws.adminUserId,
      mappingId: mappingA.mappingId,
      expectedRevision: mappingA.revision,
      linkReconciliation: 'deactivate_links_and_contacts',
      allowSharedDirectoryWrites: true,
    });
    expect(unmapRes.reconciledLinks.deactivatedContacts).toBe(1);
    expect(unmapRes.reconciledLinks.transitionIds).toHaveLength(1);

    // Assert both portal and co-managed block effects were planned AND drained immediately to 'completed'
    const aliceEffects = await db('entra_transition_pending_effects')
      .where({
        tenant: ws.tenantId,
        transition_id: unmapRes.reconciledLinks.transitionIds[0],
      })
      .select(['effect_type', 'phase', 'status']);
    expect(aliceEffects.map((e) => e.effect_type).sort()).toEqual([
      ENTRA_CLIENT_PORTAL_TRANSITION_EFFECT_TYPE,
      ENTRA_CO_MANAGED_SEAT_RECONCILIATION_EFFECT_TYPE,
    ]);
    expect(aliceEffects.every((e) => e.phase === 'block' && e.status === 'completed')).toBe(true);

    // Verify Alice's portal access is completely revoked immediately (inactive user + inactive contact blocks password & SSO login)
    const aliceUserAfter = await db('users')
      .where({ tenant: ws.tenantId, user_id: aliceA.portalUserId })
      .first();
    expect(aliceUserAfter.is_inactive).toBe(true);
    const aliceContactAfter = await db('contacts')
      .where({ tenant: ws.tenantId, contact_name_id: aliceA.contactNameId })
      .first();
    expect(aliceContactAfter.is_inactive).toBe(true);
    expect(
      await UserSession.getRejectionReason(ws.tenantId, aliceA.sessionId, {
        userId: aliceA.portalUserId,
        userType: 'client',
      })
    ).not.toBeNull();
    expect(
      await db('portal_domain_session_otts')
        .where({ tenant: ws.tenantId, user_id: aliceA.portalUserId })
        .whereNull('consumed_at')
    ).toHaveLength(0);
    expect(
      await db('user_roles').where({ tenant: ws.tenantId, user_id: aliceA.portalUserId })
    ).toHaveLength(0);
    expect((await PasswordResetService.verifyToken(aliceA.resetToken)).valid).toBe(false);
    expect((await PortalInvitationService.verifyToken(aliceA.portalInviteToken)).valid).toBe(false);

    // Verify Alice's active co-managed seat was immediately revoked
    const aliceSeatAfter = await db('co_managed_seat_assignments')
      .where({ tenant: ws.tenantId, assignment_id: aliceA.seatAssignmentId })
      .first();
    expect(aliceSeatAfter.state).toBe('revoked');

    // 3. Remap Client B -> Client C (deactivate_links_and_contacts) -> immediate post-commit drain (NO sync run!)
    const remapRes = await remapEntraMappingWithDb(db, {
      tenant: ws.tenantId,
      userId: ws.adminUserId,
      mappingId: mappingB.mappingId,
      targetClientId: clientC,
      expectedRevision: mappingB.revision,
      linkReconciliation: 'deactivate_links_and_contacts',
      allowSharedDirectoryWrites: true,
    });
    expect(remapRes.reconciledLinks.deactivatedContacts).toBe(1);
    expect(remapRes.reconciledLinks.transitionIds).toHaveLength(1);

    const bobEffects = await db('entra_transition_pending_effects')
      .where({
        tenant: ws.tenantId,
        transition_id: remapRes.reconciledLinks.transitionIds[0],
      })
      .select(['effect_type', 'phase', 'status']);
    expect(bobEffects.map((e) => e.effect_type).sort()).toEqual([
      ENTRA_CLIENT_PORTAL_TRANSITION_EFFECT_TYPE,
      ENTRA_CO_MANAGED_SEAT_RECONCILIATION_EFFECT_TYPE,
    ]);
    expect(bobEffects.every((e) => e.phase === 'block' && e.status === 'completed')).toBe(true);

    const bobUserAfter = await db('users')
      .where({ tenant: ws.tenantId, user_id: bobB.portalUserId })
      .first();
    expect(bobUserAfter.is_inactive).toBe(true);
    const bobContactAfter = await db('contacts')
      .where({ tenant: ws.tenantId, contact_name_id: bobB.contactNameId })
      .first();
    expect(bobContactAfter.is_inactive).toBe(true);
    expect(
      await UserSession.getRejectionReason(ws.tenantId, bobB.sessionId, {
        userId: bobB.portalUserId,
        userType: 'client',
      })
    ).not.toBeNull();
    expect(
      await db('user_roles').where({ tenant: ws.tenantId, user_id: bobB.portalUserId })
    ).toHaveLength(0);
    expect((await PasswordResetService.verifyToken(bobB.resetToken)).valid).toBe(false);
    expect((await PortalInvitationService.verifyToken(bobB.portalInviteToken)).valid).toBe(false);

    // Bob's pending co-managed invitation was withdrawn/revoked
    const bobSeatAfter = await db('co_managed_seat_assignments')
      .where({ tenant: ws.tenantId, assignment_id: bobB.seatAssignmentId })
      .first();
    expect(bobSeatAfter.state).toBe('revoked');
  });

  it('Gap 2: surfaces & guards pending_reconciliation links in mapping lifecycle commands and refuses promotion when target mapping was retired or replaced', async () => {
    const ws = await seedWorkspace('gap2', ['Pending Client A', 'Pending Client B', 'Pending Client C']);
    const [clientA, clientB, clientC] = ws.clientIds;

    const confirmed = await confirmEntraMappingsWithDb(db, {
      tenant: ws.tenantId,
      userId: ws.adminUserId,
      allowSharedDirectoryWrites: true,
      mappings: [
        {
          managedTenantId: ws.managedTenantId,
          clientId: clientA,
          mappingState: 'mapped',
          partitionCriteria: { version: 1, emailDomains: ['a.gap2.test'] },
        },
        {
          managedTenantId: ws.managedTenantId,
          clientId: clientB,
          mappingState: 'mapped',
          partitionCriteria: { version: 1, emailDomains: ['b.gap2.test'] },
        },
      ],
    });
    const mappingA = confirmed.mappings!.find((m) => m.clientId === clientA)!;
    const mappingB = confirmed.mappings!.find((m) => m.clientId === clientB)!;

    // (a) Seed a pending_reconciliation link on Client A
    const contactA = randomUUID();
    const linkA = randomUUID();
    const trA = randomUUID();
    await db('contacts').insert({
      tenant: ws.tenantId,
      contact_name_id: contactA,
      client_id: clientA,
      full_name: 'Mid Transfer User',
      email: 'mid@a.gap2.test',
      is_inactive: false,
    });
    await db('entra_contact_links').insert({
      tenant: ws.tenantId,
      link_id: linkA,
      contact_name_id: contactA,
      client_id: clientA,
      entra_tenant_id: ws.entraTenantId,
      entra_object_id: 'obj-gap2-mid',
      is_active: false,
      link_status: ENTRA_PENDING_RECONCILIATION_LINK_STATUS,
      metadata: db.raw('?::jsonb', [
        JSON.stringify({
          pendingReconciliationTransitionId: trA,
          pendingReconciliationMappingId: mappingA.mappingId,
        }),
      ]),
    });

    // inspectEntraMappingAffectedLinksWithDb MUST surface pending_reconciliation links
    const inspected = await inspectEntraMappingAffectedLinksWithDb(db, {
      tenant: ws.tenantId,
      mappingId: mappingA.mappingId,
    });
    expect(inspected.affectedLinkCount).toBe(1);
    expect(inspected.affectedLinks[0]).toMatchObject({
      linkId: linkA,
      entraObjectId: 'obj-gap2-mid',
      linkStatus: ENTRA_PENDING_RECONCILIATION_LINK_STATUS,
    });

    // unmapEntraMappingWithDb MUST refuse with PENDING_RECONCILIATION
    await expect(
      unmapEntraMappingWithDb(db, {
        tenant: ws.tenantId,
        userId: ws.adminUserId,
        mappingId: mappingA.mappingId,
        expectedRevision: mappingA.revision,
        linkReconciliation: 'retain_contacts_release_links',
        allowSharedDirectoryWrites: true,
      })
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof EntraContactLinkGuardError && err.code === 'PENDING_RECONCILIATION'
    );

    // remapEntraMappingWithDb MUST also refuse with PENDING_RECONCILIATION
    await expect(
      remapEntraMappingWithDb(db, {
        tenant: ws.tenantId,
        userId: ws.adminUserId,
        mappingId: mappingA.mappingId,
        targetClientId: clientC,
        expectedRevision: mappingA.revision,
        linkReconciliation: 'transfer_to_target',
        allowSharedDirectoryWrites: true,
      })
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof EntraContactLinkGuardError && err.code === 'PENDING_RECONCILIATION'
    );

    // Mapping A remained active and untouched
    const mappingAAfter = await db('entra_client_tenant_mappings')
      .where({ tenant: ws.tenantId, mapping_id: mappingA.mappingId })
      .first();
    expect(mappingAAfter.is_active).toBe(true);

    // (b) Seed a pending_reconciliation link on Client B with zero unfinished effects (all completed)
    //     and retire Client B's mapping row -> drain MUST refuse to promote!
    const contactB = randomUUID();
    const linkB = randomUUID();
    const trB = randomUUID();
    await db('contacts').insert({
      tenant: ws.tenantId,
      contact_name_id: contactB,
      client_id: clientB,
      full_name: 'Orphaned Pending B',
      email: 'orphan@b.gap2.test',
      is_inactive: false,
    });
    await db('entra_contact_links').insert({
      tenant: ws.tenantId,
      link_id: linkB,
      contact_name_id: contactB,
      client_id: clientB,
      entra_tenant_id: ws.entraTenantId,
      entra_object_id: 'obj-gap2-retired-b',
      is_active: false,
      link_status: ENTRA_PENDING_RECONCILIATION_LINK_STATUS,
      metadata: db.raw('?::jsonb', [
        JSON.stringify({
          pendingReconciliationTransitionId: trB,
          pendingReconciliationMappingId: mappingB.mappingId,
        }),
      ]),
    });

    // Retire Client B's mapping directly (simulating mapping retirement before promotion)
    await db('entra_client_tenant_mappings')
      .where({ tenant: ws.tenantId, mapping_id: mappingB.mappingId })
      .update({ is_active: false });

    const drainRetired = await drainPendingEntraTransitionEffectsWithDb(db, {
      tenantId: ws.tenantId,
      managedTenantId: ws.managedTenantId,
      entraTenantId: ws.entraTenantId,
      transitionId: trB,
      ignoreBackoff: true,
    });
    expect(drainRetired.linksPromoted).toBe(0);

    const linkBAfterRetired = await db('entra_contact_links')
      .where({ tenant: ws.tenantId, link_id: linkB })
      .first();
    expect(linkBAfterRetired.is_active).toBe(false);
    expect(linkBAfterRetired.link_status).toBe(ENTRA_PENDING_RECONCILIATION_LINK_STATUS);

    // Even if a BRAND NEW mapping row is created for Client B with a different mapping_id,
    // a pending link tied to the retired mappingB.mappingId MUST still not promote!
    const replacementMappingId = randomUUID();
    await db('entra_client_tenant_mappings').insert({
      tenant: ws.tenantId,
      mapping_id: replacementMappingId,
      managed_tenant_id: ws.managedTenantId,
      client_id: clientB,
      mapping_state: 'mapped',
      is_active: true,
      revision: 99,
      partition_criteria: JSON.stringify({
        version: 1,
        groupIds: [],
        emailDomains: ['b.gap2.test'],
        upnSuffixes: [],
        departments: [],
        companyNames: [],
      }),
    });

    const drainReplaced = await drainAllPendingEntraTransitionEffectsWithDb(db, {
      tenantId: ws.tenantId,
      managedTenantId: ws.managedTenantId,
      entraTenantId: ws.entraTenantId,
      transitionId: trB,
      ignoreBackoff: true,
    });
    expect(drainReplaced.linksPromoted).toBe(0);
    const linkBAfterReplaced = await db('entra_contact_links')
      .where({ tenant: ws.tenantId, link_id: linkB })
      .first();
    expect(linkBAfterReplaced.is_active).toBe(false);
    expect(linkBAfterReplaced.link_status).toBe(ENTRA_PENDING_RECONCILIATION_LINK_STATUS);
  });

  it('Gap 3: unmapEntraMappingWithDb rejects shared-directory unmap when capability is closed while permitting single-client unmap and explicit override', async () => {
    const ws = await seedWorkspace('gap3', ['Cap Client A', 'Cap Client B']);
    const [clientA, clientB] = ws.clientIds;

    const confirmed = await confirmEntraMappingsWithDb(db, {
      tenant: ws.tenantId,
      userId: ws.adminUserId,
      allowSharedDirectoryWrites: true,
      mappings: [
        {
          managedTenantId: ws.managedTenantId,
          clientId: clientA,
          mappingState: 'mapped',
          partitionCriteria: { version: 1, emailDomains: ['a.gap3.test'] },
        },
        {
          managedTenantId: ws.managedTenantId,
          clientId: clientB,
          mappingState: 'mapped',
          partitionCriteria: { version: 1, emailDomains: ['b.gap3.test'] },
        },
      ],
    });
    const mappingA = confirmed.mappings!.find((m) => m.clientId === clientA)!;
    const mappingB = confirmed.mappings!.find((m) => m.clientId === clientB)!;

    // Explicit closed capability gate -> shared directory unmap MUST reject with SHARED_DIRECTORY_WRITES_DISABLED
    await expect(
      unmapEntraMappingWithDb(db, {
        tenant: ws.tenantId,
        userId: ws.adminUserId,
        mappingId: mappingA.mappingId,
        expectedRevision: mappingA.revision,
        allowSharedDirectoryWrites: false,
      })
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof EntraMappingValidationError && err.code === 'SHARED_DIRECTORY_WRITES_DISABLED'
    );

    // Both active rows are still untouched
    const activeBefore = await db('entra_client_tenant_mappings')
      .where({ tenant: ws.tenantId, managed_tenant_id: ws.managedTenantId, is_active: true })
      .select('mapping_id');
    expect(activeBefore).toHaveLength(2);

    // Default open capability gate (omitted allowSharedDirectoryWrites) permits shared-directory unmap
    const unmappedA = await unmapEntraMappingWithDb(db, {
      tenant: ws.tenantId,
      userId: ws.adminUserId,
      mappingId: mappingA.mappingId,
      expectedRevision: mappingA.revision,
    });
    expect(unmappedA.status).toBe('unmapped');
    expect(unmappedA.remainingActiveMappingCount).toBe(1);

    // Now only 1 active mapped row remains (single-client) -> unmap succeeds even when closed gate is forced
    const unmappedB = await unmapEntraMappingWithDb(db, {
      tenant: ws.tenantId,
      userId: ws.adminUserId,
      mappingId: mappingB.mappingId,
      expectedRevision: mappingB.revision,
      allowSharedDirectoryWrites: false,
    });
    expect(unmappedB.status).toBe('unmapped');
    expect(unmappedB.remainingActiveMappingCount).toBe(0);
    expect(unmappedB.unassignedMappingId).toBeTruthy();
  });

  it('Gap 4 & Gap 5: remapEntraMappingWithDb (transfer_to_target) evaluates destination portal entitlement outside trx, plans & immediately drains block+enable, enables entitled user with destination role, and denies unentitled user', async () => {
    const ws = await seedWorkspace('gap4-gap5', ['Source Co', 'Dest Co']);
    const [clientA, clientB] = ws.clientIds;

    const confirmed = await confirmEntraMappingsWithDb(db, {
      tenant: ws.tenantId,
      userId: ws.adminUserId,
      mappings: [
        {
          managedTenantId: ws.managedTenantId,
          clientId: clientA,
          mappingState: 'mapped',
          clientPortalEntraProvisioningMode: 'built_in',
          clientPortalEntitlementGroupId: 'grp-source-portal',
          clientPortalDefaultRoleName: 'User',
        },
      ],
    });
    const mappingA = confirmed.mappings![0];

    const entitledUser = await seedLinkedContactWithPortalAndCoManaged({
      tenantId: ws.tenantId,
      managedTenantId: ws.managedTenantId,
      entraTenantId: ws.entraTenantId,
      mappingId: mappingA.mappingId,
      clientId: clientA,
      portalDomainId: ws.portalDomainId,
      roleId: ws.roleUserId,
      entraObjectId: 'obj-gap4-entitled',
      fullName: 'Entitled Mover',
      email: 'entitled@gap4.test',
    });

    const deniedUser = await seedLinkedContactWithPortalAndCoManaged({
      tenantId: ws.tenantId,
      managedTenantId: ws.managedTenantId,
      entraTenantId: ws.entraTenantId,
      mappingId: mappingA.mappingId,
      clientId: clientA,
      portalDomainId: ws.portalDomainId,
      roleId: ws.roleUserId,
      entraObjectId: 'obj-gap4-denied',
      fullName: 'Denied Mover',
      email: 'denied@gap4.test',
    });

    let resolverCalls = 0;
    const remapResult = await remapEntraMappingWithDb(db, {
      tenant: ws.tenantId,
      userId: ws.adminUserId,
      mappingId: mappingA.mappingId,
      targetClientId: clientB,
      expectedRevision: mappingA.revision,
      linkReconciliation: 'transfer_to_target',
      clientPortalEntraProvisioningMode: 'built_in',
      clientPortalEntitlementGroupId: 'grp-dest-portal',
      clientPortalDefaultRoleName: 'Approver',
      resolveDestinationPortalEntitlement: async (input) => {
        resolverCalls += 1;
        expect(input.entitlementGroupId).toBe('grp-dest-portal');
        expect(input.entraObjectIds.sort()).toEqual(['obj-gap4-denied', 'obj-gap4-entitled']);
        return new Map<string, boolean>([
          ['obj-gap4-entitled', true],
          ['obj-gap4-denied', false],
        ]);
      },
    });

    expect(resolverCalls).toBe(1);
    expect(remapResult.status).toBe('remapped');
    expect(remapResult.reconciledLinks.transferredCount).toBe(2);

    // Every planned block & enable effect MUST be drained immediately post-commit (NO sync run!)
    const effects = await db('entra_transition_pending_effects')
      .where({ tenant: ws.tenantId })
      .whereIn('transition_id', remapResult.reconciledLinks.transitionIds)
      .select(['entra_object_id', 'effect_type', 'phase', 'status']);

    const entitledEffects = effects.filter((e) => e.entra_object_id === 'obj-gap4-entitled');
    expect(entitledEffects.map((e) => e.phase).sort()).toEqual(['block', 'enable']);
    expect(entitledEffects.every((e) => e.status === 'completed')).toBe(true);

    const deniedEffects = effects.filter((e) => e.entra_object_id === 'obj-gap4-denied');
    expect(deniedEffects.map((e) => e.phase)).toEqual(['block']);
    expect(deniedEffects.every((e) => e.status === 'completed')).toBe(true);

    // Entitled mover: portal user re-bound to Client B contact, active, destination role 'Approver',
    // old sessions revoked, canonical link promoted to active on Client B!
    const entitledDestContact = await db('contacts')
      .where({ tenant: ws.tenantId, client_id: clientB, entra_object_id: 'obj-gap4-entitled' })
      .first();
    expect(entitledDestContact).toBeTruthy();

    const entitledPortalUserAfter = await db('users')
      .where({ tenant: ws.tenantId, user_id: entitledUser.portalUserId })
      .first();
    expect(entitledPortalUserAfter.is_inactive).toBe(false);
    expect(String(entitledPortalUserAfter.contact_id)).toBe(String(entitledDestContact.contact_name_id));
    expect(
      await UserSession.getRejectionReason(ws.tenantId, entitledUser.sessionId, {
        userId: entitledUser.portalUserId,
        userType: 'client',
      })
    ).not.toBeNull();
    const entitledRoles = await db('user_roles')
      .where({ tenant: ws.tenantId, user_id: entitledUser.portalUserId })
      .select('role_id');
    expect(entitledRoles.map((r) => String(r.role_id))).toEqual([ws.roleApproverId]);

    const entitledLinkAfter = await db('entra_contact_links')
      .where({ tenant: ws.tenantId, entra_object_id: 'obj-gap4-entitled' })
      .first();
    expect(entitledLinkAfter.is_active).toBe(true);
    expect(entitledLinkAfter.link_status).toBe('active');
    expect(String(entitledLinkAfter.client_id)).toBe(clientB);

    // Unentitled mover: stays blocked/inactive with zero portal roles at destination,
    // old sessions/tokens revoked, canonical link reconciled to active on Client B!
    const deniedPortalUserAfter = await db('users')
      .where({ tenant: ws.tenantId, user_id: deniedUser.portalUserId })
      .first();
    expect(deniedPortalUserAfter.is_inactive).toBe(true);
    expect(
      await db('user_roles').where({ tenant: ws.tenantId, user_id: deniedUser.portalUserId })
    ).toHaveLength(0);
    expect(
      await UserSession.getRejectionReason(ws.tenantId, deniedUser.sessionId, {
        userId: deniedUser.portalUserId,
        userType: 'client',
      })
    ).not.toBeNull();
    expect((await PasswordResetService.verifyToken(deniedUser.resetToken)).valid).toBe(false);

    const deniedLinkAfter = await db('entra_contact_links')
      .where({ tenant: ws.tenantId, entra_object_id: 'obj-gap4-denied' })
      .first();
    expect(deniedLinkAfter.is_active).toBe(true);
    expect(deniedLinkAfter.link_status).toBe('active');
    expect(String(deniedLinkAfter.client_id)).toBe(clientB);
  });

  it('Gap 4 direct membership mode: remap preserves carried-forward "direct" mode and honors explicit "direct" overrides in both entitlement resolution and persisted row', async () => {
    const ws = await seedWorkspace('gap4-direct', ['Direct Source', 'Direct Mid', 'Direct Final']);
    const [clientA, clientB, clientC] = ws.clientIds;

    // 1. Seed a source mapping explicitly configured with 'direct' membership mode
    const confirmed = await confirmEntraMappingsWithDb(db, {
      tenant: ws.tenantId,
      userId: ws.adminUserId,
      mappings: [
        {
          managedTenantId: ws.managedTenantId,
          clientId: clientA,
          mappingState: 'mapped',
          clientPortalEntraProvisioningMode: 'built_in',
          clientPortalEntitlementGroupId: 'grp-direct-portal',
          clientPortalEntitlementMembershipMode: 'direct',
          clientPortalDefaultRoleName: 'User',
        },
      ],
    });
    const mappingA = confirmed.mappings![0];

    await seedLinkedContactWithPortalAndCoManaged({
      tenantId: ws.tenantId,
      managedTenantId: ws.managedTenantId,
      entraTenantId: ws.entraTenantId,
      mappingId: mappingA.mappingId,
      clientId: clientA,
      portalDomainId: ws.portalDomainId,
      roleId: ws.roleUserId,
      entraObjectId: 'obj-direct-mover',
      fullName: 'Direct Mover',
      email: 'direct@gap4.test',
    });

    // Carry forward 'direct' when clientPortalEntitlementMembershipMode is omitted on remap
    const seenModes: string[] = [];
    const remapCarryForward = await remapEntraMappingWithDb(db, {
      tenant: ws.tenantId,
      userId: ws.adminUserId,
      mappingId: mappingA.mappingId,
      targetClientId: clientB,
      expectedRevision: mappingA.revision,
      linkReconciliation: 'transfer_to_target',
      resolveDestinationPortalEntitlement: async (input) => {
        seenModes.push(input.membershipMode);
        return new Set(['obj-direct-mover']);
      },
    });
    expect(seenModes).toEqual(['direct']);

    const carriedMappingRow = await db('entra_client_tenant_mappings')
      .where({ tenant: ws.tenantId, mapping_id: remapCarryForward.mappingId })
      .first();
    expect(carriedMappingRow.client_portal_entitlement_membership_mode).toBe('direct');

    // Switch to 'transitive', then explicitly override back to 'direct' on remap to Client C
    const remapToTransitive = await remapEntraMappingWithDb(db, {
      tenant: ws.tenantId,
      userId: ws.adminUserId,
      mappingId: remapCarryForward.mappingId,
      targetClientId: clientA,
      expectedRevision: remapCarryForward.revision,
      linkReconciliation: 'transfer_to_target',
      clientPortalEntitlementMembershipMode: 'transitive',
      resolveDestinationPortalEntitlement: async (input) => {
        seenModes.push(input.membershipMode);
        return new Set(['obj-direct-mover']);
      },
    });
    expect(seenModes).toEqual(['direct', 'transitive']);
    const transitiveMappingRow = await db('entra_client_tenant_mappings')
      .where({ tenant: ws.tenantId, mapping_id: remapToTransitive.mappingId })
      .first();
    expect(transitiveMappingRow.client_portal_entitlement_membership_mode).toBe('transitive');

    const remapExplicitDirect = await remapEntraMappingWithDb(db, {
      tenant: ws.tenantId,
      userId: ws.adminUserId,
      mappingId: remapToTransitive.mappingId,
      targetClientId: clientC,
      expectedRevision: remapToTransitive.revision,
      linkReconciliation: 'transfer_to_target',
      clientPortalEntitlementMembershipMode: 'direct',
      resolveDestinationPortalEntitlement: async (input) => {
        seenModes.push(input.membershipMode);
        return new Set(['obj-direct-mover']);
      },
    });
    expect(seenModes).toEqual(['direct', 'transitive', 'direct']);
    const explicitDirectRow = await db('entra_client_tenant_mappings')
      .where({ tenant: ws.tenantId, mapping_id: remapExplicitDirect.mappingId })
      .first();
    expect(explicitDirectRow.client_portal_entitlement_membership_mode).toBe('direct');
  });
});
