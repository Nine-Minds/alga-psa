import { randomUUID } from 'node:crypto';
import knex, { type Knex } from 'knex';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import {
  createInventoryTestTenant,
  getInventoryTestDatabaseConnection,
} from '../../../inventory/src/test-utils/inventoryTestDatabase';
import { updateProjectClientQuickView } from './projectActions';

const state = vi.hoisted(() => ({
  tenant: '',
  user: { user_id: '', user_type: 'internal', roles: [], tenant: '' },
  hideBilling: false,
  afterNextTransaction: undefined as (() => Promise<void>) | undefined,
}));

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    createTenantKnex: async () => ({ knex: actionDb, tenant: state.tenant }),
    withTransaction: async (db: Knex, run: (trx: Knex.Transaction) => Promise<unknown>) => {
      const afterCommit = state.afterNextTransaction;
      state.afterNextTransaction = undefined;
      const result = await actual.withTransaction(db, run);
      await afterCommit?.();
      return result;
    },
  };
});
vi.mock('@alga-psa/auth', () => {
  const wrap = (run: Function) => (...args: unknown[]) => run(state.user, { tenant: state.tenant }, ...args);
  return { withAuth: wrap, withOptionalAuth: wrap, hasPermission: async () => true };
});
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: async () => true }));
vi.mock('@alga-psa/authorization/clientReadAuthorization', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/authorization/clientReadAuthorization')>();
  return {
    ...actual,
    createClientAccessDecider: async (...args: Parameters<typeof actual.createClientAccessDecider>) => {
      const decide = await actual.createClientAccessDecider(...args);
      return async (client: Parameters<typeof decide>[0]) => {
        const decision = await decide(client);
        return state.hideBilling
          ? { ...decision, redactedFields: [...decision.redactedFields, 'billing_contact_id', 'billing_email'] }
          : decision;
      };
    },
  };
});
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishEvent: vi.fn(), publishWorkflowEvent: vi.fn() }));
vi.mock('@alga-psa/storage', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/storage')>(),
  getEntityImageUrl: async () => null,
}));

let actionDb: Knex;
let otherDb: Knex;
let clientId: string;
let projectId: string;
let previousContact: string;
let newContact: string;

const previousEmail = 'old-billing@example.invalid';
const newEmail = 'new-billing@example.invalid';

beforeAll(async () => {
  const connection = getInventoryTestDatabaseConnection();
  actionDb = knex({ client: 'pg', connection, pool: { min: 0, max: 1 } });
  otherDb = knex({ client: 'pg', connection, pool: { min: 0, max: 1 } });
  state.tenant = await createInventoryTestTenant(actionDb);
  state.user.tenant = state.tenant;
  state.user.user_id = (await actionDb('users').where({ tenant: state.tenant }).first('user_id')).user_id;
  const [action, other] = await Promise.all([
    actionDb.raw('select pg_backend_pid() as pid'),
    otherDb.raw('select pg_backend_pid() as pid'),
  ]);
  expect(action.rows[0].pid).not.toBe(other.rows[0].pid);
});

beforeEach(async () => {
  state.hideBilling = false;
  clientId = randomUUID();
  projectId = randomUUID();
  previousContact = randomUUID();
  newContact = randomUUID();
  const tenant = state.tenant;
  await otherDb.transaction(async (trx) => {
    await trx('clients').insert({ tenant, client_id: clientId, client_name: 'Original name', billing_cycle: 'monthly' });
    await trx('contacts').insert([previousContact, newContact].map((contact_name_id, index) => ({
      tenant, client_id: clientId, contact_name_id, full_name: `Billing contact ${index}`,
      email: `billing-contact-${index}@example.invalid`,
    })));
    await trx('clients').where({ tenant, client_id: clientId }).update({
      billing_contact_id: previousContact, billing_email: previousEmail,
    });
    const { status_id: status } = await trx('statuses').where({ tenant }).first('status_id');
    await trx('projects').insert({
      tenant, project_id: projectId, client_id: clientId, status, project_name: 'Quick View project',
      wbs_code: 'QUICKVIEW', project_number: 'QUICKVIEW',
    });
  });
});

afterEach(async () => {
  state.afterNextTransaction = undefined;
  const tenant = state.tenant;
  await otherDb.transaction(async (trx) => {
    await trx('projects').where({ tenant, project_id: projectId }).delete();
    await trx('clients').where({ tenant, client_id: clientId }).update({ billing_contact_id: null });
    await trx('contacts').where({ tenant, client_id: clientId }).delete();
    await trx('clients').where({ tenant, client_id: clientId }).delete();
  });
});
afterAll(async () => { await Promise.all([actionDb?.destroy(), otherDb?.destroy()]); });

const readClient = () => otherDb('clients').where({ tenant: state.tenant, client_id: clientId })
  .first('client_name', 'billing_contact_id', 'billing_email');

it.each([false, true])('preserves a concurrent billing change on a name-only save with billing hidden %s', async (hidden) => {
  state.hideBilling = hidden;
  // Pause the real save after its authorization/read transaction commits. The
  // independent writer must commit before the action can reach its updater.
  const changeBilling = vi.fn(async () => {
    const updated = await otherDb('clients').where({ tenant: state.tenant, client_id: clientId })
      .update({ billing_contact_id: newContact, billing_email: newEmail });
    expect(updated).toBe(1);
  });
  state.afterNextTransaction = changeBilling;

  const result = await updateProjectClientQuickView(clientId, { client_name: 'Renamed client' }, projectId);
  expect(changeBilling).toHaveBeenCalledOnce();
  expect(await readClient()).toEqual({
    client_name: 'Renamed client', billing_contact_id: newContact, billing_email: newEmail,
  });
  expect(result).toMatchObject({
    client_id: clientId,
    client_name: 'Renamed client',
    billing_contact_id: hidden ? null : newContact,
    billing_email: hidden ? null : newEmail,
  });
});

it('persists an authorized explicit billing change through Quick View', async () => {
  const billing = { billing_contact_id: newContact, billing_email: newEmail };
  const result = await updateProjectClientQuickView(clientId, billing, projectId);
  expect(result).toMatchObject({ client_id: clientId, ...billing });
  expect(await readClient()).toEqual({ client_name: 'Original name', ...billing });
});
