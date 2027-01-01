/**
 * Unit tests for the curated ticket diff helper. These run without a DB
 * because the helper is pure for the synchronous overload. They cover
 * the core PRD claims for FR-33/34/35: curated fields only, label
 * resolution, no-op skipping.
 */

import { describe, expect, it } from 'vitest';

import {
  buildCuratedTicketDiff,
  changedPatchColumns,
  hasCuratedChanges,
  type LabelResolutionMap,
} from '../../../../shared/lib/ticketActivity/curatedTicketDiff';

describe('buildCuratedTicketDiff', () => {
  const baseTicket = {
    ticket_id: 't1',
    tenant: 'tenant',
    title: 'Old title',
    status_id: 'status-old',
    priority_id: 'p-old',
    assigned_to: 'user-old',
    assigned_team_id: null,
    board_id: 'board-old',
    category_id: null,
    subcategory_id: null,
    client_id: 'client-old',
    contact_name_id: null,
    contact_group_id: null,
    due_date: '2026-06-01',
    response_state: null,
    closed_at: null,
    closed_by: null,
    url: null,
    // Non-curated noise: must not appear in output.
    updated_at: '2026-05-01T00:00:00Z',
    is_closed: false,
    attributes: { foo: 'bar' },
  };

  it('returns empty object when nothing curated changed', () => {
    const out = buildCuratedTicketDiff(baseTicket, {
      // No-op fields
      title: 'Old title',
      status_id: 'status-old',
    });
    expect(out).toEqual({});
    expect(hasCuratedChanges(out)).toBe(false);
  });

  it('captures status change with resolved labels', () => {
    const labels: LabelResolutionMap = {
      status: new Map([
        ['status-old', 'New'],
        ['status-new', 'In Progress'],
      ]),
    };

    const out = buildCuratedTicketDiff(
      baseTicket,
      { status_id: 'status-new' },
      labels,
    );

    expect(out).toEqual({
      status_id: {
        old: 'status-old',
        new: 'status-new',
        oldLabel: 'New',
        newLabel: 'In Progress',
      },
    });
    expect(hasCuratedChanges(out)).toBe(true);
  });

  it('records a contact group by name, and removing it', () => {
    const labels: LabelResolutionMap = { contactGroup: new Map([['group-1', 'Approvers']]) };
    expect(buildCuratedTicketDiff(baseTicket, { contact_group_id: 'group-1' }, labels)).toEqual({
      contact_group_id: { old: null, new: 'group-1', oldLabel: null, newLabel: 'Approvers' },
    });
    expect(buildCuratedTicketDiff({ ...baseTicket, contact_group_id: 'group-1' }, { contact_group_id: null }, labels)).toEqual({
      contact_group_id: { old: 'group-1', new: null, oldLabel: 'Approvers', newLabel: null },
    });
  });

  it('captures multiple curated fields and ignores non-curated ones', () => {
    const out = buildCuratedTicketDiff(baseTicket, {
      title: 'New title',
      priority_id: 'p-new',
      // Non-curated — should be ignored even if present in update payload.
      updated_at: '2099-01-01T00:00:00Z',
      attributes: { other: 'thing' },
      is_closed: true,
    });

    expect(Object.keys(out).sort()).toEqual(['priority_id', 'title']);
    expect(out.title).toEqual({ old: 'Old title', new: 'New title' });
    expect(out.priority_id?.old).toBe('p-old');
    expect(out.priority_id?.new).toBe('p-new');
  });

  it('treats explicit null and "set to null" as a change when current is non-null', () => {
    const out = buildCuratedTicketDiff(baseTicket, {
      assigned_to: null,
    });

    // The helper unconditionally attaches oldLabel/newLabel slots for
    // labelable fields; when no label map was provided they're explicitly
    // null. That's fine — the UI just renders the IDs instead.
    expect(out.assigned_to).toMatchObject({ old: 'user-old', new: null });
    expect(out.assigned_to?.oldLabel).toBeNull();
    expect(out.assigned_to?.newLabel).toBeNull();
  });

  it('skips when current and update both null', () => {
    const out = buildCuratedTicketDiff(baseTicket, {
      assigned_team_id: null,
    });
    expect(out.assigned_team_id).toBeUndefined();
  });

  it('returns empty when current ticket is missing', () => {
    const out = buildCuratedTicketDiff(undefined, {
      status_id: 'status-new',
    });
    expect(out).toEqual({});
  });

  it('skips fields not present in the update payload', () => {
    const out = buildCuratedTicketDiff(baseTicket, {
      title: 'New title',
    });
    // status_id differs in baseTicket but is not in update — should not appear.
    expect(out.status_id).toBeUndefined();
    expect(out.title).toBeTruthy();
  });

  it('normalizes Date instances for due_date', () => {
    const newDate = new Date('2026-06-15T00:00:00Z');
    const out = buildCuratedTicketDiff(
      { ...baseTicket, due_date: '2026-06-01' },
      { due_date: newDate as unknown as string },
    );
    expect(out.due_date?.old).toBe('2026-06-01');
    expect(out.due_date?.new).toBe(newDate.toISOString());
  });

  describe('description, location and ITIL fields', () => {
    it('records that the description changed without storing either text', () => {
      const out = buildCuratedTicketDiff(
        { ...baseTicket, attributes: { description: 'old secret text' } },
        { attributes: { description: 'new secret text' } },
      );
      expect(out.description).toEqual({ old: null, new: null, redacted: true });
      expect(JSON.stringify(out)).not.toContain('secret');
    });

    it('reads description from attributes only, parsing a JSON string', () => {
      const out = buildCuratedTicketDiff(
        { ...baseTicket, attributes: JSON.stringify({ description: 'same' }) },
        { attributes: { description: 'same', other: 'x' } },
      );
      expect(out).toEqual({});
    });

    it('ignores the watch_list mirror and other attribute keys', () => {
      const out = buildCuratedTicketDiff(
        { ...baseTicket, attributes: { description: 'd', watch_list: [] } },
        { attributes: { description: 'd', watch_list: [{ email: 'sam@example.com', active: true }], foo: 1 } },
      );
      expect(out).toEqual({});
    });

    it('does not treat an update without attributes as a description change', () => {
      expect(buildCuratedTicketDiff({ ...baseTicket, attributes: { description: 'd' } }, { title: 'Old title' })).toEqual({});
    });

    it('diffs location and ITIL impact/urgency, resolving the location label', () => {
      const labels: LabelResolutionMap = { location: new Map([['loc-2', 'Main Office']]) };
      const out = buildCuratedTicketDiff(
        { ...baseTicket, location_id: 'loc-1', itil_impact: 1, itil_urgency: 2 },
        { location_id: 'loc-2', itil_impact: 3, itil_urgency: 2 },
        labels,
      );
      expect(out.location_id).toEqual({ old: 'loc-1', new: 'loc-2', oldLabel: null, newLabel: 'Main Office' });
      expect(out.itil_impact).toEqual({ old: 1, new: 3 });
      expect(out.itil_urgency).toBeUndefined();
    });

    it('resolves contact labels', () => {
      const out = buildCuratedTicketDiff(
        { ...baseTicket, contact_name_id: null },
        { contact_name_id: 'c-1' },
        { contact: new Map([['c-1', 'Dana Smith']]) },
      );
      expect(out.contact_name_id?.newLabel).toBe('Dana Smith');
    });
  });
});

describe('changedPatchColumns', () => {
  const before = {
    status_id: 's1',
    closed_at: new Date('2026-01-01T00:00:00.000Z'),
    attributes: { a: 1, b: { c: 2 } },
    assigned_to: null,
    updated_at: '2026-01-01',
  };

  it('reports nothing for equal values, equal instants, null vs undefined and reordered json', () => {
    expect(
      changedPatchColumns(before, {
        status_id: 's1',
        closed_at: '2026-01-01T00:00:00.000Z',
        attributes: JSON.stringify({ b: { c: 2 }, a: 1 }),
        assigned_to: undefined,
      })
    ).toEqual([]);
  });

  it('ignores the stamp and reports each column that really differs', () => {
    expect(
      changedPatchColumns(before, { status_id: 's2', assigned_to: 'u1', attributes: { a: 1, b: { c: 3 } }, updated_at: 'x', updated_by: 'y' })
    ).toEqual(['status_id', 'assigned_to', 'attributes']);
  });

  it('labels a bundle master by ticket number and counts master_ticket_id as curated', () => {
    const labels: LabelResolutionMap = { ticket: new Map([['m1', 'T-1001']]) };
    const out = buildCuratedTicketDiff({ master_ticket_id: null }, { master_ticket_id: 'm1' }, labels);
    expect(hasCuratedChanges(out)).toBe(true);
    expect(out.master_ticket_id).toMatchObject({ old: null, new: 'm1', newLabel: 'T-1001' });
  });
});
