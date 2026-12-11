import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ task: {} as any }));
vi.mock('@alga-psa/db', async original => ({
  ...await original<any>(),
  withTransaction: async (_db: unknown, fn: any) => fn({}),
  registerAfterCommit: vi.fn(),
  tenantDb: () => ({ table: (table: string) => {
    const query: any = {
      where: () => query, select: () => query,
      first: async () => table === 'project_tasks' ? { ...state.task } : undefined,
      update: (patch: any) => { Object.assign(state.task, patch); return query; },
      returning: async () => [{ ...state.task }],
    };
    return query;
  } }),
}));
vi.mock('@alga-psa/inventory/lib', () => ({}));
vi.mock('@alga-psa/projects/models', () => ({}));
vi.mock('server/src/lib/eventBus/publishers', () => ({ publishEvent: vi.fn(), publishWorkflowEvent: vi.fn() }));

import { ProjectService } from '../../../lib/api/services/ProjectService';
import { parseTaskRichTextContent, serializeTaskDescriptions } from '@alga-psa/projects/lib/taskRichText';

const blocks: any[] = [
  { type: 'paragraph', content: [{ type: 'text', text: 'Before', styles: {} }] },
  { type: 'image', props: { url: '/api/documents/view/screenshot', name: 'Screenshot', previewWidth: 320 } },
  { type: 'paragraph', content: [{ type: 'text', text: 'After', styles: {} }] },
];
beforeEach(() => { state.task = { task_id: 'task', ...serializeTaskDescriptions(blocks) }; });

describe('REST task description replacement', () => {
  it.each([false, true])('preserves image placement on an equivalent projection (replacement=%s)', async replacement => {
    const service = new ProjectService();
    vi.spyOn(service as any, 'getDbForContext').mockResolvedValue({});
    const before = state.task.description_rich_text;
    const result = await service.updateTask('task', {
      description: replacement ? `Changed\n\n${state.task.description}` : state.task.description,
      description_rich_text: null,
    }, { tenant: 'tenant', userId: 'user' } as any);
    if (replacement) {
      expect(result.description_rich_text).toBeNull();
      expect(parseTaskRichTextContent(result.description).map(block => block.type)).toEqual(['paragraph', 'paragraph', 'image', 'paragraph']);
    } else {
      expect(result.description_rich_text).toBe(before);
      expect(parseTaskRichTextContent(result.description_rich_text)).toEqual(blocks);
    }
  });
});
