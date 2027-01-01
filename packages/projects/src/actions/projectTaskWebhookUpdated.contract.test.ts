import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const source = readFileSync(path.resolve(__dirname, 'projectTaskActions.ts'), 'utf8');

function functionSource(name: string): string {
  const marker = `export const ${name} = withAuth(async (`;
  const start = source.indexOf(marker);
  if (start === -1) {
    throw new Error(`Could not find ${name}`);
  }

  const nextExport = source.indexOf('\nexport const ', start + marker.length);
  return nextExport === -1 ? source.slice(start) : source.slice(start, nextExport);
}

// What each write announces is decided once, in shared/lib/projects/projectTaskEvents.ts: a status change is also a
// task update, a reorder is not. The web actions only have to go through that core and never publish task changes
// themselves, or subscribers would hear everything twice.
describe('project task actions leave task events to the shared write core', () => {
  it.each([
    ['addTaskToPhase', 'createProjectTask('],
    ['updateTaskWithChecklist', 'ProjectTaskModel.updateTask('],
    ['updateTaskStatus', 'moveProjectTaskStatus('],
    ['deleteTask', 'deleteProjectTasks('],
    ['moveTaskToPhase', 'moveProjectTaskToPhase('],
    ['duplicateTaskToPhase', 'createProjectTask('],
    ['assignTeamToProjectTask', 'assignProjectTask('],
    ['removeTeamFromProjectTask', 'assignProjectTask('],
    ['reorderTask', 'reorderProjectTask('],
    ['reorderTasksInStatus', 'reorderProjectTasksByWbs('],
  ])('%s writes through %s', (name, coreCall) => {
    expect(functionSource(name)).toContain(coreCall);
  });

  it('publishes no task change event of its own', () => {
    expect(source).not.toMatch(/eventType: 'PROJECT_TASK_(CREATED|UPDATED|DELETED|ASSIGNED|UNASSIGNED|STATUS_CHANGED|COMPLETED)'/);
  });
});
