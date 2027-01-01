/* @vitest-environment jsdom */
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';
import TicketAssociatedAssets from '../TicketAssociatedAssets';
import { getAssetSurfaceAccess, removeAssetAssociation } from '@alga-psa/assets/actions/assetActions';

/**
 * The unlink control on the ticket screen. Ticket staff without `asset:delete` may unlink an asset from a ticket they
 * work (the server decides), so the panel offers the control to them on a native ticket.
 */
vi.mock('@alga-psa/assets/actions/assetActions', () => ({ listEntityAssets: vi.fn(async () => []), createAssetAssociation: vi.fn(),
  removeAssetAssociation: vi.fn(async () => undefined), listAssets: vi.fn(), getAssetSurfaceAccess: vi.fn(), linkAssetToTicket: vi.fn() }));
vi.mock('@alga-psa/assets/actions/remoteAccessLinkActions', () => ({ hasRemoteAccessLinks: vi.fn(async () => false) }));
vi.mock('@alga-psa/assets/actions/assetDrawerActions', () => ({ loadAssetDetailDrawerData: vi.fn() }));
vi.mock('@alga-psa/assets/actions/assetActionErrors', () => ({ unwrapAssetActionResult: (value: any) => value }));
vi.mock('@alga-psa/assets/components/custody/CustodyBadge', () => ({ useCustodyBadges: () => new Map(), CustodyBadge: () => null }));
vi.mock('@alga-psa/assets/components/warranty/RmaBadge', () => ({ useRmaBadges: () => new Map(), RmaBadge: () => null }));
vi.mock('@alga-psa/assets/components/RmmStatusIndicator', () => ({ RmmStatusIndicator: () => null }));
vi.mock('@alga-psa/assets/components/RemoteAccessButton', () => ({ RemoteAccessButton: () => null }));
vi.mock('@alga-psa/assets/components/AssetDetailDrawerClient', () => ({ AssetDetailDrawerClient: () => null }));
const stableT = (key: string, options: any) => options?.defaultValue ?? key;
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({ useTranslation: () => ({ t: stableT }) }));
vi.mock('@alga-psa/ui/ui-reflection/ReflectionContainer', () => ({ ReflectionContainer: ({ children }: any) => <div>{children}</div> }));
vi.mock('@alga-psa/ui/components', () => ({ ContentCard: ({ children }: any) => <div>{children}</div> }));
vi.mock('@alga-psa/ui/components/Button', () => ({ Button: ({ children, ...props }: any) => <button {...props}>{children}</button> }));
vi.mock('@alga-psa/ui/components/Dialog', () => ({ Dialog: () => null }));
vi.mock('react-hot-toast', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

afterEach(cleanup);

describe('TicketAssociatedAssets unlink control', () => {
  it('is offered to, and works for, a ticket writer who may not delete assets', async () => {
    vi.mocked(getAssetSurfaceAccess).mockResolvedValue({ closedActions: ['delete'], closedOperations: [], closedFields: [] });
    const asset = { asset_id: 'a1', asset_type: 'workstation', name: 'Reception PC', status: 'active', asset_tag: 'WD-1', client_id: 'c1' } as any;
    render(
      <SWRConfig value={{ provider: () => new Map() }}>
        <TicketAssociatedAssets id="ticket-assets" entityId="ticket-1" entityType="ticket" clientId="c1"
          initialAssets={Promise.resolve([asset])} />
      </SWRConfig>,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(removeAssetAssociation).toHaveBeenCalledWith('a1', 'ticket-1', 'ticket'));
  });
});
