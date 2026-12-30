import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ColumnDefinition } from '@alga-psa/types';
import { computeColumnFit, getColumnLayout } from '@alga-psa/ui/components/dataTableColumnFit';

import { ACTIVITY_TIMELINE_COLUMN_SIZES } from './TicketActivityTimeline';

// The activity drawer is clamped between 48rem and 72rem (see TicketDetails); the
// panel's own padding (p-6), the content's pr-8 and the timeline's p-2 leave this
// much of each end for the table. Both ends are real widths the fit has to survive:
// the ceiling on a wide window, the floor on a narrow one.
const CONTAINER_AT_72REM = 72 * 16 - 48 - 32 - 16;
const CONTAINER_AT_48REM = 48 * 16 - 48 - 32 - 16;

// Same shape and order as TicketActivityTimeline's column definitions; only the
// sizing and the keep marks matter to the fit, so the renders are left out.
const columns: ColumnDefinition<Record<string, unknown>>[] = [
  { title: 'When', dataIndex: 'occurredAt', keep: 1, ...ACTIVITY_TIMELINE_COLUMN_SIZES.when },
  { title: 'Event', dataIndex: 'title', keep: 'always', ...ACTIVITY_TIMELINE_COLUMN_SIZES.event },
  { title: 'Source', dataIndex: 'source', keep: 3, ...ACTIVITY_TIMELINE_COLUMN_SIZES.source },
  { title: 'Actor', dataIndex: 'actor', keep: 2, ...ACTIVITY_TIMELINE_COLUMN_SIZES.actor },
  { title: '', dataIndex: 'key', keep: 'always', ...ACTIVITY_TIMELINE_COLUMN_SIZES.details },
];

const fit = (containerWidth: number) =>
  computeColumnFit(columns, containerWidth, getColumnLayout(columns, containerWidth));

describe('TicketActivityTimeline column fit', () => {
  it('keeps every column, Event included, in the activity drawer', () => {
    // Without a minWidth the Event column is not shrinkable, so the fit dropped it
    // behind the hidden-columns notice — taking every row's description, and the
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

  it('asks for that room without letting the drawer leave the viewport', () => {
    // Source pin: Drawer puts `width` straight onto a `fixed right-0` panel as an
    // inline width/maxWidth pair and clamps nothing, so a bare 72rem hangs its left
    // edge off screen — unreachable, since a fixed element gets no scrollbar — on
    // every window narrower than 1152px. The vw term keeps it on screen and the
    // 48rem floor keeps the fit above at its narrowest pinned case.
    const source = fs.readFileSync(path.resolve(__dirname, 'TicketDetails.tsx'), 'utf8');
    const activityDrawer = source.slice(source.indexOf('id="ticket-activity-log-drawer"'));
    const width = /width="([^"]+)"/.exec(activityDrawer)?.[1];
    expect(width).toBe('clamp(48rem, 92vw, 72rem)');
  });
});
