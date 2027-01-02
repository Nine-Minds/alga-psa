import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import axios from 'axios';
import { randomUUID } from 'node:crypto';

/**
 * DB-backed integration tests for Xero export validation error persistence and surfacing
 * (T003, T004, T005).
 *
 * Drives the real AccountingExportService, AccountingExportRepository (including
 * transactional execution fencing via withExecution / failExecution), XeroAdapter,
 * XeroClientService, SyncOperationsRepository, WorkflowTaskSyncExceptionService, and
 * runAccountingSyncCycle against Postgres. Only the HTTP wire boundary (axios) and
 * tenant credential store are stubbed.
 */

const tenantSecrets = vi.hoisted(() => new Map<string, string>());
const appSecrets = vi.hoisted(() => new Map<string, string>());

vi.mock('@alga-psa/core/secrets', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/core/secrets')>();
  return {
    ...actual,
    getSecretProviderInstance: async () => ({
      getTenantSecret: async (tenant: string, key: string) => tenantSecrets.get(`${tenant}:${key}`) ?? null,
      getAppSecret: async (key: string) => appSecrets.get(key) ?? null,
      setTenantSecret: async (tenant: string, key: string, value: string) => {
        tenantSecrets.set(`${tenant}:${key}`, value);
      },
      deleteTenantSecret: async (tenant: string, key: string) => {
        tenantSecrets.delete(`${tenant}:${key}`);
      }
    })
  };
});

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn(async () => undefined),
  publishWorkflowEvent: vi.fn(async () => undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined)
}));

import * as dbModule from '@alga-psa/db';
import logger from '@alga-psa/core/logger';
import { AccountingExportInvoiceSelector } from '../accountingExportInvoiceSelector';
import { AccountingExportRepository } from '../../repositories/accountingExportRepository';
import { AccountingExportService } from '../accountingExportService';
import { runAccountingSyncCycle } from './accountingSyncCycleService';
import { SyncOperationsRepository } from './syncOperationsRepository';
import { WorkflowTaskSyncExceptionService } from './syncExceptionService';
import { wireLocalTestDbEnv, createTestDbConnection } from '../../actions/_dbTestUtils';

const SENTINELS = {
  accessToken: 'SENTINEL-ACCESS-TOKEN-9f8e7d6c5b4a39281706f5e4d3c2b1a0aabbccdd',
  refreshToken: 'SENTINEL-REFRESH-TOKEN-0a1b2c3d4e5f60718293a4b5c6d7e8f9deadbeef',
  authHeader: 'Bearer SENTINEL-AUTH-HEADER-fedcba9876543210fedcba9876543210feedface',
  customerName: 'SENTINEL Secret Contact Holdings LLC',
  lineDescription: 'SENTINEL Confidential Server Rack Line'
};

const REALM = 'conn-xero-1';
const tenantId = randomUUID();
let db: Knex;

function expectNoSentinels(serialized: string): void {
  for (const sentinel of Object.values(SENTINELS)) {
    expect(serialized).not.toContain(sentinel);
  }
}

function seedXeroCredentials(): void {
  const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  tenantSecrets.clear();
  appSecrets.clear();
  tenantSecrets.set(
    `${tenantId}:xero_credentials`,
    JSON.stringify({
      [REALM]: {
        connectionId: REALM,
        xeroTenantId: 'xero-org-1',
        tenantName: 'Test Xero Org',
        accessToken: SENTINELS.accessToken,
        refreshToken: SENTINELS.refreshToken,
        accessTokenExpiresAt: future,
        refreshTokenExpiresAt: future,
        scope: 'offline_access accounting.settings.read accounting.invoices accounting.payments.read accounting.contacts'
      }
    })
  );
  appSecrets.set('xero_client_id', 'xero-client-id');
  appSecrets.set('xero_client_secret', 'xero-client-secret');
}

function makeAxiosError(status: number, data: unknown, headers: Record<string, string> = {}) {
  return {
    isAxiosError: true,
    message: `Request failed with status code ${status}`,
    config: {
      headers: { Authorization: SENTINELS.authHeader },
      data: `refresh_token=${SENTINELS.refreshToken}`
    },
    response: { status, headers, data }
  };
}

async function ensureServiceType(): Promise<string> {
  const existing = await db('service_types').where({ tenant: tenantId, name: 'Xero Error Test Service Type' }).first('id');
  if (existing?.id) {
    return existing.id;
  }
  const id = randomUUID();
  await db('service_types').insert({ id, tenant: tenantId, name: 'Xero Error Test Service Type' });
  return id;
}

async function seedMappedInvoice(options: { invoiceNumber: string; chargeCount?: number }) {
  const clientId = randomUUID();
  const invoiceId = randomUUID();
  const serviceId = randomUUID();
  const chargeCount = options.chargeCount ?? 1;
  const chargeIds: string[] = [];
  const invoiceDate = '2026-03-01T00:00:00.000Z';

  await db('clients').insert({
    tenant: tenantId,
    client_id: clientId,
    client_name: `Client ${clientId.slice(0, 6)}`,
    created_at: invoiceDate,
    updated_at: invoiceDate,
    is_inactive: false
  });

  const serviceTypeId = await ensureServiceType();
  await db('service_catalog').insert({
    tenant: tenantId,
    service_id: serviceId,
    service_name: `Managed Service ${serviceId.slice(0, 6)}`,
    billing_method: 'fixed',
    default_rate: 5000,
    custom_service_type_id: serviceTypeId
  });

  await db('invoices').insert({
    invoice_id: invoiceId,
    tenant: tenantId,
    client_id: clientId,
    invoice_number: options.invoiceNumber,
    invoice_date: invoiceDate,
    due_date: invoiceDate,
    subtotal: 5000 * chargeCount,
    tax: 0,
    total_amount: 5000 * chargeCount,
    status: 'sent',
    currency_code: 'USD',
    is_manual: false,
    created_at: invoiceDate,
    updated_at: invoiceDate
  });

  for (let i = 0; i < chargeCount; i++) {
    const chargeId = randomUUID();
    chargeIds.push(chargeId);
    await db('invoice_charges').insert({
      item_id: chargeId,
      tenant: tenantId,
      invoice_id: invoiceId,
      service_id: serviceId,
      description: `Managed line ${i + 1}`,
      quantity: 1,
      unit_price: 5000,
      total_price: 5000,
      net_amount: 5000,
      tax_amount: 0,
      is_manual: false,
      created_at: invoiceDate,
      updated_at: invoiceDate
    });
  }

  await db('tenant_external_entity_mappings').insert([
    {
      id: randomUUID(),
      tenant: tenantId,
      integration_type: 'xero',
      alga_entity_type: 'client',
      alga_entity_id: clientId,
      external_entity_id: `xero-contact-${clientId.slice(0, 8)}`,
      external_realm_id: REALM,
      sync_status: 'manual_link',
      created_at: db.fn.now(),
      updated_at: db.fn.now()
    },
    {
      id: randomUUID(),
      tenant: tenantId,
      integration_type: 'xero',
      alga_entity_type: 'service',
      alga_entity_id: serviceId,
      external_entity_id: `xero-item-${serviceId.slice(0, 8)}`,
      external_realm_id: REALM,
      metadata: JSON.stringify({ accountCode: '200', itemCode: 'SVC-1', taxType: 'OUTPUT' }),
      sync_status: 'manual_link',
      created_at: db.fn.now(),
      updated_at: db.fn.now()
    }
  ]);

  return { invoiceId, chargeIds, serviceId, clientId };
}

async function cleanupTenantData(): Promise<void> {
  await db('workflow_tasks').where({ tenant: tenantId }).del();
  await db('accounting_sync_operations').where({ tenant: tenantId }).del();
  await db('accounting_sync_cycles').where({ tenant: tenantId }).del();
  await db('accounting_export_artifacts').where({ tenant: tenantId }).del();
  await db('accounting_export_errors').where({ tenant: tenantId }).del();
  await db('accounting_export_lines').where({ tenant: tenantId }).del();
  await db('accounting_export_batches').where({ tenant: tenantId }).del();
  await db('tenant_external_entity_mappings').where({ tenant: tenantId }).del();
  await db('invoice_charges').where({ tenant: tenantId }).del();
  await db('invoices').where({ tenant: tenantId }).del();
  await db('service_catalog').where({ tenant: tenantId }).del();
  await db('clients').where({ tenant: tenantId }).del();
  await db('tenant_settings').where({ tenant: tenantId }).del();
}

beforeAll(async () => {
  wireLocalTestDbEnv();
  db = await createTestDbConnection();
  vi.spyOn(dbModule, 'createTenantKnex').mockResolvedValue({ knex: db, tenant: tenantId } as never);

  await db('tenants').insert({
    tenant: tenantId,
    client_name: `Xero Errors ${tenantId.slice(0, 8)}`,
    email: `xero-errors-${tenantId.slice(0, 8)}@example.com`
  });

  await db('roles').insert({
    role_id: randomUUID(),
    tenant: tenantId,
    role_name: 'Admin',
    msp: true
  });
});

afterAll(async () => {
  await cleanupTenantData();
  await db('service_types').where({ tenant: tenantId }).del();
  await db('roles').where({ tenant: tenantId }).del();
  await db('tenants').where({ tenant: tenantId }).del();
  await db.destroy().catch(() => undefined);
  vi.restoreAllMocks();
});

beforeEach(async () => {
  await cleanupTenantData();
  seedXeroCredentials();
  await db('tenant_settings').insert({
    tenant: tenantId,
    settings: { accountingSync: { autoSyncEnabled: true, defaultRealm: REALM } },
    updated_at: db.fn.now()
  });
});

describe('Xero export validation error persistence and surfacing (DB-backed)', () => {
  it('T003: persists sanitized accounting_export_errors and batch notes on Xero 400 with Elements: [], XERO_API_ERROR, and XERO_UNAUTHORIZED', async () => {
    const axiosRequestSpy = vi.spyOn(axios, 'request');
    const axiosPostSpy = vi.spyOn(axios, 'post');
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => logger as any);

    try {
      // 1) HTTP 400 ValidationException with Elements: []
      const { invoiceId: inv400 } = await seedMappedInvoice({ invoiceNumber: 'INV-EMPTY-400' });
      const selected400 = await new AccountingExportInvoiceSelector(db, tenantId).createBatchFromFilters({
        adapterType: 'xero',
        targetRealm: REALM,
        filters: { invoiceIds: [inv400] }
      });

      axiosRequestSpy.mockRejectedValueOnce(
        makeAxiosError(
          400,
          {
            ErrorNumber: 10,
            Type: 'ValidationException',
            Message: `Auto sales tax invoices cannot be modified (${SENTINELS.authHeader})`,
            Elements: [],
            Contact: { Name: SENTINELS.customerName }
          },
          { 'xero-correlation-id': 'corr-db-empty-400' }
        )
      );

      const service = await AccountingExportService.createForTenant(tenantId);
      await expect(service.executeBatch(selected400.batch.batch_id)).rejects.toMatchObject({
        code: 'XERO_VALIDATION_ERROR'
      });

      const repo = await AccountingExportRepository.createForTenant(tenantId);
      const batch400 = await repo.getBatch(selected400.batch.batch_id);
      const errors400 = await repo.listErrors(selected400.batch.batch_id);
      const lines400 = await repo.listLines(selected400.batch.batch_id);

      expect(batch400?.status).toBe('failed');
      expect(batch400?.notes).toContain('Auto sales tax invoices cannot be modified');
      expect(batch400?.notes).toContain('[REDACTED]');
      expect((batch400?.notes ?? '').length).toBeLessThanOrEqual(500);
      expectNoSentinels(batch400?.notes ?? '');

      expect(errors400).toHaveLength(1);
      expect(errors400[0].line_id).toBeNull();
      expect(errors400[0].code).toBe('XERO_VALIDATION_ERROR');
      expect(errors400[0].message).toContain('Auto sales tax invoices cannot be modified');
      expect(errors400[0].metadata).toMatchObject({
        adapterType: 'xero',
        adapterCode: 'XERO_VALIDATION_ERROR',
        correlationId: 'corr-db-empty-400',
        providerErrorCode: '10',
        status: 400
      });
      expectNoSentinels(JSON.stringify(errors400));

      expect(lines400).toHaveLength(1);
      expect(lines400[0].status).toBe('failed');
      expect(lines400[0].notes).toContain('Auto sales tax invoices cannot be modified');

      expect(warnSpy).toHaveBeenCalledWith(
        '[AccountingExportService] Accounting export failed',
        expect.objectContaining({
          batchId: selected400.batch.batch_id,
          adapterType: 'xero',
          code: 'XERO_VALIDATION_ERROR',
          correlationId: 'corr-db-empty-400'
        })
      );

      // 2) HTTP 500 -> XERO_API_ERROR
      const { invoiceId: inv500 } = await seedMappedInvoice({ invoiceNumber: 'INV-ERR-500' });
      const selected500 = await new AccountingExportInvoiceSelector(db, tenantId).createBatchFromFilters({
        adapterType: 'xero',
        targetRealm: REALM,
        filters: { invoiceIds: [inv500] }
      });

      axiosRequestSpy.mockRejectedValueOnce(
        makeAxiosError(
          500,
          {
            Type: 'InternalError',
            Message: 'Xero ledger temporarily unavailable',
            access_token: SENTINELS.accessToken
          },
          { 'xero-correlation-id': 'corr-db-api-500' }
        )
      );

      await expect(service.executeBatch(selected500.batch.batch_id)).rejects.toMatchObject({
        code: 'XERO_API_ERROR'
      });

      const batch500 = await repo.getBatch(selected500.batch.batch_id);
      const errors500 = await repo.listErrors(selected500.batch.batch_id);
      expect(batch500?.status).toBe('failed');
      expect(batch500?.notes).toContain('Xero ledger temporarily unavailable');
      expect(errors500).toHaveLength(1);
      expect(errors500[0].code).toBe('XERO_API_ERROR');
      expect(errors500[0].message).toContain('Xero ledger temporarily unavailable');
      expect(errors500[0].metadata).toMatchObject({
        adapterType: 'xero',
        adapterCode: 'XERO_API_ERROR',
        correlationId: 'corr-db-api-500',
        status: 500
      });
      expectNoSentinels(JSON.stringify({ batch500, errors500 }));

      // 3) HTTP 401 (persisting after refresh retry) -> XERO_UNAUTHORIZED
      const { invoiceId: inv401 } = await seedMappedInvoice({ invoiceNumber: 'INV-ERR-401' });
      const selected401 = await new AccountingExportInvoiceSelector(db, tenantId).createBatchFromFilters({
        adapterType: 'xero',
        targetRealm: REALM,
        filters: { invoiceIds: [inv401] }
      });

      axiosRequestSpy
        .mockRejectedValueOnce(makeAxiosError(401, { Title: 'Unauthorized' }, { 'xero-correlation-id': 'corr-401-first' }))
        .mockRejectedValueOnce(makeAxiosError(401, { Title: 'Unauthorized' }, { 'xero-correlation-id': 'corr-db-unauth-401' }));
      axiosPostSpy.mockResolvedValueOnce({
        data: {
          access_token: 'refreshed-access-token',
          refresh_token: 'refreshed-refresh-token',
          expires_in: 1800,
          refresh_token_expires_in: 7200
        }
      });

      await expect(service.executeBatch(selected401.batch.batch_id)).rejects.toMatchObject({
        code: 'XERO_UNAUTHORIZED'
      });

      const batch401 = await repo.getBatch(selected401.batch.batch_id);
      const errors401 = await repo.listErrors(selected401.batch.batch_id);
      expect(batch401?.status).toBe('failed');
      expect(batch401?.notes).toContain('Xero authentication failed');
      expect(errors401).toHaveLength(1);
      expect(errors401[0].code).toBe('XERO_UNAUTHORIZED');
      expect(errors401[0].metadata).toMatchObject({
        adapterType: 'xero',
        adapterCode: 'XERO_UNAUTHORIZED',
        correlationId: 'corr-db-unauth-401',
        status: 401
      });
      expectNoSentinels(JSON.stringify({ batch401, errors401 }));
    } finally {
      axiosRequestSpy.mockRestore();
      axiosPostSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  it('T004: persists line-scoped accounting_export_errors and marks affected lines failed on flat Elements[i].InvoiceNumber ValidationErrors', async () => {
    const axiosRequestSpy = vi.spyOn(axios, 'request');
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => logger as any);

    try {
      const { invoiceId } = await seedMappedInvoice({ invoiceNumber: 'INV-FLAT-202', chargeCount: 2 });
      const selected = await new AccountingExportInvoiceSelector(db, tenantId).createBatchFromFilters({
        adapterType: 'xero',
        targetRealm: REALM,
        filters: { invoiceIds: [invoiceId] }
      });

      axiosRequestSpy.mockRejectedValueOnce(
        makeAxiosError(
          400,
          {
            ErrorNumber: 10,
            Type: 'ValidationException',
            Message: 'A validation exception occurred',
            Elements: [
              {
                InvoiceNumber: 'INV-FLAT-202',
                Contact: { Name: SENTINELS.customerName },
                LineItems: [{ Description: SENTINELS.lineDescription }],
                ValidationErrors: [
                  { Message: 'AccountCode: Account 200 is archived' },
                  { Message: 'AccountCode: Account 200 is archived' }
                ]
              }
            ]
          },
          { 'xero-correlation-id': 'corr-db-flat-202' }
        )
      );

      const service = await AccountingExportService.createForTenant(tenantId);
      await expect(service.executeBatch(selected.batch.batch_id)).rejects.toMatchObject({
        code: 'XERO_VALIDATION_ERROR'
      });

      const repo = await AccountingExportRepository.createForTenant(tenantId);
      const batch = await repo.getBatch(selected.batch.batch_id);
      const lines = await repo.listLines(selected.batch.batch_id);
      const errors = await repo.listErrors(selected.batch.batch_id);

      expect(batch?.status).toBe('failed');
      expect(batch?.notes).toContain('AccountCode: Account 200 is archived');

      expect(lines).toHaveLength(2);
      for (const line of lines) {
        expect(line.status).toBe('failed');
        expect(line.external_document_ref).toBeNull();
        expect(line.notes).toContain('AccountCode: Account 200 is archived');
      }

      expect(errors).toHaveLength(2);
      const errorLineIds = errors.map((row) => row.line_id).sort();
      const batchLineIds = lines.map((line) => line.line_id).sort();
      expect(errorLineIds).toEqual(batchLineIds);
      for (const err of errors) {
        expect(err.code).toBe('XERO_VALIDATION_ERROR');
        expect(err.message).toBe('AccountCode: Account 200 is archived');
        expect(err.metadata).toMatchObject({
          adapterType: 'xero',
          adapterCode: 'XERO_VALIDATION_ERROR',
          documentId: 'INV-FLAT-202',
          correlationId: 'corr-db-flat-202',
          providerErrorCode: '10',
          status: 400
        });
      }
      expectNoSentinels(JSON.stringify({ batch, lines, errors }));
    } finally {
      axiosRequestSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  it('T005: scheduled sync operation last_error and accounting_sync_export_error workflow task record the sanitized Xero validation reason', async () => {
    const axiosRequestSpy = vi.spyOn(axios, 'request');
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => logger as any);

    try {
      const { invoiceId } = await seedMappedInvoice({ invoiceNumber: 'INV-SYNC-505' });
      const opsRepo = new SyncOperationsRepository(db);
      const op = await opsRepo.enqueue({
        tenant: tenantId,
        adapterType: 'xero',
        targetRealm: REALM,
        operation: 'export_invoice',
        algaEntityType: 'invoice',
        algaEntityId: invoiceId
      });
      // Advance attempts to 4 so the failing drain hits MAX_OP_ATTEMPTS (5),
      // transitions the op to 'skipped', and files the accounting_sync_export_error inbox task.
      await db('accounting_sync_operations')
        .where({ tenant: tenantId, op_id: op.op_id })
        .update({ attempts: 4 });

      axiosRequestSpy.mockRejectedValueOnce(
        makeAxiosError(
          400,
          {
            ErrorNumber: 10,
            Type: 'ValidationException',
            Message: `US Auto Sales Tax invoice is read-only (${SENTINELS.authHeader})`,
            Elements: [],
            Contact: { Name: SENTINELS.customerName }
          },
          { 'xero-correlation-id': 'corr-sync-505' }
        )
      );

      const cycleResult = await runAccountingSyncCycle({
        knex: db,
        tenantId,
        adapterType: 'xero',
        targetRealm: REALM,
        adapter: {
          capabilities: () => ({ supportsChangePolling: false })
        } as any,
        exceptions: new WorkflowTaskSyncExceptionService(db, tenantId),
        notifications: {
          notifyConnectionExpired: vi.fn(async () => undefined),
          notifyTokenExpiring: vi.fn(async () => undefined),
          notifyNewExceptions: vi.fn(async () => undefined)
        }
      });

      expect(cycleResult.ran).toBe(true);
      expect(cycleResult.stats?.opsFailed).toBe(1);
      expect(cycleResult.stats?.exceptionsCreated).toBe(1);

      const updatedOp = await db('accounting_sync_operations')
        .where({ tenant: tenantId, op_id: op.op_id })
        .first();
      expect(updatedOp?.status).toBe('skipped');
      expect(updatedOp?.attempts).toBe(5);
      expect(updatedOp?.last_error).toContain('US Auto Sales Tax invoice is read-only');
      expect(updatedOp?.last_error).not.toBe('Xero rejected one or more invoices');
      expect((updatedOp?.last_error ?? '').length).toBeLessThanOrEqual(500);
      expectNoSentinels(updatedOp?.last_error ?? '');

      const task = await db('workflow_tasks')
        .where({
          tenant: tenantId,
          task_definition_type: 'system',
          system_task_definition_task_type: 'accounting_sync_export_error'
        })
        .first();
      expect(task).toBeDefined();
      expect(task.status).toBe('pending');
      const contextData = task.context_data as Record<string, any>;
      expect(contextData.alga_invoice_id).toBe(invoiceId);
      expect(contextData.message).toContain('US Auto Sales Tax invoice is read-only');
      expect(contextData.details).toContain('US Auto Sales Tax invoice is read-only');
      expect(contextData.message).not.toBe('Xero rejected one or more invoices');
      expectNoSentinels(JSON.stringify(task));

      const batchErrors = await db('accounting_export_errors').where({ tenant: tenantId });
      expect(batchErrors).toHaveLength(1);
      expect(batchErrors[0].code).toBe('XERO_VALIDATION_ERROR');
      expect(batchErrors[0].message).toContain('US Auto Sales Tax invoice is read-only');
      expect(batchErrors[0].metadata).toMatchObject({
        correlationId: 'corr-sync-505',
        providerErrorCode: '10',
        status: 400
      });
      expectNoSentinels(JSON.stringify(batchErrors));
    } finally {
      axiosRequestSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });
});
