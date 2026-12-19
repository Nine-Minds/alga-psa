import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The gate every attachment-bearing notification has to ask, because it cannot
 * go through `sendNotification`. The switches are the ones the profile screen
 * and the notification admin screens write, so each is exercised here: a
 * scheduled report that keeps arriving after someone turned it off is the bug
 * this suite exists for.
 */

const tables = new Map<string, Array<Record<string, unknown>>>();

function builderFor(name: string) {
  let rows = [...(tables.get(name) ?? [])];
  const builder: Record<string, unknown> = {
    where(criteria: Record<string, unknown>) {
      rows = rows.filter((row) => Object.entries(criteria).every(([key, value]) => row[key] === value));
      return builder;
    },
    andWhere(criteria: Record<string, unknown>) {
      return (builder.where as (c: Record<string, unknown>) => unknown)(criteria);
    },
    whereIn(column: string, values: unknown[]) {
      rows = rows.filter((row) => values.includes(row[column]));
      return builder;
    },
    async first() {
      return rows[0];
    },
    async select() {
      return rows;
    },
  };
  return builder;
}

vi.mock('@alga-psa/db', () => ({
  tenantDb: () => ({ table: (name: string) => builderFor(name) }),
}));

const { resolveEmailNotificationGate, resolveRecipientEmailNotificationBlock } = await import(
  './emailNotificationGate'
);

const TENANT = 'tenant-1';
const SUBTYPE = 'Scheduled Report Delivery';
const knex = {} as never;

beforeEach(() => {
  tables.clear();
  tables.set('notification_subtypes', [{ id: 7, category_id: 3, name: SUBTYPE }]);
  tables.set('notification_settings', [{ is_enabled: true }]);
  tables.set('tenant_notification_category_settings', []);
  tables.set('tenant_notification_subtype_settings', []);
  tables.set('user_notification_preferences', []);
  tables.set('users', []);
});

describe('resolveEmailNotificationGate', () => {
  it('passes with no override rows at all — both default to enabled', async () => {
    expect(await resolveEmailNotificationGate(knex, TENANT, SUBTYPE)).toEqual({
      subtypeId: 7,
      blocked: null,
    });
  });

  it('refuses when the subtype is not registered', async () => {
    tables.set('notification_subtypes', []);
    expect(await resolveEmailNotificationGate(knex, TENANT, SUBTYPE)).toEqual({
      subtypeId: null,
      blocked: 'subtype_missing',
    });
  });

  it('refuses when the workspace turned notifications off entirely', async () => {
    tables.set('notification_settings', [{ is_enabled: false }]);
    expect(await resolveEmailNotificationGate(knex, TENANT, SUBTYPE)).toMatchObject({
      blocked: 'notifications_disabled',
    });
  });

  it('refuses when an administrator disabled the category', async () => {
    tables.set('tenant_notification_category_settings', [{ category_id: 3, is_enabled: false }]);
    expect(await resolveEmailNotificationGate(knex, TENANT, SUBTYPE)).toMatchObject({
      blocked: 'category_disabled',
    });
  });

  it('refuses when an administrator disabled the subtype', async () => {
    tables.set('tenant_notification_subtype_settings', [{ subtype_id: 7, is_enabled: false }]);
    expect(await resolveEmailNotificationGate(knex, TENANT, SUBTYPE)).toMatchObject({
      blocked: 'subtype_disabled',
    });
  });

  it('ignores another category’s and another subtype’s switch', async () => {
    tables.set('tenant_notification_category_settings', [{ category_id: 9, is_enabled: false }]);
    tables.set('tenant_notification_subtype_settings', [{ subtype_id: 99, is_enabled: false }]);
    expect(await resolveEmailNotificationGate(knex, TENANT, SUBTYPE)).toEqual({
      subtypeId: 7,
      blocked: null,
    });
  });
});

describe('resolveRecipientEmailNotificationBlock', () => {
  const open = { subtypeId: 7, blocked: null } as const;

  it('allows a user with no preference row', async () => {
    expect(await resolveRecipientEmailNotificationBlock(knex, TENANT, open, { userId: 'u-1' })).toBeNull();
  });

  it('allows a user who left the switch on', async () => {
    tables.set('user_notification_preferences', [{ user_id: 'u-1', subtype_id: 7, is_enabled: true }]);
    expect(await resolveRecipientEmailNotificationBlock(knex, TENANT, open, { userId: 'u-1' })).toBeNull();
  });

  it('refuses a user who turned this subtype off', async () => {
    tables.set('user_notification_preferences', [{ user_id: 'u-1', subtype_id: 7, is_enabled: false }]);
    expect(await resolveRecipientEmailNotificationBlock(knex, TENANT, open, { userId: 'u-1' })).toBe(
      'opted_out',
    );
  });

  it('ignores a switch that belongs to another subtype', async () => {
    tables.set('user_notification_preferences', [{ user_id: 'u-1', subtype_id: 99, is_enabled: false }]);
    expect(await resolveRecipientEmailNotificationBlock(knex, TENANT, open, { userId: 'u-1' })).toBeNull();
  });

  it('reads a contact’s switch through their portal account', async () => {
    tables.set('users', [{ user_id: 'portal-1', contact_id: 'c-1' }]);
    tables.set('user_notification_preferences', [{ user_id: 'portal-1', subtype_id: 7, is_enabled: false }]);
    expect(await resolveRecipientEmailNotificationBlock(knex, TENANT, open, { contactId: 'c-1' })).toBe(
      'opted_out',
    );
  });

  it('allows a contact with no portal account to be mailed', async () => {
    expect(await resolveRecipientEmailNotificationBlock(knex, TENANT, open, { contactId: 'c-2' })).toBeNull();
  });

  it('carries an administrator refusal through to every recipient', async () => {
    expect(
      await resolveRecipientEmailNotificationBlock(
        knex,
        TENANT,
        { subtypeId: 7, blocked: 'subtype_disabled' },
        { userId: 'u-1' },
      ),
    ).toBe('subtype_disabled');
  });
});
