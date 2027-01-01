import { describe, expect, it } from 'vitest';
import { isProjectFamilyFieldHidden } from '@alga-psa/types';
import { isProjectChildFieldRedacted, isProjectFieldRedacted } from './projectReadProjection';
import { projectTaskHiddenColumns, projectTaskHiddenFields } from './projectTaskReadProjection';
import { projectTaskRelatedReadMask } from './projectTaskRelatedRead';

// Every spelling a policy may use for the same task field.
const spellings = (field: string) => [
  field, `values.${field}`, `fields.${field}`, `fields.values.${field}`,
  `tasks.${field}`, `task.${field}`, `project_tasks.${field}`, `project_task.${field}`,
  `tasks.*.${field}`, `project_tasks.*.${field}`, `fields.tasks.${field}`, `fields.project_tasks.${field}`,
  `values.tasks.${field}`, `*.${field}`,
];

describe('one alias table for project-family fields', () => {
  it.each(['due_date', 'start_date', 'estimated_hours', 'actual_hours', 'wbs_code'])('hides task %s under every spelling', (field) => {
    for (const spelling of spellings(field)) {
      expect(isProjectFamilyFieldHidden([spelling], 'project_tasks', field), spelling).toBe(true);
      expect(isProjectChildFieldRedacted([spelling], 'project_tasks', field), spelling).toBe(true);
      expect(projectTaskHiddenColumns([spelling]).has(field), spelling).toBe(true);
      expect(projectTaskHiddenFields([spelling]).has(field), spelling).toBe(true);
    }
  });

  it('does not let one field spelling hide an unrelated field', () => {
    for (const spelling of spellings('due_date')) {
      expect(projectTaskHiddenColumns([spelling]).has('start_date'), spelling).toBe(false);
      expect(isProjectFamilyFieldHidden([spelling], 'project_tasks', 'start_date'), spelling).toBe(false);
    }
  });

  it('matches project and phase fields through the same table', () => {
    for (const spelling of ['budgeted_hours', 'values.budgeted_hours', 'project.budgeted_hours', 'projects.*.budgeted_hours', 'fields.projects.budgeted_hours']) {
      expect(isProjectFieldRedacted([spelling], 'budgeted_hours'), spelling).toBe(true);
    }
    for (const spelling of ['phase.wbs_code', 'phases.wbs_code', 'project_phase.wbs_code', 'phases.*.wbs_code']) {
      expect(isProjectChildFieldRedacted([spelling], 'project_phases', 'wbs_code'), spelling).toBe(true);
    }
  });

  it('hides related collections by every collection spelling', () => {
    for (const spelling of ['task.dependencies', 'tasks.dependencies', 'project_task.dependencies', 'tasks.*.dependencies', 'dependencies', 'task_dependencies']) {
      expect(projectTaskRelatedReadMask([spelling]).dependenciesHidden, spelling).toBe(true);
    }
    for (const spelling of ['checklist_items', 'task.checklist_items', 'tasks.*.checklist_items', 'task_checklist_items.item_name']) {
      expect(projectTaskRelatedReadMask([spelling]).checklistHidden, spelling).toBe(true);
    }
  });
});
