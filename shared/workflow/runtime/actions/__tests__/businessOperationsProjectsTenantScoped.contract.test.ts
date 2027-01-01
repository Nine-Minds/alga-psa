import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const source = fs.readFileSync(path.resolve(__dirname, '../businessOperations/projects.ts'), 'utf8');
const helperSection = source.slice(
  source.indexOf('async function ensureProjectExists'),
  source.indexOf('async function ensureProjectDefaultStatusMappings')
);
const assignmentHelperSection = source.slice(
  source.indexOf('async function getCurrentTaskAdditionalUserIds'),
  source.indexOf('async function deleteFromTableIfExists')
);
const tagAuthHelperSection = source.slice(
  source.indexOf('async function ensureTagMappings'),
  source.indexOf('type WorkflowRecordAuthorizer')
);
const createTaskSection = source.slice(
  source.indexOf("id: 'projects.create_task'"),
  source.indexOf("id: 'projects.find'")
);
const projectFindSearchSection = source.slice(
  source.indexOf("id: 'projects.find'"),
  source.indexOf("id: 'projects.find_phase'")
);
const phaseFindSearchSection = source.slice(
  source.indexOf("id: 'projects.find_phase'"),
  source.indexOf("id: 'projects.find_task'")
);
const taskFindSearchSection = source.slice(
  source.indexOf("id: 'projects.find_task'"),
  source.indexOf("id: 'projects.update'")
);
const updateSection = source.slice(
  source.indexOf("id: 'projects.update'"),
  source.indexOf("id: 'projects.move_task'")
);
const moveTaskSection = source.slice(
  source.indexOf("id: 'projects.move_task'"),
  source.indexOf("id: 'projects.assign_task'")
);
const taskWriter = fs.readFileSync(path.resolve(__dirname, '../../../../lib/projects/projectTaskWriteCore.ts'), 'utf8');
const moveTaskWriterSection = taskWriter.slice(
  taskWriter.indexOf('export async function moveProjectTaskToPhase'),
  taskWriter.indexOf('export async function assignProjectTask')
);
const assignTaskSection = source.slice(
  source.indexOf("id: 'projects.assign_task'"),
  source.indexOf("id: 'projects.duplicate_task'")
);
const duplicateTaskSection = source.slice(
  source.indexOf("id: 'projects.duplicate_task'"),
  source.indexOf("id: 'projects.delete_task'")
);
const deleteSection = source.slice(
  source.indexOf("id: 'projects.delete_task'"),
  source.indexOf("id: 'projects.link_ticket_to_task'")
);
const linkTicketSection = source.slice(
  source.indexOf("id: 'projects.link_ticket_to_task'"),
  source.indexOf("id: 'projects.add_tag'")
);

describe('project workflow business operations tenant-scoped query contract', () => {
  it('uses structural tenant scoping for shared project helper roots', () => {
    expect(source).toContain("import { tenantDb } from '@alga-psa/db'");
    expect(source).toContain('function tenantScopedTable(tx: TenantTxContext, table: string)');
    expect(source).toContain('tenantDb(tx.trx, tx.tenantId).table(table)');
    expect(source).toContain('function tenantJoin(');
    expect(helperSection).toContain("tenantJoin(tx, taskQuery, 'project_phases as pp'");
    expect(helperSection).toContain("tenantJoin(tx, query, 'statuses as s'");
    expect(helperSection).toContain("tenantJoin(tx, query, 'standard_statuses as ss'");
    expect(source).not.toContain('createTenantScopedQuery');
    expect(helperSection).toContain("tenantScopedTable(tx, 'projects')");
    expect(helperSection).toContain("tenantScopedTable(tx, 'project_phases')");
    expect(helperSection).toContain("tenantScopedTable(tx, 'project_tasks as pt')");
    expect(helperSection).toContain("tenantScopedTable(tx, 'tickets')");
    expect(helperSection).toContain("tenantScopedTable(tx, 'project_status_mappings')");
    expect(helperSection).toContain("tenantScopedTable(tx, 'project_status_mappings as psm')");
    expect(helperSection).not.toContain("tx.trx('projects').where({ tenant: tx.tenantId");
    expect(helperSection).not.toContain("tx.trx('project_phases').where({ tenant: tx.tenantId");
    expect(helperSection).not.toContain("tx.trx('project_tasks as pt')");
    expect(helperSection).not.toContain("tx.trx('tickets').where({ tenant: tx.tenantId");
    expect(helperSection).not.toContain("tx.trx('project_status_mappings')");
    expect(helperSection).not.toContain(".leftJoin('standard_statuses as ss'");
    expect(helperSection).not.toContain(".where({ 'psm.tenant': tx.tenantId");
    expect(helperSection).not.toContain(".where({ 'pt.tenant': tx.tenantId");
  });

  it('uses structural tenant scoping for task assignment helper roots', () => {
    expect(assignmentHelperSection).toContain("tenantScopedTable(tx, 'task_resources')");
    expect(assignmentHelperSection).toContain("tenantScopedTable(tx, 'users')");
    expect(assignmentHelperSection).not.toContain("tx.trx('project_tasks')");
    expect(assignmentHelperSection).not.toContain("tx.trx('users')");
    expect(assignmentHelperSection).not.toContain(".where({ tenant: tx.tenantId");
  });

  it('uses structural tenant scoping for tag and authorization helper roots', () => {
    expect(tagAuthHelperSection).toContain("tenantScopedTable(tx, 'tag_definitions')");
    expect(tagAuthHelperSection).toContain("tenantScopedTable(tx, 'tag_mappings')");
    expect(tagAuthHelperSection).toContain("tenantScopedTable(tx, 'users as u')");
    expect(tagAuthHelperSection).toContain("tenantJoin(tx, users, 'contacts as c'");
    expect(tagAuthHelperSection).toContain('resolveAuthorizationSubject(tx.trx');
    expect(tagAuthHelperSection).not.toContain(".where({ tenant: tx.tenantId");
    expect(tagAuthHelperSection).not.toContain("tx.trx('user_roles')");
    expect(tagAuthHelperSection).not.toContain("tx.trx('team_members')");
  });

  it('uses structural tenant scoping for create-task validation roots', () => {
    expect(createTaskSection).toContain('ensureProjectExists(ctx, tx, input.project_id)');
    expect(createTaskSection).toContain("tenantScopedTable(tx, 'project_phases')");
    expect(createTaskSection).toContain("tenantScopedTable(tx, 'teams')");
    expect(createTaskSection).toContain("tenantScopedTable(tx, 'users')");
    expect(createTaskSection).toContain("tenantScopedTable(tx, 'statuses')");
    expect(createTaskSection).toContain('createProjectTask(tx.trx, tx.tenantId, ');
    expect(createTaskSection).not.toContain("tx.trx('projects').where({ tenant: tx.tenantId");
    expect(createTaskSection).not.toContain("tx.trx('project_phases')");
    expect(createTaskSection).not.toContain("tx.trx('teams').where({ tenant: tx.tenantId");
    expect(createTaskSection).not.toContain("tx.trx('users').where({ tenant: tx.tenantId");
    expect(createTaskSection).not.toContain("tx.trx('statuses')");
    expect(createTaskSection).not.toContain(".where({ tenant: tx.tenantId");
  });

  it('uses structural tenant scoping for project find/search roots', () => {
    expect(projectFindSearchSection).toContain("tenantScopedTable(tx, 'projects')");
    expect(projectFindSearchSection).toContain("tenantScopedTable(tx, 'projects as p')");
    expect(projectFindSearchSection).not.toContain("tx.trx('projects').where({ tenant: tx.tenantId");
    expect(projectFindSearchSection).not.toContain("tx.trx('projects')");
    expect(projectFindSearchSection).not.toContain("tx.trx('projects as p')");
    expect(projectFindSearchSection).not.toContain(".where({ tenant: tx.tenantId");
    expect(projectFindSearchSection).not.toContain(".where({ 'p.tenant': tx.tenantId");
  });

  it('uses structural tenant scoping for phase find/search roots', () => {
    expect(phaseFindSearchSection).toContain("tenantScopedTable(tx, 'project_phases')");
    expect(phaseFindSearchSection).toContain("tenantScopedTable(tx, 'project_phases as pp')");
    expect(phaseFindSearchSection).not.toContain("tx.trx('project_phases')");
    expect(phaseFindSearchSection).not.toContain(".where({ tenant: tx.tenantId");
    expect(phaseFindSearchSection).not.toContain(".where({ 'pp.tenant': tx.tenantId");
  });

  it('uses structural tenant scoping for task find/search roots', () => {
    expect(taskFindSearchSection).toContain("tenantScopedTable(tx, 'project_tasks as pt')");
    expect(taskFindSearchSection).not.toContain("tx.trx('project_tasks as pt')");
    expect(taskFindSearchSection).not.toContain(".where({ 'pt.tenant': tx.tenantId");
  });

  it('uses structural tenant scoping for project/phase/task update roots', () => {
    expect(updateSection).toContain("tenantScopedTable(tx, 'projects')");
    expect(updateSection).toContain("tenantScopedTable(tx, 'project_phases')");
    expect(updateSection).toContain('updateProjectTask(tx.trx, tx.tenantId, ');
    expect(updateSection).not.toContain("tx.trx('projects')");
    expect(updateSection).not.toContain("tx.trx('project_phases')");
    expect(updateSection).not.toContain("tx.trx('project_tasks')");
    expect(updateSection).not.toContain(".where({ tenant: tx.tenantId");
  });

  it('uses structural tenant scoping for move-task roots', () => {
    expect(moveTaskSection).toContain("tenantScopedTable(tx, 'project_tasks')");
    expect(moveTaskSection).toContain('moveProjectTaskToPhase(tx.trx, tx.tenantId, ');
    expect(moveTaskSection).not.toContain("tx.trx('project_tasks')");
    expect(moveTaskSection).not.toContain("tx.trx('project_ticket_links')");
    expect(moveTaskSection).not.toContain(".where({ tenant: tx.tenantId");
  });

  it('authorizes the phase move ticket links before the writer updates the task or links', () => {
    expect(moveTaskSection).toContain('authorizeTicketLinkUpdates: (ticketIds) => assertTicketLinksWritable(ctx, tx, ticketIds)');
    const authorize = moveTaskWriterSection.indexOf('await authorizeTicketLinkUpdates(ticketIds)');
    expect(authorize).toBeGreaterThan(moveTaskWriterSection.indexOf('return moveProjectTaskStatus('));
    expect(authorize).toBeLessThan(moveTaskWriterSection.indexOf('await writeTaskRows('));
    expect(authorize).toBeLessThan(moveTaskWriterSection.indexOf('await ticketLinks.update('));
  });

  it('uses structural tenant scoping for assign-task roots', () => {
    expect(assignTaskSection).toContain('assignProjectTask(tx.trx, tx.tenantId, ');
    expect(assignTaskSection).not.toContain("tx.trx('project_tasks')");
    expect(assignTaskSection).not.toContain(".where({ tenant: tx.tenantId");
  });

  it('uses structural tenant scoping for duplicate-task read roots', () => {
    expect(duplicateTaskSection).toContain("tenantScopedTable(tx, 'project_tasks')");
    expect(duplicateTaskSection).toContain('createProjectTask(tx.trx, tx.tenantId, ');
    expect(duplicateTaskSection).toContain('addProjectTaskChecklistItems(tx.trx, tx.tenantId, ');
    expect(duplicateTaskSection).toContain("tenantScopedTable(tx, 'task_checklist_items')");
    expect(duplicateTaskSection).toContain("tenantScopedTable(tx, 'task_resources')");
    expect(duplicateTaskSection).toContain("tenantScopedTable(tx, 'project_ticket_links')");
    expect(duplicateTaskSection).not.toContain(".where({ tenant: tx.tenantId");
    expect(duplicateTaskSection).not.toContain("tx.trx('tickets').where({ tenant: tx.tenantId");
  });

  it('uses structural tenant scoping for delete workflow roots', () => {
    expect(source).toContain('const query = whereBuilder(tenantScopedTable(tx, tableName));');
    expect(deleteSection.match(/deleteProjectTasks\(tx\.trx, tx\.tenantId, /g)).toHaveLength(3);
    expect(deleteSection).toContain("tenantScopedTable(tx, 'project_tasks')");
    expect(deleteSection).toContain("tenantScopedTable(tx, 'project_phases')");
    expect(deleteSection).toContain("tenantScopedTable(tx, 'projects')");
    expect(deleteSection).not.toContain(".where({ tenant: tx.tenantId");
    expect(deleteSection).not.toContain("query.where({ tenant: tx.tenantId");
    expect(deleteSection).not.toContain("tx.trx('project_tasks')");
    expect(deleteSection).not.toContain("tx.trx('project_phases')");
    expect(deleteSection).not.toContain("tx.trx('projects')");
  });

  it.each([
    [createTaskSection, "assertProjectAuthorized(ctx, tx, project, 'create_task')", 'createProjectTask'],
    [createTaskSection, 'assertTicketLinksWritable(ctx, tx,', 'createProjectTask'],
    [updateSection.slice(updateSection.indexOf("id: 'projects.update_task'")), "assertProjectAuthorized(ctx, tx, project, 'update')", 'updateProjectTask'],
    [assignTaskSection, "assertProjectAuthorized(ctx, tx, project, 'update')", 'assignProjectTask'],
    [moveTaskSection, "assertProjectAuthorized(ctx, tx, sourceProject, 'update')", 'moveProjectTaskToPhase'],
    [moveTaskSection, "assertProjectAuthorized(ctx, tx, targetProject, 'update')", 'moveProjectTaskToPhase'],
    [duplicateTaskSection, "assertProjectAuthorized(ctx, tx, sourceProject, 'read')", 'createProjectTask'],
    [duplicateTaskSection, "assertProjectAuthorized(ctx, tx, targetProject, 'create_task')", 'createProjectTask'],
    [duplicateTaskSection, 'assertTicketLinksWritable(ctx, tx, sourceLinks.map(', 'createProjectTask'],
    ...deleteSection.split(/\n    id: 'projects\.delete(?:_task|_phase)?'/).slice(1).flatMap((section) => [
      [section, "assertProjectAuthorized(ctx, tx, project, 'delete')", 'deleteProjectTasks'],
      [section, 'assertTaskTicketLinksWritable(ctx, tx,', 'deleteProjectTasks'],
      [section, 'assertExternalTaskDependenciesWritable(ctx, tx,', 'deleteProjectTasks'],
    ]),
  ])('performs authorization before the shared task write (%#)', (section, check, write) => {
    expect(section).toContain(check);
    expect(section.indexOf(`${write}(tx.trx, tx.tenantId,`)).toBeGreaterThan(section.indexOf(check));
  });

  it('uses structural tenant scoping for link-ticket roots', () => {
    expect(linkTicketSection).toContain("tenantScopedTable(tx, 'project_ticket_links')");
    expect(linkTicketSection).toContain("tenantScopedTable(tx, 'ticket_entity_links')");
    expect(linkTicketSection).not.toContain(".where({ tenant: tx.tenantId");
    expect(linkTicketSection).not.toContain("tx.trx('project_ticket_links').where");
    expect(linkTicketSection).not.toContain("tx.trx('ticket_entity_links').where");
  });

  it('routes remaining project insert roots through tenantDb', () => {
    const directRootPattern =
      /\btx\.trx\s*(?:<[^>]+>)?\(\s*['`](?:project_status_mappings|project_tasks|project_ticket_links|tag_definitions|tag_mappings|task_checklist_items|task_resources|ticket_entity_links)['`]/;

    expect(source).toMatch(/tenantScopedTable\(tx, 'project_status_mappings'\)[\s\S]{0,80}\.insert/);
    expect(source).toMatch(/tenantScopedTable\(tx, 'project_ticket_links'\)[\s\S]{0,80}\.insert/);
    expect(source).toMatch(/tenantScopedTable\(tx, 'task_resources'\)[\s\S]{0,80}\.insert/);
    expect(source).toMatch(/tenantScopedTable\(tx, 'ticket_entity_links'\)[\s\S]{0,80}\.insert/);
    expect(source).not.toMatch(directRootPattern);
  });
});
