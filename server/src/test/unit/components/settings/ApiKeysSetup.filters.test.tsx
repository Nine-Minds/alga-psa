/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ApiKeysSetup from '@/components/settings/profile/ApiKeysSetup';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(window.location.search),
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string, fallback?: string) => fallback ?? key }) }));
vi.mock('@alga-psa/ui/components/DataTable', () => ({
  DataTable: ({ data }: any) => <ul>{data.map((key: any) => <li key={key.api_key_id}>{key.description}</li>)}</ul>,
}));
vi.mock('@/lib/actions/apiKeyActions', () => ({
  listApiKeys: vi.fn(async () => [
    { api_key_id: '1', description: 'Backup job', active: true, created_at: '2026-01-01', last_used_at: '2026-03-01T10:00:00Z', expires_at: null },
    { api_key_id: '2', description: 'Reporting', active: true, created_at: '2026-01-01', last_used_at: null, expires_at: '2026-04-01T10:00:00Z' },
    { api_key_id: '3', description: 'Old backup', active: false, created_at: '2026-01-01', last_used_at: '2026-01-05T10:00:00Z', expires_at: null },
  ]),
  createApiKey: vi.fn(),
  deactivateApiKey: vi.fn(),
}));

const shown = () => screen.queryAllByRole('listitem').map((item) => item.textContent);
const open = async (query: string, expected: string[]) => {
  window.history.replaceState(null, '', `/msp/profile?tab=api-keys${query}`);
  render(<ApiKeysSetup />);
  await waitFor(() => expect(shown()).toEqual(expected));
};

describe('API key filters', () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(cleanup);

  it('starts with the active keys and searches the description', async () => {
    await open('', ['Backup job', 'Reporting']);
    const search = screen.getByPlaceholderText('Search by description');
    fireEvent.change(search, { target: { value: 'BACK' } });
    fireEvent.keyDown(search, { key: 'Enter' });
    expect(shown()).toEqual(['Backup job']);
    expect(window.location.search).toBe('?tab=api-keys&keys.search=BACK');
    fireEvent.click(screen.getByRole('button', { name: /reset/i }));
    expect(shown()).toEqual(['Backup job', 'Reporting']);
  });

  it.each([
    ['&keys.status=all', ['Backup job', 'Reporting', 'Old backup']],
    ['&keys.status=inactive', ['Old backup']],
    ['&keys.lastUsedAfter=2026-02-01', ['Backup job']],
    ['&keys.expiresBefore=2026-05-01', ['Reporting']],
    ['&keys.expiresBefore=2026-03-01', []],
  ])('opens with the filters of the address %s', async (query, expected) => {
    await open(query, expected);
  });
});
