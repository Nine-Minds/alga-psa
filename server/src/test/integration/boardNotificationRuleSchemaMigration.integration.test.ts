import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Knex } from 'knex';
import { createRequire } from 'node:module';
import { v4 as uuidv4 } from 'uuid';

import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { createClient, createTenant, createUser } from '../../../test-utils/testDataFactory';

const require = createRequire(import.meta.url);

const rulesMigration = require('../../../migrations/20261207120000_extend_board_notification_rules_filters_and_escalations.cjs') as {
  up: (knex: Knex) => Promise<void>;
  down: (knex: Knex) => Promise<void>;
};
const recipientsMigration = require('../../../migrations/20261207120100_add_board_notification_chat_channel_recipients.cjs') as {
  up: (knex: Knex) => Promise<void>;
  down: (knex: Knex) => Promise<void>;
};
const validateMigration = require('../../../migrations/20261207120200_validate_board_notification_rule_constraints.cjs') as {
  up: (knex: Knex) => Promise<void>;
};
const escalationsMigration = require('../../../migrations/20261207120300_create_board_notification_rule_escalations.cjs') as {
  up: (knex: Knex) => Promise<void>;
  down: (knex: Knex) => Promise<void>;
};
const templatesMigration = require('../../../migrations/20261207120400_add_board_notification_channel_and_escalation_templates.cjs') as {
  up: (knex: Knex) => Promise<void>;
};
const { SUPPORTED_LANGUAGES } = require('../../../migrations/utils/templates/_shared/constants.cjs') as {
  SUPPORTED_LANGUAGES: string[];
};

const EXPECTED_LOCALES = [...SUPPORTED_LANGUAGES].sort();

describe('board notification rule schema, escalations & templates migrations (T001)', () => {
  let knex: Knex;
  let tenantA: string;
  let tenantB: string;
  let boardA: string;
  let boardB: string;
  let userA: string;
  let teamA: string;
  let clientA: string;

  beforeAll(async () => {
    knex = await createTestDbConnection({ runSeeds: true });
    tenantA = await createTenant(knex, `BoardSchemaA ${uuidv4().slice(0, 6)}`);
    tenantB = await createTenant(knex, `BoardSchemaB ${uuidv4().slice(0, 6)}`);

    userA = await createUser(knex, tenantA, { email: `schema-a-${uuidv4().slice(0, 6)}@example.com` });
    clientA = await createClient(knex, tenantA, { name: `Schema Client ${uuidv4().slice(0, 6)}` });

    teamA = uuidv4();
    await knex('teams').insert({
      tenant: tenantA,
      team_id: teamA,
      team_name: 'Schema Test Team',
      manager_id: userA,
    });

    boardA = uuidv4();
    await knex('boards').insert({
      tenant: tenantA,
      board_id: boardA,
      board_name: 'Schema Board A',
      is_default: false,
    });

    boardB = uuidv4();
    await knex('boards').insert({
      tenant: tenantB,
      board_id: boardB,
      board_name: 'Schema Board B',
      is_default: false,
    });
  });

  afterAll(async () => {
    await knex?.destroy();
  });

  async function expectPgError(
    work: (trx: Knex.Transaction) => Promise<unknown>,
    expectedCodePattern: RegExp,
    expectedConstraintSubstr?: string,
  ) {
    let caught: any;
    try {
      await knex.transaction(async (trx) => {
        await work(trx);
      });
    } catch (error) {
      caught = error;
    }
    expect(caught, 'expected database constraint error').toBeDefined();
    expect(String(caught.code)).toMatch(expectedCodePattern);
    if (expectedConstraintSubstr) {
      expect(String(caught.constraint ?? caught.message)).toContain(expectedConstraintSubstr);
    }
  }

  async function createRule(
    tenant: string,
    boardId: string,
    extra: Record<string, unknown> = {},
  ): Promise<string> {
    const ruleId = uuidv4();
    await knex('board_notification_rules').insert({
      tenant,
      rule_id: ruleId,
      board_id: boardId,
      notify_on_create: true,
      is_enabled: true,
      ...extra,
    });
    return ruleId;
  }

  async function createTicket(tenant: string, boardId: string, clientId: string): Promise<string> {
    const ticketId = uuidv4();
    await knex('tickets').insert({
      tenant,
      ticket_id: ticketId,
      board_id: boardId,
      client_id: clientId,
      ticket_number: `TKT-${uuidv4().slice(0, 8)}`,
      title: 'Schema migration escalation test ticket',
      is_closed: false,
    });
    return ticketId;
  }

  describe('F001: board_notification_rules defaults and CHECK constraints', () => {
    it('applies backward-compatible defaults on an existing-shape insert and preserves notify_on_unassigned_client_reply', async () => {
      const ruleId = await createRule(tenantA, boardA);
      const row = await knex('board_notification_rules')
        .where({ tenant: tenantA, rule_id: ruleId })
        .first();

      expect(row).toBeDefined();
      expect(row.notify_on_unassigned_client_reply).toBe(false);
      expect(row.notify_on_customer_reply).toBe(false);
      expect(row.only_when_unassigned).toBe(false);
      expect(row.exclude_automated_alerts).toBe(false);
      expect(row.filter_priority_ids).toEqual([]);
      expect(row.filter_category_ids).toEqual([]);
      expect(row.filter_ticket_origins).toEqual([]);
      expect(row.deliver_email).toBe(true);
      expect(row.deliver_in_app).toBe(true);
      expect(row.unassigned_escalation_minutes).toBeNull();
      expect(row.escalation_repeat_minutes).toBeNull();
      expect(row.escalation_max_reminders).toBe(3);
    });

    it('accepts valid escalation bounds and rejects out-of-bounds values', async () => {
      // Valid lower and upper bounds
      await createRule(tenantA, boardA, {
        unassigned_escalation_minutes: 5,
        escalation_repeat_minutes: 5,
        escalation_max_reminders: 1,
      });
      await createRule(tenantA, boardA, {
        unassigned_escalation_minutes: 10080,
        escalation_repeat_minutes: 10080,
        escalation_max_reminders: 20,
      });
      await createRule(tenantA, boardA, {
        unassigned_escalation_minutes: null,
        escalation_repeat_minutes: null,
        escalation_max_reminders: 3,
      });

      const base = {
        tenant: tenantA,
        board_id: boardA,
        notify_on_create: true,
        is_enabled: true,
      };

      // Out-of-bounds unassigned_escalation_minutes
      for (const badMinutes of [4, 0, -5, 10081]) {
        await expectPgError(
          (trx) =>
            trx('board_notification_rules').insert({
              ...base,
              rule_id: uuidv4(),
              unassigned_escalation_minutes: badMinutes,
            }),
          /^23514$/,
          'unassigned_escalation_minutes_check',
        );
      }

      // Out-of-bounds escalation_repeat_minutes
      for (const badRepeat of [4, 0, -1, 10081]) {
        await expectPgError(
          (trx) =>
            trx('board_notification_rules').insert({
              ...base,
              rule_id: uuidv4(),
              escalation_repeat_minutes: badRepeat,
            }),
          /^23514$/,
          'escalation_repeat_minutes_check',
        );
      }

      // Out-of-bounds escalation_max_reminders
      for (const badMax of [0, -1, 21]) {
        await expectPgError(
          (trx) =>
            trx('board_notification_rules').insert({
              ...base,
              rule_id: uuidv4(),
              escalation_max_reminders: badMax,
            }),
          /^23514$/,
          'escalation_max_reminders_check',
        );
      }

      const constraints = await knex.raw(
        `SELECT conname, convalidated FROM pg_constraint
         WHERE conrelid = 'public.board_notification_rules'::regclass
           AND conname IN (
             'board_notification_rules_unassigned_escalation_minutes_check',
             'board_notification_rules_escalation_repeat_minutes_check',
             'board_notification_rules_escalation_max_reminders_check'
           )`,
      );
      expect(constraints.rows).toHaveLength(3);
      for (const row of constraints.rows) {
        expect(row.convalidated).toBe(true);
      }
    });

    it('is idempotent when re-running rules and validation migrations', async () => {
      await rulesMigration.up(knex);
      await validateMigration.up(knex);
    });
  });

  describe('F002: board_notification_rule_recipients chat_channel shape and uniqueness', () => {
    it('accepts valid chat_channel rows (with and without optional metadata) and enforces tenant+rule uniqueness', async () => {
      const rule1 = await createRule(tenantA, boardA);
      const rule2 = await createRule(tenantA, boardA);
      const ruleOtherTenant = await createRule(tenantB, boardB);

      // With channel_container_id and channel_display_name
      await knex('board_notification_rule_recipients').insert({
        tenant: tenantA,
        rule_id: rule1,
        recipient_type: 'chat_channel',
        channel_provider: 'microsoft_teams',
        channel_external_id: '19:abc123@thread.tacv2',
        channel_container_id: 'team-uuid-1',
        channel_display_name: 'Service Desk / Triage',
      });

      // Without channel_container_id and channel_display_name
      await knex('board_notification_rule_recipients').insert({
        tenant: tenantA,
        rule_id: rule1,
        recipient_type: 'chat_channel',
        channel_provider: 'microsoft_teams',
        channel_external_id: '19:def456@thread.tacv2',
      });

      // Duplicate (tenant, rule_id, channel_provider, channel_external_id) rejected
      await expectPgError(
        (trx) =>
          trx('board_notification_rule_recipients').insert({
            tenant: tenantA,
            rule_id: rule1,
            recipient_type: 'chat_channel',
            channel_provider: 'microsoft_teams',
            channel_external_id: '19:abc123@thread.tacv2',
            channel_display_name: 'Duplicate Channel',
          }),
        /^23505$/,
        'board_notification_rule_recipients_chat_channel_uq',
      );

      // Same channel on a different rule in the same tenant is allowed
      await knex('board_notification_rule_recipients').insert({
        tenant: tenantA,
        rule_id: rule2,
        recipient_type: 'chat_channel',
        channel_provider: 'microsoft_teams',
        channel_external_id: '19:abc123@thread.tacv2',
      });

      // Same channel on a rule in a different tenant is allowed
      await knex('board_notification_rule_recipients').insert({
        tenant: tenantB,
        rule_id: ruleOtherTenant,
        recipient_type: 'chat_channel',
        channel_provider: 'microsoft_teams',
        channel_external_id: '19:abc123@thread.tacv2',
      });
    });

    it('rejects incomplete chat_channel rows and mixed recipient shapes', async () => {
      const ruleId = await createRule(tenantA, boardA);
      const base = { tenant: tenantA, rule_id: ruleId };

      // Missing channel_provider or channel_external_id
      await expectPgError(
        (trx) =>
          trx('board_notification_rule_recipients').insert({
            ...base,
            recipient_type: 'chat_channel',
            channel_external_id: '19:only-ext@thread.tacv2',
          }),
        /^23514$/,
        'shape_check',
      );
      await expectPgError(
        (trx) =>
          trx('board_notification_rule_recipients').insert({
            ...base,
            recipient_type: 'chat_channel',
            channel_provider: 'microsoft_teams',
          }),
        /^23514$/,
        'shape_check',
      );

      // chat_channel mixed with user_id / team_id / email
      await expectPgError(
        (trx) =>
          trx('board_notification_rule_recipients').insert({
            ...base,
            recipient_type: 'chat_channel',
            channel_provider: 'microsoft_teams',
            channel_external_id: '19:mix-u@thread.tacv2',
            user_id: userA,
          }),
        /^23514$/,
        'shape_check',
      );
      await expectPgError(
        (trx) =>
          trx('board_notification_rule_recipients').insert({
            ...base,
            recipient_type: 'chat_channel',
            channel_provider: 'microsoft_teams',
            channel_external_id: '19:mix-t@thread.tacv2',
            team_id: teamA,
          }),
        /^23514$/,
        'shape_check',
      );
      await expectPgError(
        (trx) =>
          trx('board_notification_rule_recipients').insert({
            ...base,
            recipient_type: 'chat_channel',
            channel_provider: 'microsoft_teams',
            channel_external_id: '19:mix-e@thread.tacv2',
            email: 'mix@msp.test',
          }),
        /^23514$/,
        'shape_check',
      );

      // Existing types (user, team, email) mixed with any channel_* column
      const channelExtras: Array<Record<string, string>> = [
        { channel_provider: 'microsoft_teams' },
        { channel_external_id: '19:x@thread.tacv2' },
        { channel_container_id: 'team-1' },
        { channel_display_name: 'General' },
      ];
      for (const extra of channelExtras) {
        await expectPgError(
          (trx) =>
            trx('board_notification_rule_recipients').insert({
              ...base,
              recipient_type: 'user',
              user_id: userA,
              ...extra,
            }),
          /^23514$/,
          'shape_check',
        );
        await expectPgError(
          (trx) =>
            trx('board_notification_rule_recipients').insert({
              ...base,
              recipient_type: 'team',
              team_id: teamA,
              ...extra,
            }),
          /^23514$/,
          'shape_check',
        );
        await expectPgError(
          (trx) =>
            trx('board_notification_rule_recipients').insert({
              ...base,
              recipient_type: 'email',
              email: 'clean@msp.test',
              ...extra,
            }),
          /^23514$/,
          'shape_check',
        );
      }

      // Verify type_check preserves order 'user', 'team', 'email', 'chat_channel' and is validated
      const typeCheck = await knex.raw(
        `SELECT pg_get_constraintdef(oid) AS def, convalidated FROM pg_constraint
         WHERE conname = 'board_notification_rule_recipients_type_check'
           AND conrelid = 'public.board_notification_rule_recipients'::regclass`,
      );
      expect(typeCheck.rows[0]?.def).toMatch(/'user'.*'team'.*'email'.*'chat_channel'/);
      expect(typeCheck.rows[0]?.convalidated).toBe(true);
    });

    it('is idempotent when re-running chat_channel and validation migrations', async () => {
      await recipientsMigration.up(knex);
      await validateMigration.up(knex);
    });
  });

  describe('F003: board_notification_rule_escalations PK, defaults, CHECK, and cascades', () => {
    it('enforces defaults, PK uniqueness, reminder_count >= 0, and cascades on rule and ticket delete', async () => {
      const rule1 = await createRule(tenantA, boardA);
      const rule2 = await createRule(tenantA, boardA);
      const ticket1 = await createTicket(tenantA, boardA, clientA);
      const ticket2 = await createTicket(tenantA, boardA, clientA);

      await knex('board_notification_rule_escalations').insert({
        tenant: tenantA,
        rule_id: rule1,
        ticket_id: ticket1,
      });

      const inserted = await knex('board_notification_rule_escalations')
        .where({ tenant: tenantA, rule_id: rule1, ticket_id: ticket1 })
        .first();
      expect(inserted).toBeDefined();
      expect(inserted.reminder_count).toBe(0);
      expect(inserted.last_sent_at).toBeNull();
      expect(inserted.unassigned_since).toBeInstanceOf(Date);
      expect(inserted.created_at).toBeInstanceOf(Date);
      expect(inserted.updated_at).toBeInstanceOf(Date);

      // Duplicate (tenant, rule_id, ticket_id) PK rejected
      await expectPgError(
        (trx) =>
          trx('board_notification_rule_escalations').insert({
            tenant: tenantA,
            rule_id: rule1,
            ticket_id: ticket1,
          }),
        /^23505$/,
      );

      // Negative reminder_count rejected
      await expectPgError(
        (trx) =>
          trx('board_notification_rule_escalations').insert({
            tenant: tenantA,
            rule_id: rule2,
            ticket_id: ticket1,
            reminder_count: -1,
          }),
        /^23514$/,
        'reminder_count_check',
      );

      // Seed companion rows to verify scoped cascades
      await knex('board_notification_rule_escalations').insert([
        { tenant: tenantA, rule_id: rule2, ticket_id: ticket1, reminder_count: 1 },
        { tenant: tenantA, rule_id: rule2, ticket_id: ticket2, reminder_count: 2 },
      ]);

      // Deleting parent board_notification_rules cascades only its escalation rows
      await knex('board_notification_rules').where({ tenant: tenantA, rule_id: rule1 }).del();
      expect(
        await knex('board_notification_rule_escalations')
          .where({ tenant: tenantA, rule_id: rule1, ticket_id: ticket1 })
          .first(),
      ).toBeUndefined();
      expect(
        await knex('board_notification_rule_escalations')
          .where({ tenant: tenantA, rule_id: rule2, ticket_id: ticket1 })
          .first(),
      ).toBeDefined();

      // Deleting parent tickets cascades only that ticket's escalation rows
      await knex('tickets').where({ tenant: tenantA, ticket_id: ticket1 }).del();
      expect(
        await knex('board_notification_rule_escalations')
          .where({ tenant: tenantA, rule_id: rule2, ticket_id: ticket1 })
          .first(),
      ).toBeUndefined();
      expect(
        await knex('board_notification_rule_escalations')
          .where({ tenant: tenantA, rule_id: rule2, ticket_id: ticket2 })
          .first(),
      ).toBeDefined();
    });

    it('is idempotent on up() and forward-only on down()', async () => {
      await escalationsMigration.up(knex);
      await expect(escalationsMigration.down(knex)).rejects.toThrow(/forward-only/i);
      expect(await knex.schema.hasTable('board_notification_rule_escalations')).toBe(true);
    });
  });

  describe('F004: internal and email notification subtypes and 9-locale templates', () => {
    const templatePairs = [
      {
        internalName: 'ticket-board-customer-reply',
        emailName: 'ticket-board-customer-reply',
        emailSubtype: 'Board Ticket Customer Reply',
      },
      {
        internalName: 'ticket-board-unassigned-escalation',
        emailName: 'ticket-board-unassigned-escalation',
        emailSubtype: 'Board Ticket Unassigned Escalation',
      },
    ];

    it('seeds both internal and email subtypes plus all 9 locales, and re-running up() is idempotent', async () => {
      const ticketsInternalCat = await knex('internal_notification_categories')
        .where({ name: 'tickets' })
        .first();
      expect(ticketsInternalCat).toBeDefined();

      const ticketsEmailCat = await knex('notification_categories')
        .where({ name: 'Tickets' })
        .first();
      expect(ticketsEmailCat).toBeDefined();

      const assertCatalogPopulated = async () => {
        for (const pair of templatePairs) {
          const internalSubtype = await knex('internal_notification_subtypes')
            .where({
              internal_category_id: ticketsInternalCat.internal_notification_category_id,
              name: pair.internalName,
            })
            .first();
          expect(internalSubtype, `internal subtype ${pair.internalName}`).toBeDefined();

          const internalRows = await knex('internal_notification_templates')
            .where({ name: pair.internalName })
            .select('language_code', 'title', 'message', 'subtype_id');
          expect(
            internalRows.map((r: { language_code: string }) => r.language_code).sort(),
          ).toEqual(EXPECTED_LOCALES);
          for (const row of internalRows) {
            expect(row.title.trim().length).toBeGreaterThan(0);
            expect(row.message.trim().length).toBeGreaterThan(0);
            expect(row.subtype_id).toBe(internalSubtype.internal_notification_subtype_id);
            if (row.language_code === 'fr') {
              expect(`${row.title} ${row.message}`).not.toMatch(/\bassignations?\b/i);
            }
          }

          const emailSubtype = await knex('notification_subtypes')
            .where({ category_id: ticketsEmailCat.id, name: pair.emailSubtype })
            .first();
          expect(emailSubtype, `email subtype ${pair.emailSubtype}`).toBeDefined();

          const emailRows = await knex('system_email_templates')
            .where({ name: pair.emailName })
            .select('language_code', 'subject', 'html_content', 'text_content', 'notification_subtype_id');
          expect(
            emailRows.map((r: { language_code: string }) => r.language_code).sort(),
          ).toEqual(EXPECTED_LOCALES);
          for (const row of emailRows) {
            expect(row.subject.trim().length).toBeGreaterThan(0);
            expect(row.html_content.trim().length).toBeGreaterThan(0);
            expect(row.text_content.trim().length).toBeGreaterThan(0);
            expect(row.notification_subtype_id).toBe(emailSubtype.id);
            if (row.language_code === 'fr') {
              expect(`${row.subject} ${row.html_content} ${row.text_content}`).not.toMatch(/\bassignations?\b/i);
            }
          }
        }
      };

      await assertCatalogPopulated();
      await templatesMigration.up(knex);
      await templatesMigration.up(knex);
      await assertCatalogPopulated();
    });
  });
});
