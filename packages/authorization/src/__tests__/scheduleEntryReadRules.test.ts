import { describe, expect, it } from 'vitest';
import { RequestLocalAuthorizationCache, type BundleNarrowingRule } from '../kernel';
import {
  derivedWorkItemClientRules,
  isScheduleEntryPolicyRestricted,
  isScheduleEntryReadable,
  scheduleEntryReadRules,
  unreadableScheduleEntryIds,
  type ScheduleEntryReadScope,
} from '../scheduleEntryReadAuthorization';

const rule = (over: Partial<BundleNarrowingRule>): BundleNarrowingRule => ({
  id: 'r1',
  resource: 'ticket',
  action: 'read',
  ...over,
});

const subject = {
  tenant: 't1',
  userId: 'u1',
  userType: 'internal' as const,
  clientId: null,
  contactId: null,
  roleIds: [],
  teamIds: [],
  managedUserIds: [],
  portfolioClientIds: ['c1'],
};

describe('scheduleEntryReadRules (F011 / T004)', () => {
  it('preserves non-client ticket templates and constraints without producing a null-template match-all', () => {
    for (const templateKey of ['own_or_assigned', 'assigned', 'managed', 'selected_boards', 'same_team'] as const) {
      const input = [
        rule({
          templateKey,
          constraintKey: 'client_visible_only',
          redactedFields: ['title'],
          selectedBoardIds: templateKey === 'selected_boards' ? ['b1'] : undefined,
        }),
      ];
      const rules = scheduleEntryReadRules(input);
      expect(rules).toHaveLength(1);
      expect(rules[0]).toMatchObject({
        resource: 'ticket',
        action: 'read',
        templateKey,
        constraintKey: 'client_visible_only',
        redactedFields: ['title'],
      });
      // Never produces a null-template rule for any non-client template.
      expect(rules.some((r) => r.templateKey === null)).toBe(false);
    }
  });

  it('derivedWorkItemClientRules includes only client-scope templates and never produces null templates', () => {
    const derived = derivedWorkItemClientRules([
      rule({ id: 'r-client', templateKey: 'client_portfolio' }),
      rule({ id: 'r-sel', templateKey: 'selected_clients', selectedClientIds: ['c1'] }),
      rule({ id: 'r-own', templateKey: 'own_or_assigned' }),
      rule({ id: 'r-boards', templateKey: 'selected_boards', selectedBoardIds: ['b1'] }),
      rule({ id: 'r-vis', templateKey: 'same_client', constraintKey: 'client_visible_only' }),
    ]);

    expect(derived.map((r) => r.id)).toEqual(['r-client', 'r-sel']);
    expect(derived.every((r) => r.templateKey !== null && r.templateKey !== undefined)).toBe(true);
    expect(derived[1].selectedClientIds).toEqual(['c1']);
  });

  it('leaves rules for other resources untouched so closed-baseline derivation stays exact', () => {
    const other = rule({ resource: 'document', templateKey: 'selected_clients', baseline: 'closed', bundleId: 'b1' });
    expect(scheduleEntryReadRules([other])).toEqual([other]);
  });

  it('marks scope restricted for any ticket template, direct schedule_entry rule, project/interaction rule, or closed bundle', () => {
    expect(isScheduleEntryPolicyRestricted([])).toBe(false);
    expect(isScheduleEntryPolicyRestricted([rule({ resource: 'document', templateKey: 'selected_clients' })])).toBe(false);
    expect(isScheduleEntryPolicyRestricted([rule({ templateKey: 'own_or_assigned' })])).toBe(true);
    expect(isScheduleEntryPolicyRestricted([rule({ templateKey: 'assigned' })])).toBe(true);
    expect(isScheduleEntryPolicyRestricted([rule({ templateKey: 'managed' })])).toBe(true);
    expect(isScheduleEntryPolicyRestricted([rule({ templateKey: 'selected_boards' })])).toBe(true);
    expect(isScheduleEntryPolicyRestricted([rule({ templateKey: 'client_portfolio' })])).toBe(true);
    expect(isScheduleEntryPolicyRestricted([rule({ resource: 'schedule_entry', templateKey: 'assigned' })])).toBe(true);
    expect(isScheduleEntryPolicyRestricted([rule({ resource: 'project', templateKey: 'own_or_assigned' })])).toBe(true);
    expect(isScheduleEntryPolicyRestricted([rule({ resource: 'interaction', templateKey: 'selected_clients' })])).toBe(true);
    expect(
      isScheduleEntryPolicyRestricted([rule({ resource: 'document', baseline: 'closed', bundleId: 'b' })])
    ).toBe(true);
  });
});

describe('unreadableScheduleEntryIds & isScheduleEntryReadable (F011 / F012 / T004)', () => {
  const unrestricted = { tenant: 't1', restricted: false } as unknown as ScheduleEntryReadScope;
  const restricted = { tenant: 't1', restricted: true } as unknown as ScheduleEntryReadScope;
  const noDb = new Proxy(
    {},
    {
      get() {
        throw new Error('no query expected');
      },
    }
  ) as any;

  /** A database whose assignee lookup answers with `userIds`. */
  const assigneeDb = (userIds: string[]) => {
    const rows = userIds.map((user_id) => ({ user_id }));
    return Object.assign(
      () => ({
        where: () => ({
          where: () => ({ select: async () => rows }),
          select: async () => rows,
        }),
      }),
      { isTransaction: false }
    ) as any;
  };

  it('costs no query for an unrestricted reader', async () => {
    const ids = await unreadableScheduleEntryIds(noDb, unrestricted, ['e1']);
    expect(ids.size).toBe(0);
    expect(await isScheduleEntryReadable(noDb, unrestricted, { entry_id: 'e1', work_item_type: 'ticket', work_item_id: 't1' })).toBe(true);
  });

  it('costs no query for an empty list', async () => {
    expect((await unreadableScheduleEntryIds(noDb, restricted, [])).size).toBe(0);
  });

  it('denies on SQL-unsupported bundle constraint via row facet (fail closed, never allow)', async () => {
    const unsupportedScheduleScope: ScheduleEntryReadScope = {
      tenant: 't1',
      subject,
      rules: [
        rule({
          resource: 'schedule_entry',
          action: 'read',
          templateKey: null,
          constraintKey: 'unsupported_custom_constraint',
        }),
      ],
      restricted: true,
      requestCache: new RequestLocalAuthorizationCache(),
    };
    // A typed entry is refused without a query; another user's clientless entry after its assignee lookup.
    expect(
      await isScheduleEntryReadable(noDb, unsupportedScheduleScope, {
        entry_id: 'e1',
        work_item_type: 'appointment_request',
        work_item_id: 'a1',
      })
    ).toBe(false);
    const adHoc = { entry_id: 'e1', work_item_type: 'ad_hoc', work_item_id: null };
    expect(await isScheduleEntryReadable(assigneeDb(['someone-else']), unsupportedScheduleScope, adHoc)).toBe(false);
    expect(await isScheduleEntryReadable(assigneeDb(['u1']), unsupportedScheduleScope, adHoc)).toBe(true);

    const unsupportedTicketScope: ScheduleEntryReadScope = {
      tenant: 't1',
      subject,
      rules: [
        rule({
          resource: 'ticket',
          action: 'read',
          templateKey: 'own_or_assigned',
          constraintKey: 'unsupported_custom_constraint',
        }),
      ],
      restricted: true,
      requestCache: new RequestLocalAuthorizationCache(),
    };
    expect(
      await isScheduleEntryReadable(noDb, unsupportedTicketScope, {
        entry_id: 'e2',
        work_item_type: 'ticket',
        work_item_id: 'tk1',
      })
    ).toBe(false);
  });

  const closedScope = (): ScheduleEntryReadScope => ({
    tenant: 't1',
    subject,
    rules: [rule({ resource: 'document', action: 'read', baseline: 'closed', bundleId: 'b-closed' })],
    restricted: true,
    requestCache: new RequestLocalAuthorizationCache(),
  });
  const clientlessRefs = [
    { entry_id: 'e-adhoc', work_item_type: 'ad_hoc', work_item_id: null },
    { entry_id: 'e-nonbill', work_item_type: 'non_billable_category', work_item_id: null },
    { entry_id: 'e-none', work_item_type: null, work_item_id: null },
  ];

  it("denies another user's clientless entries when a closed bundle does not name schedule_entry (F012 row facet)", async () => {
    for (const ref of clientlessRefs) {
      expect(await isScheduleEntryReadable(assigneeDb(['someone-else']), closedScope(), ref)).toBe(false);
    }
  });

  it("allows the user's own clientless entries under that bundle", async () => {
    for (const ref of clientlessRefs) {
      expect(await isScheduleEntryReadable(assigneeDb(['someone-else', 'u1']), closedScope(), ref)).toBe(true);
    }
  });

  it('refuses a typed entry with no work item id, even to its assignee', async () => {
    const ref = { entry_id: 'e-ticket', work_item_type: 'ticket', work_item_id: null };
    expect(await isScheduleEntryReadable(assigneeDb(['u1']), closedScope(), ref)).toBe(false);
  });
});
