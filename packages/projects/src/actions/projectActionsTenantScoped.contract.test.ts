import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';

const source = readFileSync(resolve(__dirname, 'projectActions.ts'), 'utf8');
// Body of getProjectsWithPhases, shared with the batched reference-list loader.
const projectsWithPhasesSource = readFileSync(resolve(__dirname, '../lib/projectsWithPhases.ts'), 'utf8');

function sectionBetween(startMarker: string, endMarker: string): string {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start);

  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);

  return source.slice(start, end);
}

describe('project actions tenant-scoped query contract', () => {
  it('uses structural tenant scoping for project action roots', () => {
    const contactOptions = sectionBetween('async function loadQuickViewContacts(', 'function isLocationResourceFieldHidden(');
    expect(contactOptions).toContain('const facade = tenantDb(trx, tenant);');
    expect(contactOptions).toContain("facade.table('contacts')");
    expect(contactOptions).toContain("facade.tenantJoin(query, 'clients', 'contacts.client_id', 'clients.client_id')");
    expect(source).toContain("tenantScopedTable(trx, 'contacts', tenant)");
    // Shared authorization scope is exercised by projectReadAuthorization.subjectScope.test.ts.
    expect(source).toContain("tenantScopedTable(trx, 'project_phases', tenant)");
    expect(source).toContain("tenantScopedTable(trx, 'project_status_mappings', tenant)");
    expect(source).toContain("tenantScopedTable(trx, 'projects', tenant)");
    expect(projectsWithPhasesSource).toContain("tenantScopedTable(trx, 'project_status_mappings as psm', tenant)");
    expect(projectsWithPhasesSource).toContain("tenantScopedTable(trx, 'projects', tenant)");
    expect(projectsWithPhasesSource).toContain("tenantScopedTable(trx, 'project_phases', tenant)");
    expect(projectsWithPhasesSource).toContain("db.tenantJoin(statusMappingsQuery, 'standard_statuses as ss'");
    expect(source).toContain("tenantScopedTable(trx as Knex.Transaction, 'project_ticket_links', tenantId)");
    expect(source).toContain("tenantScopedTable(trx as Knex.Transaction, 'email_reply_tokens', tenantId)");
    expect(source).toContain("tenantScopedTable(trx as Knex.Transaction, 'user_preferences', tenantId)");
    expect(source).toContain("tenantScopedTable(trx, 'statuses', tenant)");
    expect(source).toContain("tenantDb(trx, tenant).table<IStandardStatus>('standard_statuses')");
    expect(source).not.toContain(".where({ tenant })");
    expect(source).not.toContain(".where('tenant', tenant)");
    expect(source).not.toContain(".andWhere('tenant', tenant)");
    expect(source).not.toContain(".andWhere('tenant', tenantId)");
    expect(source).not.toContain(".where({ phase_id: phaseId, tenant })");
    expect(source).not.toContain(".where({ project_id: projectId, tenant: tenantId })");
  });

  it('uses structural tenant scoping for the deletion scope both deletion paths share', () => {
    const scope = readFileSync(resolve(__dirname, '../lib/projectDeletionScope.ts'), 'utf8');

    expect(scope).toContain("tenantDb(trx, tenantId).table('project_phases')");
    expect(scope).toContain("tenantDb(trx, tenantId).table('project_tasks')");
    expect(scope).toContain("tenantDb(trx, tenant).table('project_task_dependencies')");
    expect(scope).not.toContain('.where({ tenant');
  });

  it('uses facade-derived tables for project list indexed search joins', () => {
    const searchSection = sectionBetween('export const searchProjectListIds', 'export const getProjectsWithPhases');
    const derivedTableHelper = sectionBetween('function tenantScopedDerivedTableSql', 'function tenantJoinSubquerySql');

    expect(derivedTableHelper).toContain('.subquery(tableName)');
    expect(derivedTableHelper).toContain('subquery,');
    expect(derivedTableHelper).toContain('sql: `(${scoped.sql}) ${alias}`');
    expect(source).toContain('function tenantJoinSubquerySql(');
    expect(source).toContain('facade.tenantJoinSubquery(');
    expect(searchSection).toContain('const scopedDb = tenantDb(trx, tenant);');
    expect(searchSection).toContain("const searchIndex = tenantScopedDerivedTableSql(scopedDb, 'app_search_index', 'si');");
    expect(searchSection).toContain("const projectTasks = tenantScopedDerivedTableSql(scopedDb, 'project_tasks', 'pt');");
    expect(searchSection).toContain("const projectPhases = tenantScopedDerivedTableSql(scopedDb, 'project_phases', 'ph');");
    expect(searchSection).toContain('const projectTaskCommentJoin = tenantJoinSubquerySql(');
    expect(searchSection).toContain('projectTasks.subquery');
    expect(searchSection).toContain("rootTenantColumn: 'si.tenant'");
    expect(searchSection).toContain("joinedTenantColumn: 'pt.tenant'");
    expect(searchSection).toContain("join.andOn('si.object_type', '=', trx.raw(\"'project_task_comment'\"));");
    expect(searchSection).toContain('const projectPhaseJoin = tenantJoinSubquerySql(');
    expect(searchSection).toContain('projectPhases.subquery');
    expect(searchSection).toContain("rootTenantColumn: 'pt.tenant'");
    expect(searchSection).toContain("joinedTenantColumn: 'ph.tenant'");
    expect(searchSection).toContain('${projectTaskCommentJoin.sql}');
    expect(searchSection).toContain('${projectPhaseJoin.sql}');
    expect(searchSection).toContain('...projectTaskCommentJoin.bindings');
    expect(searchSection).toContain('...projectPhaseJoin.bindings');
    expect(searchSection).not.toContain('...projectTasks.bindings');
    expect(searchSection).not.toContain('...projectPhases.bindings');
    expect(searchSection).not.toContain('pt.tenant = si.tenant');
    expect(searchSection).not.toContain('ph.tenant = pt.tenant');
    expect(searchSection).not.toContain('FROM app_search_index si');
    expect(searchSection).not.toContain('WHERE si.tenant = ?');
  });
});
