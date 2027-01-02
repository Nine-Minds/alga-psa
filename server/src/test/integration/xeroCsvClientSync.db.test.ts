import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { createRequire } from 'node:module';
import type { Knex } from 'knex';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { describeWithDb } from '../../../test-utils/requireDb';
import { createClient, createTenant, createUser } from '../../../test-utils/testDataFactory';

const dbRef = vi.hoisted(() => ({ db: null as Knex | null }));
const publishWorkflowEventMock = vi.hoisted(() => vi.fn(async () => undefined));

vi.mock('@alga-psa/core/secrets', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  getSecretProviderInstance: async () => ({
    getAppSecret: async () => undefined,
    getTenantSecret: async () => undefined,
  }),
}));

vi.mock('@alga-psa/db', async (importOriginal) => {
  const real = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...real,
    getConnection: async () => dbRef.db!,
    getAdminConnection: async () => dbRef.db!,
    createTenantKnex: async (tenantId?: string | null) => ({
      knex: dbRef.db!,
      tenant: tenantId ?? real.getTenantContext() ?? null,
    }),
  };
});

vi.mock('@alga-psa/event-bus/publishers', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  publishWorkflowEvent: publishWorkflowEventMock,
}));

const require = createRequire(import.meta.url);
const permissionsDir = path.resolve(__dirname, '../../../migrations/utils/permissions');
const { syncPermissionCatalog } = require(path.join(permissionsDir, 'syncPermissionCatalog.cjs'));
const { getDefaultRoles } = require(path.join(permissionsDir, 'roleGrants.cjs'));

const describeDb = await describeWithDb();

describeDb('XeroCsvClientSyncService email matching and duplicate handling (DB)', () => {
  let db: Knex;
  let tenant: string;
  let plainUser: any;
  let billingUser: any;

  const grantRole = (userId: string, roleId: string) =>
    db('user_roles').insert({ tenant, user_id: userId, role_id: roleId });

  const makeRole = async (name: string, grants: Array<[string, string]>) => {
    const roleId = randomUUID();
    await db('roles').insert({
      tenant,
      role_id: roleId,
      role_name: name,
      description: name,
      msp: true,
      client: false,
    });
    for (const [resource, action] of grants) {
      const permission = await db('permissions')
        .where({ tenant, resource, action, msp: true, client: false })
        .first('permission_id');
      await db('role_permissions').insert({
        tenant,
        role_id: roleId,
        permission_id: permission.permission_id,
      });
    }
    return roleId;
  };

  const seedClient = async (
    name: string,
    opts: {
      billingEmail?: string | null;
      defaultLocationEmail?: string | null;
      nonDefaultLocationEmail?: string | null;
      taxIdNumber?: string | null;
    } = {},
  ) => {
    const clientId = await createClient(db, tenant, name);
    await db('clients')
      .where({ tenant, client_id: clientId })
      .update({
        billing_email: opts.billingEmail ?? null,
        tax_id_number: opts.taxIdNumber ?? null,
      });

    if (opts.defaultLocationEmail !== undefined) {
      const existingDefault = await db('client_locations')
        .where({ tenant, client_id: clientId, is_default: true })
        .first();
      if (existingDefault) {
        await db('client_locations')
          .where({ tenant, location_id: existingDefault.location_id })
          .update({ email: opts.defaultLocationEmail });
      } else {
        await db('client_locations').insert({
          tenant,
          location_id: randomUUID(),
          client_id: clientId,
          location_name: 'Main Office',
          address_line1: '100 Main St',
          city: 'Boston',
          country_code: 'US',
          country_name: 'United States',
          email: opts.defaultLocationEmail,
          is_default: true,
          is_billing_address: true,
          is_shipping_address: true,
          is_active: true,
        });
      }
    }

    if (opts.nonDefaultLocationEmail !== undefined) {
      await db('client_locations').insert({
        tenant,
        location_id: randomUUID(),
        client_id: clientId,
        location_name: 'Branch Office',
        address_line1: '200 Branch Ave',
        city: 'Boston',
        country_code: 'US',
        country_name: 'United States',
        email: opts.nonDefaultLocationEmail,
        is_default: false,
        is_billing_address: false,
        is_shipping_address: false,
        is_active: true,
      });
    }

    return clientId;
  };

  beforeAll(async () => {
    db = await createTestDbConnection();
    dbRef.db = db;
    tenant = await createTenant(db, `XeroSync ${randomUUID().slice(0, 8)}`, { productCode: 'psa' });
    await db('roles').insert(
      getDefaultRoles('psa')
        .filter((role: any) => !role.legacy)
        .map((role: any) => ({
          tenant,
          role_id: randomUUID(),
          role_name: role.roleName,
          msp: role.msp,
          client: role.client,
        }))
    );
    await syncPermissionCatalog(db, tenant, 'psa');

    const plainRole = await makeRole('Xero Plain Importer', [
      ['client', 'read'],
      ['client', 'create'],
      ['client', 'update'],
    ]);
    const billingRole = await makeRole('Xero Billing Importer', [
      ['client', 'read'],
      ['client', 'create'],
      ['client', 'update'],
      ['billing', 'read'],
      ['billing', 'update'],
    ]);

    const plainId = await createUser(db, tenant, { user_type: 'internal', username: 'xero.plain' });
    await grantRole(plainId, plainRole);
    plainUser = await db('users').where({ tenant, user_id: plainId }).first();

    const billingId = await createUser(db, tenant, { user_type: 'internal', username: 'xero.billing' });
    await grantRole(billingId, billingRole);
    billingUser = await db('users').where({ tenant, user_id: billingId }).first();
  }, 180_000);

  beforeEach(() => {
    publishWorkflowEventMock.mockClear();
  });

  afterAll(async () => {
    await db?.destroy().catch(() => undefined);
  });

  it('re-imports a contact matched by default location email without billing:update, updating non-billing fields and keeping billing_email null', async () => {
    const { XeroCsvClientSyncService } = await import(
      '../../../../packages/integrations/src/services/xeroCsvClientSyncService'
    );
    const { runWithTenant } = await import('@alga-psa/db');
    const service = new XeroCsvClientSyncService();

    const contactName = `Reimport Plain ${randomUUID().slice(0, 8)}`;
    const email = `plain-${randomUUID().slice(0, 8)}@example.com`;
    const initialCsv = `*ContactName,EmailAddress,TaxNumber,PhoneNumber\n"${contactName}",${email},TAX-1,555-0101\n`;

    const first = await runWithTenant(tenant, () =>
      service.importClients(
        initialCsv,
        { matchBy: 'email', createNewClients: true, updateExistingClients: true },
        plainUser.user_id,
      )
    );
    expect(first.created).toBe(1);
    expect(first.errors).toEqual([]);

    const createdClient = await db('clients').where({ tenant, client_name: contactName }).first();
    const createdLocation = await db('client_locations')
      .where({ tenant, client_id: createdClient.client_id, is_default: true })
      .first();
    expect(createdClient.billing_email).toBeNull();
    expect(createdLocation.email).toBe(email);

    // Re-import with different casing on email and updated non-billing fields
    const reimportCsv = [
      '*ContactName,EmailAddress,TaxNumber,PhoneNumber,POAddressLine1',
      `"${contactName}",  ${email.toUpperCase()}  ,TAX-2,555-0199,42 Harbor Rd`,
    ].join('\n');

    const preview = await runWithTenant(tenant, () =>
      service.previewClientImport(reimportCsv, {
        matchBy: 'email',
        createNewClients: true,
        updateExistingClients: true,
      })
    );
    expect(preview.toUpdate).toBe(1);
    expect(preview.toCreate).toBe(0);
    expect(preview.toSkip).toBe(0);
    expect(preview.warnings).toEqual([]);
    expect(preview.rows[0]).toMatchObject({
      action: 'update',
      matchedClientId: createdClient.client_id,
      matchedClientName: contactName,
    });

    const second = await runWithTenant(tenant, () =>
      service.importClients(
        reimportCsv,
        { matchBy: 'email', createNewClients: true, updateExistingClients: true },
        plainUser.user_id,
      )
    );
    expect(second.errors).toEqual([]);
    expect(second.updated).toBe(1);
    expect(second.created).toBe(0);

    const updatedClient = await db('clients').where({ tenant, client_id: createdClient.client_id }).first();
    const updatedLocation = await db('client_locations')
      .where({ tenant, client_id: createdClient.client_id, is_default: true })
      .first();
    expect(updatedClient.billing_email).toBeNull();
    expect(updatedClient.tax_id_number).toBe('TAX-2');
    expect(updatedLocation.phone).toBe('555-0199');
    expect(updatedLocation.address_line1).toBe('42 Harbor Rd');
  });

  it('re-imports with billing:update and populates billing_email when previously null with default location email set', async () => {
    const { XeroCsvClientSyncService } = await import(
      '../../../../packages/integrations/src/services/xeroCsvClientSyncService'
    );
    const { runWithTenant } = await import('@alga-psa/db');
    const service = new XeroCsvClientSyncService();

    // Case 1: created by plain user (billing_email=null, default location email set), then re-imported by billing user
    const plainCreatedName = `Billing Backfill ${randomUUID().slice(0, 8)}`;
    const backfillEmail = `backfill-${randomUUID().slice(0, 8)}@example.com`;
    const backfillCsv = `*ContactName,EmailAddress,TaxNumber\n"${plainCreatedName}",${backfillEmail},TAX-BF\n`;

    const first = await runWithTenant(tenant, () =>
      service.importClients(
        backfillCsv,
        { matchBy: 'email', createNewClients: true, updateExistingClients: true },
        plainUser.user_id,
      )
    );
    expect(first.created).toBe(1);
    const before = await db('clients').where({ tenant, client_name: plainCreatedName }).first();
    expect(before.billing_email).toBeNull();

    const backfillResult = await runWithTenant(tenant, () =>
      service.importClients(
        `*ContactName,EmailAddress,TaxNumber\n"${plainCreatedName}",${backfillEmail},TAX-BF-2\n`,
        { matchBy: 'email', createNewClients: true, updateExistingClients: true },
        billingUser.user_id,
      )
    );
    expect(backfillResult.errors).toEqual([]);
    expect(backfillResult.updated).toBe(1);
    const after = await db('clients').where({ tenant, client_id: before.client_id }).first();
    expect(after.billing_email).toBe(backfillEmail);
    expect(after.tax_id_number).toBe('TAX-BF-2');

    // Case 2: created by billing user and re-imported by billing user
    const billingName = `Billing Direct ${randomUUID().slice(0, 8)}`;
    const billingEmail = `billing-direct-${randomUUID().slice(0, 8)}@example.com`;
    const createRes = await runWithTenant(tenant, () =>
      service.importClients(
        `*ContactName,EmailAddress,TaxNumber\n"${billingName}",${billingEmail},T1\n`,
        { matchBy: 'email', createNewClients: true, updateExistingClients: true },
        billingUser.user_id,
      )
    );
    expect(createRes.created).toBe(1);

    const reimportRes = await runWithTenant(tenant, () =>
      service.importClients(
        `*ContactName,EmailAddress,TaxNumber\n"${billingName}",${billingEmail},T2\n`,
        { matchBy: 'email', createNewClients: true, updateExistingClients: true },
        billingUser.user_id,
      )
    );
    expect(reimportRes.errors).toEqual([]);
    expect(reimportRes.updated).toBe(1);
    const billingClient = await db('clients').where({ tenant, client_name: billingName }).first();
    expect(billingClient.billing_email).toBe(billingEmail);
    expect(billingClient.tax_id_number).toBe('T2');
  });

  it('refuses changing a different existing billing_email without billing:update even when matched via location_email', async () => {
    const { XeroCsvClientSyncService } = await import(
      '../../../../packages/integrations/src/services/xeroCsvClientSyncService'
    );
    const { runWithTenant } = await import('@alga-psa/db');
    const service = new XeroCsvClientSyncService();

    const tag = randomUUID().slice(0, 8);
    const clientAName = `Guard A ${tag}`;
    const clientBName = `Guard B ${tag}`;
    const locEmailA = `ops-a-${tag}@example.com`;
    const existingBillingA = `ap-a-${tag}@example.com`;
    const locEmailB = `ops-b-${tag}@example.com`;

    const clientAId = await seedClient(clientAName, {
      billingEmail: existingBillingA,
      defaultLocationEmail: locEmailA,
      taxIdNumber: 'OLD-A',
    });
    const clientBId = await seedClient(clientBName, {
      billingEmail: null,
      defaultLocationEmail: locEmailB,
      taxIdNumber: 'OLD-B',
    });

    // Row 2 matches A via location_email, but A already has a different billing_email -> must refuse without billing:update.
    // Row 3 matches B via location_email with billing_email=null -> must still update in the same transaction.
    const csv = [
      '*ContactName,EmailAddress,TaxNumber',
      `"${clientAName}",${locEmailA},NEW-A`,
      `"${clientBName}",${locEmailB},NEW-B`,
    ].join('\n');

    const res = await runWithTenant(tenant, () =>
      service.importClients(
        csv,
        { matchBy: 'email', createNewClients: false, updateExistingClients: true },
        plainUser.user_id,
      )
    );
    expect(res.errors).toHaveLength(1);
    expect(res.errors[0].contactName).toBe(clientAName);
    expect(res.errors[0].error).toMatch(/billing/i);
    expect(res.updated).toBe(1);

    const afterA = await db('clients').where({ tenant, client_id: clientAId }).first();
    const afterB = await db('clients').where({ tenant, client_id: clientBId }).first();
    expect(afterA.billing_email).toBe(existingBillingA);
    expect(afterA.tax_id_number).toBe('OLD-A');
    expect(afterB.billing_email).toBeNull();
    expect(afterB.tax_id_number).toBe('NEW-B');
  });

  it('prioritizes billing_email over default location email, treats same-client dual match as unambiguous, and ignores non-default locations', async () => {
    const { XeroCsvClientSyncService } = await import(
      '../../../../packages/integrations/src/services/xeroCsvClientSyncService'
    );
    const { runWithTenant } = await import('@alga-psa/db');
    const service = new XeroCsvClientSyncService();

    const tag = randomUUID().slice(0, 8);
    const sharedEmail = `priority-${tag}@example.com`;
    const bothEmail = `both-${tag}@example.com`;
    const branchEmail = `branch-${tag}@example.com`;

    const billingWinnerId = await seedClient(`Priority Billing ${tag}`, {
      billingEmail: sharedEmail,
      taxIdNumber: 'OLD-BILL',
    });
    const locationSecondId = await seedClient(`Priority Location ${tag}`, {
      billingEmail: null,
      defaultLocationEmail: sharedEmail,
      taxIdNumber: 'OLD-LOC',
    });
    const dualSameClientId = await seedClient(`Dual Same ${tag}`, {
      billingEmail: bothEmail,
      defaultLocationEmail: bothEmail,
      taxIdNumber: 'OLD-DUAL',
    });
    await seedClient(`NonDefault Only ${tag}`, {
      billingEmail: null,
      nonDefaultLocationEmail: branchEmail,
    });

    const csv = [
      '*ContactName,EmailAddress,TaxNumber',
      `"Xero Shared",${sharedEmail},NEW-BILL`,
      `"Xero Dual",${bothEmail},NEW-DUAL`,
      `"Xero Branch",${branchEmail},NEW-BRANCH`,
    ].join('\n');

    const preview = await runWithTenant(tenant, () =>
      service.previewClientImport(csv, {
        matchBy: 'email',
        createNewClients: false,
        updateExistingClients: true,
      })
    );
    expect(preview.warnings).toEqual([]);
    expect(preview.toUpdate).toBe(2);
    expect(preview.toSkip).toBe(1);
    expect(preview.rows[0]).toMatchObject({ action: 'update', matchedClientId: billingWinnerId });
    expect(preview.rows[1]).toMatchObject({ action: 'update', matchedClientId: dualSameClientId });
    expect(preview.rows[2]).toMatchObject({ action: 'skip', matchedClientId: null, skipReason: 'Create disabled' });

    const importRes = await runWithTenant(tenant, () =>
      service.importClients(
        csv,
        { matchBy: 'email', createNewClients: false, updateExistingClients: true },
        plainUser.user_id,
      )
    );
    expect(importRes.errors).toEqual([]);
    expect(importRes.updated).toBe(2);
    expect(importRes.skipped).toBe(1);

    expect((await db('clients').where({ tenant, client_id: billingWinnerId }).first()).tax_id_number).toBe('NEW-BILL');
    expect((await db('clients').where({ tenant, client_id: locationSecondId }).first()).tax_id_number).toBe('OLD-LOC');
    expect((await db('clients').where({ tenant, client_id: dualSameClientId }).first()).tax_id_number).toBe('NEW-DUAL');
  });

  it('reports ambiguous Tier 1 (billing_email without falling through to Tier 2) and Tier 2 (location_email) matches in preview and import', async () => {
    const { XeroCsvClientSyncService } = await import(
      '../../../../packages/integrations/src/services/xeroCsvClientSyncService'
    );
    const { runWithTenant } = await import('@alga-psa/db');
    const service = new XeroCsvClientSyncService();

    const tag = randomUUID().slice(0, 8);
    const dupBillingEmail = `dup-bill-${tag}@example.com`;
    const dupLocEmail = `dup-loc-${tag}@example.com`;
    const survivorName = `Ambiguity Survivor ${tag}`;
    const survivorEmail = `survivor-${tag}@example.com`;

    const bill1 = await seedClient(`Dup Bill 1 ${tag}`, { billingEmail: dupBillingEmail, taxIdNumber: 'B1' });
    const bill2 = await seedClient(`Dup Bill 2 ${tag}`, { billingEmail: dupBillingEmail, taxIdNumber: 'B2' });
    // Even with a single Tier 2 match for the same email, Tier 1 ambiguity must NOT fall through.
    const billFallbackTrap = await seedClient(`Dup Bill Loc Trap ${tag}`, {
      billingEmail: null,
      defaultLocationEmail: dupBillingEmail,
      taxIdNumber: 'TRAP',
    });

    const loc1 = await seedClient(`Dup Loc 1 ${tag}`, {
      billingEmail: null,
      defaultLocationEmail: dupLocEmail,
      taxIdNumber: 'L1',
    });
    const loc2 = await seedClient(`Dup Loc 2 ${tag}`, {
      billingEmail: null,
      defaultLocationEmail: dupLocEmail,
      taxIdNumber: 'L2',
    });

    const csv = [
      '*ContactName,EmailAddress,TaxNumber',
      `"Ambiguous Billing Contact ${tag}",${dupBillingEmail},CHANGED`,
      `"Ambiguous Location Contact ${tag}",${dupLocEmail},CHANGED`,
      `"${survivorName}",${survivorEmail},SURVIVED`,
    ].join('\n');

    const preview = await runWithTenant(tenant, () =>
      service.previewClientImport(csv, {
        matchBy: 'email',
        createNewClients: true,
        updateExistingClients: true,
      })
    );
    expect(preview.toSkip).toBe(2);
    expect(preview.toCreate).toBe(1);
    expect(preview.toUpdate).toBe(0);
    expect(preview.rows[0]).toMatchObject({
      action: 'skip',
      matchedClientId: null,
      matchedClientName: null,
      skipReason: expect.stringMatching(/ambiguous|multiple/i),
    });
    expect(preview.rows[1]).toMatchObject({
      action: 'skip',
      matchedClientId: null,
      matchedClientName: null,
      skipReason: expect.stringMatching(/ambiguous|multiple/i),
    });
    expect(preview.rows[2]).toMatchObject({ action: 'create' });
    expect(preview.warnings).toHaveLength(2);
    expect(preview.warnings[0]).toContain(`Row 2:`);
    expect(preview.warnings[0]).toContain(dupBillingEmail);
    expect(preview.warnings[1]).toContain(`Row 3:`);
    expect(preview.warnings[1]).toContain(dupLocEmail);

    const importRes = await runWithTenant(tenant, () =>
      service.importClients(
        csv,
        { matchBy: 'email', createNewClients: true, updateExistingClients: true },
        plainUser.user_id,
      )
    );
    expect(importRes.created).toBe(1);
    expect(importRes.updated).toBe(0);
    expect(importRes.errors).toHaveLength(2);
    expect(importRes.errors[0]).toMatchObject({
      rowIndex: 2,
      error: expect.stringContaining(dupBillingEmail),
    });
    expect(importRes.errors[1]).toMatchObject({
      rowIndex: 3,
      error: expect.stringContaining(dupLocEmail),
    });

    // None of the ambiguous clients were modified, no duplicate was created, and the valid row committed.
    expect((await db('clients').where({ tenant, client_id: bill1 }).first()).tax_id_number).toBe('B1');
    expect((await db('clients').where({ tenant, client_id: bill2 }).first()).tax_id_number).toBe('B2');
    expect((await db('clients').where({ tenant, client_id: billFallbackTrap }).first()).tax_id_number).toBe('TRAP');
    expect((await db('clients').where({ tenant, client_id: loc1 }).first()).tax_id_number).toBe('L1');
    expect((await db('clients').where({ tenant, client_id: loc2 }).first()).tax_id_number).toBe('L2');
    expect(await db('clients').where({ tenant, client_name: `Ambiguous Billing Contact ${tag}` }).first()).toBeUndefined();
    expect(await db('clients').where({ tenant, client_name: `Ambiguous Location Contact ${tag}` }).first()).toBeUndefined();
    expect(await db('clients').where({ tenant, client_name: survivorName }).first()).toBeDefined();
  });

  it('handles existing and intra-CSV duplicate client names cleanly in preview and import without aborting subsequent rows', async () => {
    const { XeroCsvClientSyncService } = await import(
      '../../../../packages/integrations/src/services/xeroCsvClientSyncService'
    );
    const { runWithTenant } = await import('@alga-psa/db');
    const service = new XeroCsvClientSyncService();

    const tag = randomUUID().slice(0, 8);
    const existingName = `Existing Name ${tag}`;
    const intraName = `Intra Name ${tag}`;
    const validAfterName = `Valid After Dup ${tag}`;

    await seedClient(existingName, { billingEmail: `existing-${tag}@example.com` });

    const csv = [
      '*ContactName,EmailAddress,TaxNumber',
      `"${existingName}",different-${tag}@example.com,T-COLLIDE`,
      `"${intraName}",intra1-${tag}@example.com,T-INTRA-1`,
      `"${intraName}",intra2-${tag}@example.com,T-INTRA-2`,
      `"${validAfterName}",valid-${tag}@example.com,T-VALID`,
    ].join('\n');

    const preview = await runWithTenant(tenant, () =>
      service.previewClientImport(csv, {
        matchBy: 'email',
        createNewClients: true,
        updateExistingClients: true,
      })
    );
    expect(preview.toCreate).toBe(2);
    expect(preview.toSkip).toBe(2);
    expect(preview.toUpdate).toBe(0);
    expect(preview.rows[0]).toMatchObject({ action: 'skip', skipReason: expect.stringMatching(/already exists/i) });
    expect(preview.rows[1]).toMatchObject({ action: 'create' });
    expect(preview.rows[2]).toMatchObject({ action: 'skip', skipReason: expect.stringMatching(/duplicate/i) });
    expect(preview.rows[3]).toMatchObject({ action: 'create' });
    expect(preview.warnings).toHaveLength(2);
    expect(preview.warnings[0]).toContain('Row 2:');
    expect(preview.warnings[1]).toContain('Row 4:');

    const importRes = await runWithTenant(tenant, () =>
      service.importClients(
        csv,
        { matchBy: 'email', createNewClients: true, updateExistingClients: true },
        plainUser.user_id,
      )
    );
    expect(importRes.created).toBe(2);
    expect(importRes.updated).toBe(0);
    expect(importRes.errors).toHaveLength(2);

    for (const err of importRes.errors) {
      expect(err.error).toMatch(/already exists/i);
      expect(err.error).toMatch(/contact name/i);
      expect(err.error).not.toMatch(/clients_tenant_client_name_unique|insert into|current transaction is aborted/i);
    }

    expect(await db('clients').where({ tenant, client_name: intraName }).first()).toBeDefined();
    expect(await db('clients').where({ tenant, client_name: validAfterName }).first()).toBeDefined();
  });

  it('recovers from a real Postgres 23505 client-name race inside withSavepoint, keeps the outer transaction alive, and drops rolled-back events', async () => {
    const { XeroCsvClientSyncService } = await import(
      '../../../../packages/integrations/src/services/xeroCsvClientSyncService'
    );
    const { runWithTenant } = await import('@alga-psa/db');
    const service = new XeroCsvClientSyncService();

    const tag = randomUUID().slice(0, 8);
    const racedName = `Race Name ${tag}`;
    const postRaceName = `Post Race ${tag}`;
    await seedClient(racedName, { billingEmail: `race-orig-${tag}@example.com` });

    // Simulate a concurrent insert race by hiding the existing client from the initial lookup snapshot
    // so Row 2 reaches createClientWithDefaults and hits real Postgres 23505 inside withSavepoint.
    const origLoad = (service as any).loadClientLookupIndex.bind(service);
    vi.spyOn(service as any, 'loadClientLookupIndex').mockImplementationOnce(async (dbArg: any) => {
      const lookup = await origLoad(dbArg);
      lookup.clientByName.delete(racedName.toLowerCase());
      return lookup;
    });

    const csv = [
      '*ContactName,EmailAddress,TaxNumber',
      `"${racedName}",race-new-${tag}@example.com,T-RACE`,
      `"${postRaceName}",post-race-${tag}@example.com,T-POST`,
    ].join('\n');

    const result = await runWithTenant(tenant, () =>
      service.importClients(
        csv,
        { matchBy: 'email', createNewClients: true, updateExistingClients: true },
        billingUser.user_id,
      )
    );

    expect(result.created).toBe(1);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0].rowIndex).toBe(2);
    expect(result.errors[0].contactName).toBe(racedName);
    expect(result.errors[0].error).toMatch(/already exists/i);
    expect(result.errors[0].error).not.toMatch(/clients_tenant_client_name_unique|insert into|23505|current transaction is aborted/i);

    const committedPostRace = await db('clients').where({ tenant, client_name: postRaceName }).first();
    expect(committedPostRace).toBeDefined();

    // Ensure no workflow event was published for the rolled-back raced row, while Post Race did publish.
    const publishedPayloads = publishWorkflowEventMock.mock.calls.map((call: any[]) => call[0]);
    const createdEvents = publishedPayloads.filter((evt: any) => evt?.eventType === 'CLIENT_CREATED');
    expect(createdEvents.some((evt: any) => evt.payload?.clientName === racedName)).toBe(false);
    expect(createdEvents.some((evt: any) => evt.payload?.clientName === postRaceName)).toBe(true);
  });
});
