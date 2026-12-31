/** What the project and task link endpoints answer: refused links, and values the read policy hides. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const TENANT = '11111111-1111-1111-1111-111111111111';
const PROJECT = '22222222-2222-2222-2222-222222222222';
const LINK = '33333333-3333-3333-3333-333333333333';
const TASK = '44444444-4444-4444-4444-444444444444';

const state = vi.hoisted(() => ({
  redactedFields: [] as string[], hiddenProjects: [] as string[], links: [] as unknown[], result: null as unknown,
}));

// Route fixtures supply loaded subject facts while retaining authorization and response projection checks.
vi.mock('@alga-psa/authorization/subject', async (original) => ({
  ...await original<typeof import('@alga-psa/authorization/subject')>(),
  resolveAuthorizationSubject: (await import('../../../../test-utils/authorizationSubjectFixture')).resolveFixtureAuthorizationSubject,
}));

vi.mock('@/lib/services/apiKeyServiceForApi', () => ({
  ApiKeyServiceForApi: {
    validateApiKeyForTenant: vi.fn(async () => ({ tenant: TENANT, user_id: 'user-1', api_key_id: 'key-1' })),
    validateApiKeyAnyTenant: vi.fn(async () => ({ tenant: TENANT, user_id: 'user-1', api_key_id: 'key-1' })),
  },
}));
vi.mock('@alga-psa/users/actions', () => ({
  findUserByIdForApi: vi.fn(async () => ({ user_id: 'user-1', user_type: 'internal', tenant: TENANT })),
}));
vi.mock('@/lib/db', () => ({ runWithTenant: vi.fn(async (_tenant: string, callback: () => Promise<any>) => callback()) }));
vi.mock('@/lib/db/db', () => ({ getConnection: vi.fn(async () => ({})) }));
vi.mock('@/lib/auth/rbac', () => ({ hasPermission: vi.fn(async () => true) }));
vi.mock('@alga-psa/db', async (original) => ({
  ...(await original<typeof import('@alga-psa/db')>()),
  tenantDb: vi.fn(() => ({
    tenantJoin: vi.fn(),
    table: () => ({ where: () => ({ first: async () => ({ project_id: PROJECT }) }) }),
  })),
}));
vi.mock('server/src/lib/authorization/kernel', () => ({
  getAuthorizationKernel: vi.fn(async () => ({
    authorizeResource: vi.fn(async ({ record }: any) => ({
      allowed: !state.hiddenProjects.includes(record.id), redactedFields: state.redactedFields,
    })),
  })),
}));
vi.mock('@/lib/api/services/ProjectService', () => ({
  ProjectService: class { getById = async (project_id: string) => ({ project_id, project_name: 'Migration' }); },
}));
vi.mock('@/lib/api/rateLimit/enforce', () => ({ enforceApiRateLimit: vi.fn(async () => null), shouldBypassRateLimit: vi.fn(() => false) }));
vi.mock('@/lib/productAccess', () => ({ getTenantProduct: vi.fn(async () => 'psa') }));
vi.mock('@alga-psa/projects/actions/externalLinks/externalLinkActions', () => {
  const links = vi.fn(async () => state.links);
  const result = vi.fn(async () => state.result);
  return {
    getProjectExternalLinks: links, getTaskExternalLinks: links,
    addProjectExternalLink: result, addTaskExternalLink: result, updateProjectExternalLink: result, removeProjectExternalLink: result,
    findProjectByExternalLink: result, findTaskByExternalLink: result,
  };
});

import { ApiProjectExternalLinkController } from '@/lib/api/controllers/ApiProjectExternalLinkController';
import { handleApiError } from '@/lib/api/middleware/apiMiddleware';
import { ExternalLinkValidationError } from '@alga-psa/shared/services/externalLinks/externalLinkPersistence';

const link = {
  link_id: LINK, system: 'jira', external_id: 'OPS-42', realm: 'acme.atlassian.net', external_status: 'Done',
  url: 'https://acme.atlassian.net/browse/OPS-42', display: { href: 'https://acme.atlassian.net/browse/OPS-42' },
};
const controller = new ApiProjectExternalLinkController();
const call = async (handler: (req: NextRequest) => Promise<Response>, path: string, method = 'GET', body?: unknown) => {
  const response = await handler(new NextRequest(`http://localhost/api/v1/projects${path}`, {
    method, headers: { 'x-api-key': 'key', 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}),
  }));
  return { status: response.status, ...(await response.json()) };
};

beforeEach(() => {
  Object.assign(state, { redactedFields: [], hiddenProjects: [], links: [link], result: link });
});

it('maps a project or task that is gone to 404', () => {
  for (const code of ['project_not_found', 'task_not_found'] as const) {
    expect(handleApiError(new ExternalLinkValidationError(code, 'Not found')).status).toBe(404);
  }
});

describe.each([
  { kind: 'project' as const, path: `/${PROJECT}/external-links`, lookup: '/by-external-link', owner: (id: string) => ({ project_id: id }) },
  { kind: 'task' as const, path: `/tasks/${TASK}/external-links`, lookup: '/tasks/by-external-link', owner: (id: string) => ({ project_id: id, task_id: TASK }) },
])('$kind link endpoints', ({ kind, path, lookup, owner }) => {
  const find = (query = '') => call(controller.findByExternalLink(kind), `${lookup}?system=jira&external_id=OPS-42${query}`);

  it.each([
    ['duplicate_external_link', 'That external record is already linked', 409, 'duplicate_external_link'],
    ['origin_exists', 'This entity already has an origin link', 409, 'origin_exists'],
    ['invalid_url', 'URL must be a valid http(s) URL', 400, 'BAD_REQUEST'],
  ])('answers a refused link (%s) with its own status', async (code, actionError, status, expected) => {
    state.result = { actionError, code };
    for (const response of [
      await call(controller.createExternalLink(kind), path, 'POST', { system: 'jira', external_id: 'OPS-42' }),
      await call(controller.updateExternalLink(kind), `${path}/${LINK}`, 'PATCH', { relationship: 'origin' }),
    ]) {
      expect(response).toEqual({ status, error: { code: expected, message: actionError } });
    }
  });

  it('answers 404 for a link of another record and 400 for a malformed id', async () => {
    state.links = [];
    expect((await call(controller.updateExternalLink(kind), `${path}/${LINK}`, 'PATCH', { title: 'x' })).status).toBe(404);
    expect((await call(controller.deleteExternalLink(kind), `${path}/${LINK}`, 'DELETE')).status).toBe(404);
    expect((await call(controller.deleteExternalLink(kind), `${path}/nope`, 'DELETE')).status).toBe(400);
  });

  it('answers under the decision that let the caller read the project', async () => {
    state.redactedFields = ['external_entity_links.external_status'];
    const { data: [listed] } = await call(controller.listExternalLinks(kind), path);
    const { data: updated } = await call(controller.updateExternalLink(kind), `${path}/${LINK}`, 'PATCH', { external_status: 'Done' });
    for (const row of [listed, updated]) {
      expect(row).toMatchObject({ link_id: LINK, external_id: 'OPS-42', url: link.url });
      expect(row).not.toHaveProperty('external_status');
    }
    state.redactedFields = ['external_entity_links.realm'];
    expect((await call(controller.listExternalLinks(kind), path)).data[0]).toMatchObject({ url: null, display: null });
  });

  it('confirms nothing the policy hides on a lookup', async () => {
    state.result = { ...owner(PROJECT), link };
    expect(await find()).toMatchObject({ status: 200, data: { ...owner(PROJECT), link: { external_id: 'OPS-42' } } });
    for (const field of ['external_entity_links.external_id', 'external_links', 'link.external_id']) {
      state.redactedFields = [field];
      expect((await find()).status, field).toBe(404);
    }
    state.redactedFields = ['external_entity_links.realm'];
    expect((await find()).status).toBe(200);
    expect((await find('&realm=acme.atlassian.net')).status).toBe(404);
  });

  it('counts only readable candidates when the record is on several sites', async () => {
    const other = '55555555-5555-5555-5555-555555555555';
    state.result = { ambiguous: true, candidates: [PROJECT, other].map((id) => ({ ...owner(id), link: { ...link, realm: id } })) };
    const ambiguous = await find();
    expect(ambiguous).toMatchObject({ status: 409, error: { code: 'ambiguous_external_link' } });
    expect(JSON.stringify(ambiguous)).not.toContain(PROJECT);
    state.hiddenProjects = [PROJECT];
    expect(await find()).toMatchObject({ status: 200, data: { project_id: other } });
    state.hiddenProjects = [PROJECT, other];
    expect((await find()).status).toBe(404);
  });
});
