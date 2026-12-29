/**
 * Every place that authors a per-period rate compares its frequency with the
 * cycle the line bills on. The client here bills monthly and its default billing
 * profile quarterly, so a "monthly" rate is the one that would be charged at the
 * wrong interval.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';

import { createTestDbConnection } from '../../../../test-utils/dbConfig';
import { createContractLineFixture, dayFromToday, type ContractLineFixture } from '../../../../test-utils/contractLineFixtures';
import {
  assignContractLineToProfile,
  assignContractToProfile,
  createBillingProfile,
  ensureDefaultBillingProfile,
} from '../../../../test-utils/billingProfileTestHelpers';

const TIMEOUT = 240_000;
const userId = uuidv4();
let db: Knex;
let fixture: ContractLineFixture;
const user = () => ({ user_id: userId, tenant: fixture.tenant, user_type: 'internal', roles: [{ role_name: 'Admin' }] });

vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db')>()),
  createTenantKnex: vi.fn(async () => ({ knex: db, tenant: fixture.tenant })),
  withTransaction: vi.fn(async (knex: Knex, callback: (trx: Knex.Transaction) => Promise<unknown>) =>
    (knex as any).isTransaction ? callback(knex as Knex.Transaction) : knex.transaction(callback)),
  requireTenantId: vi.fn(async () => fixture.tenant),
}));
vi.mock('@alga-psa/auth/withAuth', () => ({
  withAuth: (action: (...args: any[]) => unknown) => (...args: unknown[]) => action(user(), { tenant: fixture.tenant }, ...args),
}));
vi.mock('@alga-psa/auth', async () => {
  const { createAuthModuleMock } = await import('../../../../test-utils/authModuleMock');
  const { withAuth } = await import('@alga-psa/auth/withAuth');
  return { ...createAuthModuleMock(), withAuth, hasPermission: async () => true, localizeActionError: async <T>(result: T) => result };
});
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: vi.fn(async () => true) }));
vi.mock('@alga-psa/authorization/clientScopeAuthorization', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/authorization/clientScopeAuthorization')>()),
  createClientScopeContext: async () => ({ permits: async () => true }),
}));

import { getClientBillingCycleAnchor } from '@alga-psa/billing/actions/billingCycleAnchorActions';
import { getClientBillingScheduleSummaries } from '@alga-psa/billing/actions/billingScheduleActions';
import { getClientByIdForBilling } from '@alga-psa/billing/actions/billingClientsActions';
import { getContractSummary } from '@alga-psa/billing/actions/contractActions';
import { getDetailedContractLines } from '@alga-psa/billing/actions/contractLineMappingActions';
import { copyPresetToContractLine, createCustomContractLine } from '@alga-psa/billing/actions/contractLinePresetActions';
import { updateContractLineInTransaction } from '@alga-psa/billing/lib/billing/contractLineUpdate';
import Quote from '@alga-psa/billing/models/quote';
import QuoteItem from '@alga-psa/billing/models/quoteItem';
import { convertQuoteToDraftContract } from '@alga-psa/billing/services/quoteConversionService';
import { updateBillingProfile } from '@alga-psa/shared/billingClients/billingProfileMutations';
import { getClientBillingProfileCycles } from '@alga-psa/clients/actions/clientBillingProfileActions';
import { ContractLineService } from '@/lib/api/services/ContractLineService';

const table = (name: string) => fixture.table(name) as Knex.QueryBuilder<any, any>;
const refusedFor = (clientBillingCycle: string) =>
  expect.objectContaining({ code: 'CLIENT_CADENCE_FREQUENCY_NOT_ALLOWED', clientBillingCycle });

let clientId: string;
let contractId: string;
let clientContractId: string;
let profileContext: { db: Knex; tenantId: string };

beforeAll(async () => {
  db = await createTestDbConnection();
}, TIMEOUT);

afterAll(async () => {
  vi.restoreAllMocks();
  await db?.destroy();
});

async function profile(name: string, billingCycle: string | null): Promise<string> {
  const profileId = await createBillingProfile(profileContext, clientId, name);
  await table('client_billing_profiles').where({ billing_profile_id: profileId })
    .update({ bills_separately: true, billing_cycle: billingCycle });
  return profileId;
}

beforeEach(async () => {
  fixture = await createContractLineFixture(db);
  profileContext = { db, tenantId: fixture.tenant };
  vi.spyOn(ContractLineService.prototype as any, 'getKnex').mockImplementation(async () => ({ knex: db, tenant: fixture.tenant }));
  await table('users').insert({
    tenant: fixture.tenant, user_id: userId, username: `cycles-${fixture.tenant}`, email: `${fixture.tenant}@example.com`,
    hashed_password: 'x', first_name: 'Billing', last_name: 'Cycle', user_type: 'internal', is_inactive: false,
  });
  clientId = await fixture.client();
  ({ contractId, clientContractId } = await fixture.contract(clientId));
  await ensureDefaultBillingProfile(profileContext, clientId);
  await table('client_billing_profiles').where({ client_id: clientId, is_default: true }).update({ billing_cycle: 'quarterly' });
}, TIMEOUT);

const fixedLine = (overrides: Record<string, unknown> = {}) =>
  fixture.line(contractId, { billing_timing: 'advance', custom_rate: 90_000, billing_frequency: 'quarterly', ...overrides });
const storedFrequency = async (lineId: string) =>
  (await table('contract_lines').where({ contract_line_id: lineId }).first('billing_frequency')).billing_frequency;

describe('a monthly client with a quarterly default billing profile', () => {
  it('lists the profiles that bill on their own cycle beside the client schedule', async () => {
    const siteId = await profile('Site', 'annual');
    await profile('Unknown text', 'net 30');
    await profile('Inherits', null);
    const shared = await profile('Not separate', 'weekly');
    await table('client_billing_profiles').where({ billing_profile_id: shared }).update({ bills_separately: false });
    const archived = await profile('Archived', 'weekly');
    await table('client_billing_profiles').where({ billing_profile_id: archived }).update({ is_active: false });

    expect(await getClientBillingProfileCycles(clientId)).toEqual([
      expect.objectContaining({ isDefault: true, billingCycle: 'quarterly' }),
      { billingProfileId: siteId, name: 'Site', isDefault: false, billingCycle: 'annually' },
    ]);
    expect(await getClientBillingProfileCycles(await fixture.client())).toEqual([]);
  });

  it('names the quarterly cycle wherever a rate is entered or shown', async () => {
    const monthly = await profile('Monthly site', 'monthly');
    expect(await getClientBillingCycleAnchor(clientId)).toMatchObject({ billingCycle: 'monthly' });
    expect(await getClientBillingCycleAnchor(clientId, { contractId })).toMatchObject({
      billingCycle: 'monthly', newLineBillingCycle: 'quarterly',
    });
    expect(await getClientBillingCycleAnchor(clientId, { contractProfileId: monthly })).toMatchObject({ newLineBillingCycle: 'monthly' });
    expect(await getClientByIdForBilling(clientId, { contractProfileId: null }))
      .toMatchObject({ billing_cycle: 'monthly', line_billing_cycle: 'quarterly' });
    expect(await getClientByIdForBilling(clientId, { contractProfileId: monthly })).toMatchObject({ line_billing_cycle: 'monthly' });

    const plainClientId = await fixture.client();
    expect(await getClientBillingScheduleSummaries([clientId, plainClientId])).toMatchObject({
      [clientId]: { billingCycle: 'quarterly' }, [plainClientId]: { billingCycle: 'monthly' },
    });

    const [onDefault, onSite, ownSchedule] = [
      await fixedLine(), await fixedLine({ billing_frequency: 'monthly' }), await fixedLine({ cadence_owner: 'contract', billing_frequency: 'annually' }),
    ];
    await assignContractLineToProfile(profileContext, onSite, monthly);
    const cycles = Object.fromEntries(((await getDetailedContractLines(contractId)) as any[])
      .map((line) => [line.contract_line_id, line.profile_billing_cycle]));
    // For a line on the contract's schedule: the cycle it would get by moving to the client's.
    expect(cycles).toEqual({ [onDefault]: 'quarterly', [onSite]: null, [ownSchedule]: 'quarterly' });
    expect(await getContractSummary(contractId)).toMatchObject({
      billedClientCadenceLineCount: 2, billedProfileCycleLineCount: 1, billedProfileCycles: ['quarterly'],
      billedContractCadenceLineCount: 1, billedContractCadenceFrequencies: ['annually'],
    });
  }, TIMEOUT);

  it('refuses a monthly custom line and preset, and stores a quarterly one', async () => {
    const service_id = await fixture.service();
    const custom = (billing_frequency: string) => createCustomContractLine(contractId, {
      contract_line_name: 'Support', contract_line_type: 'Fixed', billing_frequency, cadence_owner: 'client',
      billing_timing: 'advance', base_rate: 90_000, services: [{ service_id, quantity: 1 }],
    });
    expect(await custom('monthly')).toEqual(refusedFor('quarterly'));
    expect(await storedFrequency(await custom('quarterly') as string)).toBe('quarterly');

    const preset = async (billing_frequency: string) => {
      const preset_id = uuidv4();
      await table('contract_line_presets').insert({
        tenant: fixture.tenant, preset_id, preset_name: `Preset ${billing_frequency}`, contract_line_type: 'Fixed',
        billing_frequency, billing_timing: 'advance', cadence_owner: 'client',
      });
      return copyPresetToContractLine(contractId, preset_id, { base_rate: 90_000 });
    };
    expect(await preset('monthly')).toEqual(refusedFor('quarterly'));
    expect(await storedFrequency(await preset('quarterly') as string)).toBe('quarterly');
  }, TIMEOUT);

  it('refuses to move a line to a monthly rate, and accepts it on a monthly profile', async () => {
    const lineId = await fixedLine();
    const update = (id: string, billing_frequency: string) => db.transaction((trx) =>
      updateContractLineInTransaction(trx, fixture.tenant, id, { billing_frequency } as any));
    await expect(update(lineId, 'monthly')).rejects.toEqual(refusedFor('quarterly'));

    const monthly = await profile('Monthly site', 'monthly');
    const siteLine = await fixedLine({ billing_frequency: 'annually' });
    await assignContractLineToProfile(profileContext, siteLine, monthly);
    await update(siteLine, 'monthly');
    expect(await storedFrequency(siteLine)).toBe('monthly');
  }, TIMEOUT);

  it('judges a REST write by the billing profile the request names', async () => {
    const service = new ContractLineService();
    const context = { tenant: fixture.tenant, userId, user: user() } as any;
    const monthly = await profile('Monthly site', 'monthly');
    const copy = (source: string, billing_profile_id?: string | null) => service.copyPlan({
      source_contract_line_id: source, new_contract_line_name: 'Copy', copy_services: false, copy_configurations: false,
      ...(billing_profile_id === undefined ? {} : { billing_profile_id }),
    } as any, context);

    const quarterlyLine = await fixedLine();
    expect(await storedFrequency((await copy(quarterlyLine)).contract_line_id)).toBe('quarterly');
    await expect(copy(quarterlyLine, monthly)).rejects.toEqual(refusedFor('monthly'));

    const siteLine = await fixedLine({ billing_frequency: 'monthly' });
    await assignContractLineToProfile(profileContext, siteLine, monthly);
    expect(await storedFrequency((await copy(siteLine)).contract_line_id)).toBe('monthly');
    await expect(copy(siteLine, null)).rejects.toEqual(refusedFor('quarterly'));

    // The profile of the contract counts too, and one request may change the profile and the rate together.
    await assignContractToProfile(profileContext, clientContractId, monthly);
    await expect(service.update(quarterlyLine, { billing_frequency: 'annually' } as any, context)).rejects.toEqual(refusedFor('monthly'));
    const yearly = await profile('Yearly site', 'annually');
    await service.update(quarterlyLine, { billing_frequency: 'annually', billing_profile_id: yearly } as any, context);
    expect(await storedFrequency(quarterlyLine)).toBe('annually');
  }, TIMEOUT);

  it('converts a quarterly quote item to a line on the client schedule, and a monthly one to its own', async () => {
    const convert = async (billing_frequency: string) => {
      const quote = await Quote.create(db, fixture.tenant, {
        client_id: clientId, title: `Quote ${billing_frequency}`, quote_date: '2026-01-10T00:00:00.000Z',
        valid_until: '2027-12-31T00:00:00.000Z', status: 'draft', currency_code: 'USD', is_template: false,
        subtotal: 0, discount_total: 0, tax: 0, total_amount: 0,
      } as any);
      await QuoteItem.create(db, fixture.tenant, {
        quote_id: quote.quote_id, service_id: await fixture.service(), description: 'Support', quantity: 1, unit_price: 90_000,
        billing_method: 'fixed', billing_frequency, is_recurring: true, is_optional: false, is_selected: true, is_discount: false, is_taxable: false,
      } as any);
      await table('quotes').where({ quote_id: quote.quote_id }).update({ status: 'accepted' });
      const { contract } = await db.transaction((trx) => convertQuoteToDraftContract(trx, fixture.tenant, quote.quote_id as string, null));
      return table('contract_lines').where({ contract_id: contract!.contract_id }).first('cadence_owner', 'billing_frequency');
    };
    expect(await convert('quarterly')).toEqual({ cadence_owner: 'client', billing_frequency: 'quarterly' });
    expect(await convert('monthly')).toEqual({ cadence_owner: 'contract', billing_frequency: 'monthly' });
  }, TIMEOUT);

  it('relabels the lines a profile change moves, and leaves a mismatch and the other lines alone', async () => {
    const monthly = await profile('Monthly site', 'monthly');
    const [moved, mismatch, elsewhere] = [
      await fixedLine({ start_date: dayFromToday(1) }), await fixedLine({ billing_frequency: 'annually' }), await fixedLine({ billing_frequency: 'monthly' }),
    ];
    await assignContractLineToProfile(profileContext, elsewhere, monthly);
    const defaultProfileId = await ensureDefaultBillingProfile(profileContext, clientId);
    await db.transaction((trx) => updateBillingProfile(trx, fixture.tenant, {
      clientId, billingProfileId: defaultProfileId, settings: { billing_cycle: 'semi-annually' }, actorUserId: null,
    }));
    expect(await Promise.all([moved, mismatch, elsewhere].map(storedFrequency))).toEqual(['semi-annually', 'annually', 'monthly']);
  }, TIMEOUT);
});
