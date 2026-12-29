// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const replace = vi.hoisted(() => vi.fn());
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace }),
  useSearchParams: () => new URLSearchParams('tenantId=someone-else&installId=install-1'),
}));
vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const t = (key: string) => key;
  return { useTranslation: () => ({ t }) };
});
vi.mock('@alga-psa/ui/components/Checkbox', () => ({ Checkbox: () => null }));
vi.mock('@alga-psa/ui/components/Alert', () => ({
  Alert: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  AlertDescription: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

import ExtensionDebugPage from './page';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('extension debug console', () => {
  it('offers no tenant selector, sends none, and still labels the tenant of a received event', async () => {
    const fetchMock = vi.fn(async () => Response.json({ events: [{ message: 'hello', tenantId: 'own-tenant' }], lastId: '1' }));
    vi.stubGlobal('fetch', fetchMock);
    render(<ExtensionDebugPage params={Promise.resolve({ id: 'extension-1' })} />);
    await screen.findByDisplayValue('extension-1');
    expect(screen.queryByText('debug.tenantIdLabel')).toBeNull();
    expect(screen.queryByDisplayValue('someone-else')).toBeNull();

    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'polling' } });
    fireEvent.click(screen.getByText('debug.startStream'));
    await screen.findByText('own-tenant');
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const url = new URL(String((fetchMock.mock.calls[0] as unknown[])[0]));
    expect(url.searchParams.get('installId')).toBe('install-1');
    expect(url.searchParams.has('tenantId')).toBe(false);
  });
});
