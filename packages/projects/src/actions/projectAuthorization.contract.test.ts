import { readFileSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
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

  const recordMutations = [
    [projectActionsSource, [
      'createProject', 'updateProject', 'deleteProject', 'addProjectPhase', 'updatePhase',
      'markPhaseComplete', 'reopenPhase', 'deletePhase', 'reorderPhase', 'updateProjectStructure',
      'addStatusToProject', 'updateProjectStatus', 'deleteProjectStatus',
    ]],
    [projectTaskActionsSource, [
      'updateTaskWithChecklist', 'addTaskToPhase', 'updateTaskStatus', 'addChecklistItemToTask',
      'updateChecklistItem', 'deleteChecklistItem', 'deleteTask', 'addTicketLinkInTransaction',
      'addTicketLinkAction', 'setTicketLinkBillingAction', 'addTaskResourceAction', 'addTaskResourcesAction',
      'assignTeamToProjectTask', 'removeTeamFromProjectTask', 'removeTaskResourceAction', 'deleteTaskTicketLinkAction',
      'deleteTaskTicketLinksByTicketIdAction', 'moveTaskToPhase', 'duplicateTaskToPhase', 'reorderTask',
      'reorderTasksInStatus', 'cleanupOrderKeysForStatus', 'addTaskDependency', 'removeTaskDependency',
      'updateTaskDependency', 'bulkAddTagsToTasks',
    ]],
    [projectTaskStatusActionsSource, [
      'addStatusToProject', 'copyProjectStatusesToPhase', 'removePhaseStatuses',
      'updateProjectStatusMapping', 'deleteProjectStatusMapping', 'reorderProjectStatuses',
    ]],
  ] as const;

  for (const [source, mutations] of recordMutations) {
    const file = ts.createSourceFile('actions.ts', source, ts.ScriptTarget.Latest, true);
    const declarations = new Map<string, ts.Node>();
    for (const statement of file.statements) {
      if (ts.isFunctionDeclaration(statement) && statement.name) declarations.set(statement.name.text, statement);
      if (!ts.isVariableStatement(statement)) continue;
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name)) declarations.set(declaration.name.text, declaration);
      }
    }

    it.each(mutations)('T016: %s reaches a shared write gate without read-only project assertions', (mutation) => {
      const expectedAction = mutation === 'deleteProject' ? 'delete' : 'update';
      const mutationWrapper = declarations.get('assertProjectMutationAllowed');
      const visited = new Set<ts.Node>();
      const actionsReached = new Set<string>();
      const visit = (node: ts.Node, insideMutationWrapper = false) => {
        if (visited.has(node)) return;
        visited.add(node);
        if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
          const name = node.expression.text;
          const actionArgument = node.arguments[4];
          const action = actionArgument && ts.isStringLiteral(actionArgument) ? actionArgument.text : undefined;
          expect(name, mutation).not.toMatch(/^(assertProjectReadAllowed|createProjectReadDecider)/);
          if (name === 'createProjectReadAuthorizer') {
            const argument = node.arguments[3];
            expect(argument && ts.isStringLiteral(argument) && ['update', 'delete'].includes(argument.text), mutation).toBe(true);
          }
          if (name === 'assertProjectActionAllowed') {
            if (insideMutationWrapper && actionArgument?.getText(file) === 'action') {
              actionsReached.add('update');
            } else {
              expect(action, mutation).toBe(expectedAction);
              actionsReached.add(action!);
            }
          }
          if (name === 'assertProjectCreateAllowed') actionsReached.add('create');
          const declaration = declarations.get(name);
          if (declaration === mutationWrapper && declaration) {
            if (source === projectActionsSource || action !== undefined) {
              expect(action, mutation).toBe('update');
            }
          }
          if (declaration) visit(declaration, declaration === mutationWrapper);
        }
        ts.forEachChild(node, child => visit(child, insideMutationWrapper));
      };

      const declaration = declarations.get(mutation);
      expect(declaration, mutation).toBeDefined();
      visit(declaration!);
      const requiredActions = mutation === 'createProject' ? ['create']
        : mutation === 'deleteProject' ? ['delete', 'update'] : ['update'];
      expect(actionsReached, mutation).toEqual(new Set(requiredActions));
    });
  }

  it('T016: preserves one project kernel and keeps tenant library mutations coarse-gated', () => {
    for (const [source] of recordMutations) {
      expect(source).not.toContain('createAuthorizationKernel');
      expect(source).not.toMatch(/async function assertProjectReadAllowed/);
    }
    expect(projectActionsSource).toContain('assertProjectActionAllowed(conn, tenant, user, projectId, action)');
    for (const source of [projectTaskActionsSource, projectTaskStatusActionsSource]) {
      expect(source).toContain("const action = typeof actionOrWrites === 'string' ? actionOrWrites : 'update';");
    }
    for (const name of ['createTenantProjectStatus', 'updateTenantProjectStatus', 'deleteTenantProjectStatus', 'reorderTenantProjectStatuses']) {
      const libraryAction = projectTaskStatusActionsSource.split(`export const ${name} =`)[1].split('export const ')[0];
      expect(libraryAction).toContain("hasPermission(user, 'project', 'update')");
    }
    const bootstrap = projectActionsSource.split('export const getProjectTreeData')[1].split('export const updatePhase')[0];
    expect(bootstrap).toContain("createProjectReadAuthorizer(trx, tenant, user as IUserWithRoles, 'update')");
    expect(bootstrap).toContain('!coarseUpdateDenied && updateDecision.allowed');
    const taskType = projectTaskActionsSource.split('export const createCustomTaskType')[1].split('export const addTaskDependency')[0];
    expect(taskType).toContain("checkPermission(user, 'project', 'create'");
    const taskEdit = projectTaskActionsSource.split('export const updateTaskWithChecklist')[1].split('export const addTaskToPhase')[0];
    expect(taskEdit).toContain('taskData.phase_id !== existingTask.phase_id');
    expect(projectReadAuthorizationSource).toContain('authorizationKernel.authorizeMutation(evaluation)');
  });

  it('T038: narrows project tree/phase/detail/status mutation surfaces through shared project read authorization helpers', () => {
    expect(projectReadAuthorizationSource).toContain('export async function createProjectReadAuthorizer(');
    expect(projectActionsSource).toContain("from '../lib/projectReadAuthorization';");
    expect(projectTaskActionsSource).toContain("from '../lib/projectReadAuthorization';");
    expect(projectActionsSource).not.toContain('async function createProjectReadAuthorizer(');
    expect(projectTaskActionsSource).not.toContain('async function createProjectReadAuthorizer(');
    // filterAuthorizedProjects moved with the shared projects-with-phases helpers (alga-2026-0003109).
    const projectsWithPhasesSource = readSource('../lib/projectsWithPhases.ts');
    expect(projectsWithPhasesSource).toContain('export async function filterAuthorizedProjects<T extends Partial<IProject>>(');
    expect(projectActionsSource).toContain("from '../lib/projectsWithPhases'");
    expect(projectActionsSource).not.toContain('async function assertProjectReadAllowed(');
    // The per-project read authorization of getProjectsWithPhases lives in the shared body, so the action and
    // loadReferenceLists redact identically (alga-2026-0003109).
    expect(projectsWithPhasesSource).toContain('const authorizeProjectRead = await createProjectReadAuthorizer(trx, tenant, user);');
    expect(projectsWithPhasesSource).toContain('decision.allowed ? projectReadProjection(project, decision.redactedFields) : null');
    expect(projectsWithPhasesSource).toContain(".whereIn('project_id', projectIds)");
    expect(projectsWithPhasesSource).toContain('policy.project(phase, PROJECT_PHASE_RECORD_SOURCE)');
    expect(projectsWithPhasesSource).toContain('statusNamePolicy.project(status, PROJECT_STATUS_MAPPING_SOURCE)');
    expect(projectsWithPhasesSource).toContain("isProjectChildFieldRedacted(decision.redactedFields, 'project_phases', 'phase_name')");
    expect(projectsWithPhasesSource).toContain("isProjectChildFieldRedacted(decision.redactedFields, 'project_phases', 'wbs_code') ? '' : visible.wbs_code");
    expect(projectsWithPhasesSource).toContain("isProjectChildFieldRedacted(decision.redactedFields, 'project_status_mappings', 'custom_name')");
    expect(projectsWithPhasesSource).toContain("isProjectChildFieldRedacted(decision.redactedFields, 'statuses', 'is_closed')");
    expect(projectsWithPhasesSource).toContain('export async function loadProjectsWithPhases(');
    expect(projectActionsSource).toContain('return await loadProjectsWithPhases(knex, tenant, user);');
    expect(projectsWithPhasesSource).not.toContain('createProjectReadDecider');
    expect(projectActionsSource).toContain('async function resolveProjectIdForPhase(');
    expect(projectActionsSource).toContain('async function resolveProjectIdsForStatus(');
    expect(projectActionsSource).toContain('const authorizedProjects = validProjects.flatMap((originalProject, index) => {');
    expect(projectActionsSource).toContain('await readProjectRecord(trx, tenant, user as IUserWithRoles, projectId);');
    expect(projectActionsSource).toContain('await authorizeProjectEdit(trx, tenant, user, projectId);');
    expect(projectActionsSource).toContain('await authorizeProjectEdit(trx, tenant, user, projectId, true);');
    expect(projectActionsSource).toContain('await assertProjectActionAllowed(');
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
    expect(projectTaskActionsSource).toContain('async function resolveProjectIdForTask(');
    expect(readSource('../lib/projectLocks.ts')).toContain('export async function lockTaskPhases(');
    expect(projectTaskActionsSource).toContain('await lockTaskPhases(trx');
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
    expect(projectTaskActionsSource).toContain('const sourceProjectId = await resolveProjectIdForPhase(trx, tenant, sourceTask.phase_id);');
    expect(projectTaskActionsSource).toContain('const projectId = source && await resolveProjectIdForPhase(trx, tenant, source.phase_id);');
    expect(projectTaskActionsSource).toContain('const projectIds = await resolveProjectIdsForTicket(trx, tenant, ticketId);');
  });

  it('T021: status/phase mapping actions enforce parent-project narrowing and close prior zero-check count surfaces', () => {
    expect(projectTaskStatusActionsSource).toContain("from '../lib/projectReadAuthorization';");
    expect(projectTaskStatusActionsSource).not.toContain('async function assertProjectReadAllowed(');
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
    expect(projectTaskStatusActionsSource).toContain('export const getStatusMappingTaskCount = withAuth(async (');
    expect(projectTaskStatusActionsSource).toContain('await assertProjectReadAllowed(trx, tenant, user as IUserWithRoles, mapping.project_id);');
  });

  it('T023: cross-project move/duplicate/link flows authorize both source and target project contexts', () => {
    expect(projectTaskActionsSource).toContain('export const moveTaskToPhase = withAuth(async (');
    expect(projectTaskActionsSource).toContain('export const duplicateTaskToPhase = withAuth(async (');
    expect(projectTaskActionsSource).toContain('export const addTicketLinkAction = withAuth(async (');
    expect(projectTaskActionsSource).toContain('const sourceProjectId = await resolveProjectIdForPhase(trx, tenant, sourceTask.phase_id);');
    expect(projectTaskActionsSource).toContain("await assertProjectMutationAllowed(trx, tenant, user as IUserWithRoles, [sourceProjectId, newPhase.project_id], 'update');");
    expect(projectTaskActionsSource).toContain("await assertProjectMutationAllowed(trx, tenant, user as IUserWithRoles, projectId, 'update');");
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
    const exportActionsSource = readSource('projectTaskExportActions.ts');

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

    expect(exportActionsSource).toContain("import { readProjectRecord } from '../lib/projectReadAuthorization';");
    expect(exportActionsSource).toContain('export const exportProjectTasksToCSV = withAuth(async (');
    expect(exportActionsSource).toContain('await readProjectRecord(trx, tenant, _user as IUserWithRoles, projectId);');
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
    expect(projectActionsSource).toContain('ticketLinks.map(link => applyTicketLinkRestriction(link, allowedTicketIds)),');
    expect(projectActionsSource).toContain('ticketLinks: projectTaskRelationRows(');
  });
});
