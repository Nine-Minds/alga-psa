// @vitest-environment node
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

vi.mock('next/dynamic', () => ({ default: () => () => null }));

import type { TicketTimelineEntry } from '@alga-psa/shared/lib/ticketActivity';
import { describeSystemEntry } from '../components/ticket/bento/BentoTimelineTile';
import { formatEntries } from '../components/ticket/TicketActivityTimeline';

const LOCALES = path.resolve(__dirname, '../../../../server/public/locales');
const eventsOf = (locale: string) =>
  JSON.parse(fs.readFileSync(path.join(LOCALES, locale, 'features/tickets.json'), 'utf8')).activityTimeline.events as Record<string, string>;

/** Reads the shipped locale file, plural forms included. */
const translator = (locale: string) => (key: string, vars: Record<string, unknown>) => {
  const name = key.replace('activityTimeline.events.', '');
  const events = eventsOf(locale);
  const text = events[name] ?? events[`${name}_${new Intl.PluralRules(locale).select(Number(vars.count))}`] ?? String(vars.defaultValue);
  return text.replace(/\{\{(\w+)\}\}/g, (_match, variable) => String(vars[variable] ?? ''));
};
const entry = (member_count: number, notified_count: number) => ({
  type: 'activity', sortId: 'audit-1', occurredAt: '2026-12-26T12:00:00.000Z',
  activity: {
    event_type: 'TICKET_CONTACT_GROUP_NOTIFIED', actor_type: 'system', changes: {},
    details: { group_name: 'Approvers', member_count, notified_count },
  },
}) as unknown as TicketTimelineEntry;

describe('contact group notified, in the ticket’s activity', () => {
  it.each([
    [3, 3, 'Contact group Approvers notified: 3 members'],
    [1, 1, 'Contact group Approvers notified: 1 member'],
    [3, 2, 'Contact group Approvers notified: 2 of 3 members'],
    [3, 0, 'Contact group Approvers notified: 0 of 3 members'],
    [0, 0, 'Nobody in contact group Approvers was notified: no active member has an email address'],
  ])('%i members, %i notified', (members, notified, expected) => {
    const t = translator('en');
    expect(formatEntries([entry(members, notified)], undefined, t)[0].title).toBe(expected);
    expect(describeSystemEntry(entry(members, notified), (key, _fallback, vars) => t(key, vars ?? {}))).toBe(expected);
  });

  it.each(['de', 'es', 'fr', 'it', 'nl', 'pl', 'pt', 'sv', 'af'])('%s has every form with its values', (locale) => {
    const t = translator(locale);
    for (const [members, notified] of [[1, 1], [2, 2], [5, 5], [5, 2], [0, 0]]) {
      const [{ title }] = formatEntries([entry(members, notified)], undefined, t);
      expect(title).toContain('Approvers');
      expect(title).not.toContain('{{');
      if (members > 0) expect(title).toContain(String(members));
      if (notified < members) expect(title).toContain(String(notified));
    }
  });
});
