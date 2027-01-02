import { describe, expect, it, vi } from 'vitest';

import {
  EVENT_FILTER_OPERATORS,
  conditionFieldRootsForEntities,
  evaluateCondition,
  matchesEntityIds,
  matchesEventFilter,
  resolveFieldPath,
  type EventFilterCondition,
  type EventFilterOperator,
} from '../eventFilter';

const TICKET = '11111111-1111-4111-8111-111111111111';
const OTHER_TICKET = '22222222-2222-4222-8222-222222222222';
const CLIENT = '33333333-3333-4333-8333-333333333333';

/** A representative ticket payload: the shape the subscriber hands the filter. */
const payload = {
  ticket_id: TICKET,
  ticket_number: 'TK-1042',
  title: 'VPN tunnel down at Branch 4',
  status_name: 'In Progress',
  is_closed: false,
  priority_id: 'p-1',
  client_id: CLIENT,
  client_name: 'Leap Forward Technologies',
  assigned_to: null,
  board_id: 'b-1',
  entered_at: '2026-11-30T09:00:00.000Z',
  due_date: null,
  tags: ['Escalated', 'vip'],
  comment: { text: 'looking at it', is_internal: true },
  changes: { status_id: { previous: 's-1', new: 's-2' } },
};

const cond = (
  field: string,
  operator: EventFilterOperator,
  value?: unknown,
): EventFilterCondition => ({ field, operator, value });

const matches = (condition: EventFilterCondition) => evaluateCondition(condition, payload);

describe('resolveFieldPath', () => {
  it('reads top-level keys and nested groups', () => {
    expect(resolveFieldPath(payload, 'ticket_number')).toBe('TK-1042');
    expect(resolveFieldPath(payload, 'comment.is_internal')).toBe(true);
    expect(resolveFieldPath(payload, 'changes.status_id.new')).toBe('s-2');
  });

  it('returns undefined for absent keys, paths through non-objects, and array indexes', () => {
    expect(resolveFieldPath(payload, 'nope')).toBeUndefined();
    expect(resolveFieldPath(payload, 'title.length')).toBeUndefined();
    expect(resolveFieldPath(payload, 'changes.priority_id.new')).toBeUndefined();
    expect(resolveFieldPath(payload, 'tags.0')).toBeUndefined();
    expect(resolveFieldPath(payload, '')).toBeUndefined();
  });

  it('distinguishes a null value from a missing one', () => {
    expect(resolveFieldPath(payload, 'assigned_to')).toBeNull();
  });
});

describe('evaluateCondition: equals / not_equals', () => {
  it('matches on strict scalar equality', () => {
    expect(matches(cond('status_name', 'equals', 'In Progress'))).toBe(true);
    expect(matches(cond('is_closed', 'equals', false))).toBe(true);
    expect(matches(cond('assigned_to', 'equals', null))).toBe(true);
    expect(matches(cond('status_name', 'equals', 'in progress'))).toBe(false);
    expect(matches(cond('status_name', 'not_equals', 'Closed'))).toBe(true);
    expect(matches(cond('status_name', 'not_equals', 'In Progress'))).toBe(false);
  });

  it('never coerces types', () => {
    const numericPayload = { priority_rank: 3 };
    expect(evaluateCondition(cond('priority_rank', 'equals', '3'), numericPayload)).toBe(false);
    expect(evaluateCondition(cond('priority_rank', 'not_equals', '3'), numericPayload)).toBe(true);
    expect(matches(cond('is_closed', 'equals', 'false'))).toBe(false);
    expect(matches(cond('is_closed', 'equals', 0))).toBe(false);
  });

  it('fails when either side is not a scalar', () => {
    expect(matches(cond('tags', 'equals', 'vip'))).toBe(false);
    expect(matches(cond('tags', 'not_equals', 'vip'))).toBe(false);
    expect(matches(cond('status_name', 'equals', ['In Progress']))).toBe(false);
  });
});

describe('evaluateCondition: contains / not_contains', () => {
  it('matches a case-insensitive substring of a string field', () => {
    expect(matches(cond('title', 'contains', 'vpn'))).toBe(true);
    expect(matches(cond('title', 'contains', 'VPN TUNNEL'))).toBe(true);
    expect(matches(cond('title', 'contains', 'printer'))).toBe(false);
    expect(matches(cond('title', 'not_contains', 'printer'))).toBe(true);
    expect(matches(cond('title', 'not_contains', 'vpn'))).toBe(false);
  });

  it('matches an element of an array field, case-insensitively for strings', () => {
    expect(matches(cond('tags', 'contains', 'escalated'))).toBe(true);
    expect(matches(cond('tags', 'contains', 'VIP'))).toBe(true);
    expect(matches(cond('tags', 'contains', 'escal'))).toBe(false);
    expect(matches(cond('tags', 'not_contains', 'onsite'))).toBe(true);
  });

  it('fails both forms when the field type cannot contain anything', () => {
    expect(matches(cond('is_closed', 'contains', 'false'))).toBe(false);
    expect(matches(cond('is_closed', 'not_contains', 'false'))).toBe(false);
    expect(matches(cond('assigned_to', 'contains', 'x'))).toBe(false);
    expect(matches(cond('assigned_to', 'not_contains', 'x'))).toBe(false);
    expect(matches(cond('comment', 'contains', 'looking'))).toBe(false);
    expect(matches(cond('comment', 'not_contains', 'looking'))).toBe(false);
  });

  it('fails both forms when the value type cannot be a needle', () => {
    expect(matches(cond('title', 'contains', true))).toBe(false);
    expect(matches(cond('title', 'not_contains', true))).toBe(false);
  });
});

describe('evaluateCondition: greater_than / less_than', () => {
  const numbers = { estimated_hours: 8, actual_hours: 2.5 };

  it('compares numbers with numbers', () => {
    expect(evaluateCondition(cond('estimated_hours', 'greater_than', 4), numbers)).toBe(true);
    expect(evaluateCondition(cond('estimated_hours', 'greater_than', 8), numbers)).toBe(false);
    expect(evaluateCondition(cond('actual_hours', 'less_than', 3), numbers)).toBe(true);
    expect(evaluateCondition(cond('actual_hours', 'less_than', 2.5), numbers)).toBe(false);
  });

  it('compares strings lexicographically, which orders ISO timestamps', () => {
    expect(matches(cond('entered_at', 'greater_than', '2026-11-01T00:00:00.000Z'))).toBe(true);
    expect(matches(cond('entered_at', 'less_than', '2026-11-01T00:00:00.000Z'))).toBe(false);
    expect(matches(cond('entered_at', 'less_than', '2026-12-01T00:00:00.000Z'))).toBe(true);
  });

  it('never matches on mixed or unordered types', () => {
    expect(evaluateCondition(cond('estimated_hours', 'greater_than', '4'), numbers)).toBe(false);
    expect(evaluateCondition(cond('estimated_hours', 'less_than', '4'), numbers)).toBe(false);
    expect(matches(cond('entered_at', 'greater_than', 2026))).toBe(false);
    expect(matches(cond('is_closed', 'greater_than', false))).toBe(false);
    expect(matches(cond('tags', 'greater_than', 'a'))).toBe(false);
  });
});

describe('evaluateCondition: in / not_in', () => {
  it('tests membership by strict equality', () => {
    expect(matches(cond('board_id', 'in', ['b-1', 'b-2']))).toBe(true);
    expect(matches(cond('board_id', 'in', ['b-2']))).toBe(false);
    expect(matches(cond('board_id', 'not_in', ['b-2', 'b-3']))).toBe(true);
    expect(matches(cond('board_id', 'not_in', ['b-1']))).toBe(false);
    expect(matches(cond('is_closed', 'in', [false]))).toBe(true);
  });

  it('does not coerce members and rejects non-array values', () => {
    expect(evaluateCondition(cond('rank', 'in', ['3']), { rank: 3 })).toBe(false);
    expect(evaluateCondition(cond('rank', 'not_in', ['3']), { rank: 3 })).toBe(true);
    expect(matches(cond('board_id', 'in', 'b-1'))).toBe(false);
    expect(matches(cond('board_id', 'not_in', 'b-1'))).toBe(false);
    expect(matches(cond('board_id', 'not_in', []))).toBe(false);
  });

  it('never matches when the field is not a scalar', () => {
    expect(matches(cond('tags', 'in', [['Escalated', 'vip']]))).toBe(false);
    expect(matches(cond('tags', 'not_in', ['vip']))).toBe(false);
  });
});

describe('evaluateCondition: a field the event did not carry', () => {
  it('fails for every operator, not_* included', () => {
    for (const operator of EVENT_FILTER_OPERATORS) {
      const value = operator === 'in' || operator === 'not_in' ? ['anything'] : 'anything';
      expect(matches(cond('no_such_field', operator, value)), operator).toBe(false);
      expect(matches(cond('changes.board_id.new', operator, value)), `nested ${operator}`).toBe(false);
    }
  });

  it('fails for an unknown operator', () => {
    expect(matches({ field: 'title', operator: 'regex' as EventFilterOperator, value: 'x' })).toBe(false);
  });
});

describe('matchesEntityIds', () => {
  it('is unrestricted when absent or empty and otherwise matches any candidate', () => {
    expect(matchesEntityIds(undefined, [TICKET])).toBe(true);
    expect(matchesEntityIds([], [TICKET])).toBe(true);
    expect(matchesEntityIds([CLIENT], [TICKET, CLIENT])).toBe(true);
    expect(matchesEntityIds([CLIENT], [TICKET, undefined])).toBe(false);
  });
});

describe('matchesEventFilter', () => {
  const ctx = (over: Record<string, unknown> = {}) => ({
    entityType: 'ticket',
    candidateIds: [TICKET] as readonly (string | undefined)[],
    payload,
    ...over,
  });

  it('delivers everything when there is no filter', async () => {
    await expect(matchesEventFilter(null, ctx())).resolves.toBe(true);
    await expect(matchesEventFilter(undefined, ctx())).resolves.toBe(true);
    await expect(matchesEventFilter({}, ctx())).resolves.toBe(true);
  });

  it('ANDs entity_types, entity_ids, conditions and tags', async () => {
    const filter = {
      entity_types: ['ticket'],
      entity_ids: [TICKET],
      conditions: [cond('is_closed', 'equals', false), cond('title', 'contains', 'vpn')],
      tags: ['VIP'],
    };
    await expect(
      matchesEventFilter(filter, ctx({ getTags: () => payload.tags })),
    ).resolves.toBe(true);

    await expect(
      matchesEventFilter({ ...filter, entity_types: ['project'] }, ctx({ getTags: () => payload.tags })),
    ).resolves.toBe(false);
    await expect(
      matchesEventFilter({ ...filter, entity_ids: [OTHER_TICKET] }, ctx({ getTags: () => payload.tags })),
    ).resolves.toBe(false);
    await expect(
      matchesEventFilter(
        { ...filter, conditions: [...filter.conditions, cond('is_closed', 'equals', true)] },
        ctx({ getTags: () => payload.tags }),
      ),
    ).resolves.toBe(false);
    await expect(
      matchesEventFilter({ ...filter, tags: ['onsite'] }, ctx({ getTags: () => payload.tags })),
    ).resolves.toBe(false);
  });

  it('rejects a malformed condition entry rather than ignoring it', async () => {
    await expect(matchesEventFilter({ conditions: [null] }, ctx())).resolves.toBe(false);
    await expect(
      matchesEventFilter({ conditions: [{ operator: 'equals', value: 1 }] }, ctx()),
    ).resolves.toBe(false);
  });

  it('matches a saved tag filter by definition ID after a rename', async () => {
    const filter = { tags: ['old name'], tag_bindings: { '["ticket","old name"]': ['stable-id'] } };
    const getTags = vi.fn(() => ['new name']);
    await expect(matchesEventFilter(filter, ctx({ getTags, getTagIds: () => ['stable-id'] }))).resolves.toBe(true);
    await expect(matchesEventFilter(filter, ctx({ getTags, getTagIds: () => ['different-id'] }))).resolves.toBe(false);
    expect(getTags).toHaveBeenCalledOnce();
  });

  it('matches tags case-insensitively on an any-of basis', async () => {
    const getTags = () => ['Escalated'];
    await expect(matchesEventFilter({ tags: ['escalated'] }, ctx({ getTags }))).resolves.toBe(true);
    await expect(matchesEventFilter({ tags: ['ESCALATED', 'onsite'] }, ctx({ getTags }))).resolves.toBe(true);
    await expect(matchesEventFilter({ tags: ['onsite'] }, ctx({ getTags }))).resolves.toBe(false);
  });

  it('never matches a tags filter when the entity carries no tags', async () => {
    await expect(matchesEventFilter({ tags: ['vip'] }, ctx({ getTags: () => [] }))).resolves.toBe(false);
    await expect(matchesEventFilter({ tags: ['vip'] }, ctx({ getTags: undefined }))).resolves.toBe(false);
  });

  it('awaits an async tag resolver', async () => {
    const getTags = async () => ['vip'];
    await expect(matchesEventFilter({ tags: ['VIP'] }, ctx({ getTags }))).resolves.toBe(true);
  });

  it('resolves tags only when a tags filter survives every other check', async () => {
    const getTags = vi.fn(() => ['vip']);

    await matchesEventFilter({ entity_ids: [TICKET] }, ctx({ getTags }));
    expect(getTags).not.toHaveBeenCalled();

    await matchesEventFilter({ entity_ids: [OTHER_TICKET], tags: ['vip'] }, ctx({ getTags }));
    expect(getTags).not.toHaveBeenCalled();

    await matchesEventFilter(
      { conditions: [cond('is_closed', 'equals', true)], tags: ['vip'] },
      ctx({ getTags }),
    );
    expect(getTags).not.toHaveBeenCalled();

    await matchesEventFilter({ tags: ['vip'] }, ctx({ getTags }));
    expect(getTags).toHaveBeenCalledTimes(1);
  });
});

describe('conditionFieldRootsForEntities', () => {
  it('unions the selectable fields and the always-included keys of each entity', () => {
    const ticketRoots = conditionFieldRootsForEntities(['ticket']);
    expect(ticketRoots.has('ticket_id')).toBe(true);
    expect(ticketRoots.has('status_id')).toBe(true);
    expect(ticketRoots.has('changes')).toBe(true);
    expect(ticketRoots.has('project_name')).toBe(false);

    const both = conditionFieldRootsForEntities(['ticket', 'project']);
    expect(both.has('project_name')).toBe(true);
    expect(both.has('ticket_number')).toBe(true);
  });

  it('accepts the fields of the ticket transition events', () => {
    const roots = conditionFieldRootsForEntities(['ticket']);
    for (const field of [
      'previous_priority_id', 'previous_priority_name', 'new_priority_id', 'new_priority_name',
      'previous_assigned_to', 'previous_assigned_to_name',
      'sla_policy_id', 'sla_policy_name', 'sla_stage', 'sla_target_at', 'sla_breached_at', 'sla_overdue_seconds',
    ]) {
      expect(roots.has(field), field).toBe(true);
    }
  });

  it('excludes payload sections hydrated after the filter runs', () => {
    const roots = conditionFieldRootsForEntities(['ticket', 'project']);
    for (const field of ['comments', 'phases', 'task_counts']) {
      expect(roots.has(field), field).toBe(false);
    }
  });

  it('is empty for an entity with no payload registry (retired event names)', () => {
    expect(conditionFieldRootsForEntities(['invoice']).size).toBe(0);
  });
});
