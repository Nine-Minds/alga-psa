// @vitest-environment node

import { describe, expect, it, vi } from 'vitest';

vi.mock('next/dynamic', () => ({ default: () => () => null }));

import type { TicketTimelineEntry } from '@alga-psa/shared/lib/ticketActivity';
import { describeSystemEntry } from './BentoTimelineTile';

const t = (_key: string, fallback: string, vars?: Record<string, unknown>) =>
  fallback.replace(/\{\{(\w+)\}\}/g, (_m, k) => String(vars?.[k] ?? ''));

const UUID = '3f2b8c1e-5a47-4d0b-9c1e-0b6f5d2a7c11';

const entry = (
  event_type: string,
  changes: Record<string, unknown> = {},
  details: Record<string, unknown> = {},
) =>
  ({
    activity: { event_type, actor_display_name: 'Dana Smith', details, changes },
  }) as unknown as TicketTimelineEntry;

describe('describeSystemEntry watcher events', () => {
  it.each([
    ['TICKET_WATCHER_ADDED', 'Dana Smith added Sam Lee to the watch list'],
    ['TICKET_WATCHER_PAUSED', 'Dana Smith paused Sam Lee on the watch list'],
    ['TICKET_WATCHER_RESUMED', 'Dana Smith resumed Sam Lee on the watch list'],
    ['TICKET_WATCHER_REMOVED', 'Dana Smith removed Sam Lee from the watch list'],
  ])('%s names the watcher recorded on the row', (type, expected) => {
    expect(
      describeSystemEntry(entry(type, {}, { watcher_name: 'Sam Lee', watcher_email: 'sam@example.test' }), t),
    ).toBe(expected);
  });

  it('falls back to the email, then a generic phrase, never an id', () => {
    expect(describeSystemEntry(entry('TICKET_WATCHER_ADDED', {}, { watcher_email: 'sam@example.test' }), t))
      .toBe('Dana Smith added sam@example.test to the watch list');
    expect(describeSystemEntry(entry('TICKET_WATCHER_ADDED', {}, { watcher_id: UUID }), t))
      .toBe('Dana Smith added a watcher to the watch list');
  });
});

describe('describeSystemEntry field wording', () => {
  it('shows the new value for title, url and response state instead of cleared', () => {
    const text = describeSystemEntry(
      entry('TICKET_UPDATED', {
        title: { old: 'Old', new: 'Printer offline' },
        url: { old: null, new: 'https://example.test/a' },
        response_state: { old: null, new: 'awaiting_client' },
      }),
      t,
    );
    expect(text).not.toContain('cleared');
    expect(text).toContain('Printer offline');
    expect(text).toContain('https://example.test/a');
    expect(text).toContain('awaiting client');
  });

  it('formats the due date', () => {
    const text = describeSystemEntry(
      entry('TICKET_UPDATED', { due_date: { old: null, new: '2026-07-09T12:00:00.000Z' } }),
      t,
    );
    expect(text).toContain('Jul 9, 2026');
    expect(text).not.toContain('2026-07-09T');
  });

  it('shows the resolved contact name and says cleared only when emptied', () => {
    expect(
      describeSystemEntry(entry('TICKET_UPDATED', { contact_name_id: { old: null, new: UUID, newLabel: 'Sam Lee' } }), t),
    ).toBe('contact set to Sam Lee');
    expect(
      describeSystemEntry(entry('TICKET_UPDATED', { contact_name_id: { old: UUID, new: null, oldLabel: 'Sam Lee' } }), t),
    ).toBe('cleared contact');
  });

  it('reads "changed" when a value has no safe text, and never prints an id', () => {
    const text = describeSystemEntry(
      entry('TICKET_UPDATED', { contact_name_id: { old: null, new: UUID }, location_id: { old: null, new: UUID } }),
      t,
    );
    expect(text).toBe('changed contact, changed location');
    expect(text).not.toContain(UUID);
  });

  it('describes the description, location and ITIL fields', () => {
    expect(
      describeSystemEntry(entry('TICKET_UPDATED', { description: { old: null, new: null, redacted: true } }), t),
    ).toBe('Dana Smith edited the description');
    expect(
      describeSystemEntry(entry('TICKET_UPDATED', { location_id: { old: null, new: UUID, newLabel: 'Main Office' } }), t),
    ).toBe('location set to Main Office');
    expect(
      describeSystemEntry(entry('TICKET_UPDATED', { itil_impact: { old: 2, new: 3 }, itil_urgency: { old: null, new: 1 } }), t),
    ).toBe('Dana Smith changed ITIL impact: 2 → 3, ITIL urgency set to 1');
  });
});
