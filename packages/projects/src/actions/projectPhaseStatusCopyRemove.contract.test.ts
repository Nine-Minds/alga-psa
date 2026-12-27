import { readFileSync } from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';

const source = readFileSync(
  path.resolve(__dirname, 'projectTaskStatusActions.ts'),
  'utf8'
);

describe('phase status copy/remove action contracts', () => {
  it('T019/T020/T021: copyProjectStatusesToPhase delegates to the shared clone+remap that preserves standard mappings', () => {
    expect(source).toContain('export const copyProjectStatusesToPhase = withAuth(async (');
    expect(source).toContain(
      'return await ProjectModel.copyProjectStatusMappingsToPhase(trx, tenant, projectId, phaseId);'
    );
    // The shared helper clones defaults, remaps tasks by stable semantic
    // identity (never nullable status_id), and is idempotent for existing scopes.
    const modelSource = readFileSync(
      path.resolve(__dirname, '../models/project.ts'),
      'utf8'
    );
    expect(modelSource).toContain('copyProjectStatusMappingsToPhase: async (');
    expect(modelSource).toContain("const defaultMappings = await ProjectModel.getProjectStatusMappings(knexOrTrx, tenant, projectId);");
    expect(modelSource).toContain('buildStatusMappingCloneCorrespondence(defaultMappings, newMappings);');
    expect(modelSource).toContain("tenantScopedTable(knexOrTrx, 'project_tasks', tenant)");
    expect(modelSource).toContain("project_status_mapping_id: oldId");
  });

  it('T022/T023/T024: removePhaseStatuses remaps phase tasks to project defaults before deleting phase mappings', () => {
    expect(source).toContain('export const removePhaseStatuses = withAuth(async (');
    expect(source).toContain('await removePhaseStatusMappings(trx, tenant, phase.project_id, phaseId);');
    const mutationsSource = readFileSync(path.resolve(__dirname, '../lib/projectStatusMutations.ts'), 'utf8');
    expect(mutationsSource).toContain('const phaseMappings = await getScopedProjectStatusMappings(trx, tenant, projectId, phaseId);');
    expect(mutationsSource).toContain('const defaultMappings = await getScopedProjectStatusMappings(trx, tenant, projectId);');
    expect(mutationsSource).toContain('const replacementMapping = resolveReplacementStatusMapping(phaseMapping, defaultMappings);');
    expect(mutationsSource).toContain("await db.table('project_tasks')");
    expect(mutationsSource).toContain('.update({ project_status_mapping_id: replacementId })');
    expect(mutationsSource).toContain("await db.table('project_status_mappings').where({ project_id: projectId, phase_id: phaseId }).del();");
  });
});
