/**
 * T017 (S12, F029 + F030): the operational surface resolves per principal.
 *
 * A seat technician signs in to the MSP application and sees the operational surface only: tickets, projects,
 * devices, documents and time. Billing, settings, user administration, dispatch, reports and the co-managed
 * administration answer not found. The one exception is the technician's own profile (`/msp/profile`), which opens with
 * seat-scoped tabs (no API Keys). The technician cannot be given an API key, and a REST request made with a key
 * that predates the seat is refused.
 *
 * STATUS: written, NOT RUN. It needs the app server and the e2e database, and this slice was built without
 * starting either. Seeding is deliberately done from rows, with the same S10-independent helpers the seat
 * authority integration test uses (arrangement, assignment, membership index, seat role): the invitation and
 * acceptance flow belongs to a later slice, so this test does not depend on it. The server-side halves of every
 * assertion below are covered by unit and database tests that did run:
 *   server/src/test/unit/productSurfacePrincipal.test.ts      routes, menu, API and capability resolution
 *   server/src/test/unit/product/serverProductRouteGuard.test.tsx
 *   server/src/test/unit/product/principalActionGuard.test.ts server-action guards
 *   server/src/test/unit/api/seatPrincipalCredentials.test.ts key issuance and REST refusal
 *   server/src/test/integration/coManagedSeatPrincipal.db.test.ts principal derivation on real Postgres
 */
import { test, expect, type Page } from '@playwright/test';
import crypto from 'node:crypto';
import { v4 as uuidv4 } from 'uuid';
import { tenantDb } from '@alga-psa/db';
import { createCoManagedSeatArrangement, setCoManagedSeatBoardScope } from '@alga-psa/co-managed/seatArrangement';
import { admitCoManagedSeatRole, CO_MANAGED_SEAT_ROLE_GRANTS, runAsCoManagedSeatLifecycle } from '@alga-psa/co-managed/seatRole';
import { CO_MANAGED_SEAT_RESOLVER_ID } from '@alga-psa/co-managed/seatAuthority';
import { retainBuiltinResolverSubject } from '@alga-psa/authorization/subject';

import {
  applyTestEnvDefaults,
  createTenantAndLogin,
  createTestDbConnection,
  getBaseUrl,
  setupAuthSession,
  type TenantTestData,
} from './helpers/testSetup';

applyTestEnvDefaults();

const baseUrl = getBaseUrl();
const DAY = 86_400_000;

const OPERATIONAL_HREFS = ['/msp/tickets', '/msp/projects', '/msp/assets', '/msp/documents', '/msp/time-entry'];
const CLOSED_ROUTES = [
  '/msp/billing',
  '/msp/settings',
  '/msp/settings/users',
  '/msp/technician-dispatch',
  '/msp/schedule',
  '/msp/reports',
  '/msp/co-managed',
  '/msp/clients',
  '/msp/tickets/customer',
  '/msp/profile/anything',
];

type Db = ReturnType<typeof createTestDbConnection>;

/** An active seat technician of a sponsor tenant, seeded from rows; returns the technician as a signed-in session's user. */
async function seedSeatTechnician(db: Db, tenantData: TenantTestData) {
  const tenant = tenantData.tenant.tenantId;
  const clientId = tenantData.client!.clientId;

  await db('co_managed_entitlements').insert({
    tenant, source: 'hosted', source_reference: `sub_${uuidv4()}`, capacity: 3,
    verified_at: new Date(Date.now() - 400 * DAY), valid_until: new Date(Date.now() + 365 * DAY),
  });
  await db('tenants').where({ tenant }).update({ product_code: 'psa', plan: 'pro' });

  const arrangement = await createCoManagedSeatArrangement(db, { sponsorTenant: tenant, clientId, operationId: uuidv4(), seats: 1 });

  const userId = uuidv4();
  const email = `seat-${userId.slice(0, 8)}@example.com`;
  await tenantDb(db, tenant).table('users').insert({
    tenant, user_id: userId, username: email, email, first_name: 'Seat', last_name: 'Technician',
    hashed_password: 'not-used-the-session-is-injected', user_type: 'internal', is_inactive: false,
  });

  await runAsCoManagedSeatLifecycle(() => db.transaction(async (trx) => {
    const roleId = await admitCoManagedSeatRole(trx, tenant);
    await tenantDb(trx, tenant).table('user_roles').insert({ tenant, user_id: userId, role_id: roleId });
    await retainBuiltinResolverSubject(trx, { tenant, userId }, CO_MANAGED_SEAT_RESOLVER_ID);
    await tenantDb(trx, tenant).table('co_managed_seat_assignments').insert({
      tenant, assignment_id: uuidv4(), arrangement_id: arrangement.arrangement_id, user_id: userId, state: 'active',
    });
  }));

  return { userId, email };
}

/** A key row as an earlier life of the user would have left it: hashed like every key, plaintext known to the test. */
async function seedKey(db: Db, tenant: string, userId: string) {
  const plaintext = crypto.randomBytes(24).toString('hex');
  await tenantDb(db, tenant).table('api_keys').insert({
    tenant, api_key_id: uuidv4(), user_id: userId, api_key: crypto.createHash('sha256').update(plaintext).digest('hex'),
    description: 'key that predates the seat', active: true, purpose: 'general',
  });
  return plaintext;
}

async function signInAs(page: Page, db: Db, tenantData: TenantTestData, user: { userId: string; email: string }) {
  await page.context().clearCookies();
  await setupAuthSession(page, { ...tenantData, adminUser: user }, baseUrl, db);
}

test.describe('Co-managed seat: the operational surface resolves per principal (T017)', () => {
  test('a seat technician sees only the operational surface, cannot hold an API key, and is refused on REST', async ({ page, request }) => {
    test.setTimeout(300_000);
    const db = createTestDbConnection();

    try {
      const tenantData = await createTenantAndLogin(db, page, { companyName: `Seat surface ${uuidv4().slice(0, 6)}` });
      const tenant = tenantData.tenant.tenantId;

      // The control: MSP staff (the admin) have a key and use it. A refusal below is the seat's, not the setup's.
      const adminKey = await seedKey(db, tenant, tenantData.adminUser.userId);
      const adminRest = await request.get(`${baseUrl}/api/v1/tickets`, { headers: { 'x-api-key': adminKey, 'x-tenant-id': tenant } });
      expect(adminRest.status(), 'MSP staff REST access must not change').not.toBe(401);

      const seat = await seedSeatTechnician(db, tenantData);
      // A key the technician held before becoming a seat technician.
      const priorKey = await seedKey(db, tenant, seat.userId);

      await signInAs(page, db, tenantData, seat);

      // The menu: the operational surface and nothing else.
      const landing = await page.goto(`${baseUrl}/msp/tickets`, { waitUntil: 'domcontentloaded' });
      expect(landing?.status()).toBe(200);
      for (const href of OPERATIONAL_HREFS) {
        await expect(page.locator(`a[href^="${href}"]`).first(), `menu offers ${href}`).toBeVisible();
      }
      for (const href of ['/msp/billing', '/msp/settings', '/msp/technician-dispatch', '/msp/schedule', '/msp/reports', '/msp/clients', '/msp/co-managed']) {
        await expect(page.locator(`a[href^="${href}"]`), `menu hides ${href}`).toHaveCount(0);
      }

      // Every closed route is not found, reached directly by URL.
      for (const route of CLOSED_ROUTES) {
        const response = await page.goto(`${baseUrl}${route}`, { waitUntil: 'domcontentloaded' });
        expect(response?.status(), `${route} is not found for a seat technician`).toBe(404);
      }

      // The MSP home (where sign-in, `/` and the logo send everyone) lands a seat technician in its own home.
      for (const home of ['/msp', '/msp/dashboard']) {
        const response = await page.goto(`${baseUrl}${home}`, { waitUntil: 'domcontentloaded' });
        expect(response?.status(), `${home} lands a seat technician in its surface`).toBe(200);
        expect(new URL(page.url()).pathname).toBe('/msp/tickets');
      }

      // The operational routes still open.
      for (const route of OPERATIONAL_HREFS) {
        const response = await page.goto(`${baseUrl}${route}`, { waitUntil: 'domcontentloaded' });
        expect(response?.status(), `${route} opens for a seat technician`).toBe(200);
      }

      // T001: Profile opens from the header account menu (no swallowed failures: each step must succeed).
      await page.goto(`${baseUrl}/msp/tickets`, { waitUntil: 'domcontentloaded' });
      await page.locator('#user-menu-trigger').click();
      await page.locator('#user-profile-menu-item').click();
      await expect(page).toHaveURL(/\/msp\/profile/);
      await expect(page.locator('#email')).toHaveValue(seat.email);

      // ...and by direct URL.
      const profile = await page.goto(`${baseUrl}/msp/profile`, { waitUntil: 'domcontentloaded' });
      expect(profile?.status(), 'the self-profile opens for a seat technician').toBe(200);
      await expect(page.locator('#email')).toHaveValue(seat.email);
      // The picture is read-only: a seat could upload one but its document-read rules would refuse to serve it back.
      await expect(page.locator('[data-automation-id="user-avatar-readonly"]')).toBeVisible();
      await expect(page.locator('[data-automation-id="edit-user-image-button"]')).toHaveCount(0);

      // Edit a personal field, save, reload: the value persists. The original value is restored afterwards so a
      // rerun against the same rows starts from the same state.
      const originalFirstName = await page.locator('#firstName').inputValue();
      await page.locator('#firstName').fill('Seated');
      await page.locator('#save-button').click();
      await page.reload({ waitUntil: 'domcontentloaded' });
      await expect(page.locator('#firstName')).toHaveValue('Seated');
      await page.locator('#firstName').fill(originalFirstName);
      await page.locator('#save-button').click();
      await page.reload({ waitUntil: 'domcontentloaded' });
      await expect(page.locator('#firstName')).toHaveValue(originalFirstName);

      // T001: the same technician still gets 404 on user administration, in this same flow (also in CLOSED_ROUTES).
      const userAdmin = await page.goto(`${baseUrl}/msp/settings/users`, { waitUntil: 'domcontentloaded' });
      expect(userAdmin?.status(), 'user administration is not found for the technician after using the profile').toBe(404);

      // T002: no API keys tab (API & MCP in Enterprise), and a saved ?tab=api-keys link lands on Profile without mounting key management.
      await page.goto(`${baseUrl}/msp/profile`, { waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('tab', { name: /Profile/i }).first()).toBeVisible();
      await expect(page.getByRole('tab', { name: /API (keys|& MCP)/i })).toHaveCount(0);
      await page.goto(`${baseUrl}/msp/profile?tab=api-keys`, { waitUntil: 'domcontentloaded' });
      await expect(page.locator('#firstName')).toBeVisible();
      await expect(page.getByRole('tab', { name: /API (keys|& MCP)/i })).toHaveCount(0);

      // No API key can be issued: the issuance boundary refuses, whatever the caller, with the profile tab hidden too.
      // (The boundary is exercised directly.)
      const { ApiKeyService } = await import('@alga-psa/auth');
      await expect(ApiKeyService.createApiKey(seat.userId, 'attempt', undefined, { tenantId: tenant })).rejects.toMatchObject({
        code: 'API_CREDENTIALS_REFUSED',
      });
      const issued = await tenantDb(db, tenant).table('api_keys').where({ user_id: seat.userId, description: 'attempt' });
      expect(issued).toHaveLength(0);

      // REST: the key that predates the seat is refused, with and without the tenant header.
      const headerVariants: Array<Record<string, string>> = [{ 'x-api-key': priorKey, 'x-tenant-id': tenant }, { 'x-api-key': priorKey }];
      for (const headers of headerVariants) {
        const rest = await request.get(`${baseUrl}/api/v1/tickets`, { headers });
        expect(rest.status()).toBe(401);
      }

      // T002 control: an ordinary MSP user (the tenant admin) gets the API keys tab, and the same link selects it.
      await signInAs(page, db, tenantData, tenantData.adminUser);
      await page.goto(`${baseUrl}/msp/profile?tab=api-keys`, { waitUntil: 'domcontentloaded' });
      const apiKeysTab = page.getByRole('tab', { name: /API (keys|& MCP)/i });
      await expect(apiKeysTab).toBeVisible();
      await expect(apiKeysTab).toHaveAttribute('aria-selected', 'true');
      await page.goto(`${baseUrl}/msp/profile`, { waitUntil: 'domcontentloaded' });
      await expect(page.locator('[data-automation-id="edit-user-image-button"]')).toBeVisible();
    } finally {
      await db.destroy();
    }
  });
});

/**
 * T009 (S7, F010 / F011), seat-technician steps: a seat technician adds a contact from Add Ticket.
 *
 * STATUS: run and passing at 207b780848 (headless Chromium, against a running app and its database; no web server is started).
 * Seeding runs inside runAsCoManagedSeatLifecycle, which the managed-role ownership guard requires for the seat-role user_roles row.
 * The add-client absence check is scoped to the quick-add contact dialog (the ticket's own client picker shows
 * 'Add new client'). The server-side halves also run as database tests:
 *   server/src/test/integration/coManagedSeatContactCreate.db.test.ts           create, other client, no client,
 *                                                                               revoked, generic duplicate
 *   server/src/test/integration/coManagedSeatContactCreateMigration.db.test.ts  the role grant
 */
test.describe('Co-managed seat: a technician adds a contact from Add Ticket (T009)', () => {
  test('the client is fixed, saving selects the new contact, and a duplicate at another client is generic', async ({ page }) => {
    test.setTimeout(300_000);
    const db = createTestDbConnection();

    try {
      const tenantData = await createTenantAndLogin(db, page, { companyName: `Seat contact ${uuidv4().slice(0, 6)}` });
      const tenant = tenantData.tenant.tenantId;
      const ownClient = await db('clients').where({ tenant, client_id: tenantData.client!.clientId }).first();
      // The test tenant starts with a handful of permission rows. A real PSA tenant holds the whole MSP catalog, which
      // the seat role's grants (contact:read, contact:create, ...) resolve against; add the rows the seat role needs.
      for (const grant of CO_MANAGED_SEAT_ROLE_GRANTS) {
        const [resource, action] = grant.split(':');
        if (!await db('permissions').where({ tenant, resource, action, msp: true }).first()) {
          await db('permissions').insert({ tenant, permission_id: uuidv4(), resource, action, msp: true, client: false });
        }
      }
      const seat = await seedSeatTechnician(db, tenantData);

      const arrangement = await db('co_managed_seat_arrangements').where({ tenant, client_id: ownClient.client_id }).first();
      const boardId = uuidv4();
      await db('boards').insert({ tenant, board_id: boardId, board_name: `Seat board ${boardId.slice(0, 6)}`, is_default: false });
      await setCoManagedSeatBoardScope(db, { sponsorTenant: tenant, arrangementId: arrangement.arrangement_id, boards: [{ boardId, canCreate: true }] });

      // A contact at another client holds an email the technician will try to reuse.
      const otherClientName = `Other client ${uuidv4().slice(0, 6)}`;
      const otherClientId = uuidv4();
      await db('clients').insert({ ...ownClient, client_id: otherClientId, client_name: otherClientName });
      const heldEmail = `held-${uuidv4().slice(0, 8)}@example.com`;
      await db('contacts').insert({ tenant, contact_name_id: uuidv4(), client_id: otherClientId, full_name: 'Held Holder', email: heldEmail, is_inactive: false });

      await signInAs(page, db, tenantData, seat);
      await page.goto(`${baseUrl}/msp/tickets`, { waitUntil: 'domcontentloaded' });
      await page.locator('#add-ticket-button').click();
      await expect(page.locator('#ticket-quick-add-dialog-dialog')).toBeVisible();
      // The contact picker appears once a client is chosen; the technician is offered only the arrangement's.
      await page.locator('#ticket-quick-add-client-trigger').click();
      await page.locator(`#ticket-quick-add-client-option-${ownClient.client_id}`).click();
      // The ticket's own client dropdown (which offers '+ Add new client') must be closed before the contact dialog opens.
      await expect(page.locator(`#ticket-quick-add-client-option-${ownClient.client_id}`)).toHaveCount(0);

      const openQuickAddContact = async () => {
        await page.locator('#ticket-quick-add-contact').click();
        await page.locator('#contact-picker-add-new-btn').click();
        await expect(page.locator('#quick-add-contact-dialog-dialog')).toBeVisible();
        // The client is the arrangement's, read-only, with no picker and so no add-client option.
        await expect(page.locator('#quick-add-contact-client-fixed')).toHaveValue(ownClient.client_name);
        await expect(page.locator('#quick-add-contact-client')).toHaveCount(0);
        // Scoped to the contact dialog: the ticket's own client picker legitimately offers 'Add new client'.
        await expect(page.locator('#quick-add-contact-dialog-dialog').getByText('Add new client', { exact: false })).toHaveCount(0);
      };

      // A duplicate of an email held at another client: the generic message, naming neither contact nor client.
      await openQuickAddContact();
      await page.locator('#quick-add-contact-name').fill('Duplicate Attempt');
      await page.locator('#quick-add-contact-email-primary-email').fill(heldEmail);
      await page.locator('#quick-add-contact-submit').click();
      await expect(page.locator('#quick-add-contact-dialog-dialog')).toContainText(/already in use/i);
      await expect(page.locator('#quick-add-contact-dialog-dialog')).not.toContainText(otherClientName);
      await expect(page.locator('#quick-add-contact-dialog-dialog')).not.toContainText('Held Holder');
      await expect(page.locator('#quick-add-contact-existing-offer')).toHaveCount(0);
      await page.locator('#quick-add-contact-email-primary-email').fill(`new-${uuidv4().slice(0, 8)}@example.com`);
      await page.locator('#quick-add-contact-name').fill('Added By Technician');

      // Saving creates the contact at the arrangement's client and selects it on the ticket.
      await page.locator('#quick-add-contact-submit').click();
      await expect(page.locator('#quick-add-contact-dialog-dialog')).toHaveCount(0);
      await expect(page.locator('#ticket-quick-add-dialog-dialog')).toContainText('Added By Technician');
      const created = await db('contacts').where({ tenant, full_name: 'Added By Technician' }).first();
      expect(created?.client_id).toBe(ownClient.client_id);
    } finally {
      await db.destroy();
    }
  });
});
