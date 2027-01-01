import { afterEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import knexLib, { type Knex } from 'knex';
import { listWorkflowContractOptionsAction } from '@ee/components/workflow-designer/workflowPickerServerActions';
import { contractRenewalDecisionSource } from '../../../../../packages/jobs/src/lib/dateTriggers/sources/contractRenewalDecision';
import { DATE_TRIGGER_OCCURRENCE_RULES } from '@shared/workflow/runtime/dateTriggerOccurrence';

const enabled = process.env.HOUR_BLOCK_DB_TESTS === '1';
let db: Knex;
let tenant: string;
vi.mock('@alga-psa/auth/withAuth', () => ({
  withAuth: (fn: any) => (...args: any[]) => fn({ user_type: 'internal', tenant }, { tenant }, ...args),
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: vi.fn(async () => true) }));
vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...await importOriginal<any>(), createTenantKnex: async () => ({ knex: db, tenant }),
}));

afterEach(async () => {
  if (!db) return;
  try {
    for (const table of ['client_contracts', 'contracts', 'clients', 'default_billing_settings', 'tenants']) {
      await db(table).where({ tenant }).delete();
    }
  } finally { await db.destroy(); }
});

describe.runIf(enabled)('workflow picker renewal mode matches scheduled events', () => {
  it.each([
    ['manual', true, 'auto', 'auto'],
    ['none', true, 'auto', 'auto'],
    ['auto', false, 'manual', 'auto'],
    ['manual', false, 'auto', 'manual'],
    ['none', false, 'auto', 'none'],
    ['manual', true, null, 'manual'],
  ] as const)('raw %s, inherit %s, default %s resolves to %s', async (raw, inherit, tenantMode, effective) => {
    db = knexLib({ client: 'pg', connection: {
      host: process.env.HOUR_BLOCK_DB_HOST || '127.0.0.1',
      port: Number(process.env.HOUR_BLOCK_DB_PORT || 6472),
      user: process.env.HOUR_BLOCK_DB_USER || 'app_user',
      password: process.env.HOUR_BLOCK_DB_PASSWORD || '',
      database: process.env.HOUR_BLOCK_DB_NAME || 'server',
    } });
    tenant = randomUUID();
    const clientId = randomUUID();
    const contractId = randomUUID();
    const assignmentId = randomUUID();
    await db('tenants').insert({ tenant, client_name: 'Workflow renewal', email: 'workflow-renewal@test.local', billing_source: 'test' });
    await db('clients').insert({ tenant, client_id: clientId, client_name: 'Renewal client' });
    await db('contracts').insert({ tenant, contract_id: contractId, contract_name: 'Renewal contract', is_template: false, status: 'active', is_active: true });
    if (tenantMode) await db('default_billing_settings').insert({ tenant, default_renewal_mode: tenantMode });
    await db('client_contracts').insert({
      tenant, client_contract_id: assignmentId, client_id: clientId, contract_id: contractId, is_active: true,
      start_date: '2026-01-01', end_date: '2026-12-31', decision_due_date: '2026-12-01',
      renewal_cycle_key: 'fixed-term:2026-12-31', renewal_mode: raw, use_tenant_renewal_defaults: inherit,
    });

    const options = await listWorkflowContractOptionsAction();
    expect(options).toHaveLength(1);
    expect(options[0]).toMatchObject({ client_contract_id: assignmentId, renewal_mode: effective });
    const manualRun = DATE_TRIGGER_OCCURRENCE_RULES['contract.renewal_decision'].fromRecord(options[0], '2026-11-25');
    expect(manualRun?.payload.renewalMode).toBe(effective);
    const scheduled = await contractRenewalDecisionSource.findOccurrences(db, tenant, '2026-12-01', '2026-12-01');
    if (effective === 'none') {
      expect(scheduled).toHaveLength(0);
    } else {
      expect(scheduled).toHaveLength(1);
      expect(scheduled[0].payload.renewalMode).toBe(manualRun?.payload.renewalMode);
      expect(scheduled[0].occursOn).toBe(manualRun?.occursOn);
    }
  });
});
