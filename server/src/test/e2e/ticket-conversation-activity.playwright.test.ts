/**
 * T018. Run against a migrated test app with ticket-conversations admitted.
 * Set FORCE_CAPABILITIES=ticket-conversations:on for the Playwright process and the app server.
 * For T029, set EDITION=community in Playwright and run the Community build
 * with ticket-conversations enabled through the flag system and no capability override.
 * Against an existing test server, set PLAYWRIGHT_SKIP_WEB_SERVER=true and match its capability override and auth environment.
 */
import { test, expect, type Page } from '@playwright/test';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { forcedValue } from '@alga-psa/core/capability';
import { tenantDb } from '@alga-psa/db';
import { retainBuiltinResolverSubject } from '@alga-psa/authorization/subject';
import { CO_MANAGED_SEAT_RESOLVER_ID } from '@alga-psa/co-managed/seatAuthority';
import { applyTestEnvDefaults, createTenantAndLogin, createTestDbConnection, createTestTenant, getBaseUrl } from './helpers/testSetup';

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

async function expectReadableChoices(page: Page, visible: RegExp[], hidden: RegExp[] = []) {
  const nav = page.getByRole('navigation', { name: 'Conversations' });
  const selector = page.getByRole('combobox', { name: 'Conversations', exact: true });
  await expect(nav.or(selector)).toBeVisible();
  const narrow = await selector.isVisible();
  if (narrow) await selector.click();
  const choice = (name: RegExp) => narrow
    ? page.getByRole('option', { name })
    : nav.getByRole('button', { name });
  for (const name of visible) await expect(choice(name)).toBeVisible();
  for (const name of hidden) await expect(choice(name)).toHaveCount(0);
  if (narrow) await page.keyboard.press('Escape');
}

for (const variant of ['entry', 'grid', 'community'] as const) {
  const community = variant === 'community';
  const layout = community ? 'entry' : variant;
  const title = community ? 'T029: Community internal conversations with the rollout flag on'
    : `T018: conversation activity and links in the ${layout} layout`;
  test(title, async ({ page }) => {
    test.skip(community ? process.env.EDITION !== 'community' : !capabilityForced,
      community ? 'Run against a Community build with EDITION=community.'
        : 'Set FORCE_CAPABILITIES=ticket-conversations:on for Playwright and the app server.');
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
      expect(await capability.json()).toMatchObject(community ? { admitted: true, forced: null } : { admitted: true });
      const ticketUrl = `${baseUrl}/msp/tickets/${ticketId}?returnFilters=page%3D2`;
      await page.goto(ticketUrl);
      await page.locator('[id$="-conversation-navigator-new"]').click();
      const dialog = page.getByRole('dialog', { name: 'New conversation' });
      if (community) {
        await expect(dialog.getByRole('option', { name: 'Email', exact: true })).toHaveCount(0);
      }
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

      if (community) {
        const panel = page.locator(destination);
        const editor = panel.locator('[id$="-conversation-navigator-composer"] [contenteditable="true"]');
        const postButton = panel.getByRole('button', { name: 'Post', exact: true });
        await expect(postButton).toBeVisible();
        await expect(panel.getByRole('button', { name: 'Ask AI', exact: true })).toHaveCount(0);
        await expect(panel.locator('[id$="-ask-ai-form"]')).toHaveCount(0);
        const draftText = 'Restored Community draft';
        await editor.fill(draftText);
        await expect.poll(async () => (await scoped.table('conversation_drafts').where({
          conversation_id: conversationId, author_id: userId,
        }).first('content'))?.content).toContain(draftText);
        await chooseConversation(page, 'Ticket');
        await chooseConversation(page, /^Internal investigation ·/);
        await page.reload();
        await expect(editor).toContainText(draftText);
        await postButton.click();
        await expect(panel.getByText(draftText, { exact: true })).toBeVisible();
        await panel.locator(`#comment-${commentId}`).getByRole('button', { name: 'Reply', exact: true }).click();
        const replyText = 'Community reply';
        await editor.fill(replyText);
        await postButton.click();
        await expect(panel.getByText(replyText, { exact: true })).toBeVisible();
        await panel.getByRole('button', { name: 'Unfollow', exact: true }).click();
        await expect(panel.getByRole('button', { name: 'Follow', exact: true })).toBeVisible();
        await panel.getByRole('button', { name: 'Mark done', exact: true }).click();
        await expect(panel.getByRole('button', { name: 'Reopen', exact: true })).toBeVisible();
        await expect(panel.getByRole('button', { name: 'Ask AI', exact: true })).toHaveCount(0);
        return;
      }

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
      const mainLink = `${ticketUrl}#comment-${mainId}`;
      const nativeComment = page.locator(`[id="${mainId}"]`);
      await entries.nth(0).getByRole('button', { name: 'Reply' }).click();
      await expect(page).toHaveURL(mainLink);
      await expect(nativeComment).toHaveAttribute('aria-current', 'true');
      await expect(nativeComment).toBeInViewport();

      await chooseConversation(page, 'All activity');
      await entries.nth(1).getByRole('button', { name: 'Reply' }).click();
      await expect(page).toHaveURL(namedLink);
      await expect(linked).toBeFocused();

      await page.goto(mainLink);
      await expect(nativeComment).toHaveAttribute('aria-current', 'true');
      await expect(nativeComment).toBeInViewport();

      // A real conversation belonging to another ticket and an unknown id have the same presentation.
      for (const deniedId of [conversationId, randomUUID()]) {
        await page.goto(`${baseUrl}/msp/tickets/${plainTicketId}?conversation=${deniedId}#comment-${commentId}`);
        await expect(page.getByRole('alert').filter({ hasText: neutral })).toHaveText(neutral);
        await expect(page.getByRole('button', { name: 'Back to ticket', exact: true })).toBeVisible();
        await expect(page.locator(destination)).toHaveCount(0);
        await expect(page.getByRole('navigation', { name: 'Conversations' })).toHaveCount(0);
        await expect(page.getByRole('combobox', { name: 'Conversations' })).toHaveCount(0);
        await expect(page.getByText(namedText, { exact: true })).toHaveCount(0);
        await expect(page.getByText(name, { exact: true })).toHaveCount(0);
      }

      await test.step('Revoke both private conversations in the open ticket', async () => {
        const privateName = 'Internal handoff';
        const sharedName = 'Client IT follow-up';
        await scoped.table('conversations').insert([
          { name: privateName, audience: 'organization_private' },
          { name: sharedName, audience: 'shared_it' },
        ].map((row) => ({
          ...row, tenant, conversation_id: randomUUID(), owner_type: 'ticket', owner_id: ticketId,
          kind: 'internal', created_by: userId, creation_operation_id: randomUUID(),
        })));

        await page.goto(ticketUrl);
        const revoked = [/^Internal investigation ·/, /^Internal handoff ·/];
        const stillReadable = /^Client IT follow-up ·/;
        await expectReadableChoices(page, [...revoked, stillReadable]);

        // This disposable viewer becomes a seat technician for the ticket's client.
        // Record scope stays readable while both organization-private destinations become unreadable.
        const arrangementId = randomUUID();
        const assignmentId = randomUUID();
        const allocationId = randomUUID();
        const entitlementReference = `sub_${randomUUID()}`;
        await db.transaction(async (trx) => {
          const table = tenantDb(trx, tenant).table;
          // Without a funded allocation the seat counts as ended and reads nothing.
          await table('co_managed_entitlements').insert({
            tenant, source: 'hosted', source_reference: entitlementReference, capacity: 1,
            verified_at: new Date(), valid_until: new Date(Date.now() + 86_400_000),
          });
          await table('co_managed_allocations').insert({
            tenant, allocation_id: allocationId, sponsor_client_id: tenantData.client!.clientId,
            operation_id: randomUUID(), request_fingerprint: 'a'.repeat(64),
            allocation_kind: 'seat', funding_source: 'paid', state: 'active', seats: 1,
          });
          await table('users').where({ user_id: userId }).update({ seat_reader: true });
          await table('co_managed_seat_arrangements').insert({
            tenant, arrangement_id: arrangementId, client_id: tenantData.client!.clientId,
            allocation_id: allocationId, state: 'active',
          });
          await table('co_managed_seat_board_scopes').insert({
            tenant, arrangement_id: arrangementId, board_id: boardId, can_create: false,
          });
          await retainBuiltinResolverSubject(trx, { tenant, userId }, CO_MANAGED_SEAT_RESOLVER_ID);
          await table('co_managed_seat_assignments').insert({
            tenant, assignment_id: assignmentId, arrangement_id: arrangementId, user_id: userId, state: 'active',
          });
        });
        try {
          await chooseConversation(page, /^Internal investigation ·/);
          await expect(page).toHaveURL(namedUrl);
          const alert = page.getByRole('alert').filter({ hasText: neutral });
          await expect(alert).toHaveText(neutral);
          await expectReadableChoices(page, [stillReadable], revoked);
          await expect(page.getByText(namedText, { exact: true })).toHaveCount(0);
          await expect(page.locator(destination)).toHaveCount(0);
          await expect(alert).toHaveText(neutral);
        } finally {
          await db.transaction(async (trx) => {
            const table = tenantDb(trx, tenant).table;
            await table('co_managed_seat_assignments').where({ assignment_id: assignmentId }).delete();
            await table('co_managed_seat_board_scopes').where({ arrangement_id: arrangementId }).delete();
            await table('co_managed_seat_arrangements').where({ arrangement_id: arrangementId }).delete();
            await table('co_managed_allocations').where({ allocation_id: allocationId }).delete();
            await table('co_managed_entitlements').where({ source_reference: entitlementReference }).delete();
            await table('users').where({ user_id: userId }).update({ seat_reader: false });
          });
        }
      });

      await test.step('Follow the native link after sharing the ticket', async () => {
        const sponsor = await createTestTenant(db, { companyName: 'Conversation activity sponsor' });
        const relationshipId = randomUUID();
        await db.transaction(async (trx) => {
          const table = tenantDb(trx, tenant).table;
          await table('co_management_relationships').insert({
            tenant, relationship_id: relationshipId, sponsor_tenant: sponsor.tenant.tenantId,
            sponsor_client_id: sponsor.client!.clientId, state: 'active', visibility_mode: 'escalation_only',
            accepted_by: userId, accepted_at: new Date(),
          });
          await table('co_management_ticket_work').insert({
            tenant, relationship_id: relationshipId, ticket_id: ticketId, work_id: randomUUID(),
            revision: 1, responsibility: 'msp', first_escalated_at: new Date(), last_transition_at: new Date(),
          });
        });

        await page.goto(mainLink);
        await expect(nativeComment).toHaveAttribute('aria-current', 'true');
        await expect(nativeComment).toBeInViewport();
        await expect(nativeComment).toBeFocused();
        await expect(page.getByText(mainText, { exact: true })).toBeVisible();
        await expect(page.getByRole('navigation', { name: 'Conversations' })).toHaveCount(0);
        await expect(page.getByRole('combobox', { name: 'Conversations' })).toHaveCount(0);
        await expect(page.getByRole('button', { name: 'New conversation' })).toHaveCount(0);
        await expect(page.getByText(name, { exact: false })).toHaveCount(0);
        await expect(page.getByText(namedText, { exact: true })).toHaveCount(0);

        for (const suffix of [`#comment-${commentId}`, `#comment-${randomUUID()}`, '&conversation=all', `&conversation=${conversationId}`]) {
          await page.goto(`${ticketUrl}${suffix}`);
          await expect(page.getByRole('alert').filter({ hasText: neutral })).toHaveText(neutral);
          await expect(page.locator(destination)).toHaveCount(0);
          await expect(page.getByText(name, { exact: false })).toHaveCount(0);
          await expect(page.getByText(namedText, { exact: true })).toHaveCount(0);
        }
      });
    } finally {
      await db.destroy();
    }
  });
}
