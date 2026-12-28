import { describe, expect, it } from 'vitest';
import type { IAgentResolution, IStatusResolution, ITaskImportRow } from '@alga-psa/types';
import {
  DEFAULT_UNSPECIFIED_STATUS_NAME, MAX_PROJECT_TASK_IMPORT_CREATED_PHASES, MAX_PROJECT_TASK_IMPORT_CREATED_STATUSES, parseProjectTaskImportOptions,
} from './fields';
import { buildProjectTaskImportFile, isProjectTaskImportRowTooLarge, type ProjectTaskImportLookups } from './projectTaskImportFile';

const lookups: ProjectTaskImportLookups = {
  userLookup: { 'ann lee': 'ann', 'bob ray': 'bob', 'cy dee': 'cy' },
  priorityLookup: { high: 'p-high' },
  serviceLookup: { consulting: 's-consulting' },
  phases: [{ phase_id: 'ph-1', phase_name: 'Planning' }, { phase_id: 'ph-2', phase_name: 'Build' }],
  statusLookup: { 'to do': 'project-todo' },
  // Build has columns of its own, so the project's "To Do" is none of them.
  statusLookupByPhase: { planning: { 'to do': 'project-todo' }, build: { coding: 'build-coding' } },
};
const build = (rows: ITaskImportRow[], agents: IAgentResolution[] = [], statuses: IStatusResolution[] = [], defaultPhase = 'Unsorted Tasks') =>
  buildProjectTaskImportFile(rows, lookups, agents, statuses, defaultPhase);

describe('buildProjectTaskImportFile', () => {
  it('replaces names by ids, keeps dates and hours as typed, and leaves out what the row does not say', () => {
    const { rows, rowNumbers, create } = build([
      { csvRowNumber: 2, task_name: ' Plan ', phase_name: 'planning', task_description: ' Text ', status: 'TO DO', priority: 'High', service: 'Consulting',
        estimated_hours: '1.5', start_date: '10/05/2026', due_date: '2026-10-09', task_type: 'bug', tags: 'a, b,' },
      { csvRowNumber: 5, task_name: 'Bare' },
    ]);
    expect(rows[0]).toEqual({
      task_name: 'Plan', phase: 'planning', description: 'Text', status_mapping_id: 'project-todo', priority_id: 'p-high', service_id: 's-consulting',
      estimated_hours: '1.5', start_date: '10/05/2026', due_date: '2026-10-09', task_type: 'bug', tags: ['a', 'b'],
      assigned_to: undefined, additional_agent_ids: undefined,
    });
    expect(JSON.parse(JSON.stringify(rows[1]))).toEqual({ task_name: 'Bare', phase: 'Unsorted Tasks' });
    expect(rowNumbers).toEqual([2, 5]);
    expect(create).toEqual({ phases: ['Unsorted Tasks'], statuses: [] });
  });

  it('keeps the order of the file, whatever phase a row is in', () => {
    const { rows, rowNumbers } = build([
      { csvRowNumber: 2, task_name: 'A' }, { csvRowNumber: 3, task_name: 'B', phase_name: 'Build' }, { csvRowNumber: 4, task_name: 'C' },
    ]);
    expect(rows.map((row) => row.task_name)).toEqual(['A', 'B', 'C']);
    expect(rowNumbers).toEqual([2, 3, 4]);
  });

  it('sends the first agent as the assignee and the others once each, never the assignee twice', () => {
    const skip: IAgentResolution = { originalAgentName: 'Nobody', action: 'skip' };
    const map: IAgentResolution = { originalAgentName: 'Annie', action: 'map_to_existing', mappedUserId: 'ann' };
    const file = build([
      { csvRowNumber: 2, task_name: 'A', assigned_to: 'Annie, Bob Ray, Ann Lee, bob ray, Nobody' },
      { csvRowNumber: 3, task_name: 'B', assigned_to: 'Nobody, Cy Dee' },
      { csvRowNumber: 4, task_name: 'C', assigned_to: 'ann lee' },
    ], [skip, map]);
    expect(file.rows.map((row) => [row.assigned_to, row.additional_agent_ids])).toEqual([['ann', ['bob']], [undefined, undefined], ['ann', undefined]]);
    expect(file).toMatchObject({ assignedTaskCount: 2, assigneeCount: 1 });
  });

  it('sends a status the user mapped by its id, and names the ones to create', () => {
    const { rows, create } = build([
      { csvRowNumber: 2, task_name: 'A', phase_name: 'Build', status: 'To Do' },
      { csvRowNumber: 3, task_name: 'B', phase_name: 'Build', status: 'Review' },
      { csvRowNumber: 4, task_name: 'C', phase_name: 'Planning', status: 'Review' },
      { csvRowNumber: 5, task_name: 'D', phase_name: 'New phase', status: 'review' },
      { csvRowNumber: 6, task_name: 'E', phase_name: 'NEW PHASE', status: 'To Do' },
    ], [], [
      { phaseName: 'Build', originalStatusName: 'To Do', action: 'map_to_existing', mappedStatusId: 'build-coding' },
      { phaseName: 'Build', originalStatusName: 'Review', action: 'create' },
      { phaseName: 'Planning', originalStatusName: 'Review', action: 'use_default' },
      { phaseName: 'New phase', originalStatusName: 'review', action: 'create' },
    ]);
    expect(rows.map((row) => row.status_mapping_id ?? row.new_status)).toEqual(['build-coding', 'Review', DEFAULT_UNSPECIFIED_STATUS_NAME, 'review', 'project-todo']);
    expect(create).toEqual({ phases: ['New phase'], statuses: ['Review', DEFAULT_UNSPECIFIED_STATUS_NAME] });
  });

  it('finds a row the engine would refuse the whole file for', () => {
    expect(isProjectTaskImportRowTooLarge({ task_name: 'T', task_description: 'x'.repeat(100_000) })).toBe(false);
    expect(isProjectTaskImportRowTooLarge({ task_name: 'T', task_description: 'x'.repeat(140_000) })).toBe(true);
    expect(isProjectTaskImportRowTooLarge({ task_name: 'T', task_description: '"'.repeat(70_000) })).toBe(true);
    expect(isProjectTaskImportRowTooLarge({ task_name: 'T', assigned_to: 'A,'.repeat(5_000) })).toBe(true);
  });
});

describe('the choices of a project tasks import', () => {
  const projectId = '4b1a3c52-6c5e-4b8e-9d2f-0f8a3f1f7a11';
  const names = (count: number) => Array.from({ length: count }, (_, index) => `Name ${index}`);

  it('is silent unless told otherwise, and takes no other answer than yes or no', () => {
    expect(parseProjectTaskImportOptions({ projectId, defaultPhaseName: ' Later ' })).toEqual({
      projectId, defaultPhaseName: 'Later', create: { phases: [], statuses: [] }, notifyAssignees: false,
    });
    expect(parseProjectTaskImportOptions({ projectId, defaultPhaseName: 'Later', notifyAssignees: true }).notifyAssignees).toBe(true);
    expect(() => parseProjectTaskImportOptions({ projectId, defaultPhaseName: 'Later', notifyAssignees: 'yes' })).toThrow();
  });

  it('counts names that differ in case once, and limits how many a file may create', () => {
    const parse = (create: object) => parseProjectTaskImportOptions({ projectId, defaultPhaseName: 'Later', create }).create;
    expect(parse({ phases: ['Build', ' build '], statuses: [] })).toEqual({ phases: ['Build'], statuses: [] });
    expect(parse({ phases: names(MAX_PROJECT_TASK_IMPORT_CREATED_PHASES) }).phases).toHaveLength(MAX_PROJECT_TASK_IMPORT_CREATED_PHASES);
    expect(() => parse({ phases: names(MAX_PROJECT_TASK_IMPORT_CREATED_PHASES + 1) })).toThrow();
    expect(() => parse({ statuses: names(MAX_PROJECT_TASK_IMPORT_CREATED_STATUSES + 1) })).toThrow();
  });

  it('needs a project and a phase for rows that name none', () => {
    expect(() => parseProjectTaskImportOptions({ projectId: 'x', defaultPhaseName: 'Later' })).toThrow();
    expect(() => parseProjectTaskImportOptions({ projectId, defaultPhaseName: ' ' })).toThrow();
    expect(() => parseProjectTaskImportOptions({ projectId, defaultPhaseName: 'x'.repeat(256) })).toThrow();
  });
});
