import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import { handleMcpJsonRpc } from '../../lib/mcp/jsonRpcServer';

const mock = vi.hoisted(() => ({ active: vi.fn(), event: vi.fn(), audit: vi.fn() }));
vi.mock('@/lib/services/apiKeyServiceForApi', () => ({ ApiKeyServiceForApi: {
  validateApiKeyAnyTenant: async () => ({ api_key_id: 'key', tenant: 'tenant', user_id: 'user' }),
} }));
vi.mock('@/lib/mcp/loadRegistry', () => ({ loadMcpRegistry: async () => ({ entries: [] }) }));
vi.mock('../../lib/mcp/baseUrl', () => ({ resolvePublicBaseUrl: () => 'https://psa.test', resolveInternalBaseUrl: () => 'http://localhost' }));
vi.mock('../../lib/mcp/oauth/grants', () => ({ isGrantActive: mock.active }));
vi.mock('../../lib/mcp/oauth/userSession', () => ({ mintUserSessionKey: async () => 'temporary' }));
vi.mock('../../lib/mcp/oauth/tokens', () => ({
  looksLikeAlgaToken: (v: string) => v === 'oauth',
  verifyAccessToken: async () => ({ tenant: 'tenant', userId: 'user', grantId: 'grant' }),
}));
vi.mock('../../lib/mcp/idpToken', () => ({
  looksLikeJwt: (v: string) => v === 'agent',
  authenticateAgentToken: async () => ({ ok: true, ctx: { resolved: {
    tenant: 'tenant', backingUserId: 'service', agent: { agent_id: 'agent-id' },
  } } }),
}));
vi.mock('../../lib/mcp/agents', () => ({ mintAgentSessionKey: async () => 'temporary' }));
vi.mock('../../lib/mcp/agentAudit', () => ({ writeAgentAudit: mock.audit }));
vi.mock('../../lib/mcp/events/rpc', () => ({ handleEventRpc: mock.event }));

function request(credential: string, body: unknown) {
  return handleMcpJsonRpc(new NextRequest('https://psa.test/api/mcp', {
    method: 'POST', headers: { authorization: 'Bearer ' + credential }, body: JSON.stringify(body),
  }));
}

describe('MCP event dispatch', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mock.active.mockResolvedValue(true);
    mock.event.mockResolvedValue({ jsonrpc: '2.0', id: 3, result: { events: [] } });
  });
  it.each([
    ['agent', 'service', 'agent-id'], ['oauth', 'user', 'grant'], ['api_key', 'user', 'key'],
  ])('adds discovery to existing %s credentials without subscribing or replacing tools', async (kind, userId, connectionId) => {
    const res = await request(kind, [{ method: 'initialize', id: 1 }, { method: 'tools/list', id: 2 }]);
    const [init, list] = await res.json();
    expect(init.result.capabilities).toEqual({ tools: {}, events: {} });
    expect(list.result.tools.map((t: { name: string }) => t.name).sort()).toEqual([
      'attach_file', 'call_api_endpoint', 'search_api_registry', 'search_business_data',
    ]);
    expect(mock.event).not.toHaveBeenCalled();
    for (const method of ['events/list', 'events/subscribe', 'events/unsubscribe']) {
      const msg = { method, id: 3, params: { tenant: 'fake', act_as_user_id: 'fake', delivery: { secret: 'hidden' } } };
      await request(kind, msg);
      expect(mock.event).toHaveBeenCalledWith({ tenant: 'tenant', userId, kind, connectionId }, msg);
    }
    if (kind === 'agent') {
      expect(mock.audit).toHaveBeenCalledTimes(3);
      expect(JSON.stringify(mock.audit.mock.calls)).not.toContain('hidden');
    }
  });
  it('refuses revoked grants before dispatch', async () => {
    mock.active.mockResolvedValue(false);
    expect((await request('oauth', { method: 'events/list' })).status).toBe(401);
    expect(mock.event).not.toHaveBeenCalled();
  });
});
