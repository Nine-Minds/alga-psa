import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import knex, { type Knex } from 'knex';
import { randomUUID } from 'node:crypto';
import { v4 as uuidv4 } from 'uuid';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';
import { getSecret } from '../../lib/utils/getSecret';
import { ensureDefaultContractForClient } from '@alga-psa/shared/billingClients/defaultContract';

const runtimeState = vi.hoisted(() => ({
  db: null as Knex | null,
  tenantId: '',
  actorUserId: '',
}));

vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db')>()),
  createTenantKnex: async (requestedTenant?: string) => ({
    knex: runtimeState.db!,
    tenant: requestedTenant ?? runtimeState.tenantId,
  }),
}));

vi.mock('@alga-psa/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/auth')>()),
  withAuth: (fn: unknown) => fn,
  hasPermission: vi.fn(async () => true),
}));

vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: vi.fn(async () => true),
}));

vi.mock('@alga-psa/auth/lib/clientBillingProjection', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/auth/lib/clientBillingProjection')>()),
  canReadClientBilling: vi.fn(async () => true),
  projectClientForSubject: vi.fn(async (_user: unknown, client: unknown) => client),
}));

vi.mock('../../lib/api/middleware/apiContextPermission', () => ({
  hasApiContextPermission: vi.fn(async () => true),
}));

vi.mock('@alga-psa/authorization/clientScopeAuthorization', () => ({
  createClientScopeContext: vi.fn(async () => ({
    permits: vi.fn(async () => true),
    narrowing: vi.fn(async () => ({ narrowed: false, apply: () => undefined })),
  })),
}));

vi.mock('@alga-psa/clients/lib/authHelpers', () => ({
  assertMspOrClientPortalOwnClientPermission: vi.fn(async () => undefined),
  assertMspPermission: vi.fn(async () => undefined),
  hasMspOrClientPortalOwnClientPermission: vi.fn(async () => true),
  hasMspPermission: vi.fn(async () => true),
  hasMspPermissions: vi.fn(async () => true),
  isClientPortalUser: vi.fn(() => false),
}));

vi.mock('@alga-psa/clients/lib/documentsHelpers', () => ({
  getClientLogoUrlAsync: vi.fn(async () => null),
  getClientLogoUrlsBatchAsync: vi.fn(async () => new Map()),
  getClientWideLogoUrlAsync: vi.fn(async () => null),
}));

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishWorkflowEvent: vi.fn(async () => undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
}));

vi.mock('../../lib/eventBus/publishers', () => ({
  publishWorkflowEvent: vi.fn(async () => undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
}));

vi.mock('next/cache', () => ({
  revalidatePath: vi.fn(),
}));

vi.mock('../../../../shared/workflow/runtime/actions/businessOperations/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../shared/workflow/runtime/actions/businessOperations/shared')>();
  return {
    ...actual,
    withTenantTransaction: async (_ctx: any, fn: any) => {
      if (!runtimeState.db) throw new Error('DB unavailable');
      return runtimeState.db.transaction(async (trx) =>
        fn({
          tenantId: runtimeState.tenantId,
          actorUserId: runtimeState.actorUserId,
          trx,
        })
      );
    },
    requirePermission: async () => undefined,
    writeRunAudit: async () => undefined,
  };
});

import { updateClient } from '@alga-psa/clients/actions/clientActions';
import '@alga-psa/clients/actions/inboundActions';
import { getAction as getInboundAction } from '@alga-psa/shared/inboundWebhooks/actions/registry';
import { ClientService } from '../../lib/api/services/ClientService';
import { ConflictError } from '../../lib/api/middleware/apiMiddleware';
import { getActionRegistryV2 } from '@alga-psa/shared/workflow/runtime/registries/actionRegistry';
import { registerClientActions } from '@alga-psa/shared/workflow/runtime/actions/businessOperations/clients';

const databaseName = `client_currency_sync_test_${randomUUID().replaceAll('-', '')}`;

async function seedTenant(db: Knex, name: string): Promise<string> {
  const tenantId = uuidv4();
  await db('tenants').insert({
    tenant: tenantId,
    client_name: name,
    email: `tenant-${tenantId.slice(0, 8)}@example.test`,
    created_at: db.fn.now(),
    updated_at: db.fn.now(),
  });
  return tenantId;
}

async function seedUser(db: Knex, tenantId: string): Promise<string> {
  const userId = uuidv4();
  const email = `writer-${userId.slice(0, 8)}@example.test`;
  await db('users').insert({
    tenant: tenantId,
    user_id: userId,
    username: email,
    email,
    first_name: 'Writer',
    last_name: 'User',
    user_type: 'internal',
    hashed_password: 'unused',
    is_inactive: false,
    created_at: db.fn.now(),
    updated_at: db.fn.now(),
  });
  return userId;
}

describe('single-client default_currency_code writers sync default contract (DB-backed)', () => {
  let db: Knex;
  let tenantId: string;
  let actorUserId: string;

  const seedClientWithDefaultContract = async (blocked: boolean) => {
    const clientId = uuidv4();
    await db('clients').insert({
      tenant: tenantId,
      client_id: clientId,
      client_name: `Client ${clientId.slice(0, 8)}`,
      is_inactive: false,
      default_currency_code: 'USD',
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    const ensured = await ensureDefaultContractForClient(db, { tenant: tenantId, clientId });
    if (blocked) {
      await db('invoices').insert({
        tenant: tenantId,
        invoice_id: uuidv4(),
        invoice_number: `INV-WR-${uuidv4().slice(0, 6)}`,
        invoice_date: db.fn.now(),
        due_date: db.fn.now(),
        total_amount: 10000,
        status: 'sent',
        client_id: clientId,
        currency_code: 'USD',
        client_contract_id: ensured.clientContractId,
        created_at: db.fn.now(),
        updated_at: db.fn.now(),
      });
    }
    return { clientId, ...ensured };
  };

  const readCurrencies = async (clientId: string, contractId: string) => {
    const client = await db('clients').where({ tenant: tenantId, client_id: clientId }).first();
    const contract = await db('contracts').where({ tenant: tenantId, contract_id: contractId }).first();
    return {
      clientCurrency: client?.default_currency_code,
      contractCurrency: contract?.currency_code,
    };
  };

  beforeAll(async () => {
    wireLocalTestDbEnv();
    db = await createTestDbConnection({ databaseName, runSeeds: false });
    runtimeState.db = db;
    if (!getActionRegistryV2().get('clients.update', 1)) {
      registerClientActions();
    }
  }, 180_000);

  beforeEach(async () => {
    tenantId = await seedTenant(db, `Client Writers ${uuidv4().slice(0, 6)}`);
    actorUserId = await seedUser(db, tenantId);
    runtimeState.tenantId = tenantId;
    runtimeState.actorUserId = actorUserId;
  });

  afterAll(async () => {
    await db?.destroy().catch(() => undefined);
    runtimeState.db = null;
    const admin = knex({
      client: 'pg',
      connection: {
        host: process.env.DB_HOST || '127.0.0.1',
        port: Number(process.env.DB_PORT || 5432),
        user: process.env.DB_USER_ADMIN || 'postgres',
        password: await getSecret('postgres_password', 'DB_PASSWORD_ADMIN', 'postpass123'),
        database: 'postgres',
      },
      pool: { min: 0, max: 1 },
    });
    try {
      await admin.raw(
        'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = ? AND pid <> pg_backend_pid()',
        [databaseName]
      );
      await admin.raw('DROP DATABASE IF EXISTS ??', [databaseName]);
    } finally {
      await admin.destroy().catch(() => undefined);
    }
  });

  it('packages/clients updateClient syncs eligible default contract and returns actionError + rolls back when blocked', async () => {
    const eligible = await seedClientWithDefaultContract(false);
    const user = { user_id: actorUserId, tenant: tenantId, user_type: 'internal' };

    const updated = await (updateClient as any)(user, { tenant: tenantId }, eligible.clientId, {
      default_currency_code: ' aud ',
    });
    expect(updated).not.toHaveProperty('actionError');
    expect(await readCurrencies(eligible.clientId, eligible.contractId)).toEqual({
      clientCurrency: 'AUD',
      contractCurrency: 'AUD',
    });

    const blocked = await seedClientWithDefaultContract(true);
    const failed = await (updateClient as any)(user, { tenant: tenantId }, blocked.clientId, {
      default_currency_code: 'AUD',
    });
    expect(failed).toHaveProperty('actionError');
    expect(String((failed as any).actionError)).toMatch(/non-voided invoices/i);
    expect(await readCurrencies(blocked.clientId, blocked.contractId)).toEqual({
      clientCurrency: 'USD',
      contractCurrency: 'USD',
    });
  });

  it('ClientService.update syncs eligible default contract and throws ConflictError + rolls back when blocked', async () => {
    const service = new ClientService();
    vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex: db });
    const ctx = { tenant: tenantId, userId: actorUserId, user: { user_id: actorUserId, user_type: 'internal' } } as any;

    const eligible = await seedClientWithDefaultContract(false);
    const updated = await service.update(eligible.clientId, { default_currency_code: 'aud' } as any, ctx);
    expect(updated.default_currency_code).toBe('AUD');
    expect(await readCurrencies(eligible.clientId, eligible.contractId)).toEqual({
      clientCurrency: 'AUD',
      contractCurrency: 'AUD',
    });

    const blocked = await seedClientWithDefaultContract(true);
    await expect(
      service.update(blocked.clientId, { default_currency_code: 'AUD' } as any, ctx)
    ).rejects.toThrow(ConflictError);
    expect(await readCurrencies(blocked.clientId, blocked.contractId)).toEqual({
      clientCurrency: 'USD',
      contractCurrency: 'USD',
    });
  });

  it('workflow clients.update syncs eligible default contract and throws workflow CONFLICT + rolls back when blocked', async () => {
    const action = getActionRegistryV2().get('clients.update', 1);
    expect(action).toBeDefined();
    const wfCtx = {
      runId: uuidv4(),
      stepPath: 'steps.update-client',
      idempotencyKey: uuidv4(),
      attempt: 1,
      tenantId,
    } as any;

    const eligible = await seedClientWithDefaultContract(false);
    await action!.handler(
      { client_id: eligible.clientId, patch: { default_currency_code: ' aud ' } },
      wfCtx
    );
    expect(await readCurrencies(eligible.clientId, eligible.contractId)).toEqual({
      clientCurrency: 'AUD',
      contractCurrency: 'AUD',
    });

    const blocked = await seedClientWithDefaultContract(true);
    await expect(
      action!.handler(
        { client_id: blocked.clientId, patch: { default_currency_code: 'AUD' } },
        wfCtx
      )
    ).rejects.toMatchObject({
      category: 'ValidationError',
      code: 'CONFLICT',
    });
    expect(await readCurrencies(blocked.clientId, blocked.contractId)).toEqual({
      clientCurrency: 'USD',
      contractCurrency: 'USD',
    });
  });

  it('inbound upsertClientByExternalId syncs eligible default contract and returns expected failure + rolls back when blocked', async () => {
    const inboundAction = getInboundAction('upsertClientByExternalId');
    expect(inboundAction).toBeDefined();
    const webhookSlug = `sync-test-${uuidv4().slice(0, 6)}`;

    const eligible = await seedClientWithDefaultContract(false);
    await db('tenant_external_entity_mappings').insert({
      id: uuidv4(),
      tenant: tenantId,
      integration_type: webhookSlug,
      alga_entity_type: 'client',
      alga_entity_id: eligible.clientId,
      external_entity_id: 'ext-eligible',
      external_realm_id: null,
      sync_status: 'synced',
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });

    const okResult = await inboundAction!.handle(
      { tenant: tenantId, webhookSlug, deliveryId: uuidv4() } as any,
      {
        external_id: 'ext-eligible',
        client_name: 'Eligible Inbound Client',
        default_currency_code: ' aud ',
      }
    );
    expect(okResult.success).toBe(true);
    expect(await readCurrencies(eligible.clientId, eligible.contractId)).toEqual({
      clientCurrency: 'AUD',
      contractCurrency: 'AUD',
    });

    const blocked = await seedClientWithDefaultContract(true);
    await db('tenant_external_entity_mappings').insert({
      id: uuidv4(),
      tenant: tenantId,
      integration_type: webhookSlug,
      alga_entity_type: 'client',
      alga_entity_id: blocked.clientId,
      external_entity_id: 'ext-blocked',
      external_realm_id: null,
      sync_status: 'synced',
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });

    const failResult = await inboundAction!.handle(
      { tenant: tenantId, webhookSlug, deliveryId: uuidv4() } as any,
      {
        external_id: 'ext-blocked',
        client_name: 'Blocked Inbound Client',
        default_currency_code: 'AUD',
      }
    );
    expect(failResult).toMatchObject({
      success: false,
      entityType: 'client',
      externalId: 'ext-blocked',
      metadata: {
        code: 'VALIDATION_ERROR',
        reason: 'has_non_voided_invoice',
      },
    });
    expect(await readCurrencies(blocked.clientId, blocked.contractId)).toEqual({
      clientCurrency: 'USD',
      contractCurrency: 'USD',
    });
  });
});
