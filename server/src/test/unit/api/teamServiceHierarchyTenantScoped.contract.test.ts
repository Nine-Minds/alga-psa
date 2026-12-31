import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';

const servicePath = resolve(__dirname, '../../../lib/api/services/TeamService.ts');
const source = readFileSync(servicePath, 'utf8');

function sectionBetween(startMarker: string, endMarker: string): string {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker);

  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);

  return source.slice(start, end);
}

describe('team service hierarchy tenant-scoped query contract', () => {
  it('uses structural tenant scoping for hierarchy roots', () => {
    const section = sectionBetween('// Team Hierarchy and Reporting', '// Team Permissions and Access Control');

    expect(section).toContain('tenantDb(knex, context.tenant)');
    expect(section).toContain(".table('teams as t')");
    expect(section).toContain("scopedDb.tenantJoin(hierarchyQuery, 'users as m', 't.manager_id', 'm.user_id', { type: 'left' })");
    expect(section).toContain("this.activeMemberCountSubquery(knex, context.tenant, 't')");
    expect(source).not.toContain('team_hierarchy');
  });
});
