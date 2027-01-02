/* @vitest-environment jsdom */

import '@testing-library/jest-dom/vitest';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';
import type { HolderEquipmentResult } from '@alga-psa/types';
import { HolderEquipmentSection } from './HolderEquipmentSection';

const UUID_REGEX = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

const mockGetHolderEquipment = vi.fn();
const mockLoadDrawerData = vi.fn();
const mockUseFeatureFlag = vi.fn((..._args: unknown[]) => ({ enabled: false, loading: false, error: null, resolved: true }));

vi.mock('@alga-psa/ui/hooks/useFeatureFlag', () => ({
  useFeatureFlag: (...args: unknown[]) => mockUseFeatureFlag(...args),
}));
vi.mock('@alga-psa/ui', () => ({ useContactDrawer: () => null, useClientDrawer: () => null }));

vi.mock('../../actions/holderEquipmentActions', () => ({
  getHolderEquipment: (...args: unknown[]) => mockGetHolderEquipment(...args),
}));
vi.mock('../../actions/assetDrawerActions', () => ({
  loadAssetDetailDrawerData: (...args: unknown[]) => mockLoadDrawerData(...args),
}));
vi.mock('../shared/useAssetStatusOptions', () => ({
  useAssetStatusRegistry: () => ({
    statuses: [
      { slug: 'active', label: 'Active', kind: 'deployable', is_active: true, is_builtin: true, display_order: 0 },
      { slug: 'custom_loan', label: 'Loaned Out', kind: 'deployable', is_active: true, is_builtin: false, display_order: 1 },
    ],
  }),
}));
vi.mock('../../actions/assetTypeRegistryActions', () => ({ getAssetTypes: vi.fn(async () => []) }));
vi.mock('../AssetDetailDrawerClient', () => ({
  AssetDetailDrawerClient: ({ isOpen, selectedAssetId }: any) =>
    isOpen ? <div data-testid="asset-drawer">{selectedAssetId}</div> : null,
}));
vi.mock('./HolderEquipmentSheet', () => ({
  HolderEquipmentSheet: ({ equipment }: { equipment: HolderEquipmentResult }) => (
    <output data-testid="scoped-sheet">{equipment.assets[0]?.asset_name}</output>
  ),
}));
vi.mock('@alga-psa/ui/components/Dialog', () => ({
  Dialog: ({ children }: { children: React.ReactNode }) => <div role="dialog">{children}</div>,
  DialogContent: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: any) => <a href={href} {...props}>{children}</a>,
}));

const stableT = (key: string, options?: Record<string, unknown>) => {
  let text = String(options?.defaultValue ?? key);
  for (const [name, value] of Object.entries(options ?? {})) {
    if (name === 'defaultValue') continue;
    text = text.replace(`{{${name}}}`, String(value));
  }
  return text;
};
const stableTranslation = { t: stableT };
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({ useTranslation: () => stableTranslation }));

vi.mock('@alga-psa/ui/components/Badge', () => ({
  Badge: ({ children }: any) => <span data-testid="badge">{children}</span>,
}));
vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ children, asChild, id, ...props }: any) =>
    asChild && React.isValidElement(children)
      ? React.cloneElement(children as React.ReactElement<any>, { 'data-button-id': id })
      : <button id={id} {...props}>{children}</button>,
}));
vi.mock('@alga-psa/ui/components/Card', () => ({
  Card: ({ children, id }: any) => <section id={id}>{children}</section>,
  CardHeader: ({ children }: any) => <header>{children}</header>,
  CardTitle: ({ children }: any) => <h2>{children}</h2>,
  CardContent: ({ children }: any) => <div>{children}</div>,
}));
vi.mock('@alga-psa/ui/components/bento', () => ({
  BentoTile: ({ children, id, title, action }: any) => (
    <section id={id}>
      <h3>{title}</h3>
      {action}
      {children}
    </section>
  ),
  BentoTileEmpty: ({ children, id }: any) => <div id={id}>{children}</div>,
  BentoTileEmptyScope: ({ children }: any) => <>{children}</>,
}));

const CONTACT_UUID = '11111111-1111-4111-8111-111111111111';
const LAPTOP_UUID = '22222222-2222-4222-8222-222222222222';
const DOCK_UUID = '33333333-3333-4333-8333-333333333333';
const CLIENT_UUID = '44444444-4444-4444-8444-444444444444';

function sampleEquipment(): HolderEquipmentResult {
  return {
    holder: {
      holder_kind: 'contact',
      holder_id: CONTACT_UUID,
      holder_name: 'Hannah Holder',
      client_id: CLIENT_UUID,
      client_name: 'Acme Corp',
      email: 'hannah@acme.test',
      location_address: null,
      generated_at: '2026-12-11T12:00:00.000Z',
    },
    summary: {
      asset_count: 2,
      license_seat_count: 2,
      accessory_line_count: 1,
      accessory_quantity_total: 2,
      component_line_count: 1,
      component_quantity_total: 2,
    },
    assets: [
      {
        checkout_id: '55555555-5555-4555-8555-555555555551',
        asset_id: LAPTOP_UUID,
        asset_name: 'ThinkPad X1 Carbon',
        asset_tag: 'LAP-101',
        asset_type: 'workstation',
        serial_number: 'SN-X1-001',
        asset_status: 'custom_loan',
        client_id: CLIENT_UUID,
        client_name: 'Acme Corp',
        checked_out_at: '2026-10-01T10:00:00.000Z',
        expected_checkin_at: '2026-10-15T00:00:00.000Z',
        acceptance_state: 'accepted',
        is_overdue: true,
        checkout_note: 'Primary laptop',
        held_via_asset_id: null,
        held_via_asset_name: null,
      },
      {
        checkout_id: '55555555-5555-4555-8555-555555555552',
        asset_id: DOCK_UUID,
        asset_name: 'Thunderbolt 4 Dock',
        asset_tag: 'DCK-202',
        asset_type: 'peripheral',
        serial_number: 'SN-DK-002',
        asset_status: 'active',
        client_id: CLIENT_UUID,
        client_name: 'Acme Corp',
        checked_out_at: '2026-10-02T10:00:00.000Z',
        expected_checkin_at: null,
        acceptance_state: 'not_required',
        is_overdue: false,
        checkout_note: null,
        held_via_asset_id: LAPTOP_UUID,
        held_via_asset_name: 'ThinkPad X1 Carbon',
      },
    ],
    license_seats: [
      {
        checkout_id: '66666666-6666-4666-8666-666666666661',
        license_id: '77777777-7777-4777-8777-777777777771',
        license_name: 'Microsoft 365 Business Premium',
        manufacturer: 'Microsoft',
        expiration_date: '2027-06-30T00:00:00.000Z',
        seats: 25,
        client_id: CLIENT_UUID,
        checked_out_at: '2026-10-01T10:00:00.000Z',
        expected_checkin_at: null,
        acceptance_state: 'not_required',
        is_overdue: false,
        checkout_note: null,
        held_via_asset_id: null,
        held_via_asset_name: null,
      },
      {
        checkout_id: '66666666-6666-4666-8666-666666666662',
        license_id: '77777777-7777-4777-8777-777777777772',
        license_name: 'Adobe Acrobat Pro',
        manufacturer: 'Adobe',
        expiration_date: null,
        seats: 10,
        client_id: CLIENT_UUID,
        checked_out_at: '2026-10-01T10:00:00.000Z',
        expected_checkin_at: null,
        acceptance_state: 'not_required',
        is_overdue: false,
        checkout_note: null,
        held_via_asset_id: LAPTOP_UUID,
        held_via_asset_name: 'ThinkPad X1 Carbon',
      },
    ],
    accessories: [
      {
        checkout_id: '88888888-8888-4888-8888-888888888881',
        service_id: '99999999-9999-4999-8999-999999999991',
        product_name: 'USB-C Mechanical Keyboard',
        quantity: 2,
        origin_stock_location_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        origin_stock_location_name: 'HQ Spare Cage',
        checked_out_at: '2026-10-01T10:00:00.000Z',
        expected_checkin_at: null,
        acceptance_state: 'not_required',
        is_overdue: false,
        checkout_note: null,
      },
    ],
    components: [
      {
        checkout_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        service_id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        product_name: '32GB DDR5 RAM Module',
        quantity: 2,
        parent_asset_id: LAPTOP_UUID,
        parent_asset_name: 'ThinkPad X1 Carbon',
        parent_asset_tag: 'LAP-101',
        origin_stock_location_id: null,
        origin_stock_location_name: null,
        checked_out_at: '2026-10-01T10:00:00.000Z',
        checkout_note: null,
      },
    ],
  };
}

function renderFresh(ui: React.ReactElement) {
  return render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      {ui}
    </SWRConfig>,
  );
}

describe('HolderEquipmentSection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockUseFeatureFlag.mockReturnValue({ enabled: false, loading: false, error: null, resolved: true });
    mockLoadDrawerData.mockResolvedValue({ data: { asset: { asset_id: LAPTOP_UUID } }, error: null });
  });

  afterEach(() => {
    cleanup();
  });

  it('renders held assets (direct + transitive), license seats, accessories, components, print sheet link, and zero raw UUIDs', async () => {
    mockGetHolderEquipment.mockResolvedValue(sampleEquipment());

    const { container } = renderFresh(
      <HolderEquipmentSection holderKind="contact" holderId={CONTACT_UUID} id="contact-assets" variant="tile" />,
    );

    await waitFor(() => {
      expect(screen.getByText('ThinkPad X1 Carbon')).toBeInTheDocument();
    });

    // Direct + transitive assets, custom status registry label (not raw slug)
    expect(screen.getByText('Thunderbolt 4 Dock')).toBeInTheDocument();
    expect(screen.getAllByText('Via ThinkPad X1 Carbon')).toHaveLength(2);
    expect(screen.getByText(/^Workstation · LAP-101 · Loaned Out$/)).toBeInTheDocument();
    expect(container.textContent).not.toContain('custom_loan');
    expect(screen.getByText('Overdue')).toBeInTheDocument();

    // License seats
    expect(screen.getByText('Microsoft 365 Business Premium')).toBeInTheDocument();
    expect(screen.getByText('Adobe Acrobat Pro')).toBeInTheDocument();
    // License expiry is a calendar date stored at UTC midnight: it must not shift a day in
    // time zones west of UTC (run with TZ=America/New_York to exercise the shift).
    expect(container.textContent).toContain(`Expires ${new Date(2027, 5, 30).toLocaleDateString()}`);

    // Accessories with quantity & origin stock location
    expect(screen.getByText('USB-C Mechanical Keyboard')).toBeInTheDocument();
    expect(screen.getAllByText('Qty 2')).toHaveLength(2);
    expect(screen.getByText(/HQ Spare Cage/)).toBeInTheDocument();

    // Components with parent asset display name
    expect(screen.getByText('32GB DDR5 RAM Module')).toBeInTheDocument();
    expect(screen.getByText('In ThinkPad X1 Carbon')).toBeInTheDocument();

    // Print equipment sheet link points to dedicated route
    const printLink = document.getElementById('contact-assets-print-sheet-link');
    expect(printLink).toBeTruthy();
    expect(printLink?.getAttribute('href')).toBe(`/msp/assets/equipment-sheet/contact/${CONTACT_UUID}`);

    // Zero raw UUIDs in visible text content
    expect(container.textContent ?? '').not.toMatch(UUID_REGEX);

    // Clicking an asset opens the asset detail drawer
    fireEvent.click(document.getElementById(`contact-assets-asset-${LAPTOP_UUID}`)!);
    await waitFor(() => expect(screen.getByTestId('asset-drawer').textContent).toBe(LAPTOP_UUID));
  });

  it('renders the holder-specific empty state when nothing is held', async () => {
    const empty = sampleEquipment();
    empty.assets = [];
    empty.license_seats = [];
    empty.accessories = [];
    empty.components = [];
    mockGetHolderEquipment.mockResolvedValue(empty);

    renderFresh(
      <HolderEquipmentSection holderKind="user" holderId={CONTACT_UUID} id="user-profile-equipment" variant="card" />,
    );

    expect(await screen.findByText('No equipment currently held by this user.')).toBeInTheDocument();
    expect(document.getElementById('user-profile-equipment-print-sheet-link')?.getAttribute('href'))
      .toBe(`/msp/assets/equipment-sheet/user/${CONTACT_UUID}`);
  });

  it('shows a quiet permission notice and hides the print link on permissionError', async () => {
    mockGetHolderEquipment.mockResolvedValue({ permissionError: 'Permission denied: Cannot read assets' });

    renderFresh(
      <HolderEquipmentSection holderKind="location" holderId={CONTACT_UUID} id="loc-eq" variant="embedded" />,
    );

    expect(await screen.findByText('You do not have permission to view held equipment.')).toBeInTheDocument();
    expect(document.getElementById('loc-eq-print-sheet-link')).toBeNull();
  });

  it('renders equipment from a scoped loader without calling the generic holder read', async () => {
    const load = vi.fn(async () => sampleEquipment());
    renderFresh(
      <HolderEquipmentSection holderKind="location" holderId={CONTACT_UUID} variant="embedded"
        scopedSource={{ key: 'client-1/project-1', load }} />,
    );
    expect(await screen.findByText('ThinkPad X1 Carbon')).toBeInTheDocument();
    expect(load).toHaveBeenCalledTimes(1);
    expect(mockGetHolderEquipment).not.toHaveBeenCalled();
    expect(screen.queryByRole('link', { name: 'Print equipment sheet' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Print equipment sheet' }));
    expect(screen.getByTestId('scoped-sheet')).toHaveTextContent('ThinkPad X1 Carbon');
  });

  it('flag on: held-asset rows render the shared holder chip for direct and via-asset holders', async () => {
    mockUseFeatureFlag.mockReturnValue({ enabled: true, loading: false, error: null, resolved: true });
    const equipment = sampleEquipment();
    equipment.assets[0] = {
      ...equipment.assets[0],
      holder_kind: 'contact',
      holder_id: CONTACT_UUID,
      holder_name: 'Hannah Holder',
      holder_client_id: CLIENT_UUID,
    };
    equipment.assets[1] = {
      ...equipment.assets[1],
      holder_kind: 'asset',
      holder_id: LAPTOP_UUID,
      holder_name: 'ThinkPad X1 Carbon',
      holder_client_id: CLIENT_UUID,
    };
    mockGetHolderEquipment.mockResolvedValue(equipment);

    const { container } = renderFresh(
      <HolderEquipmentSection holderKind="contact" holderId={CONTACT_UUID} id="contact-assets" variant="tile" />,
    );

    const directChip = await waitFor(() => {
      const el = document.getElementById(`contact-assets-asset-${LAPTOP_UUID}-holder`);
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });
    expect(directChip).toHaveAttribute('data-holder-kind', 'contact');
    expect(directChip).toHaveTextContent('Hannah Holder');
    const viaChip = document.getElementById(`contact-assets-asset-${DOCK_UUID}-holder`) as HTMLElement;
    expect(viaChip).toHaveAttribute('data-holder-kind', 'asset');
    expect(viaChip).toHaveAttribute('href', `/msp/assets/${LAPTOP_UUID}`);
    expect(container.textContent).not.toMatch(UUID_REGEX);
  });

  it('flag off: held-asset rows keep the legacy Via badge and render no chip', async () => {
    mockGetHolderEquipment.mockResolvedValue(sampleEquipment());
    renderFresh(
      <HolderEquipmentSection holderKind="contact" holderId={CONTACT_UUID} id="contact-assets" variant="tile" />,
    );
    await screen.findByText('Thunderbolt 4 Dock');
    expect(screen.getAllByText('Via ThinkPad X1 Carbon').length).toBeGreaterThan(0);
    expect(document.querySelector('[data-holder-kind]')).toBeNull();
  });
});
