/**
 * The contact create command runs its `contact:create` check in the tenant it was given, with real RBAC.
 *
 * REST services, the migration applier and workflow workers call the command with no ambient tenant context, and
 * a REST context may carry only the user's id. The command must still resolve the actor's roles (and user type)
 * in its own tenant: a permitted actor creates, an actor without the grant or unknown to the tenant is refused.
 * Regression: these callers failed with "tenant context not found" / a blanket permission denial.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { getTenantContext } from '@alga-psa/db';
import { createTestDbConnection } from '../../../../test-utils/dbConfig';
import { createTenant, createUser } from '../../../../test-utils/testDataFactory';
import { grantUserPermissions } from '../../../../test-utils/rbacTestHelpers';

vi.mock('@alga-psa/event-bus/publishers', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  publishEvent: vi.fn(async () => undefined),
  publishWorkflowEvent: vi.fn(async () => undefined),
}));

import { createContactAs } from '@alga-psa/shared/models/contactCreateCommand';

describe('contact create command: RBAC in the command tenant, without ambient tenant context', () => {
  let db: Knex;
  let tenant: string;
  let permittedId = '';
  let unpermittedId = '';
  const mark = uuidv4().slice(0, 8);

  beforeAll(async () => {
    db = await createTestDbConnection();
    tenant = await createTenant(db, `Contact create RBAC ${mark}`);
    permittedId = await createUser(db, tenant, { user_type: 'internal', first_name: 'May', last_name: 'Create' });
    unpermittedId = await createUser(db, tenant, { user_type: 'internal', first_name: 'Mayn', last_name: 'Ot' });
    await grantUserPermissions(db, tenant, permittedId, [{ resource: 'contact', action: 'create' }]);
  }, 900_000);

  afterAll(async () => {
    if (!db) return;
    await db('contacts').where({ tenant }).del().catch(() => undefined);
    await db.destroy();
  }, 120_000);

  const create = (actor: Record<string, unknown>, email: string) =>
    db.transaction((trx) =>
      createContactAs(trx, { tenant, actor: actor as any, input: { full_name: `Rbac ${email}`, email } }),
    );

  it('creates for an id-only actor holding contact:create, outside any tenant context', async () => {
    expect(getTenantContext()).toBeUndefined();
    const email = `id-only-${mark}@example.com`;

    const created = await create({ user_id: permittedId }, email);

    expect(created.email).toBe(email);
    expect(Number(((await db('contacts').where({ tenant, email }).count('* as n').first()) as any).n)).toBe(1);
  });

  it('creates for a full actor without a tenant on it, outside any tenant context', async () => {
    const email = `full-${mark}@example.com`;
    const created = await create({ user_id: permittedId, user_type: 'internal' }, email);
    expect(created.email).toBe(email);
  });

  it('refuses an actor of this tenant without contact:create, and writes nothing', async () => {
    const email = `refused-${mark}@example.com`;
    await expect(create({ user_id: unpermittedId }, email)).rejects.toThrow('Permission denied: Cannot create contacts');
    await expect(create({ user_id: unpermittedId, user_type: 'internal' }, email)).rejects.toThrow('Permission denied');
    expect(await db('contacts').where({ tenant, email }).first()).toBeUndefined();
  });

  it('refuses an id that is not a user of this tenant', async () => {
    const email = `unknown-${mark}@example.com`;
    await expect(create({ user_id: uuidv4() }, email)).rejects.toThrow('Permission denied');
    expect(await db('contacts').where({ tenant, email }).first()).toBeUndefined();
  });
});
