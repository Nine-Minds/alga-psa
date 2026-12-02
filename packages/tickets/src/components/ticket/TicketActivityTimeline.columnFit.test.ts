import { describe, expect, it } from 'vitest';
import type { ColumnDefinition } from '@alga-psa/types';
import { computeColumnFit, getColumnLayout } from '@alga-psa/ui/components/dataTableColumnFit';

import { ACTIVITY_TIMELINE_COLUMN_SIZES } from './TicketActivityTimeline';

// The activity drawer is 72rem wide; the panel's own padding (p-6), the content's
// pr-8 and the timeline's p-2 leave this much for the table. 48rem is the width the
// drawer used before, kept here as the narrowest case the fit must still survive.
const CONTAINER_AT_72REM = 72 * 16 - 48 - 32 - 16;
const CONTAINER_AT_48REM = 48 * 16 - 48 - 32 - 16;

// Same shape and order as TicketActivityTimeline's column definitions; only the
// sizing matters to the fit, so the renders are left out.
const columns: ColumnDefinition<Record<string, unknown>>[] = [
  { title: 'When', dataIndex: 'occurredAt', ...ACTIVITY_TIMELINE_COLUMN_SIZES.when },
  { title: 'Event', dataIndex: 'title', ...ACTIVITY_TIMELINE_COLUMN_SIZES.event },
  { title: 'Source', dataIndex: 'source', ...ACTIVITY_TIMELINE_COLUMN_SIZES.source },
  { title: 'Actor', dataIndex: 'actor', ...ACTIVITY_TIMELINE_COLUMN_SIZES.actor },
  { title: '', dataIndex: 'key', ...ACTIVITY_TIMELINE_COLUMN_SIZES.details },
];

const fit = (containerWidth: number) =>
  computeColumnFit(columns, containerWidth, getColumnLayout(columns, containerWidth));

describe('TicketActivityTimeline column fit', () => {
  it('keeps every column, Event included, in the activity drawer', () => {
    // Without a minWidth the Event column is not shrinkable, so the fit dropped it
    // behind the "1 column hidden" banner — taking every row's description, and the
    // notification annotation with it, off the screen.
    expect(fit(CONTAINER_AT_72REM).visibleColumnIds).toEqual([
      'occurredAt',
      'title',
      'source',
      'actor',
      'key',
    ]);
  });

  it('narrows the fixed columns instead of hiding Event in a 48rem drawer', () => {
    expect(fit(CONTAINER_AT_48REM).visibleColumnIds).toContain('title');
  });

  it('gives Event the room to print a description and its annotation', () => {
    const { sizeOverrides } = fit(CONTAINER_AT_72REM);
    const eventWidth = sizeOverrides.title ?? 720;
    // "<actor> changed the status" plus the "contact notified in the comment" pill
    // measures ~415px in English, and longer in German.
    expect(eventWidth).toBeGreaterThanOrEqual(460);
    for (const other of ['occurredAt', 'source', 'actor', 'key']) {
      expect(eventWidth).toBeGreaterThan(sizeOverrides[other] ?? 0);
    }
  });
});
