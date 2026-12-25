import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const source = fs.readFileSync(path.resolve(__dirname, '../scheduleEntry.ts'), 'utf8');

function sectionBetween(start: string, end: string): string {
  const startIndex = source.indexOf(start);
  const endIndex = startIndex === -1 ? -1 : source.indexOf(end, startIndex + start.length);
  if (startIndex === -1 || endIndex === -1 || endIndex <= startIndex) {
    throw new Error(`Unable to locate schedule entry section: ${start} -> ${end}`);
  }
  return source.slice(startIndex, endIndex);
}

const helperAndRecurrenceSection = sectionBetween(
  'getAssignedUserIds: async',
  'getRecurringEntriesWithAssignments: async'
);
const recurrenceHolidaySection = sectionBetween(
  'export async function getScheduleRecurrenceHolidays',
  'export default ScheduleEntry;'
);
const basicRetrievalSection = sectionBetween(
  'getAll: async',
  'create: async'
);
const updateDeleteSection = sectionBetween(
  'update: async',
  'getByWorkItem: async'
);
const workItemAndUserSection = sectionBetween(
  'getByWorkItem: async',
  'parseRecurrencePattern: ('
);

describe('schedule entry model tenant-scoped query contract', () => {
  it('uses the structural tenant-scoped query helper for schedule entry roots', () => {
    expect(source).toContain("import { tenantDb } from '@alga-psa/db';");
    expect(source).toContain('function tenantScopedTable(');
    expect(source).toContain('tenantDb(knexOrTrx, tenant).table(table)');
    expect(source).not.toContain('createTenantScopedQuery');
  });

  it('uses structural tenant scoping for assignment and recurrence helper roots', () => {
    expect(helperAndRecurrenceSection).toContain("tenantScopedTable(knexOrTrx, 'schedule_entries', tenant)");
    expect(helperAndRecurrenceSection).toContain("tenantScopedTable(knexOrTrx, 'schedule_entry_assignees', tenant)");
    expect(helperAndRecurrenceSection).toContain("tenantScopedTable(knexOrTrx, 'users', tenant)");
    // Recurrence holiday expansion moved to the bounded calendar reader; the model
    // helper still scopes its own holiday table root structurally below.
    expect(recurrenceHolidaySection).toContain("tenantScopedTable(knexOrTrx, 'holidays', tenant)");
    expect(helperAndRecurrenceSection).not.toContain(".where('schedule_entries.tenant', tenant)");
    expect(helperAndRecurrenceSection).not.toContain(".where('schedule_entry_assignees.tenant', tenant)");
    expect(helperAndRecurrenceSection).not.toContain(".where('users.tenant', tenant)");
    expect(helperAndRecurrenceSection).not.toContain(".where('tenant', tenant)");
    expect(recurrenceHolidaySection).not.toContain(".where('holidays.tenant', tenant)");
    expect(recurrenceHolidaySection).not.toContain(".where('tenant', tenant)");
  });

  it('uses structural tenant scoping for basic schedule entry retrieval roots', () => {
    expect(basicRetrievalSection).toContain("tenantScopedTable(knexOrTrx, 'schedule_entries', tenant)");
    expect(basicRetrievalSection).not.toContain(".where('schedule_entries.tenant', tenant)");
  });

  it('uses structural tenant scoping for update and delete roots', () => {
    expect(updateDeleteSection).toContain("tenantScopedTable(knexOrTrx, 'schedule_entries', tenant)");
    expect(updateDeleteSection).toContain("tenantScopedTable(knexOrTrx, 'schedule_entry_assignees', tenant)");
    expect(updateDeleteSection).not.toContain(".where('schedule_entries.tenant', tenant)");
    expect(updateDeleteSection).not.toContain(".where('schedule_entry_assignees.tenant', tenant)");
  });

  it('uses structural tenant scoping for work-item and user retrieval roots', () => {
    expect(workItemAndUserSection).toContain("tenantScopedTable(knexOrTrx, 'schedule_entries', tenant)");
    expect(workItemAndUserSection).toContain("tenantScopedTable(knexOrTrx, 'schedule_entry_assignees', tenant)");
    expect(workItemAndUserSection).not.toContain(".where('schedule_entries.tenant', tenant)");
    expect(workItemAndUserSection).not.toContain(".where('schedule_entry_assignees.tenant', tenant)");
  });
});
