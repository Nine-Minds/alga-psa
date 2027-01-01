/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const useProduct = vi.hoisted(() => vi.fn());
const adminListMcpConnections = vi.hoisted(() => vi.fn());
/** While true, every dynamic component shows only its skeleton. */
const loading = vi.hoisted(() => ({ held: false }));

vi.mock('@/context/ProductContext', () => ({ useProduct }));
vi.mock('@/lib/actions/mcpConnectionActions', () => ({ adminListMcpConnections, adminDisconnectMcpConnection: vi.fn() }));
vi.mock('@/components/settings/security/AdminApiKeysSetup', () => ({ default: () => <div data-testid="api-keys" /> }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => new URLSearchParams('tab=api-keys'),
}));
// The real skeleton does not show the title it is given.
vi.mock('@alga-psa/ui/components/skeletons/SettingsTabSkeleton', () => ({
  default: ({ title }: { title?: string }) => <div data-testid="skeleton">{title}</div>,
}));
vi.mock('next/dynamic', () => ({
  default: (load: () => Promise<any>, options?: { loading?: React.ComponentType }) => {
    const Component = React.lazy(async () => {
      const loaded = await load();
      return loaded.default ? loaded : { default: loaded };
    });
    const Loading = options?.loading ?? (() => null);
    return (props: any) => loading.held
      ? <Loading />
      : <React.Suspense fallback={<Loading />}><Component {...props} /></React.Suspense>;
  },
}));

import SecuritySettingsPage from '@/components/settings/security/SecuritySettingsPage';

const enterprisePsa = { isPsa: true, isAlgaDesk: false, edition: 'enterprise' };
const communityPsa = { isPsa: true, isAlgaDesk: false, edition: 'community' };
const algaDesk = { isPsa: false, isAlgaDesk: true, edition: 'enterprise' };

describe('SecuritySettingsPage API keys tab', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    loading.held = false;
    adminListMcpConnections.mockResolvedValue([]);
  });

  it('is "API & MCP" in the Enterprise PSA, with the connections above the keys', async () => {
    useProduct.mockReturnValue(enterprisePsa);
    render(<SecuritySettingsPage />);

    expect(screen.getByRole('tab', { name: 'API & MCP' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.queryByRole('tab', { name: 'API keys' })).toBeNull();

    const keys = await screen.findByTestId('api-keys');
    await waitFor(() => expect(document.getElementById('admin-mcp-connections-card')).not.toBeNull());
    const connections = document.getElementById('admin-mcp-connections-card')!;
    expect(connections.compareDocumentPosition(keys) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await waitFor(() => expect(adminListMcpConnections).toHaveBeenCalledTimes(1));
  });

  it.each([
    ['Community Edition', communityPsa],
    ['AlgaDesk', algaDesk],
  ])('is "API keys" with the keys alone in %s', async (_name, product) => {
    useProduct.mockReturnValue(product);
    render(<SecuritySettingsPage />);

    expect(screen.getByRole('tab', { name: 'API keys' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.queryByRole('tab', { name: 'API & MCP' })).toBeNull();

    expect(await screen.findByTestId('api-keys')).toBeInTheDocument();
    expect(document.getElementById('admin-mcp-connections-card')).toBeNull();
    expect(adminListMcpConnections).not.toHaveBeenCalled();
  });
  it.each([
    ['API & MCP', enterprisePsa],
    ['API keys', communityPsa],
    ['API keys', algaDesk],
  ])('gives the loading skeleton the name of the tab: %s', (name, product) => {
    loading.held = true;
    useProduct.mockReturnValue(product);
    render(<SecuritySettingsPage />);
    expect(screen.getByTestId('skeleton')).toHaveTextContent(name);
  });
});
