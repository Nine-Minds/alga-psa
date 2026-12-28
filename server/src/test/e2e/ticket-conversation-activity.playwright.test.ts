/**
 * T018. Run against a migrated test app with ticket-conversations admitted.
 * Set FORCE_CAPABILITIES=ticket-conversations:on for the Playwright process and the app server.
 * Against an existing test server, set PLAYWRIGHT_SKIP_WEB_SERVER=true and match its capability override and auth environment.
 */
import { test, expect, type Page } from '@playwright/test';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { forcedValue } from '@alga-psa/core/capability';
import { tenantDb } from '@alga-psa/db';
import { applyTestEnvDefaults, createTenantAndLogin, createTestDbConnection, getBaseUrl } from './helpers/testSetup';

applyTestEnvDefaults();

const capabilityForced = forcedValue(process.env.FORCE_CAPABILITIES, 'ticket-conversations') === 'on';
const destination = '[id$="-conversation-navigator-destination"]';
const neutral = 'This conversation is unavailable.';

async function chooseConversation(page: Page, name: string | RegExp) {
  const button = page.getByRole('navigation', { name: 'Conversations' }).getByRole('button', { name, exact: true });
  const selector = page.getByRole('combobox', { name: 'Conversations', exact: true });
  await expect(button.or(selector)).toBeVisible();
  if (await selector.isVisible()) {
    await selector.click();
    await page.getByRole('option', { name, exact: true }).click();
  } else {
    await button.click();
  }
}

for (const layout of ['entry', 'grid'] as const) {
  test(`T018: conversation activity and links in the ${layout} layout`, async ({ page }) => {
    test.skip(!capabilityForced, 'Set FORCE_CAPABILITIES=ticket-conversations:on for Playwright and the app server.');
    test.setTimeout(180_000);
    const db = createTestDbConnection();

    try {
      await page.setViewportSize({ width: 1600, height: 1000 });
      const tenantData = await createTenantAndLogin(db, page, { companyName: 'Conversation activity test' });
      const tenant = tenantData.tenant.tenantId;
      const userId = tenantData.adminUser.userId;
      const scoped = tenantDb(db, tenant);
      await scoped.table('user_preferences').insert({
        tenant, user_id: userId, setting_name: 'ticket_detail_layout', setting_value: JSON.stringify(layout),
      });

      const ticketId = randomUUID();
      const plainTicketId = randomUUID();
      const boardId = randomUUID();
      const statusId = randomUUID();
      const priorityId = randomUUID();
      await scoped.table('boards').insert({ tenant, board_id: boardId, board_name: 'Service desk' });
      await scoped.table('statuses').insert({
        tenant, status_id: statusId, name: 'Open', status_type: 'ticket', is_closed: false, order_number: 1,
      });
      await scoped.table('priorities').insert({
        tenant, priority_id: priorityId, priority_name: 'Normal', color: '#808080', order_number: 1, created_by: userId,
      });
      await scoped.table('tickets').insert([ticketId, plainTicketId].map((id) => ({
        tenant, ticket_id: id, ticket_number: id.slice(0, 8), title: 'Conversation activity ticket',
        client_id: tenantData.client!.clientId, board_id: boardId, status_id: statusId, priority_id: priorityId,
        entered_at: new Date('2026-12-01T10:00:00Z'), entered_by: userId,
      })));

      const mainId = randomUUID();
      const mainTimestamp = new Date('2026-12-01T10:01:00Z');
      const mainText = 'Initial request in the ticket stream';
      await db.transaction(async (trx) => {
        const table = tenantDb(trx, tenant).table;
        await table('comment_threads').insert({
          tenant, ticket_id: ticketId, thread_id: mainId, root_comment_id: mainId, is_internal: false,
        });
        await table('comments').insert({
          tenant, ticket_id: ticketId, thread_id: mainId, comment_id: mainId, is_internal: false,
          user_id: userId, author_type: 'internal', is_resolution: false,
          note: JSON.stringify([{ type: 'paragraph', content: [{ type: 'text', text: mainText }] }]), created_at: mainTimestamp,
        });
      });

      const baseUrl = getBaseUrl();
      const capability = await page.request.get(`${baseUrl}/api/v1/capabilities/ticket-conversations`);
      expect(capability.ok(), 'The test server must admit ticket conversations. Check its FORCE_CAPABILITIES setting.').toBe(true);
      expect(await capability.json()).toMatchObject({ admitted: true });
      const ticketUrl = `${baseUrl}/msp/tickets/${ticketId}?returnFilters=page%3D2`;
      await page.goto(ticketUrl);
      await page.locator('[id$="-conversation-navigator-new"]').click();
      const dialog = page.getByRole('dialog', { name: 'New conversation' });
      const name = 'Internal investigation';
      const namedText = 'Investigation findings for the internal team';
      await dialog.getByRole('textbox', { name: 'Name' }).fill(name);
      await dialog.getByRole('button', { name: 'Create', exact: true }).click();
      await expect(page.getByRole('heading', { name, exact: true })).toBeVisible();
      const conversationId = new URL(page.url()).searchParams.get('conversation');
      expect(conversationId).toBeTruthy();

      const key = randomBytes(32).toString('hex');
      await scoped.table('api_keys').insert({
        tenant, user_id: userId, api_key: createHash('sha256').update(key).digest('hex'),
        description: 'T018 conversation fixture', purpose: 'general', active: true,
      });
      const post = await page.request.post(`${baseUrl}/api/v1/tickets/${ticketId}/conversations/${conversationId}/messages`, {
        headers: { 'x-api-key': key, 'x-tenant-id': tenant },
        data: { operationId: randomUUID(), content: namedText },
      });
      expect(post.status()).toBe(201);
      const { data: { commentId } } = await post.json();

      const namedUrl = `${ticketUrl}&conversation=${conversationId}`;
      const namedLink = `${namedUrl}#comment-${commentId}`;
      await chooseConversation(page, 'Ticket');
      await expect(page).toHaveURL(ticketUrl);
      await expect(page.getByText(mainText, { exact: true })).toBeVisible();
      await chooseConversation(page, /^Internal investigation ·/);
      await expect(page).toHaveURL(namedUrl);
      await expect(page.locator(destination)).toContainText(namedText);
      await page.goBack();
      await expect(page).toHaveURL(ticketUrl);
      await expect(page.getByText(mainText, { exact: true })).toBeVisible();
      await page.goForward();
      await expect(page).toHaveURL(namedUrl);
      await expect(page.locator(destination)).toContainText(namedText);
      await page.reload();
      await expect(page).toHaveURL(namedUrl);
      await expect(page.locator(destination)).toContainText(namedText);

      await page.goto(namedLink);
      const linked = page.locator(`#comment-${commentId}`);
      await expect(linked).toHaveAttribute('aria-current', 'true');
      await expect(linked).toBeInViewport();

      await chooseConversation(page, 'All activity');
      await expect(page).toHaveURL(`${ticketUrl}&conversation=all`);
      const activity = page.getByRole('region', { name: 'All activity' });
      const entries = activity.getByRole('listitem');
      await expect(entries).toHaveCount(2);
      await expect(entries.nth(0)).toContainText('Ticket');
      await expect(entries.nth(0)).toContainText(mainText);
      await expect(entries.nth(1)).toContainText(name);
      await expect(entries.nth(1)).toContainText(namedText);
      await expect(activity.getByRole('textbox')).toHaveCount(0);
      await expect(activity.getByRole('button')).toHaveText(['Reply', 'Reply']);
      await entries.nth(1).getByRole('button', { name: 'Reply' }).click();
      await expect(page).toHaveURL(namedLink);
      await expect(linked).toBeFocused();

      const mainLink = `${ticketUrl}#comment-${mainId}`;
      await page.goto(mainLink);
      await expect(page.locator(`[id="${mainId}"]`)).toHaveAttribute('aria-current', 'true');
      await expect(page.locator(`[id="${mainId}"]`)).toBeInViewport();

      // A real conversation belonging to another ticket and an unknown id have the same presentation.
      for (const deniedId of [conversationId, randomUUID()]) {
        await page.goto(`${baseUrl}/msp/tickets/${plainTicketId}?conversation=${deniedId}#comment-${commentId}`);
        await expect(page.getByRole('alert').filter({ hasText: neutral })).toHaveText(neutral);
        await expect(page.getByRole('button', { name: 'Back to Ticket', exact: true })).toBeVisible();
        await expect(page.locator(destination)).toHaveCount(0);
        await expect(page.getByRole('navigation', { name: 'Conversations' })).toHaveCount(0);
        await expect(page.getByRole('combobox', { name: 'Conversations' })).toHaveCount(0);
        await expect(page.getByText(namedText, { exact: true })).toHaveCount(0);
        await expect(page.getByText(name, { exact: true })).toHaveCount(0);
      }
    } finally {
      await db.destroy();
    }
  });
}
