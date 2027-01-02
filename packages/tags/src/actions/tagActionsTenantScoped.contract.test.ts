import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';

const source = readFileSync(resolve(__dirname, 'tagActions.ts'), 'utf8');

describe('tag actions tenant-scoped query contract', () => {
  it('uses structural tenant scoping for project-task context roots', () => {
    expect(source).toContain("tenantDb(trx, tenant).table('project_tasks as pt')");
    expect(source).toContain('projectTasksQuery(trx, tenant)');

    expect(source).not.toContain('createTenantScopedQuery');
    expect(source).not.toContain(".where({ 'pt.tenant': tenant");
    expect(source).not.toContain(".where('pt.tenant', tenant)");
  });

  it('uses structural tenant scoping for tag-mapping definition joins', () => {
    expect(source).toContain("tenantDb(trx, tenant).table('tag_mappings as tm')");
    expect(source).toContain('tagMappingsWithDefinitionsQuery(trx, tenant)');

    expect(source).not.toContain('createTenantScopedQuery');
    expect(source).not.toContain(".where('tm.tenant', tenant)");
  });

  it('findAllTagsByType delegates to the shared body, which keeps the seat-choice scope (alga-2026-0003109)', () => {
    const listSource = readFileSync(resolve(__dirname, '../lib/tagListQueries.ts'), 'utf8');
    expect(source).toContain('return await loadTagsByType(db, tenant, user, entityType);');
    expect(listSource).toContain('const readScope = await resolveTagReadScope(trx, tenant, user);');
    expect(listSource).toContain('const seatChoices = Boolean(readScope) && await isTagWriteGoverned(trx, { tenant, user });');
    expect(listSource).toContain("applyUsableDefinitionScope(trx, tenant, readScope, query, 'td', true);");
    expect(listSource).toContain("query.where((builder) => builder.whereExists(tagMappingsQuery).orWhereExists(tagReferencesQuery));");
    expect(listSource).toContain("readScope?.applyToDefinitions(query, 'td');");
  });
});
