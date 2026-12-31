import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { tenantDb } from '@alga-psa/db';
import { createTenantAndLogin, createTestDbConnection } from './helpers/testSetup';
import { createCloseRulesFixture } from '../integration/helpers/closeRulesFixture';

const baseUrl = process.env.BASE_URL;
const emulator = process.env.ZOOM_PHONE_EMULATOR_URL;
const control = process.env.ALGASIM_CONTROL_URL;

test('T010 connects Zoom Phone and shows the interaction and voicemail ticket', async ({ page, request }) => {
  test.skip(!baseUrl || !emulator || !control, 'Requires a dedicated EE test server, worker and Zoom Phone emulator suite');
  test.setTimeout(120000);
  const db = createTestDbConnection();
  try {
    const data = await createTenantAndLogin(db, page, { baseUrl });
    const tenant = data.tenant.tenantId;
    const table = (name: string) => tenantDb(db, tenant).table(name);
    await table('tenants').update({ plan: 'pro' });
    const role = await table('roles').where({ role_name: 'Test Admin' }).first();
    for (const [resource, action] of [['system_settings', 'read'], ['system_settings', 'update'], ['interaction', 'read'], ['contact', 'read'], ['document', 'read']]) {
      const permission_id = randomUUID();
      await table('permissions').insert({ tenant, permission_id, resource, action, msp: true, client: false });
      await table('role_permissions').insert({ tenant, role_id: role.role_id, permission_id });
    }
    const fixture = await createCloseRulesFixture(db, tenant, data.adminUser.userId);
    const caller_number = '+12025550100';
    if (!await table('statuses').where({ status_type: 'interaction', is_closed: false }).first()) {
      await table('statuses').insert({
        tenant, status_id: randomUUID(), name: 'Logged', status_type: 'interaction',
        order_number: 10, is_closed: false, is_default: false, created_by: data.adminUser.userId,
      });
    }
    await table('contact_phone_numbers').insert({
      tenant, contact_phone_number_id: randomUUID(), contact_name_id: fixture.contactId,
      phone_number: caller_number, canonical_type: 'work', is_default: true, display_order: 0,
    });

    await page.goto(`${baseUrl}/msp/settings?tab=integrations&category=communication`);
    await page.locator('#integration-subnav-communication-telephony').click();
    await page.locator('#telephony-provider-configure-zoom-phone').click();
    await page.locator('#zoom-phone-accountId').fill('algasim-zoom');
    await page.locator('#zoom-phone-clientId').fill('algasim-client');
    await page.locator('#zoom-phone-clientSecret').fill('algasim-secret');
    await page.locator('#zoom-phone-webhookSecret').fill('algasim-webhook');
    await page.locator('#zoom-phone-test').click();
    await expect(page.locator('#zoom-phone-message')).toHaveText('Connected to Zoom Phone.');
    await page.locator('#zoom-phone-save').click();
    await page.locator('#zoom-phone-voicemail').click();
    await expect(page.locator('#zoom-phone-voicemail')).toHaveAttribute('aria-checked', 'true');
    const url = await page.locator('#zoom-phone-url').inputValue();
    expect(new URL(url).origin).toBe(new URL(baseUrl!).origin);
    const deliver = async (action: string, payload: object) => {
      const response = await request.post(`${control}/control/zoom-phone/actions/${action}`, { data: { url, ...payload } });
      expect((await response.json()).result.status).toBe(200);
    };
    await deliver('validate', {});
    const call = { caller_number, call_id: randomUUID(), start_time: new Date().toISOString() };
    await deliver('send', { event: 'phone.callee_call_element_completed', object: {
      call_elements: [{ ...call, call_element_id: randomUUID(), result: 'missed' }],
    } });
    const record = () => table('telephony_call_records').where({ provider_call_id: call.call_id }).first();
    await expect.poll(async () => (await record())?.interaction_id, { timeout: 30000 }).toBeTruthy();
    await deliver('send', { event: 'phone.voicemail_received', object: {
      ...call, id: randomUUID(), download_url: `${emulator}/audio/voicemail`,
    } });
    await expect.poll(async () => (await record())?.ticket_id, { timeout: 30000 }).toBeTruthy();
    const row = await record();
    await page.goto(`${baseUrl}/msp/interactions`);
    await expect(page.locator(`#overall-interaction-title-${row.interaction_id}`)).toBeVisible();
    await page.locator('#interactions-workspace-calls-tab').click();
    const ticket = page.locator(`#telephony-call-ticket-link-${row.call_record_id}`);
    await expect(ticket).toHaveAttribute('href', `/msp/tickets/${row.ticket_id}`);
    await ticket.click();
    await expect(page.getByText('Voicemail from +1 (202) 555-0100').first()).toBeVisible();
  } finally {
    await db.destroy();
  }
});
