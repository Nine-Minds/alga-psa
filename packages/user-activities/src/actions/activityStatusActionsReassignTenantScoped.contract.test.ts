import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';

const sourcePath = resolve(__dirname, 'activityStatusActions.ts');
const source = readFileSync(sourcePath, 'utf8');

function sectionFrom(startMarker: string): string {
  const start = source.indexOf(startMarker);

  expect(start).toBeGreaterThanOrEqual(0);

  return source.slice(start);
}

describe('activity reassignment tenant-scoped query contract', () => {
  it('uses structural tenant scoping for reassignment roots', () => {
    const section = sectionFrom('export const reassignActivity');

    // Each supported type goes through its authorized command; the action writes no table itself.
    expect(section).toContain('editProjectTask(trx, tenant, ');
    expect(section).toContain('assignTicketToUser(trx, {');
    expect(section).toContain('tenant, user: user as IUserWithRoles, ticketId: activityId, assigneeUserId: newAssigneeId,');
    expect(section).not.toContain('tenantScopedTable(');
    expect(section).toContain('reassignWorkflowTaskInTransaction(trx, tenant, ');

    expect(section).not.toMatch(/trx\("(schedule_entries|project_tasks|tickets|workflow_tasks)"\)\s*[\r\n]+\s*\.(?:where|update|first)/);
    expect(section).not.toContain('.where("tenant", tenant)');
  });
});
