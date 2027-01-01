import { describe, expect, it } from 'vitest';
import type { TicketActivityRow, TicketTimelineEntry } from '@alga-psa/shared/lib/ticketActivity';

import { formatEntries } from './TicketActivityTimeline';

const UUID = '3f2b8c1e-5a47-4d0b-9c1e-0b6f5d2a7c11';

function row(overrides: Partial<TicketActivityRow>): TTE {
  const activity: TicketActivityRow = {
    tenant: 'tenant-1',
    audit_id: 'audit-1',
    ticket_id: 'ticket-1',
    event_type: 'TICKET_UPDATED',
    entity_type: 'ticket',
    entity_id: 'ticket-1',
    actor_type: 'user',
    actor_user_id: 'user-1',
    actor_contact_id: null,
    actor_display_name: 'Dana Smith',
    source: 'ui',
    occurred_at: '2026-07-09T12:00:00.000Z',
    changes: {},
    details: {},
    created_at: '2026-07-09T12:00:00.000Z',
    ...overrides,
  };
  return { type: 'activity', occurredAt: activity.occurred_at, sortId: activity.audit_id, activity };
}
type TTE = TicketTimelineEntry;

const render = (overrides: Partial<TicketActivityRow>) => {
  const [entry] = formatEntries([row(overrides)]);
  return `${entry.title} | ${entry.subtitle ?? ''}`;
};

describe('TicketActivityTimeline watcher events and new fields', () => {
  it.each([
    ['TICKET_WATCHER_ADDED', 'Dana Smith added Sam Lee to the watch list'],
    ['TICKET_WATCHER_PAUSED', 'Dana Smith paused Sam Lee on the watch list'],
    ['TICKET_WATCHER_RESUMED', 'Dana Smith resumed Sam Lee on the watch list'],
    ['TICKET_WATCHER_REMOVED', 'Dana Smith removed Sam Lee from the watch list'],
  ])('%s', (event_type, expected) => {
    const [entry] = formatEntries([row({ event_type, details: { watcher_name: 'Sam Lee', watcher_email: 'sam@example.test' } })]);
    expect(entry.title).toBe(expected);
  });

  it('reads "edited the description" with no text', () => {
    const [entry] = formatEntries([row({ changes: { description: { old: null, new: null, redacted: true } } })]);
    expect(entry.title).toBe('Dana Smith edited the description');
  });

  it('shows location name and ITIL values without raw ids', () => {
    const text = render({
      changes: {
        location_id: { old: null, new: UUID, newLabel: 'Main Office' },
        itil_impact: { old: 2, new: 3 },
      },
    });
    expect(text).toContain('location: ∅ → Main Office');
    expect(text).toContain('ITIL impact: 2 → 3');
    expect(text).not.toContain(UUID);
  });

  it('shows new title and contact; says cleared only when emptied; never prints an id', () => {
    const set = render({
      changes: {
        title: { old: 'Old', new: 'Printer offline' },
        contact_name_id: { old: null, new: UUID, newLabel: 'Sam Lee' },
      },
    });
    expect(set).toContain('title: Old → Printer offline');
    expect(set).toContain('contact: ∅ → Sam Lee');
    expect(set).not.toContain('cleared');

    const cleared = render({ changes: { contact_name_id: { old: UUID, new: null, oldLabel: 'Sam Lee' } } });
    expect(cleared).toContain('cleared contact');

    const unresolved = render({ changes: { contact_name_id: { old: null, new: UUID } } });
    expect(unresolved).toContain('changed contact');
    expect(unresolved).not.toContain(UUID);
  });

  it('status change with an unresolved label never prints the id', () => {
    const [entry] = formatEntries([row({ event_type: 'TICKET_STATUS_CHANGED', changes: { status_id: { old: UUID, new: UUID.replace('3f', '4f') } } })]);
    expect(entry.subtitle).toBe('changed status');
  });
});
