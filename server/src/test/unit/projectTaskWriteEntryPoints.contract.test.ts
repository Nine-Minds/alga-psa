/**
 * A project task changes through one module, shared/lib/projects/projectTaskWriteCore.ts, because that is where the
 * change is announced. A write that goes around it is invisible to webhooks, workflows, search and trackers.
 * The same holds for the items of a task's checklist.
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(__dirname, '../../../..');
const CORE = 'shared/lib/projects/projectTaskWriteCore.ts';

/** Columns computed from other data. They are not an edit of the task, so nothing is announced. */
const DERIVED_WRITERS: Record<string, string> = {
  'packages/db/src/services/projectTaskActualHours.ts': 'actual hours, recomputed from time entries; packages/db cannot import shared',
  'shared/workflow/runtime/actions/businessOperations/timeDomain.ts': 'actual minutes, recomputed from time entries',
  'packages/projects/src/services/projectOrderingService.ts': 'order keys of a whole column, repaired without moving any card',
};

/** Every way a task can change, and the core function it must go through. */
const ENTRY_POINTS: Record<string, string[]> = {
  'packages/projects/src/actions/projectTaskActions.ts': [
    'createProjectTask', 'moveProjectTaskStatus', 'moveProjectTaskToPhase', 'assignProjectTask', 'deleteProjectTasks',
    'reorderProjectTask', 'reorderProjectTasksByWbs', 'saveProjectTaskChecklist', 'addProjectTaskChecklistItems',
    'updateProjectTaskChecklistItem', 'deleteProjectTaskChecklistItem',
  ],
  'packages/projects/src/models/projectTask.ts': ['createProjectTask', 'updateProjectTask'],
  'packages/projects/src/models/project.ts': ['deleteProjectTasks', 'updateProjectTask', 'remapProjectTaskStatuses'],
  'packages/projects/src/actions/projectTaskStatusActions.ts': ['remapProjectTaskStatuses'],
  'packages/projects/src/services/applyProjectTemplate.ts': ['createProjectTask', 'addProjectTaskChecklistItems'],
  'packages/projects/src/lib/recordsImport/projectTaskRowImporter.ts': ['createProjectTask'],
  'packages/projects/src/actions/inboundActions.ts': ['createProjectTask', 'moveProjectTaskStatus'],
  'packages/user-activities/src/actions/activityStatusActions.ts': ['moveProjectTaskStatus', 'updateProjectTask'],
  'packages/scheduling/src/lib/timeEntryWriteCore.ts': ['applySystemTaskPatch'],
  'packages/users/src/actions/user-actions/userActions.ts': ['applySystemTaskPatch'],
  'shared/billingClients/services.ts': ['applySystemTaskPatch'],
  'server/src/lib/api/services/ProjectService.ts': [
    'createProjectTask', 'updateProjectTask', 'deleteProjectTasks', 'addProjectTaskChecklistItems', 'updateProjectTaskChecklistItem',
    'deleteProjectTaskChecklistItem',
  ],
  'shared/workflow/runtime/actions/businessOperations/projects.ts': [
    'createProjectTask', 'updateProjectTask', 'moveProjectTaskToPhase', 'assignProjectTask', 'deleteProjectTasks',
    'addProjectTaskChecklistItems',
  ],
  'shared/workflow/runtime/actions/businessOperations/timeDomain.ts': ['applySystemTaskPatch'],
};

/** These reach the core through the project task model or shared catalog deletion. */
const MODEL_ENTRY_POINTS: Record<string, string> = {
  'packages/projects/src/actions/projectTaskActions.ts': 'ProjectTaskModel.updateTask(',
  'server/src/lib/co-managed/editProjectTask.ts': 'ProjectTaskModel.updateTask(',
  'packages/billing/src/models/service.ts': 'deleteServiceWithValidation(',
  'packages/billing/src/actions/serviceActions.ts': 'deleteServiceWithValidation(',
};

const TASK_EVENTS = 'shared/lib/projects/projectTaskEvents.ts';
/** A caller of the core that also publishes one of these announces its change twice. */
const PUBLISHES_TASK_CHANGE = /eventType:\s*['"`]PROJECT_TASK_(?:CREATED|UPDATED|DELETED|ASSIGNED|UNASSIGNED|STATUS_CHANGED|COMPLETED|CHECKLIST_UPDATED)['"`]/;
/** Tags live in their own tables, so the core never sees them change. */
const OTHER_PUBLISHERS = new Set(['packages/tags/src/actions/tagActions.ts']);

const SKIPPED_DIRECTORIES = new Set(['node_modules', 'dist', 'build', 'out', '.next', '.nx', 'migrations', 'seeds', '__tests__', 'test', 'tests', 'test-utils', 'test-data']);

function* sourceFiles(directory: string): Generator<string> {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRECTORIES.has(entry.name)) yield* sourceFiles(full);
    } else if (/\.(ts|tsx|js|mjs|cjs)$/.test(entry.name) && !/\.(test|spec|d)\.[^.]+$/.test(entry.name)) {
      yield full;
    }
  }
}

/** Lines on which a statement that names the table also writes. */
function directTaskWrites(source: string, table = 'project_tasks'): number[] {
  const lineOf = (index: number) => source.slice(0, index).split('\n').length;
  const lines: number[] = [];
  for (const match of source.matchAll(new RegExp(`${table}(?:\\s+as\\s+\\w+)?['"\`]`, 'g'))) {
    const end = source.indexOf(';', match.index);
    const statement = source.slice(match.index, end === -1 ? undefined : end);
    if (/\.\s*(?:insert|update|upsert|del|delete|merge|increment|decrement)\s*\(/.test(statement)) lines.push(lineOf(match.index));
  }
  for (const match of source.matchAll(new RegExp(`\\b(?:UPDATE|INSERT\\s+INTO|DELETE\\s+FROM)\\s+"?${table}\\b`, 'gi'))) lines.push(lineOf(match.index));
  return lines;
}

/** Writes that queue task events: the core, and what carries it into a caller's transaction. */
const QUEUES_TASK_EVENTS = new RegExp(`\\b(?:${[
  ...new Set(Object.values(ENTRY_POINTS).flat()),
  'ProjectTaskModel\\.(?:addTask|updateTask)', 'applyProjectTemplate', 'deleteServiceWithValidation', 'persistTimeEntry', 'logSession', 'createWorkflowTimeEntry',
].join('|')})\\(`);

/**
 * Lines that open a transaction with knex itself around such a write. Only withTransaction sends the queued events
 * after its commit; `x.transaction()` drops them. A savepoint (`trx.transaction`) hands them to its parent.
 */
function transactionsThatDropEvents(source: string): number[] {
  const lines: number[] = [];
  for (const match of source.matchAll(/(\w+)\.transaction\(/g)) {
    if (/trx$/i.test(match[1])) continue;
    const start = match.index + match[0].length;
    let depth = 1;
    let end = start;
    for (; depth > 0 && end < source.length; end += 1) {
      if (source[end] === '(') depth += 1;
      else if (source[end] === ')') depth -= 1;
    }
    if (QUEUES_TASK_EVENTS.test(source.slice(start, end))) lines.push(source.slice(0, match.index).split('\n').length);
  }
  return lines;
}

const read = (file: string) => readFileSync(path.join(repoRoot, file), 'utf8');

describe('project task writes', () => {
  it('recognizes the ways a statement can write the table', () => {
    expect(directTaskWrites("await db.table('project_tasks').where({ a: 1 }).update({ b: 2 });")).toEqual([1]);
    expect(directTaskWrites("\nawait trx('project_tasks as pt')\n  .where('x', 1)\n  .del();")).toEqual([2]);
    expect(directTaskWrites('await trx.raw(`UPDATE project_tasks SET a = 1`);')).toEqual([1]);
    expect(directTaskWrites("const row = await db.table('project_tasks').first();\nawait db.table('projects').update({});")).toEqual([]);
  });

  it('go through the shared core everywhere', { timeout: 120_000 }, () => {
    const allowed = new Set([CORE, ...Object.keys(DERIVED_WRITERS)]);
    const offenders: string[] = [];
    for (const root of ['packages', 'server/src', 'shared', 'ee', 'services']) {
      for (const file of sourceFiles(path.join(repoRoot, root))) {
        const relative = path.relative(repoRoot, file).split(path.sep).join('/');
        if (allowed.has(relative)) continue;
        const source = readFileSync(file, 'utf8');
        if (!source.includes('project_tasks')) continue;
        offenders.push(...directTaskWrites(source).map((line) => `${relative}:${line}`));
      }
    }
    expect(offenders, `write project_tasks through ${CORE}`).toEqual([]);
  });

  it('go through the shared core for checklist items too', { timeout: 120_000 }, () => {
    expect(directTaskWrites(read(CORE), 'task_checklist_items')).not.toEqual([]);
    const offenders: string[] = [];
    for (const root of ['packages', 'server/src', 'shared', 'ee', 'services']) {
      for (const file of sourceFiles(path.join(repoRoot, root))) {
        const relative = path.relative(repoRoot, file).split(path.sep).join('/');
        if (relative === CORE) continue;
        const source = readFileSync(file, 'utf8');
        if (!source.includes('task_checklist_items')) continue;
        offenders.push(...directTaskWrites(source, 'task_checklist_items').map((line) => `${relative}:${line}`));
      }
    }
    expect(offenders, `write task_checklist_items through ${CORE}`).toEqual([]);
  });

  it('are announced by the core alone', { timeout: 120_000 }, () => {
    expect(read(TASK_EVENTS)).toMatch(PUBLISHES_TASK_CHANGE);
    const offenders: string[] = [];
    for (const root of ['packages', 'server/src', 'shared', 'ee', 'services']) {
      for (const file of sourceFiles(path.join(repoRoot, root))) {
        const relative = path.relative(repoRoot, file).split(path.sep).join('/');
        if (relative === TASK_EVENTS || OTHER_PUBLISHERS.has(relative)) continue;
        if (PUBLISHES_TASK_CHANGE.test(readFileSync(file, 'utf8'))) offenders.push(relative);
      }
    }
    expect(offenders, `leave the event to ${CORE}`).toEqual([]);
  });

  it('run in a transaction that sends their events', { timeout: 120_000 }, () => {
    expect(transactionsThatDropEvents('await db.transaction(async (trx) => {\n  await persistTimeEntry(trx, { a: (1) });\n});')).toEqual([1]);
    expect(transactionsThatDropEvents('await db.transaction((trx) => pauseSession(trx));\nawait logSession(trx);')).toEqual([]);
    expect(transactionsThatDropEvents('await trx.transaction((taskTrx) => ProjectTaskModel.addTask(taskTrx));')).toEqual([]);
    const offenders: string[] = [];
    for (const root of ['packages', 'server/src', 'shared', 'ee', 'services']) {
      for (const file of sourceFiles(path.join(repoRoot, root))) {
        const source = readFileSync(file, 'utf8');
        if (!source.includes('.transaction(')) continue;
        offenders.push(...transactionsThatDropEvents(source).map((line) => `${path.relative(repoRoot, file)}:${line}`));
      }
    }
    expect(offenders, 'open the transaction with withTransaction from @alga-psa/db').toEqual([]);
  });

  it.each(Object.entries(ENTRY_POINTS))('%s calls the core', (file, functions) => {
    const source = read(file);
    expect(source).toMatch(/from '(?:@alga-psa\/shared|@shared|(?:\.\.\/)+)\/?lib\/projects\/projectTaskWriteCore'/);
    for (const name of functions) expect(source, name).toContain(`${name}(`);
  });

  it.each(Object.entries(MODEL_ENTRY_POINTS))('%s delegates to a caller of the core', (file, call) => {
    expect(read(file)).toContain(call);
  });

  it.each(Object.entries(DERIVED_WRITERS))('%s writes derived columns only (%s)', (file) => {
    const source = read(file);
    for (const line of directTaskWrites(source)) {
      const statement = source.split('\n').slice(line - 1).join('\n').split(';')[0];
      expect(statement, `${file}:${line}`).toMatch(/\.update\(\{\s*(?:actual_hours|order_key)\b/);
    }
  });
});
