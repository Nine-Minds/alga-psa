import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import {
  AUTOMATIC_DISCOUNT_MAPPING_ID,
  DISCOUNT_MAPPING_ENTITY_TYPE,
  PROVIDER_TAX_MAPPING_ENTITY_TYPE,
  PROVIDER_TAX_MAPPING_ID,
} from '@alga-psa/types';
import {
  createTestDbConnection,
  wireLocalTestDbEnv,
} from './_dbTestUtils';

// ── Module mocks (hoisted before imports) ───────────────────────────────────

const qboReadMock = vi.hoisted(() => vi.fn());
const qboQueryMock = vi.hoisted(() => vi.fn());
const xeroListItemsMock = vi.hoisted(() => vi.fn());
const xeroListTaxRatesMock = vi.hoisted(() => vi.fn());
const xeroListAccountsMock = vi.hoisted(() => vi.fn());

vi.mock('@alga-psa/auth', () => ({
  localizeActionError: async (error: unknown) => error,
  withAuth: (fn: (...args: any[]) => any) => async (...args: any[]) => fn(...args),
}));

vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: vi.fn(async () => true),
}));

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishWorkflowEvent: vi.fn(async () => undefined),
  publishEvent: vi.fn(async () => undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));

vi.mock('../lib/qbo/qboClientService', () => ({
  getStoredQboCredentialsMap: vi.fn(),
  QboClientService: {
    create: vi.fn(async () => ({ read: qboReadMock, query: qboQueryMock })),
  },
}));

vi.mock('../lib/xero/xeroClientService', () => ({
  getStoredXeroConnections: vi.fn(),
  XeroClientService: {
    create: vi.fn(async () => ({
      listItems: xeroListItemsMock,
      listTaxRates: xeroListTaxRatesMock,
      listAccounts: xeroListAccountsMock,
    })),
  },
}));

import { getStoredQboCredentialsMap } from '../lib/qbo/qboClientService';
import { getStoredXeroConnections } from '../lib/xero/xeroClientService';
import {
  createExternalEntityMapping,
  createExternalEntityMappings,
  updateExternalEntityMapping,
  deleteExternalEntityMapping,
  getExternalEntityMappings,
} from './externalMappingActions';

let realmA: string;
const xeroRealm = 'xero-org-11111111-1111-1111-1111-111111111111';

const tenantA = uuidv4();
const tenantB = uuidv4();

let db: Knex;
let serviceA: string;
let serviceB: string;
let clientA: string;
let clientB: string;
let billingProfileA: string;
let billingProfileB: string;
let taxRegionA: string;

async function seedTenant(tenantId: string): Promise<void> {
  await db('tenants').insert({
    tenant: tenantId,
    client_name: `Action Test ${tenantId.slice(0, 8)}`,
    email: `action-${tenantId.slice(0, 8)}@example.com`,
    created_at: db.fn.now(),
    updated_at: db.fn.now(),
  });
}

async function seedService(tenantId: string): Promise<string> {
  const serviceId = uuidv4();
  const serviceTypeId = uuidv4();
  await db('service_types').insert({
    id: serviceTypeId,
    tenant: tenantId,
    name: `Service Type ${serviceId.slice(0, 8)}`,
    is_active: true,
    order_number: Math.floor(Math.random() * 1_000_000_000),
  });
  await db('service_catalog').insert({
    tenant: tenantId,
    service_id: serviceId,
    service_name: `Service ${serviceId.slice(0, 8)}`,
    is_active: true,
    billing_method: 'fixed',
    item_kind: 'service',
    custom_service_type_id: serviceTypeId,
  });
  return serviceId;
}

async function seedTaxRegion(tenantId: string): Promise<string> {
  const regionCode = `RG-${uuidv4().slice(0, 8).toUpperCase()}`;
  await db('tax_regions')
    .insert({
      tenant: tenantId,
      region_code: regionCode,
      region_name: `Region ${regionCode}`,
      is_active: true,
    })
    .onConflict(['tenant', 'region_code'])
    .ignore();
  return regionCode;
}

async function seedClient(tenantId: string): Promise<string> {
  const clientId = uuidv4();
  await db('clients').insert({
    tenant: tenantId,
    client_id: clientId,
    client_name: `Client ${clientId.slice(0, 8)}`,
    created_at: db.fn.now(),
    updated_at: db.fn.now(),
  });
  return clientId;
}

/**
 * A separately-billing profile plus the client's default one: the
 * zero-default guard rejects a client whose only profile is non-default.
 * Returns the non-default profile — the one that maps to a sub-customer.
 */
async function seedBillingProfile(tenantId: string, clientId: string): Promise<string> {
  const billingProfileId = uuidv4();
  await db('client_billing_profiles').insert([
    {
      tenant: tenantId,
      billing_profile_id: uuidv4(),
      client_id: clientId,
      name: 'Default',
      is_default: true,
      is_system_managed_default: true,
      is_active: true,
    },
    {
      tenant: tenantId,
      billing_profile_id: billingProfileId,
      client_id: clientId,
      name: `Site ${billingProfileId.slice(0, 8)}`,
      is_default: false,
      is_active: true,
    },
  ]);
  return billingProfileId;
}

async function seedMapping(overrides: Record<string, unknown> = {}): Promise<{ id: string; alga_entity_id: string }> {
  const row = {
    tenant: tenantA,
    integration_type: 'quickbooks_online',
    alga_entity_type: 'service',
    alga_entity_id: uuidv4(),
    external_entity_id: uuidv4(),
    external_realm_id: realmA,
    sync_status: 'synced',
    created_at: db.fn.now(),
    updated_at: db.fn.now(),
    ...overrides,
  };
  const [inserted] = await db('tenant_external_entity_mappings').insert(row).returning(['id', 'alga_entity_id']);
  return inserted;
}

beforeAll(async () => {
  wireLocalTestDbEnv();
  db = await createTestDbConnection();
  await seedTenant(tenantA);
  await seedTenant(tenantB);
  serviceA = await seedService(tenantA);
  serviceB = await seedService(tenantB);
  clientA = await seedClient(tenantA);
  clientB = await seedClient(tenantB);
  billingProfileA = await seedBillingProfile(tenantA, clientA);
  billingProfileB = await seedBillingProfile(tenantB, clientB);
  taxRegionA = await seedTaxRegion(tenantA);
});

beforeEach(async () => {
  vi.clearAllMocks();
  // Direct DB seeding bypasses action cache invalidation. Give each test a
  // fresh connected realm so randomized tests cannot reuse a previous read.
  realmA = `realm-${uuidv4()}`;
  await db('tenant_external_entity_mappings').where({ tenant: tenantA }).del();
  await db('audit_logs').where({ tenant: tenantA }).del();
  await setAutomatedSalesTaxRealms(tenantA, []);
  vi.mocked(getStoredQboCredentialsMap).mockResolvedValue({ [realmA]: { realmId: realmA } } as any);
  qboReadMock.mockReset();
  // By default the remote entity exists; individual tests override to ghost it.
  qboReadMock.mockImplementation(async (_type: string, id: string) => ({ Id: id }));
  // Likewise for the bulk save's item query: every queried id exists.
  qboQueryMock.mockReset();
  qboQueryMock.mockImplementation(async (query: string) =>
    Array.from(query.matchAll(/'(\d+)'/g), ([, id]) => ({ Id: id })));

  // The Xero organisation is connected under xeroRealm, and by default its
  // catalog holds one active item (code "XERO-ITEM-1") and one active tax rate
  // (taxType "OUTPUT2"); individual tests override to ghost or archive them.
  vi.mocked(getStoredXeroConnections).mockResolvedValue({
    'xero-conn-1': { connectionId: 'xero-conn-1', xeroTenantId: xeroRealm },
  } as any);
  xeroListItemsMock.mockReset();
  xeroListTaxRatesMock.mockReset();
  xeroListAccountsMock.mockReset();
  xeroListItemsMock.mockResolvedValue([
    { itemId: 'item-guid-1', code: 'XERO-ITEM-1', name: 'Managed Service', status: 'ACTIVE' },
  ]);
  xeroListTaxRatesMock.mockResolvedValue([
    { taxRateId: 'rate-guid-1', name: 'Sales Tax', taxType: 'OUTPUT2', status: 'ACTIVE' },
  ]);
  // Chart of accounts: an eligible active revenue account (200), an archived
  // revenue account (299), and an active but non-revenue account (090).
  xeroListAccountsMock.mockResolvedValue([
    { accountId: 'acct-1', code: '200', name: 'Sales - IT Professional Services', type: 'REVENUE', status: 'ACTIVE' },
    { accountId: 'acct-2', code: '299', name: 'Legacy Sales', type: 'REVENUE', status: 'ARCHIVED' },
    { accountId: 'acct-3', code: '090', name: 'Business Bank Account', type: 'BANK', status: 'ACTIVE' },
  ]);
});

afterAll(async () => {
  await db('tenant_external_entity_mappings').where({ tenant: tenantA }).orWhere({ tenant: tenantB }).del();
  await db('audit_logs').where({ tenant: tenantA }).del();
  await db('service_catalog').where({ tenant: tenantA }).orWhere({ tenant: tenantB }).del();
  await db('service_types').where({ tenant: tenantA }).orWhere({ tenant: tenantB }).del();
  await db('client_billing_profiles').where({ tenant: tenantA }).orWhere({ tenant: tenantB }).del();
  await db('clients').where({ tenant: tenantA }).orWhere({ tenant: tenantB }).del();
  await db('tax_regions').where({ tenant: tenantA }).orWhere({ tenant: tenantB }).del();
  await db('tenants').where({ tenant: tenantA }).orWhere({ tenant: tenantB }).del();
  await db.destroy().catch(() => undefined);
});

/**
 * Puts the realm in (or out of) tenant_settings.settings.qboAutomatedSalesTax —
 * Alga's "QuickBooks calculates sales tax" toggle, which is what proves the
 * TAX/NON pseudo codes instead of a read-by-id.
 */
async function setAutomatedSalesTaxRealms(tenantId: string, realms: string[]): Promise<void> {
  await db('tenant_settings')
    .insert({ tenant: tenantId, settings: { qboAutomatedSalesTax: { realms } } })
    .onConflict('tenant')
    .merge(['settings']);
}

async function lastAudit(tenantId: string, operation: string) {
  return db('audit_logs')
    .where({ tenant: tenantId, operation, table_name: 'tenant_external_entity_mappings' })
    .orderBy('timestamp', 'desc')
    .first();
}

/** The accounting-integration audit trail (writeAccountingAudit). */
async function lastAccountingAudit(tenantId: string, operation: string) {
  return db('audit_logs')
    .where({ tenant: tenantId, operation, table_name: 'accounting_integrations' })
    .orderBy('timestamp', 'desc')
    .first();
}

describe('createExternalEntityMapping — the generic surface is constrained', () => {
  it('creates and re-saves an archived term mapping without allowing new client assignments', async () => {
    const { createClientWithDefaults } = await import('@alga-psa/shared/models/clientCreation');
    const id = uuidv4();
    await db('tenant_payment_terms').insert({
      tenant: tenantA, payment_term_id: id, name: 'Archived twenty', kind: 'days', days: 20, is_active: false,
    });
    const input = {
      integration_type: 'quickbooks_online', alga_entity_type: 'payment_term', alga_entity_id: id,
      external_entity_id: '20', external_realm_id: realmA,
    };
    try {
      qboReadMock.mockResolvedValue({ Id: '20', Type: 'STANDARD', DueDays: 20 });
      const saved = await (createExternalEntityMapping as any)({ user_id: 'u' }, { tenant: tenantA }, input);
      expect(saved).toMatchObject(input);
      const updated = await (updateExternalEntityMapping as any)(
        { user_id: 'u' }, { tenant: tenantA }, saved.id, { alga_entity_id: id, external_entity_id: '20' },
      );
      expect(updated).toMatchObject({ id: saved.id, metadata: { paymentTermRule: { kind: 'days', days: 20 } } });
      await expect(db.transaction(trx => createClientWithDefaults(trx, tenantA, {
        client_name: 'New client', payment_terms: id,
      }))).rejects.toThrow('Choose one of the listed payment terms.');
    } finally {
      await db('tenant_payment_terms').where({ tenant: tenantA, payment_term_id: id }).delete();
    }
  });

  it('checks tenant ownership and the live rule on create and after a term edit', async () => {
    const id = uuidv4();
    const term = { tenant: tenantA, payment_term_id: id, name: 'Twenty', kind: 'days', days: 20 };
    await db('tenant_payment_terms').insert(term);
    const input = {
      integration_type: 'quickbooks_online', alga_entity_type: 'payment_term', alga_entity_id: id,
      external_entity_id: '20', external_realm_id: realmA,
    };
    const save = (data: typeof input) =>
      (createExternalEntityMapping as any)({ user_id: 'u' }, { tenant: tenantA }, data);
    try {
      expect(await save({ ...input, alga_entity_id: uuidv4() })).toHaveProperty('actionError');
      expect(qboReadMock).not.toHaveBeenCalled();
      qboReadMock.mockResolvedValue({ Id: '20', Type: 'STANDARD', DueDays: 20 });
      const result = await save(input);
      expect(result.metadata.paymentTermRule).toEqual({ kind: 'days', days: 20 });
      await db('tenant_payment_terms').where({ tenant: tenantA, payment_term_id: id }).update({ days: 30 });
      const changed = await (updateExternalEntityMapping as any)(
        { user_id: 'u' }, { tenant: tenantA }, result.id, { external_entity_id: '20' },
      );
      expect(changed).toHaveProperty('messageKey', 'features/billing:namedTerms.incompatible');
    } finally {
      await db('tenant_payment_terms').where({ tenant: tenantA, payment_term_id: id }).delete();
    }
  });

  it('routes invoice mappings through the shared invoice guard and rejects unsupported payment/credit types', async () => {
    const missingInvoiceResult = await (createExternalEntityMapping as any)(
      { user_id: 'u' },
      { tenant: tenantA },
      {
        integration_type: 'quickbooks_online',
        alga_entity_type: 'invoice',
        alga_entity_id: uuidv4(),
        external_entity_id: uuidv4(),
        external_realm_id: realmA,
      }
    );
    expect(missingInvoiceResult).toMatchObject({
      actionError: expect.stringContaining('no longer exists'),
    });
    expect(qboReadMock).not.toHaveBeenCalled();

    for (const entityType of ['invoice_payment', 'credit_application']) {
      const result = await (createExternalEntityMapping as any)(
        { user_id: 'u' },
        { tenant: tenantA },
        {
          integration_type: 'quickbooks_online',
          alga_entity_type: entityType,
          alga_entity_id: uuidv4(),
          external_entity_id: uuidv4(),
          external_realm_id: realmA,
        }
      );
      expect(result).toMatchObject({ actionError: expect.stringContaining('cannot be edited here') });
    }
    expect(await db('tenant_external_entity_mappings').where({ tenant: tenantA })).toHaveLength(0);
  });

  it('rejects an unknown provider', async () => {
    const result = await (createExternalEntityMapping as any)(
      { user_id: 'u' },
      { tenant: tenantA },
      {
        integration_type: 'some_other_erp',
        alga_entity_type: 'service',
        alga_entity_id: serviceA,
        external_entity_id: uuidv4(),
      }
    );
    expect(result).toMatchObject({ actionError: expect.stringContaining('Unknown accounting provider') });
  });

  it('rejects a realm that is not a connected QuickBooks company', async () => {
    const result = await (createExternalEntityMapping as any)(
      { user_id: 'u' },
      { tenant: tenantA },
      {
        integration_type: 'quickbooks_online',
        alga_entity_type: 'service',
        alga_entity_id: serviceA,
        external_entity_id: uuidv4(),
        external_realm_id: 'realm-not-connected',
      }
    );
    expect(result).toMatchObject({ actionError: expect.stringContaining('not a connected') });
    expect(await db('tenant_external_entity_mappings').where({ tenant: tenantA })).toHaveLength(0);
  });

  it('rejects a local entity that belongs to another tenant', async () => {
    const result = await (createExternalEntityMapping as any)(
      { user_id: 'u' },
      { tenant: tenantA },
      {
        integration_type: 'quickbooks_online',
        alga_entity_type: 'service',
        // serviceB lives in tenantB
        alga_entity_id: serviceB,
        external_entity_id: uuidv4(),
        external_realm_id: realmA,
      }
    );
    expect(result).toMatchObject({ actionError: expect.stringContaining('does not exist for this tenant') });
  });

  it('rejects an external id that does not exist in the connected company', async () => {
    qboReadMock.mockImplementation(async () => null);
    const result = await (createExternalEntityMapping as any)(
      { user_id: 'u' },
      { tenant: tenantA },
      {
        integration_type: 'quickbooks_online',
        alga_entity_type: 'service',
        alga_entity_id: serviceA,
        external_entity_id: 'item-ghost',
        external_realm_id: realmA,
      }
    );
    expect(result).toMatchObject({ actionError: expect.stringContaining('does not exist in the connected company') });
    expect(await db('tenant_external_entity_mappings').where({ tenant: tenantA })).toHaveLength(0);
  });

  it('accepts a valid catalog mapping and writes a CREATE audit event', async () => {
    const result = await (createExternalEntityMapping as any)(
      { user_id: 'u' },
      { tenant: tenantA },
      {
        integration_type: 'quickbooks_online',
        alga_entity_type: 'service',
        alga_entity_id: serviceA,
        external_entity_id: 'item-42',
        external_realm_id: realmA,
        metadata: { note: 'mapped' },
      }
    );

    expect(result).toMatchObject({ id: expect.any(String), alga_entity_id: serviceA, external_entity_id: 'item-42' });
    const rows = await db('tenant_external_entity_mappings').where({ tenant: tenantA, alga_entity_id: serviceA });
    expect(rows).toHaveLength(1);

    const audit = await lastAudit(tenantA, 'CREATE');
    expect(audit).toBeTruthy();
    expect(audit.details).toMatchObject({ provider: 'quickbooks_online', entity_type: 'service', realm: realmA });
    // No OAuth tokens or raw provider payloads in the audit event.
    const serialized = JSON.stringify(audit);
    expect(serialized).not.toMatch(/accessToken|refreshToken|clientSecret/i);
  });
});

/**
 * TAX and NON are Intuit's Automated Sales Tax pseudo codes: the only line-level
 * tax codes a US AST company accepts, and the only ones it rejects as a
 * read-by-id (`GET /taxcode/NON` 404s). Proving them with a catalog read made
 * the mapping dialog fail with "Unable to update mapping. Please try again." —
 * leaving the customer able to save only codes the exporter is guaranteed to
 * fault on (ticket alga-2026-0002629).
 */
describe('tax_code mappings to the AST pseudo codes', () => {
  it.each(['TAX', 'NON'])('creates a %s mapping on an AST realm without reading the catalog', async (pseudo) => {
    await setAutomatedSalesTaxRealms(tenantA, [realmA]);

    const result = await (createExternalEntityMapping as any)(
      { user_id: 'u' },
      { tenant: tenantA },
      {
        integration_type: 'quickbooks_online',
        alga_entity_type: 'tax_code',
        alga_entity_id: taxRegionA,
        external_entity_id: pseudo,
        external_realm_id: realmA,
        metadata: { externalDisplayName: `${pseudo} — pseudo` },
      }
    );

    expect(result).toMatchObject({ id: expect.any(String), external_entity_id: pseudo });
    expect(qboReadMock).not.toHaveBeenCalled();
    const rows = await db('tenant_external_entity_mappings').where({
      tenant: tenantA,
      alga_entity_type: 'tax_code',
      alga_entity_id: taxRegionA,
    });
    expect(rows).toHaveLength(1);
    expect(rows[0].external_entity_id).toBe(pseudo);
  });

  it.each(['TAX', 'NON'])('retargets an existing mapping to %s on an AST realm', async (pseudo) => {
    await setAutomatedSalesTaxRealms(tenantA, [realmA]);
    const { id } = await seedMapping({
      alga_entity_type: 'tax_code',
      alga_entity_id: taxRegionA,
      external_entity_id: '2',
    });

    const result = await (updateExternalEntityMapping as any)(
      { user_id: 'u' },
      { tenant: tenantA },
      id,
      { external_entity_id: pseudo }
    );

    expect(result).toMatchObject({ id, external_entity_id: pseudo });
    expect(qboReadMock).not.toHaveBeenCalled();
    const row = await db('tenant_external_entity_mappings').where({ id }).first();
    expect(row.external_entity_id).toBe(pseudo);
  });

  it.each(['TAX', 'NON'])('rejects %s with an explicit message when AST is off for the realm', async (pseudo) => {
    const result = await (createExternalEntityMapping as any)(
      { user_id: 'u' },
      { tenant: tenantA },
      {
        integration_type: 'quickbooks_online',
        alga_entity_type: 'tax_code',
        alga_entity_id: taxRegionA,
        external_entity_id: pseudo,
        external_realm_id: realmA,
      }
    );

    expect(result).toMatchObject({
      actionError: expect.stringContaining('"QuickBooks calculates sales tax" is enabled'),
    });
    expect(result.actionError).toContain(pseudo);
    expect(qboReadMock).not.toHaveBeenCalled();
    expect(await db('tenant_external_entity_mappings').where({ tenant: tenantA })).toHaveLength(0);
  });

  it('rejects a retarget to NON when AST is off, leaving the stored code in place', async () => {
    const { id } = await seedMapping({
      alga_entity_type: 'tax_code',
      alga_entity_id: taxRegionA,
      external_entity_id: '2',
    });

    const result = await (updateExternalEntityMapping as any)(
      { user_id: 'u' },
      { tenant: tenantA },
      id,
      { external_entity_id: 'NON' }
    );

    expect(result).toMatchObject({
      actionError: expect.stringContaining('"QuickBooks calculates sales tax" is enabled'),
    });
    const row = await db('tenant_external_entity_mappings').where({ id }).first();
    expect(row.external_entity_id).toBe('2');
  });

  it('still proves a numeric tax code by reading it, AST on or off', async () => {
    await setAutomatedSalesTaxRealms(tenantA, [realmA]);
    qboReadMock.mockImplementation(async () => null);

    const result = await (createExternalEntityMapping as any)(
      { user_id: 'u' },
      { tenant: tenantA },
      {
        integration_type: 'quickbooks_online',
        alga_entity_type: 'tax_code',
        alga_entity_id: taxRegionA,
        external_entity_id: '4',
        external_realm_id: realmA,
      }
    );

    expect(result).toMatchObject({
      actionError: expect.stringContaining('does not exist in the connected company'),
    });
    expect(qboReadMock).toHaveBeenCalledWith('TaxCode', '4');
  });

  it('does not exempt TAX/NON on a non-tax entity type', async () => {
    // The exemption is specific to tax codes: a service called "NON" is still
    // an Item that has to exist in the connected company.
    await setAutomatedSalesTaxRealms(tenantA, [realmA]);
    qboReadMock.mockImplementation(async () => null);

    const result = await (createExternalEntityMapping as any)(
      { user_id: 'u' },
      { tenant: tenantA },
      {
        integration_type: 'quickbooks_online',
        alga_entity_type: 'service',
        alga_entity_id: serviceA,
        external_entity_id: 'NON',
        external_realm_id: realmA,
      }
    );

    expect(result).toMatchObject({
      actionError: expect.stringContaining('does not exist in the connected company'),
    });
    expect(qboReadMock).toHaveBeenCalledWith('Item', 'NON');
  });
});

describe('getExternalEntityMappings — exact read scope', () => {
  it('does not cross provider, realm, entity-type, or tenant boundaries', async () => {
    const wanted = await seedMapping({ alga_entity_id: serviceA, external_entity_id: 'wanted' });
    await seedMapping({ integration_type: 'xero', external_realm_id: xeroRealm, alga_entity_id: serviceA });
    await seedMapping({ external_realm_id: 'realm-other', alga_entity_id: uuidv4() });
    await seedMapping({ alga_entity_type: 'client', alga_entity_id: clientA });
    const tenantBRow = await seedMapping({
      tenant: tenantB,
      alga_entity_id: serviceB,
      external_entity_id: 'tenant-b-same-realm',
    });

    const listed = await (getExternalEntityMappings as any)(
      { user_id: 'u' },
      { tenant: tenantA },
      {
        integrationType: 'quickbooks_online',
        algaEntityType: 'service',
        externalRealmId: realmA,
      }
    );

    expect(listed.map((row: any) => row.id)).toEqual([wanted.id]);
    expect(listed.map((row: any) => row.id)).not.toContain(tenantBRow.id);
  });
});

describe('createExternalEntityMapping — sync state is server-derived, not caller-supplied', () => {
  it('ignores a caller-supplied sync_status on create: stores manual_link and audits derived state', async () => {
    const result = await (createExternalEntityMapping as any)(
      { user_id: 'u' },
      { tenant: tenantA },
      {
        integration_type: 'quickbooks_online',
        alga_entity_type: 'service',
        alga_entity_id: serviceA,
        external_entity_id: 'item-claim-1',
        external_realm_id: realmA,
        sync_status: 'synced',
      }
    );

    expect(result).toMatchObject({ id: expect.any(String), external_entity_id: 'item-claim-1' });

    const row = await db('tenant_external_entity_mappings').where({ id: result.id }).first();
    expect(row).toBeTruthy();
    expect(row.sync_status).toBe('manual_link');

    const audit = await lastAudit(tenantA, 'CREATE');
    expect(audit).toBeTruthy();
    expect(audit.changed_data.sync_status).toBe('manual_link');
    // The caller's fabricated 'synced' state appears nowhere in the trail.
    expect(JSON.stringify(audit)).not.toContain('synced');
  });

  it('ignores a caller-supplied sync_status on tombstone relink: stores manual_link and audits derived state', async () => {
    const { id } = await seedMapping({ alga_entity_id: serviceA });
    await (deleteExternalEntityMapping as any)({ user_id: 'u' }, { tenant: tenantA }, id);

    const result = await (createExternalEntityMapping as any)(
      { user_id: 'u' },
      { tenant: tenantA },
      {
        integration_type: 'quickbooks_online',
        alga_entity_type: 'service',
        alga_entity_id: serviceA,
        external_entity_id: 'item-relinked-claim',
        external_realm_id: realmA,
        sync_status: 'synced',
      }
    );

    // Relinked in place: same row id, revived tombstone.
    expect(result.id).toBe(id);
    expect(result.external_entity_id).toBe('item-relinked-claim');

    const row = await db('tenant_external_entity_mappings').where({ id }).first();
    expect(row).toBeTruthy();
    expect(row.deleted_at).toBeNull();
    expect(row.sync_status).toBe('manual_link');

    const audit = await lastAudit(tenantA, 'CREATE');
    expect(audit).toBeTruthy();
    expect(audit.details).toMatchObject({ relinked: true });
    expect(audit.changed_data.sync_status).toBe('manual_link');
    expect(JSON.stringify(audit)).not.toContain('synced');
  });
});

describe('createExternalEntityMapping — Xero catalog links are proven against the connected org', () => {
  it('rejects a Xero service item code that is not in the connected organisation', async () => {
    const result = await (createExternalEntityMapping as any)(
      { user_id: 'u' },
      { tenant: tenantA },
      {
        integration_type: 'xero',
        alga_entity_type: 'service',
        alga_entity_id: serviceA,
        external_entity_id: 'XERO-ITEM-GHOST',
        external_realm_id: xeroRealm,
      }
    );
    expect(result).toMatchObject({
      actionError: expect.stringContaining('does not exist in the connected organisation'),
    });
    expect(await db('tenant_external_entity_mappings').where({ tenant: tenantA })).toHaveLength(0);
  });

  it('rejects a Xero item that exists but is archived/deleted (stale)', async () => {
    xeroListItemsMock.mockResolvedValue([
      { itemId: 'item-guid-1', code: 'XERO-ITEM-1', name: 'Managed Service', status: 'DELETED' },
    ]);
    const result = await (createExternalEntityMapping as any)(
      { user_id: 'u' },
      { tenant: tenantA },
      {
        integration_type: 'xero',
        alga_entity_type: 'service',
        alga_entity_id: serviceA,
        external_entity_id: 'XERO-ITEM-1',
        external_realm_id: xeroRealm,
      }
    );
    expect(result).toMatchObject({
      actionError: expect.stringContaining('does not exist in the connected organisation'),
    });
    expect(await db('tenant_external_entity_mappings').where({ tenant: tenantA })).toHaveLength(0);
  });

  it('accepts a Xero service mapping whose item code is live in the connected org', async () => {
    const result = await (createExternalEntityMapping as any)(
      { user_id: 'u' },
      { tenant: tenantA },
      {
        integration_type: 'xero',
        alga_entity_type: 'service',
        alga_entity_id: serviceA,
        external_entity_id: 'XERO-ITEM-1',
        external_realm_id: xeroRealm,
      }
    );
    expect(result).toMatchObject({ id: expect.any(String), external_entity_id: 'XERO-ITEM-1' });
    expect(xeroListItemsMock).toHaveBeenCalled();
    const rows = await db('tenant_external_entity_mappings').where({ tenant: tenantA, alga_entity_id: serviceA });
    expect(rows).toHaveLength(1);
    expect(rows[0].integration_type).toBe('xero');
  });

  it('rejects a Xero tax_code whose TaxType is not in the connected org, accepts a live one', async () => {
    const ghost = await (createExternalEntityMapping as any)(
      { user_id: 'u' },
      { tenant: tenantA },
      {
        integration_type: 'xero',
        alga_entity_type: 'tax_code',
        alga_entity_id: taxRegionA,
        external_entity_id: 'OUTPUT-GHOST',
        external_realm_id: xeroRealm,
      }
    );
    expect(ghost).toMatchObject({
      actionError: expect.stringContaining('does not exist in the connected organisation'),
    });
    expect(await db('tenant_external_entity_mappings').where({ tenant: tenantA })).toHaveLength(0);

    const ok = await (createExternalEntityMapping as any)(
      { user_id: 'u' },
      { tenant: tenantA },
      {
        integration_type: 'xero',
        alga_entity_type: 'tax_code',
        alga_entity_id: taxRegionA,
        external_entity_id: 'OUTPUT2',
        external_realm_id: xeroRealm,
      }
    );
    expect(ok).toMatchObject({ id: expect.any(String), external_entity_id: 'OUTPUT2' });
    expect(xeroListTaxRatesMock).toHaveBeenCalled();
  });

  it('rejects a Xero mapping for a realm that is not a connected organisation', async () => {
    const result = await (createExternalEntityMapping as any)(
      { user_id: 'u' },
      { tenant: tenantA },
      {
        integration_type: 'xero',
        alga_entity_type: 'service',
        alga_entity_id: serviceA,
        external_entity_id: 'XERO-ITEM-1',
        external_realm_id: 'xero-org-not-connected',
      }
    );
    expect(result).toMatchObject({ actionError: expect.stringContaining('not a connected Xero') });
    expect(xeroListItemsMock).not.toHaveBeenCalled();
    expect(await db('tenant_external_entity_mappings').where({ tenant: tenantA })).toHaveLength(0);
  });

  it('rejects a Xero catalog type with no Xero counterpart on this surface (fail closed)', async () => {
    const result = await (createExternalEntityMapping as any)(
      { user_id: 'u' },
      { tenant: tenantA },
      {
        integration_type: 'xero',
        alga_entity_type: 'payment_term',
        alga_entity_id: 'net_30',
        external_entity_id: 'anything',
        external_realm_id: xeroRealm,
      }
    );
    expect(result).toMatchObject({
      actionError: expect.stringContaining('not managed by the Xero mapping screen'),
    });
    expect(xeroListItemsMock).not.toHaveBeenCalled();
    expect(xeroListTaxRatesMock).not.toHaveBeenCalled();
    expect(await db('tenant_external_entity_mappings').where({ tenant: tenantA })).toHaveLength(0);
  });
});

describe('createExternalEntityMapping — Xero account-mode service mappings', () => {
  const accountMapping = (overrides: Record<string, unknown> = {}) => ({
    integration_type: 'xero',
    alga_entity_type: 'service',
    alga_entity_id: serviceA,
    external_entity_id: '200',
    external_realm_id: xeroRealm,
    metadata: { xeroTargetKind: 'account' },
    ...overrides,
  });

  it('accepts an explicit account mapping to an active revenue account, validated against Accounts not Items', async () => {
    const result = await (createExternalEntityMapping as any)(
      { user_id: 'u' },
      { tenant: tenantA },
      accountMapping()
    );
    expect(result).toMatchObject({ id: expect.any(String), external_entity_id: '200' });
    expect(xeroListAccountsMock).toHaveBeenCalled();
    expect(xeroListItemsMock).not.toHaveBeenCalled();
    const rows = await db('tenant_external_entity_mappings').where({ tenant: tenantA, alga_entity_id: serviceA });
    expect(rows).toHaveLength(1);
    expect(rows[0].metadata).toMatchObject({ xeroTargetKind: 'account' });
  });

  it('rejects an account code that does not exist in the connected organisation', async () => {
    const result = await (createExternalEntityMapping as any)(
      { user_id: 'u' },
      { tenant: tenantA },
      accountMapping({ external_entity_id: '999' })
    );
    expect(result).toMatchObject({
      actionError: expect.stringContaining('does not exist in the connected organisation'),
    });
    expect(await db('tenant_external_entity_mappings').where({ tenant: tenantA })).toHaveLength(0);
  });

  it('rejects the account display name — mappings store the code, not the name', async () => {
    const result = await (createExternalEntityMapping as any)(
      { user_id: 'u' },
      { tenant: tenantA },
      accountMapping({ external_entity_id: 'Sales - IT Professional Services' })
    );
    expect(result).toMatchObject({
      actionError: expect.stringContaining('Select the account by its code'),
    });
    expect(await db('tenant_external_entity_mappings').where({ tenant: tenantA })).toHaveLength(0);
  });

  it('rejects an archived account', async () => {
    const result = await (createExternalEntityMapping as any)(
      { user_id: 'u' },
      { tenant: tenantA },
      accountMapping({ external_entity_id: '299' })
    );
    expect(result).toMatchObject({
      actionError: expect.stringContaining('archived or deleted'),
    });
    expect(await db('tenant_external_entity_mappings').where({ tenant: tenantA })).toHaveLength(0);
  });

  it('rejects an account type Xero does not accept on sales invoice lines', async () => {
    const result = await (createExternalEntityMapping as any)(
      { user_id: 'u' },
      { tenant: tenantA },
      accountMapping({ external_entity_id: '090' })
    );
    expect(result).toMatchObject({
      actionError: expect.stringContaining('not a revenue account'),
    });
    expect(await db('tenant_external_entity_mappings').where({ tenant: tenantA })).toHaveLength(0);
  });

  it('rejects an unrecognised xeroTargetKind fail-closed instead of defaulting to item', async () => {
    const result = await (createExternalEntityMapping as any)(
      { user_id: 'u' },
      { tenant: tenantA },
      accountMapping({ metadata: { xeroTargetKind: 'ledger' } })
    );
    expect(result).toMatchObject({
      actionError: expect.stringContaining('must declare xeroTargetKind'),
    });
    expect(xeroListItemsMock).not.toHaveBeenCalled();
    expect(xeroListAccountsMock).not.toHaveBeenCalled();
    expect(await db('tenant_external_entity_mappings').where({ tenant: tenantA })).toHaveLength(0);
  });

  it('rejects an account mapping scoped to a realm that is not a connected organisation', async () => {
    const result = await (createExternalEntityMapping as any)(
      { user_id: 'u' },
      { tenant: tenantA },
      accountMapping({ external_realm_id: 'xero-org-not-connected' })
    );
    expect(result).toMatchObject({ actionError: expect.stringContaining('not a connected Xero') });
    expect(xeroListAccountsMock).not.toHaveBeenCalled();
    expect(await db('tenant_external_entity_mappings').where({ tenant: tenantA })).toHaveLength(0);
  });

  it('update that flips a legacy item mapping to account mode revalidates against the Accounts catalog', async () => {
    // Legacy item mapping saved before account mode existed (no target kind).
    const created = await (createExternalEntityMapping as any)(
      { user_id: 'u' },
      { tenant: tenantA },
      {
        integration_type: 'xero',
        alga_entity_type: 'service',
        alga_entity_id: serviceA,
        external_entity_id: 'XERO-ITEM-1',
        external_realm_id: xeroRealm,
      }
    );
    expect(created).toMatchObject({ id: expect.any(String) });
    xeroListItemsMock.mockClear();
    xeroListAccountsMock.mockClear();

    // Explicit conversion: retarget to account 200 with the account kind.
    const converted = await (updateExternalEntityMapping as any)(
      { user_id: 'u' },
      { tenant: tenantA },
      created.id,
      { external_entity_id: '200', metadata: { xeroTargetKind: 'account' } }
    );
    expect(converted).toMatchObject({ external_entity_id: '200' });
    expect(xeroListAccountsMock).toHaveBeenCalled();
    expect(xeroListItemsMock).not.toHaveBeenCalled();

    // A metadata-only kind flip (same code) must also revalidate — and fail
    // here because "200" is not an item in the connected org.
    const flippedBack = await (updateExternalEntityMapping as any)(
      { user_id: 'u' },
      { tenant: tenantA },
      created.id,
      { metadata: { xeroTargetKind: 'item' } }
    );
    expect(flippedBack).toMatchObject({
      actionError: expect.stringContaining('does not exist in the connected organisation'),
    });
    const rows = await db('tenant_external_entity_mappings').where({ id: created.id });
    expect(rows[0].metadata).toMatchObject({ xeroTargetKind: 'account' });
  });

  describe('shared codes and shared accounts', () => {
    const itemMapping = (serviceId: string, code: string, metadata: Record<string, unknown> | null = { xeroTargetKind: 'item' }) => ({
      integration_type: 'xero',
      alga_entity_type: 'service',
      alga_entity_id: serviceId,
      external_entity_id: code,
      external_realm_id: xeroRealm,
      ...(metadata ? { metadata } : {}),
    });
    const create = (m: Record<string, unknown>) =>
      (createExternalEntityMapping as any)({ user_id: 'u' }, { tenant: tenantA }, m);
    const update = (id: string, u: Record<string, unknown>) =>
      (updateExternalEntityMapping as any)({ user_id: 'u' }, { tenant: tenantA }, id, u);
    const itemMessage = /Xero item is already mapped to another service/;

    beforeEach(() => {
      xeroListItemsMock.mockResolvedValue([
        { itemId: 'g200', code: '200', name: 'Item 200', status: 'ACTIVE' },
        { itemId: 'g201', code: '201', name: 'Item 201', status: 'ACTIVE' },
      ]);
    });

    it('lets two services map to the same revenue account', async () => {
      const other = await seedService(tenantA);
      expect(await create(accountMapping())).toMatchObject({ id: expect.any(String) });
      expect(await create(accountMapping({ alga_entity_id: other }))).toMatchObject({ id: expect.any(String) });
      const rows = await db('tenant_external_entity_mappings').where({ tenant: tenantA });
      expect(rows).toHaveLength(2);
      for (const r of rows) {
        expect(r.external_entity_id).toBe('200');
        expect(r.metadata).toMatchObject({ xeroTargetKind: 'account' });
      }
    });

    it('lets item:200 and account:200 coexist in one realm', async () => {
      const other = await seedService(tenantA);
      expect(await create(itemMapping(serviceA, '200'))).toMatchObject({ id: expect.any(String) });
      expect(await create(accountMapping({ alga_entity_id: other }))).toMatchObject({ id: expect.any(String) });
      expect(await db('tenant_external_entity_mappings').where({ tenant: tenantA })).toHaveLength(2);
    });

    it('still rejects a second service on the same item, inserting nothing', async () => {
      const other = await seedService(tenantA);
      expect(await create(itemMapping(serviceA, '200'))).toMatchObject({ id: expect.any(String) });
      const dup = await create(itemMapping(other, '200'));
      expect(dup.actionError).toMatch(itemMessage);
      expect(dup.messageKey).toBe('msp/integrations:errors.mappings.duplicateXeroItem');
      expect(await db('tenant_external_entity_mappings').where({ tenant: tenantA, alga_entity_id: other })).toHaveLength(0);
    });

    it('still enforces a legacy row whose metadata is NULL', async () => {
      const other = await seedService(tenantA);
      await seedMapping({
        integration_type: 'xero',
        alga_entity_id: serviceA,
        external_entity_id: '200',
        external_realm_id: xeroRealm,
        metadata: null,
      });
      const dup = await create(itemMapping(other, '200', null));
      expect(dup.actionError).toMatch(itemMessage);
      expect(await db('tenant_external_entity_mappings').where({ tenant: tenantA, alga_entity_id: other })).toHaveLength(0);
    });

    it('update into an item someone else holds returns the item message', async () => {
      const other = await seedService(tenantA);
      // An edit rewrites a pre-unification org-keyed realm to the owning
      // connection id, so the holder is seeded under that canonical realm.
      await seedMapping({
        integration_type: 'xero',
        alga_entity_id: serviceA,
        external_entity_id: '200',
        external_realm_id: 'xero-conn-1',
        metadata: { xeroTargetKind: 'item' },
      });
      const b = await create(itemMapping(other, '201'));
      const result = await update(b.id, { external_entity_id: '200' });
      expect(result.actionError).toMatch(itemMessage);
      expect(result.messageKey).toBe('msp/integrations:errors.mappings.duplicateXeroItem');
      const row = await db('tenant_external_entity_mappings').where({ id: b.id }).first();
      expect(row.external_entity_id).toBe('201');
    });

    it('blocks switching a shared account mapping to item mode when the item is held', async () => {
      const other = await seedService(tenantA);
      await seedMapping({
        integration_type: 'xero',
        alga_entity_id: serviceA,
        external_entity_id: '200',
        external_realm_id: 'xero-conn-1',
        metadata: { xeroTargetKind: 'item' },
      });
      const b = await create(accountMapping({ alga_entity_id: other }));
      const result = await update(b.id, { metadata: { xeroTargetKind: 'item' } });
      expect(result.actionError).toMatch(itemMessage);
      const row = await db('tenant_external_entity_mappings').where({ id: b.id }).first();
      expect(row.metadata).toMatchObject({ xeroTargetKind: 'account' });
    });

    it('reports the item message when a relink collides with a newly held item', async () => {
      const other = await seedService(tenantA);
      const a = await create(itemMapping(serviceA, '201'));
      await (deleteExternalEntityMapping as any)({ user_id: 'u' }, { tenant: tenantA }, a.id);
      expect(await create(itemMapping(other, '200'))).toMatchObject({ id: expect.any(String) });
      const relink = await create(itemMapping(serviceA, '200'));
      expect(relink.actionError).toMatch(itemMessage);
      const tombstone = await db('tenant_external_entity_mappings').where({ id: a.id }).first();
      expect(tombstone.deleted_at).not.toBeNull();
    });
  });
});

describe('updateExternalEntityMapping — retarget rules', () => {
  it('routes an invoice retarget through the shared invoice guard', async () => {
    const { id } = await seedMapping({ alga_entity_type: 'invoice' });
    const result = await (updateExternalEntityMapping as any)(
      { user_id: 'u' },
      { tenant: tenantA },
      id,
      { external_entity_id: uuidv4() }
    );
    expect(result).toMatchObject({ actionError: expect.stringContaining('no longer exists') });
    expect(qboReadMock).not.toHaveBeenCalled();
  });

  it('accepts a catalog retarget, revalidates the remote, and audits the change', async () => {
    const { id } = await seedMapping({ alga_entity_id: serviceA });
    const result = await (updateExternalEntityMapping as any)(
      { user_id: 'u' },
      { tenant: tenantA },
      id,
      { external_entity_id: 'item-99' }
    );
    expect(result).toMatchObject({ id, external_entity_id: 'item-99' });
    expect(qboReadMock).toHaveBeenCalledWith('Item', 'item-99');

    const audit = await lastAudit(tenantA, 'UPDATE');
    expect(audit).toBeTruthy();
    expect(audit.changed_data.external_entity_id).toMatchObject({ to: 'item-99' });
  });

  it('rejects a catalog retarget to a remote id that does not exist', async () => {
    const { id } = await seedMapping({ alga_entity_id: serviceA });
    qboReadMock.mockImplementation(async () => null);
    const result = await (updateExternalEntityMapping as any)(
      { user_id: 'u' },
      { tenant: tenantA },
      id,
      { external_entity_id: 'item-ghost' }
    );
    expect(result).toMatchObject({ actionError: expect.stringContaining('does not exist in the connected company') });
    const row = await db('tenant_external_entity_mappings').where({ id }).first();
    expect(row.external_entity_id).not.toBe('item-ghost');
  });

  it('revalidates a Xero retarget against the connected org: rejects a stale code, accepts a live one', async () => {
    const { id } = await seedMapping({
      integration_type: 'xero',
      alga_entity_id: serviceA,
      external_entity_id: 'XERO-ITEM-1',
      external_realm_id: xeroRealm,
    });

    const ghost = await (updateExternalEntityMapping as any)(
      { user_id: 'u' },
      { tenant: tenantA },
      id,
      { external_entity_id: 'XERO-ITEM-GHOST' }
    );
    expect(ghost).toMatchObject({
      actionError: expect.stringContaining('does not exist in the connected organisation'),
    });
    const unchanged = await db('tenant_external_entity_mappings').where({ id }).first();
    expect(unchanged.external_entity_id).toBe('XERO-ITEM-1');

    xeroListItemsMock.mockResolvedValue([
      { itemId: 'item-guid-2', code: 'XERO-ITEM-2', name: 'Support', status: 'ACTIVE' },
    ]);
    const ok = await (updateExternalEntityMapping as any)(
      { user_id: 'u' },
      { tenant: tenantA },
      id,
      { external_entity_id: 'XERO-ITEM-2' }
    );
    expect(ok).toMatchObject({ id, external_entity_id: 'XERO-ITEM-2' });
  });
});

/**
 * Ticket alga-2026-0002887. The reconciliation wizard's Re-link used to refresh
 * a client's mapping metadata without moving `external_entity_id`, so exports
 * kept going to the old QuickBooks customer under the new customer's name. The
 * wizard now retargets through this action; these are its DB-level guarantees,
 * including for the sub-customer (billing_profile) rows the wizard also lists.
 */
describe('customer and sub-customer retargets', () => {
  const retarget = (id: string, updates: Record<string, unknown>) =>
    (updateExternalEntityMapping as any)({ user_id: 'u' }, { tenant: tenantA }, id, updates);

  it('moves a client mapping to another customer, leaving one live row, and audits before/after', async () => {
    const { id } = await seedMapping({
      alga_entity_type: 'client',
      alga_entity_id: clientA,
      external_entity_id: 'qbo-cust-A',
      metadata: { display_name: 'Alpha Corp', linked_via: 'onboarding' },
    });

    const result = await retarget(id, {
      external_entity_id: 'qbo-cust-B',
      metadata: { display_name: 'Beta Industries', linked_via: 'onboarding' },
    });

    expect(result).toMatchObject({ id, external_entity_id: 'qbo-cust-B' });
    // The target customer is re-proven in the connected company before the move.
    expect(qboReadMock).toHaveBeenCalledWith('Customer', 'qbo-cust-B');

    const live = await db('tenant_external_entity_mappings')
      .where({ tenant: tenantA, alga_entity_type: 'client', alga_entity_id: clientA })
      .whereNull('deleted_at');
    expect(live).toHaveLength(1);
    expect(live[0].external_entity_id).toBe('qbo-cust-B');
    expect(live[0].metadata).toMatchObject({ display_name: 'Beta Industries' });

    const accountingAudit = await lastAccountingAudit(tenantA, 'accounting_mapping_updated');
    expect(accountingAudit).toBeTruthy();
    expect(accountingAudit.details).toMatchObject({
      before: { external_entity_id: 'qbo-cust-A' },
      after: { external_entity_id: 'qbo-cust-B' },
    });
  });

  it('accepts a sub-customer retarget and unlink for a billing-profile mapping', async () => {
    const { id } = await seedMapping({
      alga_entity_type: 'billing_profile',
      alga_entity_id: billingProfileA,
      external_entity_id: 'qbo-sub-A',
    });

    const result = await retarget(id, { external_entity_id: 'qbo-sub-B' });
    expect(result).toMatchObject({ id, external_entity_id: 'qbo-sub-B' });
    expect(qboReadMock).toHaveBeenCalledWith('Customer', 'qbo-sub-B');

    const unlinked = await (deleteExternalEntityMapping as any)(
      { user_id: 'u' },
      { tenant: tenantA },
      id
    );
    expect(unlinked).toEqual({ success: true });

    const row = await db('tenant_external_entity_mappings').where({ id }).first();
    expect(row.deleted_at).not.toBeNull();
    expect(row.sync_status).toBe('unlinked');
  });

  it('rejects a sub-customer retarget to a billing profile from another tenant', async () => {
    const { id } = await seedMapping({
      alga_entity_type: 'billing_profile',
      alga_entity_id: billingProfileA,
      external_entity_id: 'qbo-sub-A',
    });

    const result = await retarget(id, { alga_entity_id: billingProfileB });
    expect(result).toMatchObject({
      actionError: expect.stringContaining('does not exist for this tenant'),
    });

    const row = await db('tenant_external_entity_mappings').where({ id }).first();
    expect(row.alga_entity_id).toBe(billingProfileA);
  });

  it('rejects a client retarget to a customer another client holds live', async () => {
    const otherClient = await seedClient(tenantA);
    await seedMapping({
      alga_entity_type: 'client',
      alga_entity_id: otherClient,
      external_entity_id: 'qbo-cust-B',
    });
    const { id } = await seedMapping({
      alga_entity_type: 'client',
      alga_entity_id: clientA,
      external_entity_id: 'qbo-cust-A',
    });

    const result = await retarget(id, { external_entity_id: 'qbo-cust-B' });
    expect(result).toMatchObject({ actionError: expect.any(String) });

    const row = await db('tenant_external_entity_mappings').where({ id }).first();
    expect(row.external_entity_id).toBe('qbo-cust-A');
  });
});

describe('unlink (tombstone) and explicit relink', () => {
  it('unlink tombstones the row, hides it from reads, and writes an UNLINK audit', async () => {
    const { id } = await seedMapping({ alga_entity_id: serviceA });
    const result = await (deleteExternalEntityMapping as any)({ user_id: 'u' }, { tenant: tenantA }, id);
    expect(result).toEqual({ success: true });

    const row = await db('tenant_external_entity_mappings').where({ id }).first();
    expect(row.deleted_at).not.toBeNull();
    expect(row.sync_status).toBe('unlinked');

    const listed = await (getExternalEntityMappings as any)(
      { user_id: 'u' },
      { tenant: tenantA },
      {
        integrationType: 'quickbooks_online',
        algaEntityType: 'service',
        externalRealmId: realmA,
      }
    );
    expect(listed.find((m: any) => m.id === id)).toBeUndefined();

    const audit = await lastAudit(tenantA, 'UNLINK');
    expect(audit).toBeTruthy();
  });

  it('re-creating the same mapping relinks the tombstone in place and audits the relink', async () => {
    const { id } = await seedMapping({ alga_entity_id: serviceA });
    await (deleteExternalEntityMapping as any)({ user_id: 'u' }, { tenant: tenantA }, id);

    const result = await (createExternalEntityMapping as any)(
      { user_id: 'u' },
      { tenant: tenantA },
      {
        integration_type: 'quickbooks_online',
        alga_entity_type: 'service',
        alga_entity_id: serviceA,
        external_entity_id: 'item-relinked',
        external_realm_id: realmA,
      }
    );

    expect(result.id).toBe(id);
    expect(result.external_entity_id).toBe('item-relinked');

    const rows = await db('tenant_external_entity_mappings')
      .where({ tenant: tenantA, alga_entity_type: 'service', alga_entity_id: serviceA })
      .whereNull('deleted_at');
    expect(rows).toHaveLength(1);

    const audit = await lastAudit(tenantA, 'CREATE');
    expect(audit.details).toMatchObject({ relinked: true });
  });
});

/**
 * Ticket alga-2026-0002886. A tombstone used to keep owning its external
 * target: both unique indexes counted unlinked rows, so after unlinking a
 * mapping the target it had held could never be used again — the customer saw
 * "This target is already mapped to another entity in this organisation" while
 * the mappings list (which hides tombstones) showed nothing to unmap.
 */
describe('an unlinked mapping stops owning its target', () => {
  const unlink = (id: string) =>
    (deleteExternalEntityMapping as any)({ user_id: 'u' }, { tenant: tenantA }, id);
  const create = (mapping: Record<string, unknown>) =>
    (createExternalEntityMapping as any)({ user_id: 'u' }, { tenant: tenantA }, {
      integration_type: 'quickbooks_online',
      alga_entity_type: 'service',
      external_realm_id: realmA,
      ...mapping,
    });

  it('lets another entity take the target of an unlinked mapping, keeping the tombstone', async () => {
    const other = await seedService(tenantA);
    const { id } = await seedMapping({ alga_entity_id: serviceA, external_entity_id: 'item-shared' });
    await unlink(id);

    const result = await create({ alga_entity_id: other, external_entity_id: 'item-shared' });

    expect(result).toMatchObject({ id: expect.any(String), external_entity_id: 'item-shared' });
    expect(result.id).not.toBe(id);

    // The tombstone survives: the invoice export path reads it to decide
    // relink-or-recreate, so freeing the target must not purge it.
    const tombstone = await db('tenant_external_entity_mappings').where({ id }).first();
    expect(tombstone.deleted_at).not.toBeNull();
    expect(tombstone.external_entity_id).toBe('item-shared');
  });

  it('relinks a tombstone onto a target another tombstone still holds (tax region DEFAULT -> TAX)', async () => {
    // The exact prod case: both regions unlinked, then DEFAULT remapped to the
    // code US had held. The failing statement was the relink UPDATE.
    await setAutomatedSalesTaxRealms(tenantA, [realmA]);
    const regionUs = await seedTaxRegion(tenantA);
    const taxCode = { alga_entity_type: 'tax_code' };
    const defaultRegion = await seedMapping({
      ...taxCode,
      alga_entity_id: taxRegionA,
      external_entity_id: 'NON',
    });
    const usRegion = await seedMapping({
      ...taxCode,
      alga_entity_id: regionUs,
      external_entity_id: 'TAX',
    });
    await unlink(defaultRegion.id);
    await unlink(usRegion.id);

    const result = await create({ ...taxCode, alga_entity_id: taxRegionA, external_entity_id: 'TAX' });

    expect(result.id).toBe(defaultRegion.id);
    expect(result.external_entity_id).toBe('TAX');
    const relinked = await db('tenant_external_entity_mappings').where({ id: defaultRegion.id }).first();
    expect(relinked.deleted_at).toBeNull();
    expect(relinked.sync_status).toBe('manual_link');

    // US keeps its tombstone, still naming the code it used to hold.
    const stillUnlinked = await db('tenant_external_entity_mappings').where({ id: usRegion.id }).first();
    expect(stillUnlinked.deleted_at).not.toBeNull();
    expect(stillUnlinked.external_entity_id).toBe('TAX');
  });

  it('lets every taxable region share QuickBooks Online\'s TAX code on an Automated Sales Tax realm', async () => {
    // The second report on the same ticket: with AST, QuickBooks has only TAX
    // and NON, so the county regions must all map to TAX next to DEFAULT.
    await setAutomatedSalesTaxRealms(tenantA, [realmA]);
    const fulton = await seedTaxRegion(tenantA);
    const forsyth = await seedTaxRegion(tenantA);
    const taxCode = { alga_entity_type: 'tax_code' };
    const defaultRegion = await create({ ...taxCode, alga_entity_id: taxRegionA, external_entity_id: 'TAX' });
    expect(defaultRegion).toMatchObject({ id: expect.any(String), external_entity_id: 'TAX' });

    const fultonMapping = await create({ ...taxCode, alga_entity_id: fulton, external_entity_id: 'TAX' });
    const forsythMapping = await create({ ...taxCode, alga_entity_id: forsyth, external_entity_id: 'TAX' });

    expect(fultonMapping).toMatchObject({ id: expect.any(String), external_entity_id: 'TAX' });
    expect(forsythMapping).toMatchObject({ id: expect.any(String), external_entity_id: 'TAX' });
    const live = await db('tenant_external_entity_mappings')
      .where({ tenant: tenantA, alga_entity_type: 'tax_code', external_entity_id: 'TAX' })
      .whereNull('deleted_at');
    expect(live).toHaveLength(3);

    // Customers stay one-to-one: AST sharing does not loosen non-shareable QBO targets.
    const other = await seedClient(tenantA);
    await seedMapping({ alga_entity_type: 'client', alga_entity_id: clientA, external_entity_id: 'cust-163' });
    const clash = await create({ alga_entity_type: 'client', alga_entity_id: other, external_entity_id: 'cust-163' });
    expect(clash.actionError).toMatch(/target is already mapped to another entity/);
  });

  it('still refuses a target a LIVE mapping holds, without touching the database', async () => {
    // QBO customers stay one-to-one (QBO services/discounts are shareable).
    const other = await seedClient(tenantA);
    await seedMapping({ alga_entity_type: 'client', alga_entity_id: clientA, external_entity_id: 'item-held' });

    const result = await create({
      alga_entity_type: 'client',
      alga_entity_id: other,
      external_entity_id: 'item-held',
    });

    expect(result.actionError).toMatch(/target is already mapped to another entity/);
    expect(result.messageKey).toBe('msp/integrations:errors.mappings.duplicateTarget');
    expect(await db('tenant_external_entity_mappings').where({ tenant: tenantA })).toHaveLength(1);
    expect(await lastAudit(tenantA, 'CREATE')).toBeUndefined();
  });

  it('still refuses a second live mapping for an entity whose tombstone was relinked', async () => {
    const { id } = await seedMapping({ alga_entity_id: serviceA, external_entity_id: 'item-x' });
    await unlink(id);
    expect(await create({ alga_entity_id: serviceA, external_entity_id: 'item-x' })).toMatchObject({ id });

    const again = await create({ alga_entity_id: serviceA, external_entity_id: 'item-z' });

    expect(again.actionError).toMatch(/A mapping already exists for this entity/);
    expect(again.messageKey).toBe('msp/integrations:errors.mappings.duplicate');
    const rows = await db('tenant_external_entity_mappings').where({ tenant: tenantA, alga_entity_id: serviceA });
    expect(rows).toHaveLength(1);
    expect(rows[0].external_entity_id).toBe('item-x');
  });
});

describe('createExternalEntityMappings — bulk create with per-row isolation', () => {
  const bulkRow = (serviceId: string, code: string, kind: 'item' | 'account') => ({
    integration_type: 'xero',
    alga_entity_type: 'service',
    alga_entity_id: serviceId,
    external_entity_id: code,
    external_realm_id: xeroRealm,
    metadata: { xeroTargetKind: kind },
  });

  it('persists the good rows with their own kinds while a duplicate row fails alone', async () => {
    xeroListItemsMock.mockResolvedValue([
      { itemId: 'g1', code: '200', name: 'Item 200', status: 'ACTIVE' },
    ]);
    xeroListAccountsMock.mockResolvedValue([
      { accountId: 'ga1', code: '200', name: 'Sales', type: 'REVENUE', status: 'ACTIVE' },
      { accountId: 'ga2', code: '210', name: 'Hosting Sales', type: 'REVENUE', status: 'ACTIVE' },
    ]);
    xeroListItemsMock.mockClear();
    xeroListAccountsMock.mockClear();
    const extraService = await seedService(tenantA);
    const unknownService = uuidv4();
    await (createExternalEntityMapping as any)(
      { user_id: 'u' },
      { tenant: tenantA },
      bulkRow(serviceA, '200', 'item')
    );
    xeroListItemsMock.mockClear();

    const results = await (createExternalEntityMappings as any)(
      { user_id: 'u' },
      { tenant: tenantA },
      [
        bulkRow(serviceA, '200', 'item'),
        bulkRow(unknownService, '200', 'item'),
        bulkRow(extraService, '210', 'account'),
      ]
    );

    expect(results.map((r: any) => r.ok)).toEqual([false, false, true]);
    expect(results[0].error).toMatch(/already exists/);
    expect(xeroListItemsMock).toHaveBeenCalledTimes(1);
    expect(xeroListAccountsMock).toHaveBeenCalledTimes(1);
    const rows = await db('tenant_external_entity_mappings').where({ tenant: tenantA });
    expect(rows).toHaveLength(2);
    expect(rows.find((r: any) => r.alga_entity_id === extraService).metadata).toMatchObject({
      xeroTargetKind: 'account',
    });
  });

  it('lets item and account targets share a code, and many services share one account', async () => {
    xeroListItemsMock.mockResolvedValue([
      { itemId: 'g1', code: '200', name: 'Item 200', status: 'ACTIVE' },
      { itemId: 'g2', code: '201', name: 'Item 201', status: 'ACTIVE' },
    ]);
    xeroListAccountsMock.mockResolvedValue([
      { accountId: 'ga1', code: '200', name: 'Sales', type: 'REVENUE', status: 'ACTIVE' },
    ]);
    const [s1, s2, s3, s4, s5] = [
      await seedService(tenantA),
      await seedService(tenantA),
      await seedService(tenantA),
      await seedService(tenantA),
      await seedService(tenantA),
    ];
    const results = await (createExternalEntityMappings as any)(
      { user_id: 'u' },
      { tenant: tenantA },
      [
        bulkRow(s1, '201', 'item'),
        bulkRow(s2, '201', 'item'),
        bulkRow(s3, '200', 'account'),
        bulkRow(s4, '200', 'account'),
        bulkRow(s5, '200', 'item'),
      ]
    );
    // s2 collides with s1 on the same item; accounts are shareable; item:200
    // and account:200 coexist.
    expect(results.map((r: any) => r.ok)).toEqual([true, false, true, true, true]);
    expect(results[1].error).toMatch(/Xero item is already mapped to another service/);
  });

  it('commits only the valid row, and its audit entry, from a mixed QuickBooks batch', async () => {
    const [valid, ghost] = [await seedService(tenantA), await seedService(tenantA)];
    const qboRow = (serviceId: string, item: string) => ({
      integration_type: 'quickbooks_online',
      alga_entity_type: 'service',
      alga_entity_id: serviceId,
      external_entity_id: item,
      external_realm_id: realmA,
    });
    await seedMapping({ alga_entity_id: serviceA, external_entity_id: '801' });
    qboQueryMock.mockResolvedValue([{ Id: '800' }, { Id: '802' }]);

    const results = await (createExternalEntityMappings as any)(
      { user_id: 'u' },
      { tenant: tenantA },
      [qboRow(valid, '800'), qboRow(ghost, '999'), qboRow(serviceA, '802')]
    );

    expect(results.map((r: any) => r.ok)).toEqual([true, false, false]);
    expect(results[1].error).toBe('QuickBooks Item 999 does not exist in the connected company.');
    expect(results[2].error).toMatch(/A mapping already exists for this entity/);
    const rows = await db('tenant_external_entity_mappings').where({ tenant: tenantA });
    expect(rows.map((r: any) => [r.alga_entity_id, r.external_entity_id]).sort()).toEqual(
      [[valid, '800'], [serviceA, '801']].sort()
    );
    const audits = await db('audit_logs').where({ tenant: tenantA, operation: 'CREATE' });
    expect(audits.map((audit: any) => audit.record_id)).toEqual([results[0].mapping.id]);
  });

  it('maps each unique-index violation to its own message', async () => {
    const target = uuidv4();
    const svc1 = await seedClient(tenantA);
    const svc2 = await seedClient(tenantA);
    const make = (alga: string, external: string) => ({
      integration_type: 'quickbooks_online',
      alga_entity_type: 'client',
      alga_entity_id: alga,
      external_entity_id: external,
      external_realm_id: realmA,
    });
    const first = await (createExternalEntityMapping as any)({ user_id: 'u' }, { tenant: tenantA }, make(svc1, target));
    expect(first).not.toHaveProperty('actionError');

    // Same target, different entity: idx_unique_external_mapping.
    const sameTarget = await (createExternalEntityMapping as any)({ user_id: 'u' }, { tenant: tenantA }, make(svc2, target));
    expect(sameTarget.actionError).toMatch(/target is already mapped to another entity/);
    expect(sameTarget.messageKey).toBe('msp/integrations:errors.mappings.duplicateTarget');

    // Same entity, different target: idx_unique_alga_mapping.
    const sameEntity = await (createExternalEntityMapping as any)({ user_id: 'u' }, { tenant: tenantA }, make(svc1, uuidv4()));
    expect(sameEntity.actionError).toMatch(/A mapping already exists for this entity/);
  });
});

describe('invoice discount mapping configuration', () => {
  it.each(['quickbooks_online', 'xero', 'quickbooks_csv', 'xero_csv', 'quickbooks_desktop'])('creates, reads, edits and removes the tenant-scoped %s mapping', async (provider) => {
    const realm = provider === 'quickbooks_online' ? realmA : provider === 'xero' ? xeroRealm : null;
    const external = provider === 'xero' ? '200' : 'Discount account';
    const user = { user_id: 'u' };
    const context = { tenant: tenantA };
    const result = await (createExternalEntityMapping as any)(user, context, {
      integration_type: provider, alga_entity_type: DISCOUNT_MAPPING_ENTITY_TYPE, alga_entity_id: AUTOMATIC_DISCOUNT_MAPPING_ID,
      external_entity_id: external, external_realm_id: realm,
      ...(provider === 'xero' ? { metadata: { xeroTargetKind: 'account' } } : {}),
    });
    expect(result.id).toBeTruthy();
    expect(await db('tenant_external_entity_mappings').where({ tenant: tenantB, alga_entity_type: 'discount' })).toHaveLength(0);
    if (provider === 'quickbooks_online') expect(qboReadMock).toHaveBeenCalledWith('Item', external);
    if (provider === 'xero') expect(xeroListAccountsMock).toHaveBeenCalled();
    const read = await (getExternalEntityMappings as any)(user, context, { integrationType: provider, algaEntityType: 'discount', externalRealmId: realm });
    expect(read).toHaveLength(1);
    const updated = await (updateExternalEntityMapping as any)(user, context, result.id, { external_entity_id: external });
    expect(updated.external_entity_id).toBe(external);
    await (deleteExternalEntityMapping as any)(user, context, result.id);
    expect(await (getExternalEntityMappings as any)(user, context, { integrationType: provider, algaEntityType: 'discount', externalRealmId: realm })).toHaveLength(0);
  });

  it('rejects forged discount identities and unmappable Xero accounts', async () => {
    for (const input of [
      { alga_entity_id: uuidv4(), external_entity_id: '200' },
      { alga_entity_id: AUTOMATIC_DISCOUNT_MAPPING_ID, external_entity_id: '090' },
      { alga_entity_id: AUTOMATIC_DISCOUNT_MAPPING_ID, external_entity_id: '299' },
    ]) {
      const result = await (createExternalEntityMapping as any)({ user_id: 'u' }, { tenant: tenantA }, {
        integration_type: 'xero', alga_entity_type: DISCOUNT_MAPPING_ENTITY_TYPE, external_realm_id: xeroRealm,
        metadata: { xeroTargetKind: 'account' }, ...input,
      });
      expect(result.actionError).toBeTruthy();
    }
    expect(await db('tenant_external_entity_mappings').where({ tenant: tenantA, alga_entity_type: 'discount' })).toHaveLength(0);
  });
});

describe('provider tax mapping ownership acceptance', () => {
  it('persists the single provider tax mapping without a tax_regions row and shares QBO TAX target with a region', async () => {
    await setAutomatedSalesTaxRealms(tenantA, [realmA]);
    const user = { user_id: 'u' };
    const context = { tenant: tenantA };

    const regionMapping = await (createExternalEntityMapping as any)(user, context, {
      integration_type: 'quickbooks_online',
      alga_entity_type: PROVIDER_TAX_MAPPING_ENTITY_TYPE,
      alga_entity_id: taxRegionA,
      external_entity_id: 'TAX',
      external_realm_id: realmA,
    });
    expect(regionMapping.id).toBeTruthy();

    const providerMapping = await (createExternalEntityMapping as any)(user, context, {
      integration_type: 'quickbooks_online',
      alga_entity_type: PROVIDER_TAX_MAPPING_ENTITY_TYPE,
      alga_entity_id: PROVIDER_TAX_MAPPING_ID,
      external_entity_id: 'TAX',
      external_realm_id: realmA,
    });
    expect(providerMapping.id).toBeTruthy();

    const xeroProviderMapping = await (createExternalEntityMapping as any)(user, context, {
      integration_type: 'xero',
      alga_entity_type: PROVIDER_TAX_MAPPING_ENTITY_TYPE,
      alga_entity_id: PROVIDER_TAX_MAPPING_ID,
      external_entity_id: 'OUTPUT2',
      external_realm_id: xeroRealm,
    });
    expect(xeroProviderMapping.id).toBeTruthy();

    await (deleteExternalEntityMapping as any)(user, context, providerMapping.id);
    await (deleteExternalEntityMapping as any)(user, context, regionMapping.id);
    await (deleteExternalEntityMapping as any)(user, context, xeroProviderMapping.id);
  });
});


/**
 * Ticket alga-2026-0002899. Several QBO services (and the automatic discount)
 * may route through one QBO item; every other QBO target stays one-to-one.
 */
describe('QuickBooks Online items are shareable across services', () => {
  const ctx = { user_id: 'u' };
  const tenant = { tenant: tenantA };
  const mapping = (algaId: string, item: string, extra: Record<string, unknown> = {}) => ({
    integration_type: 'quickbooks_online',
    alga_entity_type: 'service',
    alga_entity_id: algaId,
    external_entity_id: item,
    external_realm_id: realmA,
    ...extra,
  });
  const create = (m: Record<string, unknown>) => (createExternalEntityMapping as any)(ctx, tenant, m);
  const update = (id: string, patch: Record<string, unknown>) =>
    (updateExternalEntityMapping as any)(ctx, tenant, id, patch);
  const unlink = (id: string) => (deleteExternalEntityMapping as any)(ctx, tenant, id);
  const live = (item: string) =>
    db('tenant_external_entity_mappings').where({
      tenant: tenantA,
      integration_type: 'quickbooks_online',
      alga_entity_type: 'service',
      external_entity_id: item,
      external_realm_id: realmA,
    }).whereNull('deleted_at');

  it('single create: two services save to one item, each with its own CREATE audit', async () => {
    const other = await seedService(tenantA);
    const first = await create(mapping(serviceA, 'item-shared'));
    const second = await create(mapping(other, 'item-shared'));

    expect(first).not.toHaveProperty('actionError');
    expect(second).not.toHaveProperty('actionError');
    expect(await live('item-shared')).toHaveLength(2);
    const audits = await db('audit_logs').where({ tenant: tenantA, operation: 'CREATE' });
    expect(audits).toHaveLength(2);
  });

  it('bulk create: both rows succeed against one item', async () => {
    const other = await seedService(tenantA);
    const results = await (createExternalEntityMappings as any)(ctx, tenant, [
      mapping(serviceA, '700'),
      mapping(other, '700'),
    ]);
    expect(results.map((r: any) => r.ok)).toEqual([true, true]);
    expect(await live('700')).toHaveLength(2);
    expect(qboQueryMock).toHaveBeenCalledTimes(1);
    expect(qboReadMock).not.toHaveBeenCalled();
  });

  it('edit: retargeting a service onto an item another service holds succeeds', async () => {
    const other = await seedService(tenantA);
    await create(mapping(serviceA, 'item-held'));
    const b = await create(mapping(other, 'item-other'));

    const result = await update(b.id, { external_entity_id: 'item-held' });

    expect(result).toMatchObject({ id: b.id, external_entity_id: 'item-held' });
    expect(await live('item-held')).toHaveLength(2);
  });

  it('relink: a tombstoned service can relink onto an item another service holds', async () => {
    const other = await seedService(tenantA);
    await create(mapping(serviceA, 'item-held'));
    const b = await create(mapping(other, 'item-old'));
    await unlink(b.id);

    const relinked = await create(mapping(other, 'item-held'));

    expect(relinked.id).toBe(b.id);
    expect(await live('item-held')).toHaveLength(2);
  });

  it('shares the automatic-discount mapping with a service on one item', async () => {
    await create(mapping(serviceA, 'item-discount'));
    const result = await create(
      mapping(AUTOMATIC_DISCOUNT_MAPPING_ID, 'item-discount', { alga_entity_type: DISCOUNT_MAPPING_ENTITY_TYPE })
    );
    expect(result).not.toHaveProperty('actionError');
  });

  it('unlinking one service leaves the other live and resolvable on the item', async () => {
    const other = await seedService(tenantA);
    const a = await create(mapping(serviceA, 'item-shared'));
    const b = await create(mapping(other, 'item-shared'));

    expect(await unlink(a.id)).toEqual({ success: true });

    const remaining = await live('item-shared');
    expect(remaining.map((r: any) => r.id)).toEqual([b.id]);
    const tomb = await db('tenant_external_entity_mappings').where({ id: a.id }).first();
    expect(tomb.deleted_at).not.toBeNull();
  });

  it('still allows only one live mapping per service', async () => {
    await create(mapping(serviceA, 'item-1'));
    const again = await create(mapping(serviceA, 'item-2'));
    expect(again.actionError).toMatch(/A mapping already exists for this entity/);
    expect(again.messageKey).toBe('msp/integrations:errors.mappings.duplicate');
    expect(await db('tenant_external_entity_mappings').where({ tenant: tenantA, alga_entity_id: serviceA })).toHaveLength(1);
  });

  it('keeps customers one-to-one: the second client is rejected with the target error and adds nothing', async () => {
    const otherClient = await seedClient(tenantA);
    await create(mapping(clientA, 'cust-1', { alga_entity_type: 'client' }));
    const auditsBefore = await db('audit_logs').where({ tenant: tenantA, operation: 'CREATE' });

    const result = await create(mapping(otherClient, 'cust-1', { alga_entity_type: 'client' }));

    expect(result.actionError).toMatch(/target is already mapped to another entity/);
    expect(result.messageKey).toBe('msp/integrations:errors.mappings.duplicateTarget');
    expect(
      await db('tenant_external_entity_mappings').where({ tenant: tenantA, external_entity_id: 'cust-1' })
    ).toHaveLength(1);
    expect(await db('audit_logs').where({ tenant: tenantA, operation: 'CREATE' })).toHaveLength(auditsBefore.length);
  });

  it('keeps tenants and realms isolated', async () => {
    await create(mapping(serviceA, 'item-iso'));
    const otherRealm = `realm-${uuidv4()}`;
    vi.mocked(getStoredQboCredentialsMap).mockResolvedValue({
      [realmA]: { realmId: realmA },
      [otherRealm]: { realmId: otherRealm },
    } as any);
    const sameServiceOtherRealm = await create(mapping(serviceA, 'item-iso', { external_realm_id: otherRealm }));
    expect(sameServiceOtherRealm).not.toHaveProperty('actionError');
    expect(await live('item-iso')).toHaveLength(1);
  });

  it('serialises concurrent saves to one item: every writer succeeds, none is lost', async () => {
    const services = await Promise.all([seedService(tenantA), seedService(tenantA), seedService(tenantA)]);
    const results = await Promise.all(services.map((id) => create(mapping(id, 'item-race'))));
    expect(results.every((r: any) => !('actionError' in r))).toBe(true);
    expect(await live('item-race')).toHaveLength(3);
  });
});
