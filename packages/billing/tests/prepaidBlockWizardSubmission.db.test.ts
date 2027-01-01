import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import knexLib from 'knex';
import type { Knex } from 'knex';

// Guarded DB tests for the wizard submission path (plan section 7, "Contract wizard" and
// "Templates"): `prepaid_block_lines` creates one extra Hourly line per entry plus its block config
// (client wizard: validated and issuance-synced; template wizard: currency-neutral config). Run with
// HOUR_BLOCK_DB_TESTS=1 (see prepaidBlockConfigActions.db.test.ts for the env vars).
const enabled = process.env.HOUR_BLOCK_DB_TESTS === '1';

const connection = {
  host: process.env.HOUR_BLOCK_DB_HOST || '127.0.0.1',
  port: Number(process.env.HOUR_BLOCK_DB_PORT || 6472),
  user: process.env.HOUR_BLOCK_DB_USER || 'app_user',
  password: process.env.HOUR_BLOCK_DB_PASSWORD || '',
  database: process.env.HOUR_BLOCK_DB_NAME || 'server',
};

const hoisted = vi.hoisted(() => {
  const state = { db: null as any, tenant: '', userId: '00000000-0000-4000-8000-0000000000a1' };
  const withAuthMock = (fn: any) => async (...args: any[]) => {
    const { runWithTenant } = await import('@alga-psa/db');
    // `tenant` on the principal is what the contract-authoring gate compares
    // against the action's tenant; a real session always carries it.
    return runWithTenant(state.tenant, () => fn(
      { user_id: state.userId, tenant: state.tenant, user_type: 'internal', roles: [] },
      { tenant: state.tenant },
      ...args,
    ));
  };
  return Object.assign(state, { withAuthMock });
});
vi.mock('@alga-psa/auth', () => ({ withAuth: hoisted.withAuthMock, getSession: vi.fn(async () => null) }));
vi.mock('@alga-psa/auth/withAuth', () => ({ withAuth: hoisted.withAuthMock }));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: vi.fn(async () => true) }));
vi.mock('@alga-psa/db', async () => {
  const actual = await vi.importActual<any>('@alga-psa/db');
  return { ...actual, createTenantKnex: vi.fn(async () => ({ knex: hoisted.db, tenant: hoisted.tenant })) };
});

// The wizard publishes CONTRACT_CREATED after commit. Publishing is not what
// these tests prove, and an unreachable Redis would hang every submission.
vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishWorkflowEvent: vi.fn(async () => undefined),
  publishEvent: vi.fn(async () => undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));

import { getContractMonthlyFixedValuesByContract } from '../../../shared/billingClients/contractMonthlyValue';
import { contractLineRecurringStreams } from '../../../shared/billingClients/contractLineTimingRule';

const wizard = enabled ? await import('../src/actions/contractWizardActions') : (null as any);

const messageOf = (value: any): string => value?.actionError ?? value?.permissionError ?? '';

describe.runIf(enabled)('Prepaid Block lines in the contract and template wizards', () => {
  let db: Knex;
  let tenant: string;
  let clientId: string;
  let svcA: string;
  let svcB: string;
  let svcProduct: string;
  let svcFixed: string;
  const contractIds: string[] = [];
  const templateIds: string[] = [];

  const block = {
    block_minutes: 2400, block_price: 440000, expiry_months: 12, trigger_on_expiry: true, replenishment_tier: 'draft' as const,
  };

  beforeAll(async () => {
    process.env.E2E_AUTH_BYPASS = 'true';
    db = knexLib({ client: 'pg', connection, pool: { min: 0, max: 4 } });
    hoisted.db = db;
    tenant = uuidv4();
    hoisted.tenant = tenant;
    clientId = uuidv4();
    svcA = uuidv4(); svcB = uuidv4(); svcProduct = uuidv4(); svcFixed = uuidv4();
    const typeId = uuidv4();
    await db('tenants').insert({ tenant, client_name: 'PBW Tenant', email: 'pbw@test.local', billing_source: 'test' });
    await db('clients').insert({ tenant, client_id: clientId, client_name: 'PBW Client', default_currency_code: 'EUR' });
    await db('service_types').insert({ id: typeId, tenant, name: 'PBW Type', is_active: true, order_number: 1 });
    for (const [id, name, method] of [[svcA, 'Remote Support', 'hourly'], [svcB, 'Onsite Support', 'hourly'], [svcProduct, 'Router', 'fixed'], [svcFixed, 'Managed Services', 'fixed']] as const) {
      await db('service_catalog').insert({
        service_id: id, tenant, service_name: name, custom_service_type_id: typeId, billing_method: method,
        default_rate: 11000, unit_of_measure: method === 'hourly' ? 'hour' : 'month', category_id: null, tax_rate_id: null,
        item_kind: id === svcProduct ? 'product' : 'service', is_active: true, is_license: false,
      });
    }
  });

  afterAll(async () => {
    if (!db) return;
    for (const table of [
      'contract_line_block_issuances', 'contract_line_prepaid_blocks', 'contract_template_line_prepaid_blocks',
      'contract_line_service_hourly_configs', 'contract_line_service_configuration', 'contract_line_services',
      'contract_template_line_service_hourly_config', 'contract_template_line_service_configuration',
      'contract_template_line_services', 'contract_template_line_fixed_config', 'contract_line_service_fixed_config',
      'contract_line_fixed_config', 'contract_lines', 'contract_template_lines', 'contract_templates',
      'client_contracts', 'contracts', 'service_catalog', 'service_types', 'clients', 'tenants',
    ]) {
      await db(table).where({ tenant }).delete().catch(() => undefined);
    }
    await db.destroy();
  });

  const clientSubmission = (extra: Record<string, unknown>) => ({
    contract_name: `Wizard ${uuidv4().slice(0, 6)}`,
    client_id: clientId,
    start_date: '2026-03-01',
    currency_code: 'EUR',
    enable_proration: false,
    ...extra,
  });

  it('creates one extra Hourly line per entry with its config, rates and a scheduled issuance', async () => {
    const result = await wizard.createClientContractFromWizard(clientSubmission({
      prepaid_block_lines: [
        { name: 'Support block', services: [{ service_id: svcA, hourly_rate: 12000 }, { service_id: svcB, hourly_rate: 9000 }], block: { ...block, sold_as_service_id: svcB } },
        { services: [{ service_id: svcA, hourly_rate: 11000 }], block: { ...block, block_minutes: 90, block_price: 15000, expiry_months: null, trigger_on_expiry: false } },
      ],
    }));
    expect(messageOf(result)).toBe('');
    contractIds.push(result.contract_id);

    const lines = await db('contract_lines').where({ tenant, contract_id: result.contract_id }).orderBy('contract_line_name');
    expect(lines).toHaveLength(2);
    expect(lines.every((l) => l.contract_line_type === 'Hourly')).toBe(true);

    const named = lines.find((l) => l.contract_line_name === 'Support block')!;
    const config = await db('contract_line_prepaid_blocks').where({ tenant, contract_line_id: named.contract_line_id }).first();
    expect(config).toMatchObject({ block_minutes: 2400, expiry_months: 12, trigger_on_expiry: true, sold_as_service_id: svcB, replenishment_tier: 'draft' });
    expect(Number(config.block_price)).toBe(440000);

    const rates = await db('contract_line_service_configuration as c')
      .join('contract_line_service_hourly_configs as h', function () { this.on('c.config_id', 'h.config_id').andOn('c.tenant', 'h.tenant'); })
      .where('c.tenant', tenant).andWhere('c.contract_line_id', named.contract_line_id)
      .select('c.service_id', 'h.hourly_rate');
    expect(Object.fromEntries(rates.map((r) => [r.service_id, Number(r.hourly_rate)]))).toEqual({ [svcA]: 12000, [svcB]: 9000 });

    const other = lines.find((l) => l.contract_line_id !== named.contract_line_id)!;
    expect((await db('contract_line_prepaid_blocks').where({ tenant, contract_line_id: other.contract_line_id }).first()).block_minutes).toBe(90);

    // Issuance sync ran after the assignment: the contract_start issuance is scheduled for the named line.
    const issuances = await db('contract_line_block_issuances').where({ tenant, contract_line_id: named.contract_line_id });
    expect(issuances.map((r) => [r.trigger_kind, r.status])).toEqual([['contract_start', 'scheduled']]);
  });

  it('resumes and rebuilds pool-only Usage with its inherited rate and pool', async () => {
    const submission = clientSubmission({
      usage_services: [{ service_id: svcA, unit_rate: 200 }, { service_id: svcB, unit_rate: 400 }],
    });
    const initial = await wizard.createClientContractFromWizard(submission, { isDraft: true });
    expect(messageOf(initial)).toBe('');
    contractIds.push(initial.contract_id);
    const lineId = initial.contract_line_id;
    const poolId = uuidv4();
    const identity = { tenant, contract_line_id: lineId, service_id: svcB };
    const coverage = await db('contract_line_service_configuration').where(identity).first();
    await db('contract_line_service_configuration').where(identity).update({ usage_pool_only: true, custom_rate: null });
    await db('contract_line_service_usage_config').where({ tenant, config_id: coverage.config_id }).update({ base_rate: null });
    await db('contract_line_buckets').insert({
      tenant, contract_line_id: lineId, bucket_id: poolId, total_minutes: 2, overage_rate: 100,
      billing_period: 'monthly', allow_rollover: false, covers_all_services: false,
    });
    await db('contract_line_bucket_services').insert({ ...identity, bucket_id: poolId, burn_multiplier: 1 });
    const draft = await wizard.getDraftContractForResume(initial.contract_id);
    expect(messageOf(draft)).toBe('');
    expect(draft.usage_services.find((service: { service_id: string }) => service.service_id === svcB))
      .toMatchObject({ unit_rate: undefined, source_contract_line_id: lineId });
    const saved = await wizard.createClientContractFromWizard({
      ...submission, ...draft, contract_id: initial.contract_id,
    }, { isDraft: true });
    expect(messageOf(saved)).toBe('');
    const memberships = await db('contract_line_services')
      .where({ tenant, contract_line_id: saved.contract_line_id }).pluck('service_id');
    expect(memberships.sort()).toEqual([svcA, svcB].sort());
    const repaired = await db('contract_line_service_configuration')
      .where({ ...identity, contract_line_id: saved.contract_line_id }).first();
    expect(repaired).toMatchObject({ configuration_type: 'Usage', usage_pool_only: true, custom_rate: null });
    expect(await db('contract_line_service_usage_config').where({ tenant, config_id: repaired.config_id }).first())
      .toMatchObject({ base_rate: null });
    const pool = await db('contract_line_buckets').where({ tenant, contract_line_id: saved.contract_line_id }).first();
    expect([Number(pool.total_minutes), Number(pool.overage_rate)]).toEqual([2, 100]);
    expect(await db('contract_line_bucket_services').where({ tenant, bucket_id: pool.bucket_id }).pluck('service_id'))
      .toEqual([svcB]);
  });

  it('locks billing before clearing an existing draft and rebuilding its services', async () => {
    const submission = clientSubmission({ hourly_services: [{ service_id: svcA, hourly_rate: 12000 }] });
    const draft = await wizard.createClientContractFromWizard(submission, { isDraft: true });
    expect(messageOf(draft)).toBe('');
    const sql: string[] = [];
    const record = (query: { sql: string }) => { sql.push(query.sql); };
    db.on('query', record);
    try {
      const saved = await wizard.createClientContractFromWizard(
        { ...submission, contract_id: draft.contract_id }, { isDraft: true },
      );
      expect(messageOf(saved)).toBe('');
      expect(saved.contract_id).toBe(draft.contract_id);
      expect(saved.contract_line_id).not.toBe(draft.contract_line_id);
    } finally {
      db.removeListener('query', record);
    }
    const lock = sql.findIndex(statement => statement.includes('pg_advisory_xact_lock'));
    expect(lock).toBeGreaterThanOrEqual(0);
    expect(sql.findIndex(statement => /delete from/i.test(statement))).toBeGreaterThan(lock);
  });

  it('deletes wizard backing rows and preserves an independent unattached snapshot source', async () => {
    const { default: templates } = await import('../src/models/contractTemplate');
    const { ensureTemplateLineSnapshot } = await import('../src/repositories/contractLineRepository');
    const template = await wizard.createContractTemplateFromWizard({
      contract_name: 'Wizard cleanup', billing_frequency: 'monthly', currency_code: 'USD',
      fixed_services: [{ service_id: svcFixed }], hourly_services: [{ service_id: svcA }],
      usage_services: [], enable_proration: false,
      prepaid_block_lines: [{ services: [{ service_id: svcB }], block }],
    });
    expect(messageOf(template)).toBe('');
    expect(template.contract_line_ids).toHaveLength(3);
    // A previously template-only row that has acquired live services must survive.
    const [usedId] = template.contract_line_ids;
    const liveMember = { tenant, contract_line_id: usedId, service_id: svcFixed };
    await db('contract_line_services').insert(liveMember);
    const sourceId = uuidv4();
    await db('contract_lines').insert({
      tenant, contract_line_id: sourceId, contract_line_name: 'Independent source',
      contract_line_type: 'Fixed', billing_frequency: 'monthly', is_custom: true,
    });
    await db.transaction(trx => ensureTemplateLineSnapshot(trx, tenant, template.contract_id, sourceId));
    const lines = () => db('contract_lines').where({ tenant })
      .whereIn('contract_line_id', [...template.contract_line_ids, sourceId]).pluck('contract_line_id');
    expect(await lines()).toHaveLength(4);
    await templates.delete(template.contract_id, tenant);
    expect((await lines()).sort()).toEqual([sourceId, usedId].sort());
    expect(await db('contract_line_services').where(liveMember)).toHaveLength(1);
    expect(await db('contract_template_lines').where({ tenant, template_id: template.contract_id })).toHaveLength(0);
  });

  it.each(['stamped', 'legacy'] as const)('removes %s wizard lines after every original member was replaced', async (origin) => {
    const { default: templates } = await import('../src/models/contractTemplate');
    const { ensureTemplateLineSnapshot, removeContractLine } = await import('../src/repositories/contractLineRepository');
    const { applyContractLineServiceMembershipChangesInTransaction } = await import('../src/lib/billing/contractLineMembership');
    const template = await wizard.createContractTemplateFromWizard({
      contract_name: 'Replaced members', billing_frequency: 'monthly', currency_code: 'USD',
      fixed_services: [], hourly_services: [{ service_id: svcA }], usage_services: [], enable_proration: false,
      prepaid_block_lines: [
        { name: 'Custom block name', services: [{ service_id: svcA }], block },
        { services: [{ service_id: svcA }], block },
      ],
    });
    expect(messageOf(template)).toBe('');
    const templateId = template.contract_id;
    const ids: string[] = template.contract_line_ids;
    expect(ids).toHaveLength(3);
    const header = await db('contract_templates').where({ tenant, template_id: templateId }).first();
    const lines = () => db('contract_lines').where({ tenant });
    expect(await lines().whereIn('contract_line_id', ids).where('created_at', header.created_at)).toHaveLength(3);

    if (origin === 'legacy') {
      // Before the stamp, lines and their block rows carried the transaction's database time.
      const databaseTime = new Date(header.created_at.getTime() - 4).toISOString().replace('Z', '321Z');
      await lines().whereIn('contract_line_id', ids).update({ created_at: databaseTime });
      await db('contract_template_line_prepaid_blocks').where({ tenant })
        .whereIn('template_line_id', ids).update({ created_at: databaseTime });
    }

    // Neither a wizard-like name nor a nearby creation time is ownership on its own.
    const sources = [
      { id: uuidv4(), name: 'Independent - Hourly', created_at: new Date(header.created_at.getTime() - 3_600_000) },
      { id: uuidv4(), name: 'Independent support', created_at: new Date(header.created_at.getTime() + 700) },
    ];
    for (const source of sources) {
      await db('contract_lines').insert({
        tenant, contract_line_id: source.id, contract_line_name: source.name, created_at: source.created_at,
        contract_line_type: 'Hourly', billing_frequency: 'monthly', is_custom: true,
      });
      await db.transaction(trx => ensureTemplateLineSnapshot(trx, tenant, templateId, source.id));
    }

    const user = { user_id: hoisted.userId, tenant, user_type: 'internal', roles: [] } as any;
    const change = (lineId: string, additions: any[], removals: string[]) => db.transaction(trx =>
      applyContractLineServiceMembershipChangesInTransaction(trx, tenant, user, lineId, { additions, removals }));
    for (const id of ids) await change(id, [{ serviceId: svcB }], [svcA]);
    expect(await db('contract_template_line_services').where({ tenant }).whereIn('template_line_id', ids)
      .where('created_at', header.created_at)).toHaveLength(0);

    const remaining = () => lines().whereIn('contract_line_id', [...ids, ...sources.map(({ id }) => id)]).pluck('contract_line_id');
    // Deleting one line must not surface its backing row either.
    const [hourlyId] = ids;
    await change(hourlyId, [], [svcB]);
    await removeContractLine(db, tenant, templateId, hourlyId);
    expect(await remaining()).toHaveLength(4);
    expect(await remaining()).not.toContain(hourlyId);

    await templates.delete(templateId, tenant);
    expect((await remaining()).sort()).toEqual(sources.map(({ id }) => id).sort());
  });

  it('rejects a prepaid block entry whose service has no hourly rate above zero', async () => {
    const result = await wizard.createClientContractFromWizard(clientSubmission({
      prepaid_block_lines: [{ services: [{ service_id: svcA, hourly_rate: 0 }], block }],
    }));
    expect(messageOf(result)).not.toBe('');
    expect(await db('contracts').where({ tenant }).whereIn('contract_name', [result.contract_name ?? '']).first()).toBeUndefined();
  });

  it('rejects a prepaid block entry for a product (non-service) catalog item and rolls the whole submission back', async () => {
    const name = `Rollback ${uuidv4().slice(0, 6)}`;
    const result = await wizard.createClientContractFromWizard(clientSubmission({
      contract_name: name,
      prepaid_block_lines: [{ services: [{ service_id: svcProduct, hourly_rate: 5000 }], block }],
    }));
    expect(messageOf(result)).not.toBe('');
    expect(await db('contracts').where({ tenant, contract_name: name }).first()).toBeUndefined();
  });

  it('drops entries with no services and creates nothing for them', async () => {
    const result = await wizard.createClientContractFromWizard(clientSubmission({
      prepaid_block_lines: [{ services: [], block }],
    }));
    if (result.contract_id) contractIds.push(result.contract_id);
    const count = result.contract_id
      ? await db('contract_line_prepaid_blocks as p').join('contract_lines as l', function () { this.on('p.contract_line_id', 'l.contract_line_id').andOn('p.tenant', 'l.tenant'); })
        .where('l.tenant', tenant).andWhere('l.contract_id', result.contract_id).count('* as n').first()
      : { n: 0 };
    expect(Number(count!.n)).toBe(0);
  });

  it('template wizard stores a currency-neutral config row and clones it into a client contract', async () => {
    const result = await wizard.createContractTemplateFromWizard({
      contract_name: `Tpl ${uuidv4().slice(0, 6)}`,
      billing_frequency: 'monthly',
      currency_code: 'USD',
      enable_proration: false,
      fixed_services: [],
      hourly_services: [],
      usage_services: [],
      prepaid_block_lines: [
        { name: 'Template block', services: [{ service_id: svcA }, { service_id: svcB }], block: { ...block, sold_as_service_id: svcB } },
      ],
    });
    expect(messageOf(result)).toBe('');
    templateIds.push(result.contract_id);

    const templateLine = await db('contract_template_lines').where({ tenant, template_id: result.contract_id }).first();
    expect(templateLine).toMatchObject({ line_type: 'Hourly', template_line_name: 'Template block' });
    const row = await db('contract_template_line_prepaid_blocks').where({ tenant, template_line_id: templateLine.template_line_id }).first();
    expect(row).toMatchObject({ block_minutes: 2400, sold_as_service_id: svcB, expiry_months: 12 });
    expect(Number(row.block_price)).toBe(440000);
    const svcRows = await db('contract_template_line_services').where({ tenant, template_line_id: templateLine.template_line_id });
    expect(svcRows.map((r) => r.service_id).sort()).toEqual([svcA, svcB].sort());
  });
  // Contract-wide timing = advance with a cadence Prepaid Block line: the Hourly block line is
  // arrears-only (timing is per charge, not per line), and its block fee goes in advance through
  // the `prepaid_block` stream. Regression: the wizard used to stamp the contract-wide advance on
  // the block line and the contract failed validation.
  const cadenceBlock = { ...block, issue_mode: 'cadence' as const, block_minutes: 600, block_price: 150000, expiry_months: null, trigger_on_expiry: false };

  it('client wizard: contract-wide advance + cadence block saves; line is arrears, prepaid_block stream is advance', async () => {
    const result = await wizard.createClientContractFromWizard(clientSubmission({
      billing_timing: 'advance',
      billing_frequency: 'monthly',
      prepaid_block_lines: [{ name: 'Cadence block', services: [{ service_id: svcA, hourly_rate: 15000 }], block: cadenceBlock }],
    }));
    expect(messageOf(result)).toBe('');
    contractIds.push(result.contract_id);

    const line = await db('contract_lines').where({ tenant, contract_id: result.contract_id, contract_line_name: 'Cadence block' }).first();
    expect(line.billing_timing).toBe('arrears');
    const config = await db('contract_line_prepaid_blocks').where({ tenant, contract_line_id: line.contract_line_id }).first();
    expect(config.issue_mode).toBe('cadence');
    const streams = contractLineRecurringStreams(line, config);
    expect(streams.map((s) => [s.stream, s.duePosition])).toEqual([['line', 'arrears'], ['prepaid_block', 'advance']]);
  });

  it('template wizard: contract-wide advance + cadence block saves; line is arrears, prepaid_block stream is advance', async () => {
    const result = await wizard.createContractTemplateFromWizard({
      contract_name: `Tpl cadence ${uuidv4().slice(0, 6)}`,
      billing_frequency: 'monthly',
      billing_timing: 'advance',
      currency_code: 'USD',
      enable_proration: false,
      fixed_services: [],
      hourly_services: [],
      usage_services: [],
      prepaid_block_lines: [{ name: 'Tpl cadence block', services: [{ service_id: svcA }], block: cadenceBlock }],
    });
    expect(messageOf(result)).toBe('');
    templateIds.push(result.contract_id);

    const templateLine = await db('contract_template_lines').where({ tenant, template_id: result.contract_id, template_line_name: 'Tpl cadence block' }).first();
    expect(templateLine.billing_timing).toBe('arrears');
    const row = await db('contract_template_line_prepaid_blocks').where({ tenant, template_line_id: templateLine.template_line_id }).first();
    expect(row.issue_mode).toBe('cadence');
    const streams = contractLineRecurringStreams({ contract_line_type: templateLine.line_type, billing_timing: templateLine.billing_timing }, row);
    expect(streams.map((s) => [s.stream, s.duePosition])).toEqual([['line', 'arrears'], ['prepaid_block', 'advance']]);
  });
  it('acceptance contract: the monthly estimate counts the fixed fee and the cadence block fee ($3,000)', async () => {
    const result = await wizard.createClientContractFromWizard(clientSubmission({
      billing_timing: 'advance',
      billing_frequency: 'monthly',
      fixed_lines: [{ line_key: 'fixed-1', billing_frequency: 'monthly', base_rate: 150000, services: [{ service_id: svcFixed, pricing_basis: 'bundle' }] }],
      prepaid_block_lines: [{ name: 'Cadence block', services: [{ service_id: svcA, hourly_rate: 15000 }], block: cadenceBlock }],
    }));
    expect(messageOf(result)).toBe('');
    contractIds.push(result.contract_id);

    const value = (await getContractMonthlyFixedValuesByContract(db, tenant, [result.contract_id])).get(result.contract_id)!;
    expect(value.monthlyValueCents).toBe(300000);
    expect(value.hasCadencePrepaidBlock).toBe(true);
  });

  it('a consumption block adds nothing to the monthly estimate', async () => {
    const result = await wizard.createClientContractFromWizard(clientSubmission({
      prepaid_block_lines: [{ services: [{ service_id: svcA, hourly_rate: 12000 }], block }],
    }));
    contractIds.push(result.contract_id);
    const value = (await getContractMonthlyFixedValuesByContract(db, tenant, [result.contract_id])).get(result.contract_id)!;
    expect(value.monthlyValueCents).toBe(0);
    expect(value.hasCadencePrepaidBlock).toBe(false);
  });
});
