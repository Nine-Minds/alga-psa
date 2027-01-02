/**
 * API-key callers of the unversioned project-template routes
 * (alga-2026-0002902).
 *
 * These routes delegate straight to `withAuth` server actions, which resolve the
 * caller from the NextAuth session only. With an `x-api-key` and no session the
 * action threw `AuthenticationError: User not authenticated` and the route
 * answered 500 — even though the endpoints are published as ApiKeyAuth in the
 * OpenAPI spec. `runWithApiKeyOrSession` establishes the key's user as the
 * effective identity; a caller with neither identity gets a 401, never a 500.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const h = vi.hoisted(() => {
  class AuthenticationError extends Error {
    constructor(message = 'User not authenticated') {
      super(message);
      this.name = 'AuthenticationError';
    }
  }
  return {
    AuthenticationError,
    state: {
      /** Identity the mocked `withAuth` actions see; only set by the API-key bridge. */
      apiKeyUser: null as unknown,
      keyValid: true,
      product: 'psa' as 'psa' | 'algadesk' | 'co_managed',
      actionCalls: 0,
      listFilters: undefined as unknown,
      createdFrom: undefined as unknown,
      templateId: undefined as string | undefined,
    },
  };
});

vi.mock('@alga-psa/auth', () => ({
  AuthenticationError: h.AuthenticationError,
  runWithApiKeyUser: async (user: unknown, fn: () => Promise<unknown>) => {
    h.state.apiKeyUser = user;
    try {
      return await fn();
    } finally {
      h.state.apiKeyUser = null;
    }
  },
}));

vi.mock('@/lib/productAccess', async (original) => ({
  ...await original<typeof import('@/lib/productAccess')>(),
  getTenantProduct: async () => h.state.product,
}));
vi.mock('@/lib/api/middleware/apiAuthMiddleware', () => ({
  authenticateApiKeyRequest: async (req: Request) => {
    if (!h.state.keyValid) {
      throw Object.assign(new Error('Invalid API key'), { name: 'UnauthorizedError', statusCode: 401 });
    }
    const authed = req as Request & { context?: unknown };
    authed.context = { tenant: 'tenant-1', user: { user_id: 'user-1', tenant: 'tenant-1' } };
    return authed;
  },
}));

vi.mock('@alga-psa/projects/actions/projectTemplateActions', () => {
  // Stands in for the real `withAuth` wrapper: no resolvable caller -> throw.
  const requireUser = () => {
    h.state.actionCalls++;
    if (!h.state.apiKeyUser) {
      throw new h.AuthenticationError();
    }
  };
  return {
    getTemplates: async (filters: unknown) => {
      requireUser();
      h.state.listFilters = filters;
      return [{ template_id: 'template-1', template_name: 'Onboarding' }];
    },
    createTemplateFromProject: async (projectId: string, data: unknown) => {
      requireUser();
      h.state.createdFrom = { projectId, data };
      return 'template-2';
    },
    applyTemplate: async (templateId: string) => {
      requireUser();
      h.state.templateId = templateId;
      return 'project-9';
    },
    getTemplateWithDetails: async (templateId: string) => {
      requireUser();
      h.state.templateId = templateId;
      return { template_id: 'template-1' };
    },
    updateTemplate: async (templateId: string) => {
      requireUser();
      h.state.templateId = templateId;
      return { template_id: 'template-1' };
    },
    deleteTemplate: async (templateId: string) => {
      requireUser();
      h.state.templateId = templateId;
      return { success: true };
    },
    duplicateTemplate: async (templateId: string) => {
      requireUser();
      h.state.templateId = templateId;
      return 'template-3';
    },
    getTemplateCategories: async () => {
      requireUser();
      return ['Onboarding'];
    },
  };
});

const templateId = 'template-1';
const prefix = 'http://localhost/api/projects/templates';

// Next.js supplies a promise for dynamic route params.
function templateContext() {
  return { params: Promise.resolve({ templateId }) };
}

const API_KEY_HEADERS = { 'x-api-key': 'key-123' };

function request(url: string, init: RequestInit = {}): NextRequest {
  return new NextRequest(new Request(url, init));
}

async function listTemplates(headers: Record<string, string> = {}) {
  const { GET } = await import('../../../app/api/projects/templates/route');
  const response = await GET(
    request('http://localhost/api/projects/templates?category=Onboarding', { headers }),
  );
  return { status: response.status, body: await response.json() };
}

async function createTemplate(headers: Record<string, string> = {}) {
  const { POST } = await import('../../../app/api/projects/templates/route');
  const response = await POST(
    request('http://localhost/api/projects/templates', {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ project_id: 'project-1', template_name: 'Onboarding' }),
    }),
  );
  return { status: response.status, body: await response.json() };
}

async function applyTemplateRoute(headers: Record<string, string> = {}) {
  const { POST } = await import('../../../app/api/projects/templates/[templateId]/apply/route');
  const response = await POST(
    request(`${prefix}/${templateId}/apply`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ project_name: 'Rollout', client_id: 'client-1' }),
    }),
    templateContext(),
  );
  return { status: response.status, body: await response.json() };
}

const routes = {
  list: () => listTemplates(API_KEY_HEADERS),
  create: () => createTemplate(API_KEY_HEADERS),
  apply: () => applyTemplateRoute(API_KEY_HEADERS),
  categories: async () => (await import('../../../app/api/projects/templates/categories/route')).GET(
    request(`${prefix}/categories`, { headers: API_KEY_HEADERS }),
  ),
  detail: async () => (await import('../../../app/api/projects/templates/[templateId]/route')).GET(
    request(`${prefix}/${templateId}`, { headers: API_KEY_HEADERS }), templateContext(),
  ),
  update: async () => (await import('../../../app/api/projects/templates/[templateId]/route')).PATCH(
    request(`${prefix}/${templateId}`, {
      method: 'PATCH',
      headers: { ...API_KEY_HEADERS, 'content-type': 'application/json' },
      body: JSON.stringify({ template_name: 'Updated' }),
    }),
    templateContext(),
  ),
  delete: async () => (await import('../../../app/api/projects/templates/[templateId]/route')).DELETE(
    request(`${prefix}/${templateId}`, { method: 'DELETE', headers: API_KEY_HEADERS }), templateContext(),
  ),
  duplicate: async () => (await import('../../../app/api/projects/templates/[templateId]/duplicate/route')).POST(
    request(`${prefix}/${templateId}/duplicate`, { method: 'POST', headers: API_KEY_HEADERS }), templateContext(),
  ),
};

beforeEach(() => {
  vi.resetModules();
  h.state.apiKeyUser = null;
  h.state.keyValid = true;
  h.state.product = 'psa';
  h.state.actionCalls = 0;
  h.state.listFilters = undefined;
  h.state.createdFrom = undefined;
  h.state.templateId = undefined;
});

describe('project template routes with an API key and no session', () => {
  it('lists templates (200) instead of 500', async () => {
    const { status, body } = await listTemplates(API_KEY_HEADERS);

    expect(status).toBe(200);
    expect(body).toEqual([{ template_id: 'template-1', template_name: 'Onboarding' }]);
    expect(h.state.listFilters).toEqual({ category: 'Onboarding', search: undefined });
  });

  it('creates a template (201) instead of 500', async () => {
    const { status, body } = await createTemplate(API_KEY_HEADERS);

    expect(status).toBe(201);
    expect(body).toEqual({ template_id: 'template-2' });
    expect(h.state.createdFrom).toMatchObject({ projectId: 'project-1' });
  });

  it('applies a template (201) instead of 500', async () => {
    const { status, body } = await applyTemplateRoute(API_KEY_HEADERS);

    expect(status).toBe(201);
    expect(body).toEqual({ project_id: 'project-9' });
    expect(h.state.templateId).toBe(templateId);
  });

  it.each([
    { operation: 'detail', status: 200, body: { template_id: templateId } },
    { operation: 'update', status: 200, body: { template_id: templateId } },
    { operation: 'duplicate', status: 201, body: { template_id: 'template-3' } },
    { operation: 'delete', status: 200, body: { success: true } },
  ] as const)('forwards the resolved ID for $operation', async ({ operation, status, body }) => {
    const response = await routes[operation]();

    expect(response.status).toBe(status);
    expect(await response.json()).toEqual(body);
    expect(h.state.templateId).toBe(templateId);
  });
});

describe('project template routes without any identity', () => {
  it('answers 401 for list/create/apply, never 500', async () => {
    expect((await listTemplates()).status).toBe(401);
    expect((await createTemplate()).status).toBe(401);
    expect((await applyTemplateRoute()).status).toBe(401);
  });

  it('answers 401 when the API key itself is rejected', async () => {
    h.state.keyValid = false;

    const { status, body } = await listTemplates(API_KEY_HEADERS);

    expect(status).toBe(401);
    expect(body.error).toMatch(/Unauthorized/);
  });
});

describe('T014 project template product entitlement', () => {
  it.each(Object.entries(routes))('%s checks entitlement before entering the action', async (_name, route) => {
    for (const product of ['algadesk', 'co_managed'] as const) {
      h.state.product = product;
      const result = await route();
      expect(result.status).toBe(403);
      const body = result instanceof Response ? await result.json() : result.body;
      expect(body).toMatchObject({ error: { code: 'PRODUCT_ACCESS_DENIED' } });
      expect(h.state.actionCalls).toBe(0);
    }

    h.state.product = 'psa';
    const result = await route();
    expect(result.status).toBeGreaterThanOrEqual(200);
    expect(result.status).toBeLessThan(300);
    expect(h.state.actionCalls).toBe(1);
  });

  it('keeps PSA asset and shared AlgaDesk client bridge routes available', async () => {
    const { runWithApiKeyOrSession } = await import('@/lib/api/middleware/runWithApiKeyOrSession');
    const action = vi.fn(async () => 'allowed');
    const asset = request('http://localhost/api/v1/assets/asset-1/notes', { headers: API_KEY_HEADERS });
    const client = request('http://localhost/api/v1/clients/client-1/notes', { headers: API_KEY_HEADERS });
    await expect(runWithApiKeyOrSession(asset, action)).resolves.toBe('allowed');
    h.state.product = 'algadesk';
    await expect(runWithApiKeyOrSession(client, action)).resolves.toBe('allowed');
    await expect(runWithApiKeyOrSession(asset, action)).rejects.toMatchObject({ code: 'PRODUCT_ACCESS_DENIED' });
    expect(action).toHaveBeenCalledTimes(2);
  });
});
