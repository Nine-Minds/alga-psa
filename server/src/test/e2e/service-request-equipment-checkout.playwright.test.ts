/**
 * Plan 2026-11-09-asset-checkout-parity — S41 (F064 / F065 / F066, T030).
 *
 * End-to-end Playwright spec for requesting equipment through a service request:
 *  1. An MSP user flags a client's asset Requestable from the asset edit form.
 *  2. A published service request with an Equipment field and a "Check out to requester"
 *     mapping exists (seeded as published rows: the builder and the mapping editor are
 *     covered by their own specs and unit tests).
 *  3. A portal contact of that client opens the form, sees the asset by name with its availability
 *     (and none of another client's items), and submits.
 *  4. The MSP applies the answer mapping to the submission: a `requested` checkout with source
 *     `request` exists for the contact. The asset holds nothing yet.
 *  5. A different MSP user approves it from the asset page: the checkout is open for the requester.
 *
 * A second test covers the product path: a portal contact requests a stock-pool product, the MSP
 * approves it from the client's spare-stock pool section, and the pool's on-hand count drops by one.
 *
 * `asset-checkout` is off by default, so this run forces it on. The client reads the forced value and
 * the server evaluates the flag too (the Equipment field is hidden server-side while it is off), so
 * both are needed:
 *     NEXT_PUBLIC_FORCE_FEATURE_FLAGS=asset-checkout:true DISABLE_FEATURE_FLAGS=true \
 *       npx playwright test src/test/e2e/service-request-equipment-checkout.playwright.test.ts
 * Against an already-running server (`PLAYWRIGHT_SKIP_WEB_SERVER=true BASE_URL=... NEXTAUTH_URL=...`),
 * start that server with the same two variables.
 *
 * NOT EXECUTED when it was written: it needs the running app server, which the S41 work order did
 * not allow starting. Selectors for the portal select and the MSP submission list were written from
 * the source and need a first real run to confirm.
 */
import { test, expect, type Page } from '@playwright/test';
import { tenantDb } from '@alga-psa/db';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import {
  applyTestEnvDefaults,
  createClientUser,
  createTenantAndLogin,
  createTestDbConnection,
  getBaseUrl,
  setupAuthSession,
  setupClientAuthSession,
  type TenantTestData,
} from './helpers/testSetup';

applyTestEnvDefaults();

type Permission = { resource: string; action: string };

const MSP_PERMISSIONS: Permission[] = [
  { resource: 'asset', action: 'read' },
  { resource: 'asset', action: 'update' },
  { resource: 'user', action: 'read' },
  { resource: 'client', action: 'read' },
  { resource: 'contact', action: 'read' },
  { resource: 'ticket', action: 'read' },
  { resource: 'service_request', action: 'read' },
  { resource: 'service_request', action: 'update' },
  { resource: 'inventory', action: 'read' },
  { resource: 'inventory', action: 'update' },
];

function table(db: Knex, tenantId: string, name: string) {
  return tenantDb(db, tenantId).table(name);
}

async function grantPermissions(db: Knex, tenantId: string, roleIds: string[], permissions: Permission[]): Promise<void> {
  for (const { resource, action } of permissions) {
    let permission = await table(db, tenantId, 'permissions')
      .where({ resource, action, msp: true })
      .first<{ permission_id: string }>('permission_id');
    if (!permission) {
      permission = { permission_id: uuidv4() };
      await table(db, tenantId, 'permissions').insert({
        permission_id: permission.permission_id,
        tenant: tenantId,
        resource,
        action,
        msp: true,
        client: false,
      });
    }
    for (const roleId of roleIds) {
      await table(db, tenantId, 'role_permissions')
        .insert({ tenant: tenantId, role_id: roleId, permission_id: permission.permission_id })
        .onConflict(['tenant', 'role_id', 'permission_id'])
        .ignore();
    }
  }
}

async function createApprover(db: Knex, tenantId: string): Promise<{ userId: string; email: string }> {
  const userId = uuidv4();
  const shortId = userId.slice(0, 6);
  const email = `approver-s41-${shortId}@test.com`;
  await table(db, tenantId, 'users').insert({
    user_id: userId,
    tenant: tenantId,
    username: `approver-s41-${shortId}`,
    email,
    first_name: 'Mara',
    last_name: `S41 ${shortId}`,
    user_type: 'internal',
    is_inactive: false,
    hashed_password: 'not-a-real-hash',
  });
  const roleId = uuidv4();
  await table(db, tenantId, 'roles').insert({
    role_id: roleId,
    tenant: tenantId,
    role_name: `S41 approver ${shortId}`,
    description: 'Ephemeral approver role for the S41 spec',
    msp: true,
    client: false,
  });
  await table(db, tenantId, 'user_roles').insert({ tenant: tenantId, user_id: userId, role_id: roleId });
  await grantPermissions(db, tenantId, [roleId], [...MSP_PERMISSIONS, { resource: 'asset_checkout', action: 'approve' }]);
  return { userId, email };
}

async function signInAs(page: Page, db: Knex, tenant: TenantTestData['tenant'], user: { userId: string; email: string }): Promise<void> {
  // Leave the app first so an in-flight request cannot restore the previous user's cookie.
  await page.goto('about:blank');
  await page.context().clearCookies();
  await setupAuthSession(page, { tenant, adminUser: { userId: user.userId, email: user.email } }, getBaseUrl(), db);
}

test.describe('Contacts request equipment through a service request (T030)', () => {
  test('a requestable asset is offered to the client portal, requested, applied and approved', async ({ page }) => {
    test.setTimeout(300_000);
    await page.setViewportSize({ width: 1280, height: 900 });
    const db = createTestDbConnection();

    try {
      const admin = await createTenantAndLogin(db, page);
      const tenantId = admin.tenant.tenantId;

      const adminRoles = await table(db, tenantId, 'user_roles')
        .where({ user_id: admin.adminUser.userId })
        .select<Array<{ role_id: string }>>('role_id');
      await grantPermissions(db, tenantId, adminRoles.map((role) => role.role_id), MSP_PERMISSIONS);
      await table(db, tenantId, 'asset_statuses')
        .insert({ tenant: tenantId, slug: 'active', label: 'Active', kind: 'deployable', display_order: 0, is_builtin: true, is_active: true })
        .onConflict(['tenant', 'slug'])
        .ignore();

      // The requester's client and a second client whose equipment must never be offered.
      const clientId = admin.client?.clientId ?? uuidv4();
      if (!admin.client) {
        await table(db, tenantId, 'clients').insert({
          client_id: clientId, tenant: tenantId, client_name: `Acme ${clientId.slice(0, 6)}`, created_at: new Date(), updated_at: new Date(),
        });
      }
      const otherClientId = uuidv4();
      await table(db, tenantId, 'clients').insert({
        client_id: otherClientId, tenant: tenantId, client_name: `Beta ${otherClientId.slice(0, 6)}`, created_at: new Date(), updated_at: new Date(),
      });
      const portalUser = await createClientUser(db, tenantId, clientId);

      const assetId = uuidv4();
      const assetName = `Latitude ${assetId.slice(0, 4)}`;
      const otherAssetId = uuidv4();
      const otherAssetName = `Beta Laptop ${otherAssetId.slice(0, 4)}`;
      for (const [id, owner, name] of [[assetId, clientId, assetName], [otherAssetId, otherClientId, otherAssetName]] as const) {
        await table(db, tenantId, 'assets').insert({
          asset_id: id, tenant: tenantId, client_id: owner, asset_tag: `S41-${id.slice(0, 6)}`, name,
          asset_type: 'workstation', status: 'active', ownership: 'client', created_at: new Date(), updated_at: new Date(),
        });
      }
      // The other client's asset is flagged requestable directly; ours is flagged through the UI below.
      await table(db, tenantId, 'assets').where({ asset_id: otherAssetId }).update({ requestable: true });

      // 1. The MSP user flags the asset Requestable from the asset edit form.
      await page.goto(`${getBaseUrl()}/msp/assets/${assetId}/edit`, { waitUntil: 'domcontentloaded', timeout: 90_000 });
      const requestable = page.locator('#asset-requestable');
      await expect(requestable).toBeVisible({ timeout: 30_000 });
      await requestable.check();
      await page.locator('#asset-form-container button[type="submit"]').click();
      await expect
        .poll(
          async () =>
            (await table(db, tenantId, 'assets').where({ asset_id: assetId }).first<{ requestable: boolean }>('requestable'))?.requestable,
          { timeout: 30_000 }
        )
        .toBe(true);

      // 2. A published form with an Equipment field, and a published mapping to "Check out to requester".
      const definitionId = uuidv4();
      const versionId = uuidv4();
      const formSchema = { fields: [{ key: 'equipment', type: 'equipment', label: 'Equipment', required: true }] };
      const shared = {
        execution_provider: 'store-only',
        execution_config: {},
        form_behavior_provider: 'basic',
        form_behavior_config: {},
        visibility_provider: 'all-authenticated-client-users',
        visibility_config: {},
      };
      await table(db, tenantId, 'service_request_definitions').insert({
        tenant: tenantId, definition_id: definitionId, name: 'Request equipment', form_schema: formSchema, lifecycle_state: 'published', ...shared,
      });
      await table(db, tenantId, 'service_request_definition_versions').insert({
        tenant: tenantId, version_id: versionId, definition_id: definitionId, version_number: 1, name: 'Request equipment',
        form_schema_snapshot: formSchema, ...shared,
      });
      const rules = {
        rules: [{ ruleId: uuidv4(), questionKey: 'equipment', destinationKind: 'equipment_checkout', targetFieldKey: 'check_out_to_requester' }],
      };
      const mappingId = uuidv4();
      const mappingVersionId = uuidv4();
      await table(db, tenantId, 'service_request_answer_mappings').insert({
        tenant: tenantId, mapping_id: mappingId, definition_id: definitionId, rules, lifecycle_state: 'published', current_version_id: null,
      });
      await table(db, tenantId, 'service_request_answer_mapping_versions').insert({
        tenant: tenantId, version_id: mappingVersionId, mapping_id: mappingId, definition_id: definitionId, version_number: 1, rules_snapshot: rules,
      });
      await table(db, tenantId, 'service_request_answer_mappings').where({ mapping_id: mappingId }).update({ current_version_id: mappingVersionId });

      // 3. The portal contact sees the asset by name with its availability, and nothing of the other client's.
      await page.goto('about:blank');
      await page.context().clearCookies();
      await setupClientAuthSession(page, portalUser.userId, portalUser.email, tenantId, getBaseUrl(), db);
      await page.goto(`${getBaseUrl()}/client-portal/request-services/${definitionId}`, { waitUntil: 'domcontentloaded', timeout: 90_000 });
      const select = page.locator('#request-service-field-equipment');
      await expect(select).toBeVisible({ timeout: 30_000 });
      await select.click();
      await expect(page.getByText(`${assetName} (S41-${assetId.slice(0, 6)}) - Available`).first()).toBeVisible({ timeout: 20_000 });
      await expect(page.getByText(otherAssetName)).toHaveCount(0);
      // Names, never ids.
      await expect(page.getByText(assetId)).toHaveCount(0);
      await page.getByText(`${assetName} (S41-${assetId.slice(0, 6)}) - Available`).first().click();
      await page.locator('#request-service-submit').click();
      await expect(page).toHaveURL(/request-services\?.*submitted=/, { timeout: 30_000 });

      const submission = await table(db, tenantId, 'service_request_submissions')
        .where({ definition_id: definitionId })
        .first<{ submission_id: string; contact_id: string }>('submission_id', 'contact_id');
      expect(submission.contact_id).toBe(portalUser.contactId);

      // 4. The MSP applies the answer mapping from the submission's detail.
      await signInAs(page, db, admin.tenant, admin.adminUser);
      await page.goto(`${getBaseUrl()}/msp/service-requests/${definitionId}`, { waitUntil: 'domcontentloaded', timeout: 90_000 });
      await page.getByText('Request equipment').first().waitFor({ timeout: 30_000 });
      const applyButton = page.locator(`#service-request-submission-mapping-apply-${submission.submission_id}`);
      if (!(await applyButton.isVisible().catch(() => false))) {
        // Open the submission from the editor's submissions list.
        await page.getByText(submission.submission_id.slice(0, 8), { exact: false }).first().click({ timeout: 20_000 }).catch(() => undefined);
      }
      await expect(applyButton).toBeVisible({ timeout: 30_000 });
      await applyButton.click();

      await expect
        .poll(
          async () =>
            table(db, tenantId, 'checkouts')
              .where({ item_kind: 'asset', item_id: assetId })
              .first<{ state: string; source: string; holder_kind: string; holder_id: string }>('state', 'source', 'holder_kind', 'holder_id'),
          { timeout: 30_000 }
        )
        .toMatchObject({ state: 'requested', source: 'request', holder_kind: 'contact', holder_id: portalUser.contactId });
      const stillFree = await table(db, tenantId, 'assets').where({ asset_id: assetId }).first<{ holder_kind: string | null }>('holder_kind');
      expect(stillFree.holder_kind).toBeNull();

      // 5. A different MSP user approves it from the asset page; the checkout is open for the requester.
      const approver = await createApprover(db, tenantId);
      await signInAs(page, db, admin.tenant, approver);
      await page.goto(`${getBaseUrl()}/msp/assets/${assetId}`, { waitUntil: 'domcontentloaded', timeout: 90_000 });
      await expect(page.locator('#asset-holder-requested-badge')).toBeVisible({ timeout: 30_000 });
      await page.locator('#asset-holder-approve-button').click();
      await expect(page.locator('#asset-holder-requested-badge')).toBeHidden({ timeout: 20_000 });
      await expect(page.locator('#asset-holder-chip')).toHaveAttribute('data-holder-kind', 'contact');

      const opened = await table(db, tenantId, 'checkouts')
        .where({ item_kind: 'asset', item_id: assetId })
        .first<{ state: string; source: string; holder_id: string; approved_by: string }>('state', 'source', 'holder_id', 'approved_by');
      expect(opened).toEqual({ state: 'open', source: 'request', holder_id: portalUser.contactId, approved_by: approver.userId });
    } finally {
      await db.destroy().catch(() => undefined);
    }
  });

  test('a requested product is approved from the stock-pool section and the pool drops by one', async ({ page }) => {
    test.setTimeout(300_000);
    await page.setViewportSize({ width: 1280, height: 900 });
    const db = createTestDbConnection();

    try {
      const admin = await createTenantAndLogin(db, page);
      const tenantId = admin.tenant.tenantId;
      const adminRoles = await table(db, tenantId, 'user_roles')
        .where({ user_id: admin.adminUser.userId })
        .select<Array<{ role_id: string }>>('role_id');
      await grantPermissions(db, tenantId, adminRoles.map((role) => role.role_id), MSP_PERMISSIONS);

      const clientId = admin.client?.clientId ?? uuidv4();
      if (!admin.client) {
        await table(db, tenantId, 'clients').insert({
          client_id: clientId, tenant: tenantId, client_name: `Oz ${clientId.slice(0, 6)}`, created_at: new Date(), updated_at: new Date(),
        });
      }
      const portalUser = await createClientUser(db, tenantId, clientId);

      // A requestable accessory with 3 units in the client's own pool.
      const productId = uuidv4();
      const productName = `Tin Man Dock ${productId.slice(0, 4)}`;
      const poolId = uuidv4();
      const serviceTypeId = uuidv4();
      await table(db, tenantId, 'service_types').insert({ tenant: tenantId, id: serviceTypeId, name: `Accessories ${serviceTypeId.slice(0, 4)}`, is_active: true, order_number: 1 });
      await table(db, tenantId, 'service_catalog').insert({
        tenant: tenantId, service_id: productId, service_name: productName, sku: `DOCK-${productId.slice(0, 4)}`,
        custom_service_type_id: serviceTypeId, billing_method: 'fixed', item_kind: 'product', default_rate: 15000,
      });
      await table(db, tenantId, 'product_inventory_settings').insert({
        tenant: tenantId, service_id: productId, track_stock: true, is_serialized: false, asset_role: 'accessory', requestable: true,
      });
      await table(db, tenantId, 'stock_locations').insert({
        tenant: tenantId, location_id: poolId, name: 'Oz Closet', location_type: 'client_site', client_id: clientId, is_active: true,
      });
      await table(db, tenantId, 'stock_levels').insert({
        tenant: tenantId, service_id: productId, location_id: poolId, quantity_on_hand: 3, reserved_quantity: 0, held_quantity: 0,
      });
      const onHand = async () =>
        Number((await table(db, tenantId, 'stock_levels').where({ service_id: productId, location_id: poolId }).first<{ quantity_on_hand: number }>('quantity_on_hand')).quantity_on_hand);

      const definitionId = uuidv4();
      const versionId = uuidv4();
      const formSchema = { fields: [{ key: 'equipment', type: 'equipment', label: 'Equipment', required: true }] };
      const shared = {
        execution_provider: 'store-only', execution_config: {}, form_behavior_provider: 'basic', form_behavior_config: {},
        visibility_provider: 'all-authenticated-client-users', visibility_config: {},
      };
      await table(db, tenantId, 'service_request_definitions').insert({
        tenant: tenantId, definition_id: definitionId, name: 'Request equipment', form_schema: formSchema, lifecycle_state: 'published', ...shared,
      });
      await table(db, tenantId, 'service_request_definition_versions').insert({
        tenant: tenantId, version_id: versionId, definition_id: definitionId, version_number: 1, name: 'Request equipment',
        form_schema_snapshot: formSchema, ...shared,
      });
      const rules = {
        rules: [{ ruleId: uuidv4(), questionKey: 'equipment', destinationKind: 'equipment_checkout', targetFieldKey: 'check_out_to_requester' }],
      };
      const mappingId = uuidv4();
      const mappingVersionId = uuidv4();
      await table(db, tenantId, 'service_request_answer_mappings').insert({
        tenant: tenantId, mapping_id: mappingId, definition_id: definitionId, rules, lifecycle_state: 'published', current_version_id: null,
      });
      await table(db, tenantId, 'service_request_answer_mapping_versions').insert({
        tenant: tenantId, version_id: mappingVersionId, mapping_id: mappingId, definition_id: definitionId, version_number: 1, rules_snapshot: rules,
      });
      await table(db, tenantId, 'service_request_answer_mappings').where({ mapping_id: mappingId }).update({ current_version_id: mappingVersionId });

      // Portal contact requests the product.
      await page.goto('about:blank');
      await page.context().clearCookies();
      await setupClientAuthSession(page, portalUser.userId, portalUser.email, tenantId, getBaseUrl(), db);
      await page.goto(`${getBaseUrl()}/client-portal/request-services/${definitionId}`, { waitUntil: 'domcontentloaded', timeout: 90_000 });
      const select = page.locator('#request-service-field-equipment');
      await expect(select).toBeVisible({ timeout: 30_000 });
      await select.click();
      await page.getByText(productName).first().click({ timeout: 20_000 });
      await page.locator('#request-service-submit').click();
      await expect(page).toHaveURL(/request-services\?.*submitted=/, { timeout: 30_000 });

      const submission = await table(db, tenantId, 'service_request_submissions')
        .where({ definition_id: definitionId })
        .first<{ submission_id: string }>('submission_id');

      // The MSP applies the mapping: a requested product checkout, no stock moved yet.
      await signInAs(page, db, admin.tenant, admin.adminUser);
      await page.goto(`${getBaseUrl()}/msp/service-requests/${definitionId}`, { waitUntil: 'domcontentloaded', timeout: 90_000 });
      const applyButton = page.locator(`#service-request-submission-mapping-apply-${submission.submission_id}`);
      if (!(await applyButton.isVisible().catch(() => false))) {
        await page.getByText(submission.submission_id.slice(0, 8), { exact: false }).first().click({ timeout: 20_000 }).catch(() => undefined);
      }
      await expect(applyButton).toBeVisible({ timeout: 30_000 });
      await applyButton.click();
      await expect
        .poll(
          async () =>
            table(db, tenantId, 'checkouts')
              .where({ item_kind: 'product', item_id: productId })
              .first<{ state: string; origin_stock_location_id: string }>('state', 'origin_stock_location_id'),
          { timeout: 30_000 }
        )
        .toMatchObject({ state: 'requested', origin_stock_location_id: poolId });
      expect(await onHand()).toBe(3);

      // A different MSP user approves it from the client's spare-stock pool section.
      const approver = await createApprover(db, tenantId);
      await signInAs(page, db, admin.tenant, approver);
      await page.goto(`${getBaseUrl()}/msp/clients/${clientId}?tab=assets`, { waitUntil: 'domcontentloaded', timeout: 90_000 });
      await expect(page.locator(`#client-stock-pool-pending-${poolId}-${productId}`)).toBeVisible({ timeout: 30_000 });
      const checkout = await table(db, tenantId, 'checkouts')
        .where({ item_kind: 'product', item_id: productId })
        .first<{ checkout_id: string }>('checkout_id');
      await page.locator(`#client-stock-pool-approve-${checkout.checkout_id}`).click();
      await expect(page.locator(`#client-stock-pool-pending-${poolId}-${productId}`)).toBeHidden({ timeout: 20_000 });

      expect(await onHand()).toBe(2);
      const opened = await table(db, tenantId, 'checkouts')
        .where({ checkout_id: checkout.checkout_id })
        .first<{ state: string; approved_by: string }>('state', 'approved_by');
      expect(opened).toEqual({ state: 'open', approved_by: approver.userId });
    } finally {
      await db.destroy().catch(() => undefined);
    }
  });
});
