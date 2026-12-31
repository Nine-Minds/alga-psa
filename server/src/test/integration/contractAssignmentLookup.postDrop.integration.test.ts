import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';

import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { ensureFixtureTenant } from '../../../test-utils/perSeatFixtures';
import { setupCommonMocks } from '../../../test-utils/testMocks';

let db: Knex;
let tenantId: string;
let userId: string;

let getContractAssignmentsAction: typeof import('@alga-psa/billing/actions/contractActions').getContractAssignments;
let getContractSummaryAction: typeof import('@alga-psa/billing/actions/contractActions').getContractSummary;

vi.mock('server/src/lib/db', async () => {
  const actual = await vi.importActual<typeof import('server/src/lib/db')>('server/src/lib/db');
  return {
    ...actual,
    createTenantKnex: vi.fn(async () => ({ knex: db, tenant: tenantId })),
    getCurrentTenantId: vi.fn(async () => tenantId ?? null),
    runWithTenant: vi.fn(async (_tenant: string, fn: () => Promise<any>) => fn()),
  };
});

vi.mock('@alga-psa/db', async () => {
  const actual = await vi.importActual<typeof import('@alga-psa/db')>('@alga-psa/db');
  return {
    ...actual,
    createTenantKnex: vi.fn(async () => ({ knex: db, tenant: tenantId })),
    getConnection: vi.fn(async () => db),
    withTransaction: vi.fn(async (knexOrTrx: Knex, callback: (trx: Knex.Transaction) => Promise<unknown>) =>
      callback(knexOrTrx as unknown as Knex.Transaction),
    ),
    requireTenantId: vi.fn(async () => tenantId),
    runWithTenant: vi.fn(async (_tenant: string, fn: () => Promise<any>) => fn()),
  };
});

vi.mock('server/src/lib/tenant', () => ({
  getTenantForCurrentRequest: vi.fn(async () => tenantId ?? null),
  getTenantFromHeaders: vi.fn(() => tenantId ?? null),
}));

vi.mock('@alga-psa/auth/withAuth', () => ({
  withAuth:
    (fn: (...args: any[]) => any) =>
    (...args: any[]) =>
      fn(
        {
          user_id: userId,
          tenant: tenantId,
          user_type: 'internal',
          roles: [{ role_name: 'Admin' }],
        },
        { tenant: tenantId },
        ...args,
      ),
}));

vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: vi.fn(() => true),
}));

const templateOptions = { includeTemplateAssignments: true };

async function createTemplate() {
  const templateId = uuidv4();
  await db('contract_templates').insert({
    tenant: tenantId,
    template_id: templateId,
    template_name: `Assignment Template ${templateId}`,
    currency_code: 'USD',
  });
  return templateId;
}

async function createClient(tenant: string) {
  const clientId = uuidv4();
  await db('clients').insert({
    tenant,
    client_id: clientId,
    client_name: `Assignment Client ${clientId}`,
  });
  return clientId;
}

async function createContract(tenant: string, contractId = uuidv4()) {
  await db('contracts').insert({
    tenant,
    contract_id: contractId,
    contract_name: `Live Contract ${contractId}`,
    currency_code: 'GBP',
    status: 'active',
    is_template: false,
  });
  return contractId;
}

async function createAssignment({
  tenant = tenantId,
  clientId,
  contractId,
  templateId,
  startDate = '2025-01-01',
  isActive = true,
}: {
  tenant?: string;
  clientId: string;
  contractId: string;
  templateId?: string;
  startDate?: string;
  isActive?: boolean;
}) {
  const assignmentId = uuidv4();
  await db('client_contracts').insert({
    tenant,
    client_id: clientId,
    contract_id: contractId,
    client_contract_id: assignmentId,
    template_contract_id: templateId,
    start_date: startDate,
    is_active: isActive,
    po_required: true,
    po_number: 'PO-1',
  });
  return assignmentId;
}

describe('Contract assignment lookup post-drop integration', () => {
  beforeAll(async () => {
    process.env.APP_ENV = process.env.APP_ENV || 'test';
    db = await createTestDbConnection({ runSeeds: false });
    tenantId = await ensureFixtureTenant(db);
    userId = uuidv4();

    setupCommonMocks({
      tenantId,
      userId,
      permissionCheck: () => true,
    });

    ({
      getContractAssignments: getContractAssignmentsAction,
      getContractSummary: getContractSummaryAction,
    } = await import('@alga-psa/billing/actions/contractActions'));
  }, 180_000);

  afterAll(async () => {
    await db?.destroy();
  });

  it('returns four linked live assignments for one client in start-date order, with matching totals', async () => {
    const templateId = await createTemplate();
    const clientId = await createClient(tenantId);
    const assignments = [];
    for (const startDate of ['2025-04-01', '2025-03-01', '2025-02-01', '2025-01-01']) {
      const contractId = await createContract(tenantId);
      const id = await createAssignment({ clientId, contractId, templateId, startDate });
      assignments.unshift(expect.objectContaining({
        client_contract_id: id,
        client_id: clientId,
        assignment_status: 'active',
        currency_code: 'GBP',
        po_number: 'PO-1',
      }));
    }

    await createAssignment({ clientId, contractId: await createContract(tenantId) });

    const otherTenant = await ensureFixtureTenant(db);
    const otherClient = await createClient(otherTenant);
    await createAssignment({
      tenant: otherTenant,
      clientId: otherClient,
      contractId: await createContract(otherTenant, templateId),
      templateId,
    });
    await createAssignment({
      tenant: otherTenant,
      clientId: otherClient,
      contractId: await createContract(otherTenant),
      templateId,
    });

    expect(await getContractAssignmentsAction(templateId)).toEqual([]);
    expect(await getContractSummaryAction(templateId)).toMatchObject({ totalClientAssignments: 0 });
    expect(await getContractAssignmentsAction(templateId, templateOptions)).toEqual(assignments);
    expect(await getContractSummaryAction(templateId, templateOptions)).toMatchObject({
      totalClientAssignments: 4,
      activeClientCount: 1,
      poRequiredCount: 4,
    });
  });

  it('counts direct and overlapping matches once and defaults to direct-only live reads', async () => {
    const templateId = await createTemplate();
    await createContract(tenantId, templateId);
    const clientId = await createClient(tenantId);
    const overlapId = await createAssignment({
      clientId, contractId: templateId, templateId, startDate: '2025-02-01',
    });
    const assignment = (id: string) => expect.objectContaining({ client_contract_id: id });

    expect(await getContractAssignmentsAction(templateId, templateOptions)).toEqual([assignment(overlapId)]);
    expect(await getContractSummaryAction(templateId, templateOptions)).toMatchObject({
      totalClientAssignments: 1,
      activeClientCount: 1,
    });

    const directId = await createAssignment({ clientId, contractId: templateId });
    const liveContractId = await createContract(tenantId);
    const linkedId = await createAssignment({
      clientId, contractId: liveContractId, templateId, startDate: '2025-03-01',
    });
    const inactiveId = await createAssignment({
      clientId: await createClient(tenantId),
      contractId: await createContract(tenantId),
      templateId,
      startDate: '2025-04-01',
      isActive: false,
    });

    expect(await getContractAssignmentsAction(templateId, templateOptions)).toEqual([
      assignment(directId), assignment(overlapId), assignment(linkedId), assignment(inactiveId),
    ]);
    expect(await getContractSummaryAction(templateId, templateOptions)).toMatchObject({
      totalClientAssignments: 4,
      activeClientCount: 1,
    });

    expect(await getContractAssignmentsAction(templateId)).toEqual([
      assignment(directId), assignment(overlapId),
    ]);
    expect(await getContractSummaryAction(templateId)).toMatchObject({
      totalClientAssignments: 2,
      activeClientCount: 2,
    });
    expect(await getContractAssignmentsAction(liveContractId)).toEqual([assignment(linkedId)]);
    expect(await getContractSummaryAction(liveContractId)).toMatchObject({ totalClientAssignments: 1 });
  });

  it('preserves template line counts and returns zero assignments for an unused template', async () => {
    const templateId = await createTemplate();
    await db('contract_template_lines').insert({
      tenant: tenantId,
      template_id: templateId,
      template_line_name: 'Template Summary Line',
      billing_frequency: 'monthly',
      line_type: 'Fixed',
      is_active: true,
    });

    expect(await getContractAssignmentsAction(templateId, templateOptions)).toEqual([]);
    expect(await getContractSummaryAction(templateId, templateOptions)).toMatchObject({
      contractLineCount: 1,
      totalClientAssignments: 0,
      activeClientCount: 0,
      poRequiredCount: 0,
    });
  });
});
