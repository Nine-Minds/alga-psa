import { describe, expect, it } from 'vitest';
import {
  createProjectExternalLinkSchema,
  createProjectTaskExternalLinkSchema,
  createProjectTaskSchema,
  projectListQuerySchema,
  projectTaskListQuerySchema,
  updateProjectTaskSchema,
} from '../../../lib/api/schemas/project';
import { updateExternalLinkFieldsSchema } from '../../../lib/api/schemas/externalLink';
import { resolveProductApiBehavior } from '../../../lib/productSurfaceRegistry';
import { CO_MANAGED_SEAT_SURFACE, surfaceAllowsApiRequest } from '@alga-psa/shared/services/productSurfaceKinds';

const ID = '11111111-1111-4111-8111-111111111111';
const link = { system: 'jira', external_id: ' OPS-42 ', realm: 'acme.atlassian.net' };

describe('project external links REST contract', () => {
  it('takes link fields without a place for client visibility, which only tickets have', () => {
    expect(createProjectExternalLinkSchema.parse(link)).toMatchObject({ external_id: 'OPS-42' });
    for (const extra of [{ portal_visible: true }, { entity_type: 'project' }, { url: 'javascript:alert(1)' }, { external_id: '' }]) {
      expect(createProjectExternalLinkSchema.safeParse({ ...link, ...extra }).success, JSON.stringify(extra)).toBe(false);
    }
    expect(updateExternalLinkFieldsSchema.parse({ last_synced_at: '2026-12-31T08:00:00.000Z' })).toHaveProperty('last_synced_at');
    expect(updateExternalLinkFieldsSchema.safeParse({ portal_visible: true }).success).toBe(false);
    expect(updateExternalLinkFieldsSchema.safeParse({ system: 'github' }).success).toBe(false);
  });

  it('lets a task link sit on the task or on one of its comments', () => {
    expect(createProjectTaskExternalLinkSchema.parse({ ...link, entity_type: 'project_task_comment', comment_id: ID })).toMatchObject({ comment_id: ID });
    expect(createProjectTaskExternalLinkSchema.safeParse({ ...link, entity_type: 'project' }).success).toBe(false);
    expect(createProjectTaskExternalLinkSchema.safeParse({ ...link, entity_type: 'comment' }).success).toBe(false);
  });

  it('accepts links when a task is created, and ignores them when it is updated', () => {
    const task = { task_name: 'Paint the roses', project_status_mapping_id: ID };
    expect(createProjectTaskSchema.parse({ ...task, external_links: [link] }).external_links).toHaveLength(1);
    expect(createProjectTaskSchema.safeParse({ ...task, external_links: [{ ...link, portal_visible: true }] }).success).toBe(false);
    expect(updateProjectTaskSchema.parse({ external_links: [link] })).not.toHaveProperty('external_links');
  });

  it('filters project and task lists by system, id and site', () => {
    const query = { external_system: 'jira', external_id: 'OPS-42', external_realm: 'acme.atlassian.net' };
    expect(projectListQuerySchema.parse(query)).toMatchObject(query);
    expect(projectTaskListQuerySchema.parse({ ...query, page: '2' })).toEqual(query);
  });

  it.each([
    `/api/v1/projects/${ID}/external-links`, `/api/v1/projects/${ID}/external-links/${ID}`,
    `/api/v1/projects/tasks/${ID}/external-links`, `/api/v1/projects/tasks/${ID}/external-links/${ID}`,
    '/api/v1/projects/by-external-link', '/api/v1/projects/tasks/by-external-link',
  ])('keeps %s to the PSA product', (path) => {
    expect(resolveProductApiBehavior('psa', path)).toBe('allowed');
    expect(resolveProductApiBehavior('algadesk', path)).toBe('denied');
    for (const method of ['GET', 'POST', 'PATCH', 'DELETE']) {
      expect(surfaceAllowsApiRequest(CO_MANAGED_SEAT_SURFACE, method, path), method).toBe(false);
    }
  });
});
