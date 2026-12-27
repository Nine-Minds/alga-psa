import { describe, expect, it, vi } from 'vitest';
import { parseCSV } from '@alga-psa/core/csvParser';

const fixture = vi.hoisted(() => ({ tasks: [] as any[] }));
vi.mock('@alga-psa/auth', () => ({ withAuth: (fn: any) => (...args: any[]) => fn({ user_id: 'user' }, { tenant: 'tenant' }, ...args) }));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: async () => true }));
vi.mock('../lib/projectReadAuthorization', () => ({ assertProjectReadAllowed: async () => undefined }));
vi.mock('@shared/services/productAccessGuard', () => ({ assertPsaOnlyTenantAccess: async () => undefined, ProductAccessError: class extends Error {} }));
vi.mock('@alga-psa/tags/actions/tagActions', () => ({ findTagsByEntityIds: async () => [] }));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: {} }),
  withTransaction: (_db: unknown, run: any) => run({ raw: () => '' }),
  tenantDb: () => ({
    tenantJoin: () => undefined,
    table: (table: string) => {
      const rows = table === 'project_tasks' ? fixture.tasks : table === 'project_phases' ? [{ phase_id: 'phase' }] : [];
      const query: any = {
        where: () => query, whereIn: () => query, select: () => query,
        orderBy: () => query, limit: () => query,
        then: (resolve: any, reject: any) => Promise.resolve(rows).then(resolve, reject),
      };
      return query;
    },
  }),
}));

import { exportProjectTasksToCSV } from './projectTaskExportActions';

describe('task description CSV export', () => {
  it.each(['=', '+', '-', '@', '\t', '\r'])('exports a task name starting with %j as text', async prefix => {
    const taskName = `${prefix}Service, "desk"`;
    fixture.tasks = [{ task_id: 'task', phase_id: 'phase', task_name: taskName }];
    const result = await exportProjectTasksToCSV('project', ['phase'], ['task_name']);
    expect(result).toHaveProperty('count', 1);
    expect('csv' in result && parseCSV(result.csv)).toEqual([['Task Name'], [`'${taskName}`]]);
  });

  it.each([true, false])('retains image-only captions and URLs from rich/legacy blocks (rich=%s)', async rich => {
    const blocks = JSON.stringify([{ type: 'image', props: { url: '/api/documents/view/image', caption: 'A "screenshot", annotated' } }]);
    fixture.tasks = [{ task_id: 'task', phase_id: 'phase', description: rich ? 'Stale projection' : blocks, description_rich_text: rich ? blocks : null }];
    expect(await exportProjectTasksToCSV('project', ['phase'], ['description'])).toEqual({
      count: 1, csv: 'Description\n"![A ""screenshot"", annotated](/api/documents/view/image)"',
    });
  });

  it('keeps text and nested screenshots in order in the CSV field', async () => {
    fixture.tasks = [{ task_id: 'task', phase_id: 'phase', description_rich_text: JSON.stringify([
      { type: 'paragraph', content: [{ type: 'text', text: 'Before' }], children: [
        { type: 'image', props: { url: '/one.png', caption: 'One' }, children: [
          { type: 'image', props: { url: '/two.png', caption: 'Two' } },
        ] },
      ] },
      { type: 'paragraph', content: [{ type: 'text', text: 'After' }] },
    ]) }];
    expect(await exportProjectTasksToCSV('project', ['phase'], ['description'])).toEqual({
      count: 1, csv: 'Description\n"Before\n![One](/one.png)\n![Two](/two.png)\nAfter"',
    });
  });

  it('preserves Markdown-only images and ordinary legacy text', async () => {
    fixture.tasks = ['![Saved](/saved.png)', 'Legacy text'].map((description, index) => ({ task_id: String(index), phase_id: 'phase', description }));
    expect(await exportProjectTasksToCSV('project', ['phase'], ['description'])).toEqual({
      count: 2, csv: 'Description\n![Saved](/saved.png)\nLegacy text',
    });
  });
});
