import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';

const sourcePath = resolve(__dirname, 'adHocActivityCore.ts');
const source = readFileSync(sourcePath, 'utf8');

function sectionBetween(startMarker: string, endMarker: string): string {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start);

  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);

  return source.slice(start, end);
}

describe('activity server get ad-hoc tenant-scoped query contract', () => {
  it('uses structural tenant scoping for get-ad-hoc entry and assignee reads', () => {
    // Both by-id reads go through the viewer loader, which loads the stored row with this helper.
    const section = sectionBetween(
      'async function loadStoredAdHocEntry',
      'async function loadAdHocEntryForViewer'
    );
    expect(sectionBetween('async function loadAdHocEntryForViewer', 'async function assertCanModifyAdHoc'))
      .toContain('loadStoredAdHocEntry(knex, tenant, entryId)');

    expect(section).toContain(".table(\"schedule_entries");
    expect(section).toContain(".table(\"schedule_entry_assignees");

    expect(section).not.toMatch(/knex\("schedule_entries"\)\s*[\r\n]+\s*\.where\(\{\s*tenant,/);
    expect(section).not.toMatch(/knex\("schedule_entry_assignees"\)\s*[\r\n]+\s*\.where\(\{\s*tenant,/);
  });
});
