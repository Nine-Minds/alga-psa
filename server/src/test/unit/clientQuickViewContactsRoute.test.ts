import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthenticationError } from '@alga-psa/auth';
import { GET } from 'server/src/app/api/clients/quick-view/contacts/route';

const actions = vi.hoisted(() => ({ defaultContacts: vi.fn(), locationContacts: vi.fn() }));
vi.mock('@alga-psa/auth', () => ({ AuthenticationError: class AuthenticationError extends Error {} }));
vi.mock('@alga-psa/projects/actions/projectActions', () => ({
  getProjectClientQuickViewContacts: actions.defaultContacts,
  getProjectClientLocationContactsQuickView: actions.locationContacts,
}));

function request(roster: string) {
  return new NextRequest(`http://localhost/api/clients/quick-view/contacts?roster=${roster}&clientId=client-1&sourceProjectId=project-1`);
}

describe('Quick View contacts HTTP boundary', () => {
  beforeEach(() => vi.resetAllMocks());

  it.each([
    ['default', 'defaultContacts', []],
    ['locations', 'locationContacts', {}],
  ] as const)('forwards the %s roster with its source and prevents caching', async (roster, action, result) => {
    actions[action].mockResolvedValue(result);
    const response = await GET(request(roster));
    expect(actions[action]).toHaveBeenCalledExactlyOnceWith('client-1', 'project-1');
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(await response.json()).toEqual(result);
  });

  it.each([
    [new AuthenticationError(), 401],
    [new Error('Permission denied: Cannot read project client'), 403],
  ])('keeps denied contact data and error details out of the HTTP response', async (error, status) => {
    actions.locationContacts.mockRejectedValue(error);
    const response = await GET(request('locations'));
    expect(response.status).toBe(status);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(await response.text()).toBe('');
  });
});
