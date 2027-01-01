import { beforeEach, describe, expect, it, vi } from 'vitest';

const reads = vi.hoisted(() => ({
  client: vi.fn(),
  users: vi.fn(),
  tags: vi.fn(),
  slaPolicies: vi.fn(),
  inboundDomains: vi.fn(),
  inboundDestinations: vi.fn(),
  aliases: vi.fn(),
  entraPermission: vi.fn(),
}));

vi.mock('@alga-psa/assets/actions/clientLookupActions', () => ({ getClientByIdForAssets: reads.client }));
// Each read is mocked at its own action module. The loader runs in the MSP layout's RSC graph, so it must
// import those modules directly, never an /actions barrel (every 'use server' file of the package would
// join each route's server-reference manifest); a barrel import would bypass these mocks and fail here.
vi.mock('@alga-psa/clients/actions/clientInboundEmailDomainActions', () => ({ listClientInboundEmailDomains: reads.inboundDomains }));
vi.mock('@alga-psa/clients/actions/clientNameAliasActions', () => ({ listClientNameAliases: reads.aliases }));
vi.mock('@alga-psa/clients/actions/entraClientSyncActions', () => ({ canManageEntraSync: reads.entraPermission }));
vi.mock('@alga-psa/clients/actions/inboundTicketDestinationActions', () => ({
  listInboundTicketDestinationOptions: reads.inboundDestinations,
}));
vi.mock('@alga-psa/sla/actions/slaActions', () => ({ getSlaPolicies: reads.slaPolicies }));
vi.mock('@alga-psa/tags/actions/tagActions', () => ({ findTagsByEntityId: reads.tags }));
vi.mock('@alga-psa/user-composition/actions/userQueryActions', () => ({ getAllUsersBasic: reads.users }));

import { loadClientQuickView } from './loadClientQuickView';

describe('loadClientQuickView', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('returns the authorized record while its supporting reads remain pending', async () => {
    const client = { client_id: 'client-1' };
    const pending = new Promise(() => {});
    reads.client.mockResolvedValue(client);
    for (const [name, read] of Object.entries(reads)) {
      if (name !== 'client') read.mockReturnValue(pending);
    }

    const result = await loadClientQuickView('client-1');

    expect(result?.client).toEqual(client);
    expect(result?.fields.users).toBe(pending);
    expect(reads.tags).toHaveBeenCalledWith('client-1', 'client');
    expect(reads.inboundDomains).toHaveBeenCalledWith('client-1');
    expect(reads.aliases).toHaveBeenCalledWith('client-1');
    expect(reads.slaPolicies).toHaveBeenCalledTimes(1);
    expect(reads.inboundDestinations).toHaveBeenCalledTimes(1);
    expect(reads.entraPermission).toHaveBeenCalledTimes(1);
  });

  it('does not begin supporting reads when the client lookup denies access', async () => {
    reads.client.mockRejectedValue(new Error('Permission denied'));

    await expect(loadClientQuickView('client-1')).rejects.toThrow('Permission denied');
    for (const [name, read] of Object.entries(reads)) {
      if (name !== 'client') expect(read).not.toHaveBeenCalled();
    }
  });
});
