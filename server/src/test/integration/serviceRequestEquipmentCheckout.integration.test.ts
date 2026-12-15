/**
 * Plan 2026-11-09-asset-checkout-parity — S41 (F064, F065, F066).
 *
 * Real-Postgres coverage for requesting equipment through a service request:
 * - the Equipment field offers only the requester's client's requestable assets and products,
 *   with availability;
 * - submitting re-validates the answer on the server (other client, not requestable, unknown);
 * - the "Check out to requester" destination files a `requested` checkout with source `request`
 *   for the requester contact through the engine, an approver opens it, a rejection leaves the
 *   item available again;
 * - the destination refuses, with a clear message and nothing written, an item that became
 *   unavailable or non-requestable after the form was rendered, and a contact who belongs to a
 *   different client;
 * - with `asset-checkout` off the published Equipment field is dropped.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { tenantDb, withTransaction } from '@alga-psa/db';
import type { IUser } from '@alga-psa/types';
import {
  approveCheckout,
  checkOut,
  rejectCheckout,
} from '@alga-psa/shared/models/assetCheckoutModel';
import { recordStockMovement } from '@alga-psa/shared/lib/inventory/stockMovements';
import { updateAssetRecord } from '@alga-psa/assets/actions';
import { insertTestAssets } from '../../../../shared/test-utils/assetFixtures';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';
import {
  addAnswerMappingRule,
  applyAnswerMapping,
  publishAnswerMapping,
} from '../../lib/service-requests/mapping';
import {
  listRequestableEquipment,
  ServiceRequestSubmissionValidationError,
  submitPortalServiceRequest,
} from '../../lib/service-requests';

// The global test setup stubs hasPermission to always allow; the mapping engine's permission
// check should run against the roles this suite seeds.
vi.mock('@alga-psa/auth', async () => {
  const actual = await vi.importActual<typeof import('@alga-psa/auth')>('@alga-psa/auth');
  return { ...actual, hasPermission: actual.hasPermission };
});
vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));

const FLAG_ENV = 'FEATURE_FLAG_TENANTS__ASSET_CHECKOUT';
const FORM_SCHEMA = {
  fields: [
    { key: 'title', type: 'short-text', label: 'Title', required: false },
    { key: 'laptop', type: 'equipment', label: 'Equipment', required: true },
  ],
};

describe('S41 — requesting equipment through a service request', () => {
  let db: Knex;
  let tenant: string;
  let clientA: string;
  let clientB: string;
  let contactA: string;
  let contactB: string;
  let requesterUserId: string;
  let approverUserId: string;
  let mapperUser: IUser;
  let definitionId: string;
  let assetOk: string;
  let assetSecond: string;
  let assetNotRequestable: string;
  let assetOtherClient: string;
  let productId: string;
  let poolId: string;
  const originalFlag = process.env[FLAG_ENV];

  const table = (name: string) => tenantDb(db, tenant).table(name);

  async function createUser(username: string, perms: Array<[string, string]>): Promise<string> {
    const userId = uuidv4();
    await table('users').insert({
      tenant,
      user_id: userId,
      username: `${username}.${userId.slice(0, 8)}`,
      hashed_password: 'not-used',
      email: `${username}.${userId.slice(0, 8)}@example.com`,
      first_name: username,
      last_name: 'Tester',
      user_type: 'internal',
    });
    if (perms.length > 0) {
      const roleId = uuidv4();
      await table('roles').insert({
        tenant,
        role_id: roleId,
        role_name: `S41 ${username} ${roleId.slice(0, 6)}`,
        msp: true,
        client: false,
      });
      for (const [resource, action] of perms) {
        const permissionId = uuidv4();
        await table('permissions').insert({ tenant, permission_id: permissionId, resource, action, msp: true, client: false });
        await table('role_permissions').insert({ tenant, role_id: roleId, permission_id: permissionId });
      }
      await table('user_roles').insert({ tenant, user_id: userId, role_id: roleId });
    }
    return userId;
  }

  async function createAsset(clientId: string, name: string, tag: string, requestable: boolean): Promise<string> {
    const assetId = uuidv4();
    await insertTestAssets(db, {
      tenant,
      asset_id: assetId,
      client_id: clientId,
      name,
      asset_tag: tag,
      status: 'active',
      asset_type: 'workstation',
      ownership: 'client',
    });
    await table('assets').where({ asset_id: assetId }).update({ requestable });
    return assetId;
  }

  const submit = (answer: unknown, contactId: string | null = contactA, clientId = clientA) =>
    submitPortalServiceRequest({
      knex: db,
      tenant,
      definitionId,
      requesterUserId,
      clientId,
      contactId,
      payload: { title: 'Need kit', laptop: answer },
    });

  const applyMapping = (submissionId: string) =>
    applyAnswerMapping({
      knex: db,
      tenant,
      submissionId,
      actorUserId: mapperUser.user_id,
      actorUser: mapperUser,
    });

  const checkoutsFor = (itemId: string) => table('checkouts').where({ item_id: itemId }).orderBy('checked_out_at', 'asc');

  beforeAll(async () => {
    wireLocalTestDbEnv();
    db = await createTestDbConnection({ runSeeds: false });
    tenant = uuidv4();
    process.env[FLAG_ENV] = tenant;

    await tenantDb(db, '__s41_fixture__')
      .unscoped('tenants', 'S41 fixture creates the tenant row')
      .insert({ tenant, client_name: `S41 ${tenant.slice(0, 8)}`, email: `s41-${tenant.slice(0, 8)}@example.com` });

    clientA = uuidv4();
    clientB = uuidv4();
    for (const [id, name] of [[clientA, 'Acme Corp'], [clientB, 'Beta LLC']] as const) {
      await table('clients').insert({ tenant, client_id: id, client_name: name });
    }
    contactA = uuidv4();
    contactB = uuidv4();
    for (const [id, clientId, name] of [[contactA, clientA, 'Jane Doe'], [contactB, clientB, 'Bob Beta']] as const) {
      await table('contacts').insert({
        tenant,
        contact_name_id: id,
        client_id: clientId,
        full_name: name,
        email: `${id.slice(0, 8)}@example.com`,
        contact_kind: 'person',
      });
    }

    requesterUserId = await createUser('requester', []);
    approverUserId = await createUser('approver', [['asset_checkout', 'approve']]);
    const mapperId = await createUser('mapper', [['asset', 'update']]);
    mapperUser = { user_id: mapperId, tenant, user_type: 'internal' } as unknown as IUser;

    await table('asset_statuses').insert({
      tenant, slug: 'active', label: 'Active', kind: 'deployable', display_order: 0, is_builtin: true, is_active: true,
    });
    assetOk = await createAsset(clientA, 'Latitude 5440', 'LT-1', true);
    assetSecond = await createAsset(clientA, 'ThinkPad T14', 'TP-2', true);
    assetNotRequestable = await createAsset(clientA, 'Locked Down Server', 'SRV-3', false);
    assetOtherClient = await createAsset(clientB, 'Beta Laptop', 'BL-4', true);

    const serviceTypeId = uuidv4();
    productId = uuidv4();
    poolId = uuidv4();
    await table('service_types').insert({ tenant, id: serviceTypeId, name: 'Accessories', is_active: true, order_number: 1 });
    await table('service_catalog').insert({
      tenant,
      service_id: productId,
      service_name: 'USB-C Dock',
      sku: 'DOCK-1',
      custom_service_type_id: serviceTypeId,
      billing_method: 'fixed',
      item_kind: 'product',
      default_rate: 15000,
    });
    await table('product_inventory_settings').insert({
      tenant, service_id: productId, track_stock: true, is_serialized: false, asset_role: 'accessory', requestable: true,
    });
    await table('stock_locations').insert({
      tenant, location_id: poolId, name: 'Acme Spare Closet', location_type: 'client_site', client_id: clientA, is_active: true,
    });
    await withTransaction(db, (trx) =>
      recordStockMovement(trx, tenant, {
        movement_type: 'receipt',
        service_id: productId,
        quantity: 5,
        to_location_id: poolId,
        source_doc_type: 'manual',
        performed_by: approverUserId,
        reason: 'S41 stock',
      } as never)
    );

    definitionId = uuidv4();
    const versionId = uuidv4();
    const shared = {
      execution_provider: 'store-only',
      execution_config: {},
      form_behavior_provider: 'basic',
      form_behavior_config: {},
      visibility_provider: 'all-authenticated-client-users',
      visibility_config: {},
    };
    await table('service_request_definitions').insert({
      tenant, definition_id: definitionId, name: 'Request equipment', form_schema: FORM_SCHEMA, lifecycle_state: 'published', ...shared,
    });
    await table('service_request_definition_versions').insert({
      tenant, version_id: versionId, definition_id: definitionId, version_number: 1, name: 'Request equipment',
      form_schema_snapshot: FORM_SCHEMA, ...shared,
    });
    await addAnswerMappingRule({
      knex: db,
      tenant,
      definitionId,
      rule: { questionKey: 'laptop', destinationKind: 'equipment_checkout', targetFieldKey: 'check_out_to_requester' },
    });
    await publishAnswerMapping({ knex: db, tenant, definitionId });
  }, 240_000);

  beforeEach(() => {
    process.env[FLAG_ENV] = tenant;
  });

  afterAll(async () => {
    if (originalFlag === undefined) delete process.env[FLAG_ENV];
    else process.env[FLAG_ENV] = originalFlag;
    await db?.destroy();
  });

  it('offers only this client\'s requestable assets and products, with availability', async () => {
    // Its own client, so the other scenarios' checkouts cannot change what this one sees.
    const clientD = uuidv4();
    await table('clients').insert({ tenant, client_id: clientD, client_name: 'Delta Inc' });
    const free = await createAsset(clientD, 'Delta Free Laptop', 'DF-1', true);
    const held = await createAsset(clientD, 'Delta Held Laptop', 'DH-2', true);
    await createAsset(clientD, 'Delta Server', 'DS-3', false);
    await checkOut(db, tenant, { kind: 'asset', id: held }, { kind: 'client', id: clientD }, {
      actorUserId: approverUserId,
      source: 'manual',
    });
    const dockPool = uuidv4();
    await table('stock_locations').insert({
      tenant, location_id: dockPool, name: 'Delta Closet', location_type: 'client_site', client_id: clientD, is_active: true,
    });
    await withTransaction(db, (trx) =>
      recordStockMovement(trx, tenant, {
        movement_type: 'receipt', service_id: productId, quantity: 3, to_location_id: dockPool,
        source_doc_type: 'manual', performed_by: approverUserId, reason: 'S41 delta stock',
      } as never)
    );

    const items = await listRequestableEquipment(db, tenant, clientD);
    const byName = Object.fromEntries(items.map((item) => [item.name, item]));

    expect(Object.keys(byName).sort()).toEqual(['Delta Free Laptop', 'Delta Held Laptop', 'USB-C Dock']);
    expect(byName['Delta Free Laptop']).toMatchObject({ kind: 'asset', id: free, available: true, availableQuantity: null, code: 'DF-1' });
    expect(byName['Delta Held Laptop']).toMatchObject({ kind: 'asset', available: false });
    // Only Delta's own pool counts, not Acme's five.
    expect(byName['USB-C Dock']).toMatchObject({ kind: 'product', available: true, availableQuantity: 3, code: 'DOCK-1' });

    // Client B sees its own item and none of D's or A's.
    const other = await listRequestableEquipment(db, tenant, clientB);
    expect(other.map((item) => item.name)).toEqual(['Beta Laptop']);
  });

  it('assets are not requestable until someone says so, and the update path sets the flag', async () => {
    const assetId = uuidv4();
    await insertTestAssets(db, {
      tenant, asset_id: assetId, client_id: clientA, name: 'Fresh Laptop', asset_tag: 'FL-9',
      status: 'active', asset_type: 'workstation', ownership: 'client',
    });
    // The migration's default: false.
    expect((await table('assets').where({ asset_id: assetId }).first('requestable')).requestable).toBe(false);
    expect((await listRequestableEquipment(db, tenant, clientA)).some((item) => item.id === assetId)).toBe(false);

    const updated = await updateAssetRecord(db, tenant, mapperUser.user_id, assetId, { requestable: true }, { suppressRevalidate: true });
    expect(updated.requestable).toBe(true);
    expect((await listRequestableEquipment(db, tenant, clientA)).some((item) => item.id === assetId)).toBe(true);

    await updateAssetRecord(db, tenant, mapperUser.user_id, assetId, { requestable: false }, { suppressRevalidate: true });
    expect((await listRequestableEquipment(db, tenant, clientA)).some((item) => item.id === assetId)).toBe(false);
  });

  it('refuses, at submit, an item of another client, one that is not requestable, and a made-up answer', async () => {
    const countSubmissions = () =>
      table('service_request_submissions').where({ definition_id: definitionId }).count<{ count: string }[]>('* as count');
    const before = Number((await countSubmissions())[0].count);
    for (const answer of [`asset:${assetOtherClient}`, `asset:${assetNotRequestable}`, `asset:${uuidv4()}`, 'laptop']) {
      const error = await submit(answer).catch((caught) => caught);
      expect(error).toBeInstanceOf(ServiceRequestSubmissionValidationError);
      expect((error as ServiceRequestSubmissionValidationError).issues).toMatchObject([
        { fieldKey: 'laptop', issue: { rule: expect.stringMatching(/^(equipment|type)$/) } },
      ]);
    }
    expect(Number((await countSubmissions())[0].count)).toBe(before);
  });

  it('files a requested checkout for the requester, and approving it opens it', async () => {
    const result = await submit(`asset:${assetOk}`);
    const submission = await table('service_request_submissions')
      .where({ submission_id: result.submissionId })
      .first<{ contact_id: string; submitted_payload: Record<string, unknown> }>('contact_id', 'submitted_payload');
    expect(submission.contact_id).toBe(contactA);
    // The answer reads back as a name, not an id.
    expect(submission.submitted_payload.__equipment_names).toEqual({ [`asset:${assetOk}`]: 'Latitude 5440' });

    const applied = await applyMapping(result.submissionId);
    expect(applied.status).toBe('applied');
    expect(applied.results[0]).toMatchObject({ status: 'applied', resolved_target_display: 'Latitude 5440' });

    const [checkout] = await checkoutsFor(assetOk);
    expect(checkout).toMatchObject({
      item_kind: 'asset',
      holder_kind: 'contact',
      holder_id: contactA,
      state: 'requested',
      source: 'request',
      requested_by: requesterUserId,
      client_id: clientA,
    });
    // Requested holds nothing yet, but the item is spoken for.
    expect(await table('assets').where({ asset_id: assetOk }).first('holder_kind', 'holder_id'))
      .toMatchObject({ holder_kind: null, holder_id: null });
    const listed = await listRequestableEquipment(db, tenant, clientA);
    expect(listed.find((item) => item.id === assetOk)?.available).toBe(false);

    // A re-run does not file a second request.
    await applyMapping(result.submissionId);
    expect(await checkoutsFor(assetOk)).toHaveLength(1);

    const approved = await approveCheckout(db, tenant, checkout.checkout_id, { actorUserId: approverUserId });
    expect(approved.checkout).toMatchObject({ state: 'open', source: 'request', holder_kind: 'contact', holder_id: contactA });
    expect(await table('assets').where({ asset_id: assetOk }).first('holder_kind', 'holder_id'))
      .toMatchObject({ holder_kind: 'contact', holder_id: contactA });
  });

  it('a rejected request leaves the item available again', async () => {
    const result = await submit(`asset:${assetSecond}`);
    await applyMapping(result.submissionId);
    const [checkout] = await checkoutsFor(assetSecond);
    expect(checkout.state).toBe('requested');

    await rejectCheckout(db, tenant, checkout.checkout_id, { actorUserId: approverUserId, note: 'Not this one' });

    const [after] = await checkoutsFor(assetSecond);
    expect(after.state).toBe('rejected');
    const listed = await listRequestableEquipment(db, tenant, clientA);
    expect(listed.find((item) => item.id === assetSecond)?.available).toBe(true);
  });

  it('requests a product: nothing moves until approval, then one unit comes out of the client pool', async () => {
    const stockOnHand = async () =>
      Number((await table('stock_levels').where({ service_id: productId, location_id: poolId }).first('quantity_on_hand')).quantity_on_hand);

    const result = await submit(`product:${productId}`);
    const applied = await applyMapping(result.submissionId);
    expect(applied.status).toBe('applied');

    const [checkout] = await checkoutsFor(productId);
    expect(checkout).toMatchObject({
      item_kind: 'product',
      quantity: 1,
      state: 'requested',
      source: 'request',
      holder_kind: 'contact',
      holder_id: contactA,
      origin_stock_location_id: poolId,
    });
    expect(await stockOnHand()).toBe(5);

    await approveCheckout(db, tenant, checkout.checkout_id, { actorUserId: approverUserId });
    expect((await checkoutsFor(productId))[0].state).toBe('open');
    expect(await stockOnHand()).toBe(4);

    // A re-run of the same submission files nothing more.
    expect((await applyMapping(result.submissionId)).results[0]).toMatchObject({ status: 'skipped_no_change' });
    expect(await checkoutsFor(productId)).toHaveLength(1);

    // A second request for another unit is its own request, while the first is still held.
    const again = await submit(`product:${productId}`);
    expect((await applyMapping(again.submissionId)).results[0]).toMatchObject({ status: 'applied' });
    const requests = await checkoutsFor(productId);
    expect(requests.map((row) => row.state).sort()).toEqual(['open', 'requested']);
    await applyMapping(again.submissionId);
    expect(await checkoutsFor(productId)).toHaveLength(2);
  });

  describe('the destination re-validates when the mapping runs', () => {
    async function storeSubmission(answer: string, contactId: string | null, clientId = clientA): Promise<string> {
      const submissionId = uuidv4();
      const version = await table('service_request_definition_versions').where({ definition_id: definitionId }).first('version_id');
      await table('service_request_submissions').insert({
        tenant,
        submission_id: submissionId,
        definition_id: definitionId,
        definition_version_id: version.version_id,
        client_id: clientId,
        contact_id: contactId,
        requester_user_id: requesterUserId,
        request_name: 'Request equipment',
        submitted_payload: { title: 'x', laptop: answer },
        execution_status: 'succeeded',
      });
      return submissionId;
    }

    it('refuses an item that became unavailable after the form was rendered', async () => {
      const asset = await createAsset(clientA, 'Surface Pro', 'SP-5', true);
      const result = await submit(`asset:${asset}`);
      // Someone else gets it first.
      await checkOut(db, tenant, { kind: 'asset', id: asset }, { kind: 'contact', id: contactA }, {
        actorUserId: approverUserId,
        source: 'manual',
      });

      const applied = await applyMapping(result.submissionId);
      expect(applied.status).toBe('failed');
      expect(applied.results[0]).toMatchObject({
        status: 'failed_validation',
        error_detail: '"Surface Pro" is no longer available',
      });
      expect((await checkoutsFor(asset)).filter((row) => row.source === 'request')).toHaveLength(0);
    });

    it('refuses an item that is no longer requestable', async () => {
      const asset = await createAsset(clientA, 'Dell Monitor', 'MON-6', true);
      const result = await submit(`asset:${asset}`);
      await table('assets').where({ asset_id: asset }).update({ requestable: false });

      const applied = await applyMapping(result.submissionId);
      expect(applied.results[0]).toMatchObject({
        status: 'failed_validation',
        error_detail: '"Dell Monitor" is no longer requestable',
      });
      expect(await checkoutsFor(asset)).toHaveLength(0);
    });

    it('refuses a contact who belongs to a different client', async () => {
      const asset = await createAsset(clientA, 'Spare Laptop', 'SL-7', true);
      const submissionId = await storeSubmission(`asset:${asset}`, contactB);

      const applied = await applyMapping(submissionId);
      expect(applied.results[0]).toMatchObject({
        status: 'failed_validation',
        error_detail: 'The requester contact belongs to a different client than the request',
      });
      expect(await checkoutsFor(asset)).toHaveLength(0);
    });

    it('refuses an item of another client even when the stored answer names it', async () => {
      const submissionId = await storeSubmission(`asset:${assetOtherClient}`, contactA);
      const applied = await applyMapping(submissionId);
      expect(applied.results[0].status).toBe('failed_validation');
      expect(await checkoutsFor(assetOtherClient)).toHaveLength(0);
    });

    it('refuses a request with no requester contact', async () => {
      const submissionId = await storeSubmission(`asset:${assetOk}`, null);
      const applied = await applyMapping(submissionId);
      expect(applied.results[0]).toMatchObject({
        status: 'failed_validation',
        error_detail: 'The request has no requester contact to check equipment out to',
      });
    });
  });

  describe('with asset-checkout off', () => {
    beforeEach(() => {
      process.env[FLAG_ENV] = uuidv4();
    });

    it('drops the published Equipment field: not required, no answer stored, nothing to map', async () => {
      const result = await submitPortalServiceRequest({
        knex: db,
        tenant,
        definitionId,
        requesterUserId,
        clientId: clientA,
        contactId: contactA,
        // A required Equipment field with no answer, and a tampered one for good measure.
        payload: { title: 'No kit today', laptop: `asset:${assetOtherClient}` },
      });
      const stored = await table('service_request_submissions')
        .where({ submission_id: result.submissionId })
        .first<{ submitted_payload: Record<string, unknown> }>('submitted_payload');
      expect(stored.submitted_payload).toEqual({ title: 'No kit today' });

      const applied = await applyMapping(result.submissionId);
      expect(applied.results[0].status).not.toBe('applied');
      expect(await checkoutsFor(assetOtherClient)).toHaveLength(0);
    });
  });
});
