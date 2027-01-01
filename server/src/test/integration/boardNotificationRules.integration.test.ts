import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { tenantDb } from '@alga-psa/db';
import type { ChatChannelDestination } from '@alga-psa/shared/lib/notifications/chatChannelProvider';
import {
  loadMatchingRules,
  resolveBoardNotificationAudience,
} from '@alga-psa/shared/lib/tickets/boardNotificationRules';

import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { createTenant, createUser } from '../../../test-utils/testDataFactory';

type Trigger = Parameters<typeof resolveBoardNotificationAudience>[2];
type Options = Parameters<typeof resolveBoardNotificationAudience>[3];

describe('board notification rules: resolve + expand (integration)', () => {
  const resolveUsers = async (conn: Knex, tenantId: string, trigger: Trigger, options?: Options) =>
    (await resolveBoardNotificationAudience(conn, tenantId, trigger, options)).users;

  let db: Knex;
  let tenant: string;
  let alice: string;
  let bob: string;
  let carol: string;
  let dave: string;
  let inactive: string;
  let teamId: string;
  let scoped: ReturnType<typeof tenantDb>;

  async function addRule(opts: {
    boardId: string;
    notifyOnCreate?: boolean;
    notifyOnUnassignedClientReply?: boolean;
    notifyOnCustomerReply?: boolean;
    onlyWhenUnassigned?: boolean;
    excludeAutomatedAlerts?: boolean;
    filterPriorityIds?: string[];
    filterCategoryIds?: string[];
    filterTicketOrigins?: string[];
    deliverEmail?: boolean;
    deliverInApp?: boolean;
    unassignedEscalationMinutes?: number | null;
    escalationRepeatMinutes?: number | null;
    escalationMaxReminders?: number;
    enabled?: boolean;
    statusIds?: string[];
    userIds?: string[];
    teamIds?: string[];
    emails?: string[];
    chatChannels?: ChatChannelDestination[];
  }): Promise<string> {
    const ruleId = uuidv4();
    await scoped.table('board_notification_rules').insert({
      tenant,
      rule_id: ruleId,
      board_id: opts.boardId,
      notify_on_create: opts.notifyOnCreate ?? false,
      notify_on_unassigned_client_reply: opts.notifyOnUnassignedClientReply ?? false,
      notify_on_customer_reply: opts.notifyOnCustomerReply ?? false,
      only_when_unassigned: opts.onlyWhenUnassigned ?? false,
      exclude_automated_alerts: opts.excludeAutomatedAlerts ?? false,
      filter_priority_ids: JSON.stringify(opts.filterPriorityIds ?? []),
      filter_category_ids: JSON.stringify(opts.filterCategoryIds ?? []),
      filter_ticket_origins: JSON.stringify(opts.filterTicketOrigins ?? []),
      deliver_email: opts.deliverEmail ?? true,
      deliver_in_app: opts.deliverInApp ?? true,
      unassigned_escalation_minutes: opts.unassignedEscalationMinutes ?? null,
      escalation_repeat_minutes: opts.escalationRepeatMinutes ?? null,
      escalation_max_reminders: opts.escalationMaxReminders ?? 3,
      is_enabled: opts.enabled ?? true,
    });
    for (const statusId of opts.statusIds ?? []) {
      await scoped.table('board_notification_rule_statuses').insert({ tenant, rule_id: ruleId, status_id: statusId });
    }
    for (const userId of opts.userIds ?? []) {
      await scoped.table('board_notification_rule_recipients').insert({
        tenant, rule_id: ruleId, recipient_type: 'user', user_id: userId,
      });
    }
    for (const team of opts.teamIds ?? []) {
      await scoped.table('board_notification_rule_recipients').insert({
        tenant, rule_id: ruleId, recipient_type: 'team', team_id: team,
      });
    }
    for (const email of opts.emails ?? []) {
      await scoped.table('board_notification_rule_recipients').insert({
        tenant, rule_id: ruleId, recipient_type: 'email', email,
      });
    }
    for (const channel of opts.chatChannels ?? []) {
      await scoped.table('board_notification_rule_recipients').insert({
        tenant,
        rule_id: ruleId,
        recipient_type: 'chat_channel',
        user_id: null,
        team_id: null,
        email: null,
        channel_provider: channel.provider,
        channel_external_id: channel.channelId,
        channel_container_id: channel.containerId ?? null,
        channel_display_name: channel.displayName ?? null,
      });
    }
    return ruleId;
  }

  /** Each test builds its own board and statuses so no test depends on rows another creates or deletes. */
  async function makeBoard(name: string, statusCount = 1): Promise<{ boardId: string; statusIds: string[] }> {
    const boardId = uuidv4();
    await scoped.table('boards').insert({ tenant, board_id: boardId, board_name: name, is_default: false });
    const statusIds: string[] = [];
    for (let i = 0; i < statusCount; i++) {
      const statusId = uuidv4();
      statusIds.push(statusId);
      await scoped.table('statuses').insert({
        tenant, status_id: statusId, board_id: boardId, name: `S${i + 1}`, status_type: 'ticket', item_type: 'ticket',
        order_number: i + 1, is_default: i === 0, is_closed: false,
      });
    }
    return { boardId, statusIds };
  }

  beforeAll(async () => {
    db = await createTestDbConnection();
    tenant = await createTenant(db, `Rules ${uuidv4().slice(0, 6)}`);
    scoped = tenantDb(db, tenant);
    alice = await createUser(db, tenant, { email: 'alice@example.com' });
    bob = await createUser(db, tenant, { email: 'bob@example.com' });
    carol = await createUser(db, tenant, { email: 'carol@example.com' });
    dave = await createUser(db, tenant, { email: 'dave@example.com' });
    inactive = await createUser(db, tenant, { email: 'gone@example.com', is_inactive: true });

    teamId = uuidv4();
    await scoped.table('teams').insert({ tenant, team_id: teamId, team_name: 'Techs', manager_id: alice });
    await scoped.table('team_members').insert([
      { tenant, team_id: teamId, user_id: bob },
      { tenant, team_id: teamId, user_id: inactive },
    ]);
  }, 900_000);

  afterAll(async () => {
    await db?.destroy();
  });

  it('created trigger matches only its board and only enabled rules with notify_on_create', async () => {
    const { boardId: own, statusIds: [ownStatus] } = await makeBoard('Created own');
    const { boardId: other } = await makeBoard('Created other');
    const onOwn = await addRule({ boardId: own, notifyOnCreate: true, userIds: [alice] });
    await addRule({ boardId: own, notifyOnCreate: true, enabled: false, userIds: [carol] });
    await addRule({ boardId: own, notifyOnCreate: false, statusIds: [ownStatus], userIds: [dave] });
    await addRule({ boardId: other, notifyOnCreate: true, userIds: [dave] });

    const rules = await loadMatchingRules(db, tenant, { kind: 'created', boardId: own });
    expect(rules.map((r) => r.rule_id)).toEqual([onOwn]);
    const recipients = await resolveUsers(db, tenant, { kind: 'created', boardId: own });
    expect(recipients.map((r) => r.email)).toEqual(['alice@example.com']);
  });

  it('status trigger matches only rules naming that status; disabled rules are ignored', async () => {
    const { boardId: own, statusIds: [, waiting] } = await makeBoard('Status own', 2);
    const { statusIds: [otherStatus] } = await makeBoard('Status other');
    const statusRule = await addRule({ boardId: own, statusIds: [waiting], userIds: [carol] });
    await addRule({ boardId: own, enabled: false, statusIds: [waiting], userIds: [dave] });

    const matched = await loadMatchingRules(db, tenant, { kind: 'status_entered', statusId: waiting });
    expect(matched.map((r) => r.rule_id)).toEqual([statusRule]);
    const none = await loadMatchingRules(db, tenant, { kind: 'status_entered', statusId: otherStatus });
    expect(none).toEqual([]);
  });

  it('client-reply trigger matches only its board and only enabled rules with the flag', async () => {
    const { boardId: own, statusIds: [ownStatus] } = await makeBoard('Client reply own');
    const { boardId: other } = await makeBoard('Client reply other');
    const onOwn = await addRule({ boardId: own, notifyOnUnassignedClientReply: true, userIds: [alice] });
    await addRule({ boardId: own, notifyOnUnassignedClientReply: true, enabled: false, userIds: [carol] });
    // A rule with the other two triggers must not fire for a client reply.
    await addRule({ boardId: own, notifyOnCreate: true, statusIds: [ownStatus], userIds: [dave] });
    await addRule({ boardId: other, notifyOnUnassignedClientReply: true, userIds: [dave] });

    const rules = await loadMatchingRules(db, tenant, { kind: 'client_reply_unassigned', boardId: own });
    expect(rules.map((r) => r.rule_id)).toEqual([onOwn]);
    expect(rules[0].notify_on_unassigned_client_reply).toBe(true);
    const recipients = await resolveUsers(db, tenant, { kind: 'client_reply_unassigned', boardId: own });
    expect(recipients.map((r) => r.email)).toEqual(['alice@example.com']);

    // The create trigger on the same board sees only the create rule.
    const created = await loadMatchingRules(db, tenant, { kind: 'created', boardId: own });
    expect(created.every((rule) => rule.notify_on_create)).toBe(true);
    expect(created.map((r) => r.rule_id)).not.toContain(onOwn);
  });

  it('expands teams at send time, drops inactive members, dedupes direct+team, honours exclusions', async () => {
    const boardC = uuidv4();
    await scoped.table('boards').insert({ tenant, board_id: boardC, board_name: 'C', is_default: false });
    await addRule({ boardId: boardC, notifyOnCreate: true, userIds: [bob, carol], teamIds: [teamId] });

    let recipients = await resolveUsers(db, tenant, { kind: 'created', boardId: boardC });
    expect(recipients.map((r) => r.email).sort()).toEqual(['bob@example.com', 'carol@example.com']);

    // Membership added after the rule was saved takes effect immediately.
    await scoped.table('team_members').insert({ tenant, team_id: teamId, user_id: dave });
    recipients = await resolveUsers(db, tenant, { kind: 'created', boardId: boardC });
    expect(recipients.map((r) => r.email).sort()).toEqual(['bob@example.com', 'carol@example.com', 'dave@example.com']);

    recipients = await resolveUsers(db, tenant, { kind: 'created', boardId: boardC }, {
      excludeUserIds: [bob, null, undefined],
    });
    expect(recipients.map((r) => r.email).sort()).toEqual(['carol@example.com', 'dave@example.com']);
    await scoped.table('team_members').where({ team_id: teamId, user_id: dave }).delete();
  });

  it('dedupes a user across several matching rules', async () => {
    const boardD = uuidv4();
    await scoped.table('boards').insert({ tenant, board_id: boardD, board_name: 'D', is_default: false });
    await addRule({ boardId: boardD, notifyOnCreate: true, userIds: [alice] });
    await addRule({ boardId: boardD, notifyOnCreate: true, userIds: [alice, carol] });
    const recipients = await resolveUsers(db, tenant, { kind: 'created', boardId: boardD });
    expect(recipients.map((r) => r.userId).sort()).toEqual([alice, carol].sort());
  });

  it('blocks deleting a status that a rule references (FK)', async () => {
    const { boardId, statusIds: [statusId] } = await makeBoard('FK own');
    await addRule({ boardId, statusIds: [statusId], userIds: [alice] });
    await expect(scoped.table('statuses').where({ status_id: statusId }).delete()).rejects.toThrow();
    expect(await scoped.table('statuses').where({ status_id: statusId }).first()).toBeTruthy();
  });

  describe('address recipients', () => {
    it('hydrates addresses onto the rule', async () => {
      const { boardId } = await makeBoard('Addr hydrate');
      await addRule({ boardId, notifyOnCreate: true, userIds: [alice], emails: ['queue-dl@msp.test'] });
      const rules = await loadMatchingRules(db, tenant, { kind: 'created', boardId });
      expect(rules[0].email_addresses).toEqual(['queue-dl@msp.test']);
      expect(rules[0].user_ids).toEqual([alice]);
    });

    it('returns an unknown address in addresses, never in users', async () => {
      const { boardId } = await makeBoard('Addr plain');
      await addRule({ boardId, notifyOnCreate: true, emails: ['plain-dl@msp.test'] });
      const audience = await resolveBoardNotificationAudience(db, tenant, { kind: 'created', boardId });
      expect(audience.users).toEqual([]);
      expect(audience.addresses).toEqual([{ email: 'plain-dl@msp.test' }]);
    });

    it('turns an address matching an active internal user into that user and honours excludeUserIds', async () => {
      const { boardId } = await makeBoard('Addr user');
      await addRule({ boardId, notifyOnCreate: true, emails: ['alice@example.com', 'gone@example.com'] });

      const audience = await resolveBoardNotificationAudience(db, tenant, { kind: 'created', boardId });
      expect(audience.users.map((u) => u.userId)).toEqual([alice]);
      // An inactive user is not an active principal, so the address stays a plain address.
      expect(audience.addresses).toEqual([{ email: 'gone@example.com' }]);

      const excluded = await resolveBoardNotificationAudience(db, tenant, { kind: 'created', boardId }, {
        excludeUserIds: [alice],
      });
      expect(excluded.users).toEqual([]);
      // The excluded user must not resurface as a plain address that skips the visibility check.
      expect(excluded.addresses.map((a) => a.email)).toEqual(['gone@example.com']);
    });

    it('dedupes an address-as-user against the same user named directly', async () => {
      const { boardId } = await makeBoard('Addr dedupe user');
      await addRule({ boardId, notifyOnCreate: true, userIds: [alice], emails: ['alice@example.com'] });
      const audience = await resolveBoardNotificationAudience(db, tenant, { kind: 'created', boardId });
      expect(audience.users.map((u) => u.userId)).toEqual([alice]);
      expect(audience.addresses).toEqual([]);
    });

    it('drops an address that matches a contact, an additional contact email or a client location', async () => {
      const { boardId } = await makeBoard('Addr contact');
      const clientId = uuidv4();
      await scoped.table('clients').insert({ tenant, client_id: clientId, client_name: `Addr client ${clientId}` });
      await scoped.table('contacts').insert({
        tenant, contact_name_id: uuidv4(), full_name: 'Cara Contact', email: 'cara@client.test', client_id: clientId,
      });
      const extraContactId = uuidv4();
      await scoped.table('contacts').insert({
        tenant, contact_name_id: extraContactId, full_name: 'Extra Contact', email: 'extra-primary@client.test', client_id: clientId,
      });
      await scoped.table('contact_additional_email_addresses').insert({
        tenant, contact_name_id: extraContactId, email_address: 'extra-alt@client.test', canonical_type: 'work', display_order: 0,
      });
      await scoped.table('client_locations').insert({
        tenant, location_id: uuidv4(), client_id: clientId, location_name: 'HQ', address_line1: '1 Way', city: 'X',
        country_code: 'US', country_name: 'United States', email: 'hq@client.test',
      });
      await addRule({
        boardId, notifyOnCreate: true,
        emails: ['cara@client.test', 'extra-alt@client.test', 'hq@client.test', 'kept-dl@msp.test'],
      });
      const audience = await resolveBoardNotificationAudience(db, tenant, { kind: 'created', boardId });
      expect(audience.users).toEqual([]);
      expect(audience.addresses).toEqual([{ email: 'kept-dl@msp.test' }]);
    });

    it('drops a saved address whose domain is mapped to a client after the rule was saved', async () => {
      const { boardId } = await makeBoard('Addr late domain');
      const clientId = uuidv4();
      await scoped.table('clients').insert({ tenant, client_id: clientId, client_name: `Late domain client ${clientId}` });
      await addRule({ boardId, notifyOnCreate: true, emails: ['dl@late-domain.test', 'kept-dl@msp.test'] });
      const before = await resolveBoardNotificationAudience(db, tenant, { kind: 'created', boardId });
      expect(before.addresses.map((a) => a.email).sort()).toEqual(['dl@late-domain.test', 'kept-dl@msp.test']);

      await scoped.table('client_inbound_email_domains').insert({ tenant, client_id: clientId, domain: 'Late-Domain.test' });
      const after = await resolveBoardNotificationAudience(db, tenant, { kind: 'created', boardId });
      expect(after.addresses).toEqual([{ email: 'kept-dl@msp.test' }]);
    });

    it('drops a saved address that later becomes a connected inbound mailbox', async () => {
      const { boardId } = await makeBoard('Addr late mailbox');
      await addRule({ boardId, notifyOnCreate: true, emails: ['inbox@late-mailbox.test', 'kept-dl@msp.test'] });
      await scoped.table('email_providers').insert({
        id: uuidv4(), tenant, provider_type: 'google', provider_name: 'Late box', mailbox: 'Inbox@late-mailbox.test',
        is_active: true, status: 'connected',
      });
      const audience = await resolveBoardNotificationAudience(db, tenant, { kind: 'created', boardId });
      expect(audience.addresses).toEqual([{ email: 'kept-dl@msp.test' }]);
    });

    it('dedupes addresses across rules and ignores addresses on a disabled rule', async () => {
      const { boardId } = await makeBoard('Addr dedupe');
      await addRule({ boardId, notifyOnCreate: true, emails: ['shared-dl@msp.test', 'a-dl@msp.test'] });
      await addRule({ boardId, notifyOnCreate: true, emails: ['shared-dl@msp.test'] });
      await addRule({ boardId, notifyOnCreate: true, enabled: false, emails: ['disabled-dl@msp.test'] });
      const audience = await resolveBoardNotificationAudience(db, tenant, { kind: 'created', boardId });
      expect(audience.addresses.map((a) => a.email).sort()).toEqual(['a-dl@msp.test', 'shared-dl@msp.test']);
    });

    it('resolves addresses for the status-entered trigger too', async () => {
      const { boardId, statusIds: [, waiting] } = await makeBoard('Addr status', 2);
      await addRule({ boardId, statusIds: [waiting], emails: ['status-dl@msp.test'] });
      const audience = await resolveBoardNotificationAudience(db, tenant, { kind: 'status_entered', statusId: waiting });
      expect(audience.addresses).toEqual([{ email: 'status-dl@msp.test' }]);
    });
  });

  describe('extended triggers, filters, delivery toggles, and chat channels (T010)', () => {
    it('matches customer_reply and unassigned_escalation triggers scoped to enabled rules on the board', async () => {
      const { boardId: own, statusIds: [ownStatus] } = await makeBoard('Ext triggers own');
      const { boardId: other } = await makeBoard('Ext triggers other');

      const customerReplyRule = await addRule({
        boardId: own,
        notifyOnCustomerReply: true,
        userIds: [alice],
      });
      await addRule({
        boardId: own,
        notifyOnCustomerReply: true,
        enabled: false,
        userIds: [carol],
      });
      await addRule({
        boardId: other,
        notifyOnCustomerReply: true,
        userIds: [dave],
      });

      const escalationRule = await addRule({
        boardId: own,
        unassignedEscalationMinutes: 15,
        escalationRepeatMinutes: 30,
        escalationMaxReminders: 5,
        userIds: [bob],
      });
      await addRule({
        boardId: own,
        unassignedEscalationMinutes: 20,
        enabled: false,
        userIds: [carol],
      });
      await addRule({
        boardId: other,
        unassignedEscalationMinutes: 10,
        userIds: [dave],
      });

      // Unrelated create/status rule should not fire for customer_reply or unassigned_escalation.
      await addRule({
        boardId: own,
        notifyOnCreate: true,
        statusIds: [ownStatus],
        userIds: [dave],
      });

      const replyRules = await loadMatchingRules(db, tenant, { kind: 'customer_reply', boardId: own });
      expect(replyRules.map((r) => r.rule_id)).toEqual([customerReplyRule]);
      expect(replyRules[0].notify_on_customer_reply).toBe(true);
      expect(replyRules[0].unassigned_escalation_minutes).toBeNull();

      const escalationRules = await loadMatchingRules(db, tenant, { kind: 'unassigned_escalation', boardId: own });
      expect(escalationRules.map((r) => r.rule_id)).toEqual([escalationRule]);
      expect(escalationRules[0].unassigned_escalation_minutes).toBe(15);
      expect(escalationRules[0].escalation_repeat_minutes).toBe(30);
      expect(escalationRules[0].escalation_max_reminders).toBe(5);
    });

    it('evaluates all 5 filter predicates individually and combined, and treats omitted ticketContext conservatively', async () => {
      const { boardId } = await makeBoard('Filters');
      const prioCritical = uuidv4();
      const prioLow = uuidv4();
      const catNetwork = uuidv4();
      const catPrinter = uuidv4();

      const unfilteredRule = await addRule({
        boardId,
        notifyOnCreate: true,
        userIds: [alice],
      });
      const unassignedOnlyRule = await addRule({
        boardId,
        notifyOnCreate: true,
        onlyWhenUnassigned: true,
        userIds: [bob],
      });
      const noAutomatedRule = await addRule({
        boardId,
        notifyOnCreate: true,
        excludeAutomatedAlerts: true,
        userIds: [carol],
      });
      const combinedFilterRule = await addRule({
        boardId,
        notifyOnCreate: true,
        onlyWhenUnassigned: true,
        excludeAutomatedAlerts: true,
        filterPriorityIds: [prioCritical],
        filterCategoryIds: [catNetwork],
        filterTicketOrigins: ['inbound_email', 'client_portal'],
        userIds: [dave],
      });

      // Without ticketContext: unfiltered rule matches; exclude_automated_alerts sees no automated signals;
      // only_when_unassigned and value-filter rules do not match.
      const withoutContext = await loadMatchingRules(db, tenant, { kind: 'created', boardId });
      expect(withoutContext.map((r) => r.rule_id)).toEqual([unfilteredRule, noAutomatedRule]);

      // Genuine unassigned critical network email ticket matches all 4 rules.
      const genuineMatch = await loadMatchingRules(
        db,
        tenant,
        { kind: 'created', boardId },
        {
          assignedTo: null,
          priorityId: prioCritical,
          categoryId: catNetwork,
          ticketOrigin: 'INBOUND_EMAIL',
          source: 'email',
        }
      );
      expect(genuineMatch.map((r) => r.rule_id)).toEqual([
        unfilteredRule,
        unassignedOnlyRule,
        noAutomatedRule,
        combinedFilterRule,
      ]);

      // Assigned ticket fails only_when_unassigned and combinedFilterRule.
      const assignedMatch = await loadMatchingRules(
        db,
        tenant,
        { kind: 'created', boardId },
        {
          assignedTo: alice,
          priorityId: prioCritical,
          categoryId: catNetwork,
          ticketOrigin: 'client_portal',
        }
      );
      expect(assignedMatch.map((r) => r.rule_id)).toEqual([unfilteredRule, noAutomatedRule]);

      // RMM alert ticket fails exclude_automated_alerts and combinedFilterRule.
      const rmmMatch = await loadMatchingRules(
        db,
        tenant,
        { kind: 'created', boardId },
        {
          assignedTo: null,
          priorityId: prioCritical,
          categoryId: catNetwork,
          ticketOrigin: 'api',
          source: 'ninjaone',
        }
      );
      expect(rmmMatch.map((r) => r.rule_id)).toEqual([unfilteredRule, unassignedOnlyRule]);

      // Recurring ticket fails exclude_automated_alerts.
      const recurringMatch = await loadMatchingRules(
        db,
        tenant,
        { kind: 'created', boardId },
        {
          assignedTo: null,
          ticketOrigin: 'recurring',
        }
      );
      expect(recurringMatch.map((r) => r.rule_id)).toEqual([unfilteredRule, unassignedOnlyRule]);

      // Automated inbound email metadata fails exclude_automated_alerts.
      const autoEmailMatch = await loadMatchingRules(
        db,
        tenant,
        { kind: 'created', boardId },
        {
          assignedTo: null,
          priorityId: prioCritical,
          categoryId: catNetwork,
          ticketOrigin: 'inbound_email',
          emailMetadata: { automated: { isAutomated: true } },
        }
      );
      expect(autoEmailMatch.map((r) => r.rule_id)).toEqual([unfilteredRule, unassignedOnlyRule]);

      // Wrong priority or wrong category fails combinedFilterRule.
      const wrongPrio = await loadMatchingRules(
        db,
        tenant,
        { kind: 'created', boardId },
        {
          assignedTo: null,
          priorityId: prioLow,
          categoryId: catNetwork,
          ticketOrigin: 'inbound_email',
        }
      );
      expect(wrongPrio.map((r) => r.rule_id)).not.toContain(combinedFilterRule);

      const wrongCat = await loadMatchingRules(
        db,
        tenant,
        { kind: 'created', boardId },
        {
          assignedTo: null,
          priorityId: prioCritical,
          categoryId: catPrinter,
          ticketOrigin: 'inbound_email',
        }
      );
      expect(wrongCat.map((r) => r.rule_id)).not.toContain(combinedFilterRule);

      // Wrong origin fails combinedFilterRule.
      const wrongOrigin = await loadMatchingRules(
        db,
        tenant,
        { kind: 'created', boardId },
        {
          assignedTo: null,
          priorityId: prioCritical,
          categoryId: catNetwork,
          ticketOrigin: 'internal',
        }
      );
      expect(wrongOrigin.map((r) => r.rule_id)).not.toContain(combinedFilterRule);
    });

    it('partitions emailUsers, inAppUsers, emailAddresses, and chatChannels cleanly with dedupe and exclusions', async () => {
      const { boardId } = await makeBoard('Partitioning');

      // Rule 1: email only (alice + plain DL + channel 1 without container/displayName)
      await addRule({
        boardId,
        notifyOnCreate: true,
        deliverEmail: true,
        deliverInApp: false,
        userIds: [alice],
        emails: ['email-only-dl@msp.test', 'shared-dl@msp.test'],
        chatChannels: [
          { provider: 'teams', channelId: 'ch-1', containerId: null, displayName: null },
        ],
      });

      // Rule 2: in-app only (teamId=[bob, inactive], dave via email address, plain DL suppressed, channel 1 with metadata + channel 2)
      await addRule({
        boardId,
        notifyOnCreate: true,
        deliverEmail: false,
        deliverInApp: true,
        teamIds: [teamId],
        emails: ['dave@example.com', 'suppressed-in-app-only-dl@msp.test'],
        chatChannels: [
          { provider: 'teams', channelId: 'ch-1', containerId: 'team-1', displayName: 'Ops / Triage' },
          { provider: 'teams', channelId: 'ch-2', containerId: 'team-1', displayName: 'Ops / Escalations' },
        ],
      });

      // Rule 3: chat channel only (both deliver_email and deliver_in_app false)
      await addRule({
        boardId,
        notifyOnCreate: true,
        deliverEmail: false,
        deliverInApp: false,
        userIds: [carol],
        emails: ['suppressed-chat-only-dl@msp.test'],
        chatChannels: [
          { provider: 'slack', channelId: 'C123', containerId: 'W1', displayName: '#support' },
        ],
      });

      // Rule 4: overlapping email+inApp rule with alice + shared-dl
      await addRule({
        boardId,
        notifyOnCreate: true,
        deliverEmail: true,
        deliverInApp: true,
        userIds: [alice],
        emails: ['shared-dl@msp.test'],
      });

      const audience = await resolveBoardNotificationAudience(db, tenant, { kind: 'created', boardId });

      // emailUsers: alice (from rules 1 and 4, deduped once). carol excluded (both toggles false), bob/dave in-app only.
      expect(audience.emailUsers.map((u) => u.userId)).toEqual([alice]);
      // inAppUsers: alice (rule 4), bob (team in rule 2), dave (email matched active internal user in rule 2).
      expect(audience.inAppUsers.map((u) => u.userId).sort()).toEqual([alice, bob, dave].sort());
      // emailAddresses: only plain addresses from deliver_email=true rules, deduped.
      expect(audience.emailAddresses.map((a) => a.email).sort()).toEqual([
        'email-only-dl@msp.test',
        'shared-dl@msp.test',
      ]);
      // Backward-compatible users & addresses.
      expect(audience.users.map((u) => u.userId).sort()).toEqual([alice, bob, dave].sort());
      expect(audience.addresses).toEqual(audience.emailAddresses);
      // chatChannels: collected across all matching rules regardless of email/in-app toggles, deduped with metadata merged.
      expect(audience.chatChannels).toEqual([
        { provider: 'teams', channelId: 'ch-1', containerId: 'team-1', displayName: 'Ops / Triage' },
        { provider: 'teams', channelId: 'ch-2', containerId: 'team-1', displayName: 'Ops / Escalations' },
        { provider: 'slack', channelId: 'C123', containerId: 'W1', displayName: '#support' },
      ]);

      // excludeUserIds removes excluded principals from emailUsers, inAppUsers, and users without affecting chatChannels.
      const excludedAudience = await resolveBoardNotificationAudience(
        db,
        tenant,
        { kind: 'created', boardId },
        { excludeUserIds: [alice, dave] }
      );
      expect(excludedAudience.emailUsers).toEqual([]);
      expect(excludedAudience.inAppUsers.map((u) => u.userId)).toEqual([bob]);
      expect(excludedAudience.users.map((u) => u.userId)).toEqual([bob]);
      expect(excludedAudience.chatChannels).toHaveLength(3);
      // Excluded dave@example.com must not resurface as a plain address.
      expect(excludedAudience.emailAddresses.map((a) => a.email)).not.toContain('dave@example.com');
    });
  });
});
