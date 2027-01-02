import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const readSource = (fileName: string) => readFileSync(path.resolve(__dirname, fileName), 'utf8');

describe('project authorization kernel contracts', () => {
  const projectActionsSource = readSource('projectActions.ts');
  const projectTaskActionsSource = readSource('projectTaskActions.ts');
  const projectTaskStatusActionsSource = readSource('projectTaskStatusActions.ts');
  // The comment rules live in the shared service used by the web actions and the REST API.
  const commentActionsSource = readSource('../lib/taskComments/taskCommentService.ts');
  // The record-level project read decision has one implementation (C6 extracted the private copies).
  const projectReadAuthorizationSource = readSource('../../../authorization/src/projectReadAuthorization.ts');

  it('T020: preserves own-comment/internal-user behavior and supports bundle narrowing on project list/detail', () => {
    // Ownership/record authorization now lives only in withTaskCommentAccess; the service grants no blanket edit/delete.
    expect(commentActionsSource).not.toContain('assertOwnCommentOrInternalUser');
    expect(readSource('../lib/taskComments/taskCommentAuthorization.ts')).toContain('export async function withTaskCommentAccess<T>(');

    expect(projectActionsSource).toContain('export const getProjects = withAuth(async (user, { tenant })');
    expect(projectActionsSource).toContain('export const getProject = withAuth(async (user, { tenant }, projectId: string)');
    expect(projectReadAuthorizationSource).toContain('builtinProvider: new BuiltinAuthorizationKernelProvider(),');
    // Rules load through the shared fail-closed provider: a load fault denies, it never reads as "no rules".
    expect(projectReadAuthorizationSource).toContain('bundleProvider: createBundleNarrowingProvider(conn),');
    expect(projectReadAuthorizationSource).not.toContain('resolveBundleNarrowingRulesForEvaluation');
    expect(projectReadAuthorizationSource).toContain('record: toProjectAuthorizationRecord(project),');
  });

  it('T038: narrows project tree/phase/detail/status mutation surfaces through shared project read authorization helpers', () => {
    expect(projectReadAuthorizationSource).toContain('export async function createProjectReadAuthorizer(');
    expect(projectActionsSource).toContain("from '../lib/projectReadAuthorization';");
    expect(projectTaskActionsSource).toContain("from '../lib/projectReadAuthorization';");
    expect(projectTaskActionsSource).toContain('createProjectMutationAuthorizer');
    expect(projectActionsSource).not.toContain('async function createProjectReadAuthorizer(');
    expect(projectTaskActionsSource).not.toContain('async function createProjectReadAuthorizer(');
    // filterAuthorizedProjects moved with the shared projects-with-phases helpers (alga-2026-0003109).
    expect(readSource('../lib/projectsWithPhases.ts')).toContain('export async function filterAuthorizedProjects<T extends Partial<IProject>>(');
    expect(projectActionsSource).toContain("from '../lib/projectsWithPhases'");
    // The per-project read authorization of getProjectsWithPhases lives in the shared body, so the action and
    // loadReferenceLists redact identically (alga-2026-0003109).
    const projectsWithPhasesSource = readSource('../lib/projectsWithPhases.ts');
    expect(projectsWithPhasesSource).toContain('const authorizeProjectRead = await createProjectReadAuthorizer(trx, tenant, user);');
    expect(projectsWithPhasesSource).toContain('decision.allowed ? projectReadProjection(project, decision.redactedFields) : null');
    expect(projectsWithPhasesSource).toContain(".whereIn('project_id', projectIds)");
    expect(projectsWithPhasesSource).toContain("isProjectChildFieldRedacted(decision.redactedFields, 'project_phases', 'phase_name')");
    expect(projectsWithPhasesSource).toContain("isProjectChildFieldRedacted(decision.redactedFields, 'project_phases', 'wbs_code') ? '' : projected.wbs_code");
    expect(projectsWithPhasesSource).toContain("isProjectChildFieldRedacted(decision.redactedFields, 'project_status_mappings', 'custom_name')");
    expect(projectsWithPhasesSource).toContain("isProjectChildFieldRedacted(decision.redactedFields, 'statuses', 'is_closed')");
    expect(projectsWithPhasesSource).toContain('export async function loadProjectsWithPhases(');
    expect(projectActionsSource).toContain('return await loadProjectsWithPhases(knex, tenant, user);');
    expect(projectsWithPhasesSource).not.toContain('createProjectReadDecider');
    expect(projectActionsSource).toContain('await readProjectRecord(trx, tenant, user as IUserWithRoles, projectId);');
    expect(projectActionsSource).toContain('async function resolveProjectIdForPhase(');
    expect(projectActionsSource).toContain('async function resolveProjectIdsForStatus(');
    expect(projectActionsSource).toContain('const authorizedProjects = validProjects.flatMap((originalProject, index) => {');
    expect(projectActionsSource).toContain('await readProjectRecord(trx, tenant, user as IUserWithRoles, projectId);');
    expect(projectActionsSource).toContain('await authorizeProjectEdit(trx, tenant, user, projectId);');
    expect(projectActionsSource).toContain('await authorizeProjectEdit(trx, tenant, user, projectId, true);');
    expect(projectActionsSource).toContain("const project = await ProjectModel.getById(trx, tenant, projectId, lockForUpdate);");
    expect(projectActionsSource).toContain('const projectId = await resolveProjectIdForPhase(trx, tenant, phaseId);');
    expect(projectActionsSource).toContain('const projectIds = await resolveProjectIdsForStatus(trx, tenant, statusId);');
  });

  it('T019: phase/detail/status surfaces enforce parent-project narrowing before read/update/delete operations', () => {
    expect(projectActionsSource).toContain('export const updatePhase = withAuth(async (user, { tenant }, phaseId: string');
    expect(projectActionsSource).toContain('export const deletePhase = withAuth(async (user, { tenant }, phaseId: string');
    expect(projectActionsSource).toContain('export const addProjectPhase = withAuth(async (user, { tenant }, phaseData: Omit<IProjectPhase');
    expect(projectActionsSource).toContain('export const reorderPhase = withAuth(async (user, { tenant }, phaseId: string');
    expect(projectActionsSource).toContain('export const updateProjectStatus = withAuth(async (');
    expect(projectActionsSource).toContain('export const deleteProjectStatus = withAuth(async (user, { tenant }, projectId: string, statusId: string)');
    expect(projectActionsSource).toContain("await assertProjectMutationAllowed(trx, tenant, user as IUserWithRoles, phase.project_id, 'update');");
    expect(projectActionsSource).toContain('const projectId = await resolveProjectIdForPhase(trx, tenant, phaseId);');
    expect(projectActionsSource).toContain("await assertProjectMutationAllowed(trx, tenant, user as IUserWithRoles, project.project_id, 'update');");
    expect(projectActionsSource).toContain('const relatedProjectIds = await resolveProjectIdsForStatus(trx, tenant, statusId);');
    expect(projectActionsSource).toContain('await Promise.all(');
  });

  it('T020: task/checklist/dependency/resource/ticket-link actions enforce reusable parent-project gating', () => {
    expect(projectTaskActionsSource).toContain('async function assertProjectReadAllowedById(');
    expect(projectTaskActionsSource).toContain('async function resolveProjectIdForTask(');
    expect(projectTaskActionsSource).toContain('async function resolveProjectIdForChecklistItem(');
    expect(projectTaskActionsSource).toContain('async function resolveProjectIdForTaskResourceAssignment(');
    expect(projectTaskActionsSource).toContain('async function resolveProjectIdForTaskTicketLink(');
    expect(projectTaskActionsSource).toContain('async function resolveProjectIdsForTicket(');
    expect(projectTaskActionsSource).toContain('export const updateTaskWithChecklist = withAuth(async (');
    expect(projectTaskActionsSource).toContain('export const addTaskToPhase = withAuth(async (');
    expect(projectTaskActionsSource).toContain('export const addChecklistItemToTask = withAuth(async (');
    expect(projectTaskActionsSource).toContain('export const updateChecklistItem = withAuth(async (');
    expect(projectTaskActionsSource).toContain('export const deleteChecklistItem = withAuth(async (');
    expect(projectTaskActionsSource).toContain('export const addTaskDependency = withAuth(async (');
    expect(projectTaskActionsSource).toContain('export const addTaskResourceAction = withAuth(async (');
    expect(projectTaskActionsSource).toContain('export const removeTaskResourceAction = withAuth(async (');
    expect(projectTaskActionsSource).toContain('export const addTicketLinkAction = withAuth(async (');
    expect(projectTaskActionsSource).toContain('export const deleteTaskTicketLinkAction = withAuth(async (');
    expect(projectTaskActionsSource).toContain("await assertProjectReadAllowed(trx, tenant, user as IUserWithRoles, projectId);");
    expect(projectTaskActionsSource).toContain('const sourceProjectId = await resolveProjectIdForPhase(trx, tenant, existingTask.phase_id);');
    expect(projectTaskActionsSource).toContain('const projectId = await resolveProjectIdForChecklistItem(trx, tenant, checklistItemId);');
    expect(projectTaskActionsSource).toContain('const projectIds = await resolveProjectIdsForTicket(trx, tenant, ticketId);');
  });

  it('T021: status/phase mapping actions enforce parent-project narrowing and close prior zero-check count surfaces', () => {
    expect(projectTaskStatusActionsSource).toContain("import { createProjectReadAuthorizer } from '../lib/projectReadAuthorization';");
    expect(projectTaskStatusActionsSource).toContain('async function assertProjectReadAllowed(');
    expect(projectTaskStatusActionsSource).toContain('export const getProjectStatusMappings = withAuth(async (');
    expect(projectTaskStatusActionsSource).toContain('export const copyProjectStatusesToPhase = withAuth(async (');
    expect(projectTaskStatusActionsSource).toContain('export const removePhaseStatuses = withAuth(async (');
    expect(projectTaskStatusActionsSource).toContain('export const updateProjectStatusMapping = withAuth(async (');
    expect(projectTaskStatusActionsSource).toContain('export const getStatusMappingTaskCount = withAuth(async (');
    expect(projectTaskStatusActionsSource).toContain('export const deleteProjectStatusMapping = withAuth(async (');
    expect(projectTaskStatusActionsSource).toContain('export const reorderProjectStatuses = withAuth(async (');
    expect(projectTaskStatusActionsSource).toContain('await assertProjectMutationAllowed(trx, tenant, user as IUserWithRoles, projectId, writes);');
    expect(projectTaskStatusActionsSource).toContain('await assertProjectMutationAllowed(trx, tenant, user as IUserWithRoles, existingMapping.project_id, [');
    expect(projectTaskStatusActionsSource).toContain('if (!await hasPermission(user, \'project\', \'read\', trx)) {');
    expect(projectTaskStatusActionsSource).toContain('if (!await hasPermission(user, \'project\', \'read\', knex)) {');
  });

  it('T022: project task/status count helpers require parent-project authorization before returning cardinalities', () => {
    expect(projectTaskActionsSource).toContain('export const getPhaseTaskCounts = withAuth(async (');
    expect(projectTaskActionsSource).toContain('export const getProjectTaskData = withAuth(async (');
    expect(projectTaskActionsSource).toContain("await assertProjectMutationAllowed(trx, tenant, user as IUserWithRoles, projectId, 'update');");
    expect(projectTaskActionsSource).toContain("createProjectMutationAuthorizer(trx, tenant, user as IUserWithRoles, 'update')");
    expect(projectTaskStatusActionsSource).toContain('export const getStatusMappingTaskCount = withAuth(async (');
    expect(projectTaskStatusActionsSource).toContain('await assertProjectReadAllowed(trx, tenant, user as IUserWithRoles, mapping.project_id);');
  });

  it('T023: cross-project move/duplicate/link flows authorize both source and target project contexts', () => {
    expect(projectTaskActionsSource).toContain('export const moveTaskToPhase = withAuth(async (');
    expect(projectTaskActionsSource).toContain('export const duplicateTaskToPhase = withAuth(async (');
    expect(projectTaskActionsSource).toContain('export const addTicketLinkAction = withAuth(async (');
    expect(projectTaskActionsSource).toContain('const sourceProjectId = await resolveProjectIdForPhase(trx, tenant, existingTask.phase_id);');
    expect(projectTaskActionsSource).toContain("await assertProjectMutationAllowed(trx, tenant, user as IUserWithRoles, sourceProjectId, 'update');");
    expect(projectTaskActionsSource).toContain("await assertProjectMutationAllowed(trx, tenant, user as IUserWithRoles, newPhase.project_id, 'update');");
    expect(projectTaskActionsSource).toContain("await assertProjectMutationAllowed(trx, tenant, user as IUserWithRoles, projectId, 'update');");
    expect(projectTaskActionsSource).toContain("createProjectMutationAuthorizer(trx, tenant, user as IUserWithRoles, 'update')");
    expect(projectTaskActionsSource).toContain('const allowedTicketIds = await filterAuthorizedTicketIds(');
    expect(projectTaskActionsSource).toContain('originalTicketLinks.map((link) => link.ticket_id)');
    expect(projectTaskActionsSource).toContain('if (!allowedTicketIds.has(link.ticket_id)) {');
  });

  it('T024: phase/task CSV import and task CSV export narrow to the project they are handed', () => {
    // The coarse project:update / project:read gates are tenant-wide, so without
    // the record-level check a restricted user could read a project by exporting
    // it, or write to one by importing into it.
    const sharedAuthorizationSource = readSource('../lib/projectReadAuthorization.ts');
    const importActionsSource = readSource('phaseTaskImportActions.ts');
    const exportActionsSource = readSource('../lib/recordsExport/projectTaskExport.ts');

    expect(sharedAuthorizationSource).toContain('export async function assertProjectReadAllowed(');
    expect(sharedAuthorizationSource).toContain('export async function assertProjectMutationAllowed(');
    expect(sharedAuthorizationSource).toContain('export async function createProjectMutationAuthorizer(');
    expect(projectReadAuthorizationSource).toContain("resource: { type: 'project', action, id: projectId },");
    expect(sharedAuthorizationSource).toContain("throw new Error('Permission denied: Cannot read project');");

    expect(importActionsSource).toContain("import { assertProjectReadAllowed } from '../lib/projectReadAuthorization';");
    // The import runs in the background worker, where every row asks again.
    const rowImporterSource = readSource('../lib/recordsImport/projectTaskRowImporter.ts');
    const importReferencesSource = readSource('../lib/recordsImport/projectTaskImportReferences.ts');
    expect(rowImporterSource).toContain('const project = await writableProject(context, options.projectId);');
    expect(importReferencesSource).toContain("for (const action of ['read', 'update'] as const) {");
    expect(importReferencesSource).toContain('const permits = await createProjectReadAuthorizer(trx, tenant, user, action);');
    expect(importActionsSource).toContain('export const getImportReferenceData = withAuth(async (');
    expect(importActionsSource).toContain('await assertProjectReadAllowed(trx, tenant, user as IUserWithRoles, projectId);');

    // The export runs in the background worker, which cannot load '../projectReadAuthorization'.
    expect(exportActionsSource).toContain("import { createProjectActionDecider } from '@alga-psa/authorization/projectReadAuthorization';");
    expect(exportActionsSource).toContain("await (await createProjectActionDecider(conn, tenant, user, 'read'))(record);");
    expect(exportActionsSource).toContain("if (!project) throw new RecordsExportRefusedError('PERMISSION_DENIED',");
    // Once when the export is started and again when it runs.
    expect(exportActionsSource).toContain('await readableProject(knex, tenant, user, (params as Params).projectId);');
    expect(exportActionsSource).toContain('await readableProject(trx, tenant, user, request.projectId);');
    const stagingActionsSource = readSource('stagingActions.ts');
    expect(stagingActionsSource).toContain("if (action === 'update') {");
    expect(stagingActionsSource).toContain("await assertProjectMutationAllowed(db, tenant, user, projectId, 'update');");
    expect(stagingActionsSource).toContain('const { decision } = await readProjectRecord(db, tenant, user, projectId);');
    expect(stagingActionsSource).toContain('redactedFields: decision.redactedFields');
  });

  it('F033: linked ticket payloads in project structural surfaces apply assignee-set restriction semantics', () => {
    expect(projectTaskActionsSource).toContain('export async function filterAuthorizedTicketIds(');
    expect(projectTaskActionsSource).toContain('export async function buildTicketAssigneeSetByTicketId(');
    expect(projectTaskActionsSource).toContain('async function assertTicketReadAllowedById(');
    expect(projectTaskActionsSource).toContain('if (await isProjectReadAdmin(user, trx)) {');
    expect(projectTaskActionsSource).toContain('const assigneesByTicket = await buildTicketAssigneeSetByTicketId(trx, tenant, uniqueTicketIds);');
    expect(readSource('../lib/taskTicketMapping.ts')).toContain('export function applyTicketLinkRestriction(');
    expect(projectTaskActionsSource).toContain("import { applyTicketLinkRestriction } from '../lib/taskTicketMapping';");
    expect(projectTaskActionsSource).toContain('await assertTicketReadAllowedById(trx, tenant, user as IUserWithRoles, ticketId);');
    expect(projectTaskActionsSource).toContain('const allowedTicketIds = await filterAuthorizedTicketIds(');
    expect(projectTaskActionsSource).toContain('applyTicketLinkRestriction(link, allowedTicketIds)');
    expect(projectActionsSource).toContain('const allowedTicketIds = await filterAuthorizedTicketIds(');
    expect(projectActionsSource).toContain('ticketLinks.map(link => link.ticket_id)');
    expect(projectActionsSource).toContain('ticketLinks: ticketLinks.map(link => applyTicketLinkRestriction(link, allowedTicketIds)),');
  });
});
