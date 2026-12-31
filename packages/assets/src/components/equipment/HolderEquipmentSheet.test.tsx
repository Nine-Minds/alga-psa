/* @vitest-environment jsdom */

import '@testing-library/jest-dom/vitest';
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { HolderEquipmentResult } from '@alga-psa/types';
import { HolderEquipmentSheet } from './HolderEquipmentSheet';

const UUID_REGEX = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

const pushMock = vi.hoisted(() => vi.fn());

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: pushMock, back: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock('../shared/useAssetStatusOptions', () => ({
  useAssetStatusRegistry: () => ({
    statuses: [
      { slug: 'active', label: 'Active', kind: 'deployable', is_active: true, is_builtin: true, display_order: 0 },
    ],
  }),
}));
vi.mock('../../actions/assetTypeRegistryActions', () => ({ getAssetTypes: vi.fn(async () => []) }));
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

vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ children, asChild, id, ...props }: any) =>
    asChild && React.isValidElement(children)
      ? React.cloneElement(children as React.ReactElement<any>, { 'data-button-id': id })
      : <button id={id} {...props}>{children}</button>,
}));
vi.mock('@alga-psa/ui/components/PrintButton', () => ({
  PrintButton: ({ id, label }: any) => <button id={id} type="button">{label ?? 'Print'}</button>,
}));

function buildFixture(overrides?: Partial<HolderEquipmentResult>): HolderEquipmentResult {
  const contactId = '11111111-1111-4111-8111-111111111111';
  const laptopId = '22222222-2222-4222-8222-222222222222';
  const dockId = '33333333-3333-4333-8333-333333333333';
  const clientId = '44444444-4444-4444-8444-444444444444';

  return {
    holder: {
      holder_kind: 'contact',
      holder_id: contactId,
      holder_name: 'Hannah Holder',
      client_id: clientId,
      client_name: 'Acme Corp',
      email: 'hannah@acme.test',
      location_address: null,
      generated_at: '2026-12-11T12:00:00.000Z',
    },
    summary: {
      asset_count: 2,
      license_seat_count: 1,
      accessory_line_count: 1,
      accessory_quantity_total: 3,
      component_line_count: 1,
      component_quantity_total: 2,
    },
    assets: [
      {
        checkout_id: '55555555-5555-4555-8555-555555555551',
        asset_id: laptopId,
        asset_name: 'ThinkPad X1 Carbon',
        asset_tag: 'LAP-101',
        asset_type: 'workstation',
        serial_number: 'SN-LAP-101',
        asset_status: 'active',
        client_id: clientId,
        client_name: 'Acme Corp',
        checked_out_at: '2026-10-01T10:00:00.000Z',
        expected_checkin_at: '2026-10-15T00:00:00.000Z',
        acceptance_state: 'accepted',
        is_overdue: true,
        checkout_note: 'Issued at onboarding',
        held_via_asset_id: null,
        held_via_asset_name: null,
      },
      {
        checkout_id: '55555555-5555-4555-8555-555555555552',
        asset_id: dockId,
        asset_name: 'Thunderbolt 4 Dock',
        asset_tag: 'DCK-202',
        asset_type: 'peripheral',
        serial_number: 'SN-DCK-202',
        asset_status: 'active',
        client_id: clientId,
        client_name: 'Acme Corp',
        checked_out_at: '2026-10-02T10:00:00.000Z',
        expected_checkin_at: null,
        acceptance_state: 'not_required',
        is_overdue: false,
        checkout_note: null,
        held_via_asset_id: laptopId,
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
        client_id: clientId,
        checked_out_at: '2026-10-01T10:00:00.000Z',
        expected_checkin_at: null,
        acceptance_state: 'not_required',
        is_overdue: false,
        checkout_note: null,
        held_via_asset_id: null,
        held_via_asset_name: null,
      },
    ],
    accessories: [
      {
        checkout_id: '88888888-8888-4888-8888-888888888881',
        service_id: '99999999-9999-4999-8999-999999999991',
        product_name: 'USB-C Mechanical Keyboard',
        quantity: 3,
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
        parent_asset_id: laptopId,
        parent_asset_name: 'ThinkPad X1 Carbon',
        parent_asset_tag: 'LAP-101',
        origin_stock_location_id: null,
        origin_stock_location_name: null,
        checked_out_at: '2026-10-01T10:00:00.000Z',
        checkout_note: null,
      },
    ],
    ...overrides,
  };
}

describe('HolderEquipmentSheet', () => {
  afterEach(() => {
    cleanup();
  });

  it('renders header, summary, all four equipment tables, print button, and zero raw UUIDs', () => {
    render(
      <HolderEquipmentSheet
        equipment={buildFixture()}
        backHref="/msp/contacts/11111111-1111-4111-8111-111111111111"
      />,
    );

    const printRegion = document.getElementById('holder-equipment-sheet-region')!;
    expect(printRegion).toBeInTheDocument();
    expect(printRegion).toHaveAttribute('data-print-region');

    // Toolbar controls
    expect(document.getElementById('print-equipment-sheet-button')).toBeInTheDocument();
    fireEvent.click(document.getElementById('equipment-sheet-back-link')!);
    expect(pushMock).toHaveBeenCalledWith('/msp/contacts/11111111-1111-4111-8111-111111111111');

    // Header & fields
    expect(screen.getByRole('heading', { level: 1, name: 'Equipment held — Hannah Holder' })).toBeInTheDocument();
    expect(screen.getByText('Acme Corp')).toBeInTheDocument();
    expect(screen.getByText('hannah@acme.test')).toBeInTheDocument();

    // Assets (direct + transitive)
    expect(screen.getByText('ThinkPad X1 Carbon')).toBeInTheDocument();
    expect(screen.getByText('Thunderbolt 4 Dock')).toBeInTheDocument();
    expect(screen.getByText('Via ThinkPad X1 Carbon')).toBeInTheDocument();
    expect(screen.getByText('Issued at onboarding')).toBeInTheDocument();

    expect(screen.getByText('Workstation')).toBeInTheDocument();
    expect(screen.getByText('Peripheral')).toBeInTheDocument();

    // License seats
    expect(screen.getByText('Microsoft 365 Business Premium')).toBeInTheDocument();
    expect(screen.getByText('Microsoft')).toBeInTheDocument();

    // Accessories
    expect(screen.getByText('USB-C Mechanical Keyboard')).toBeInTheDocument();
    expect(screen.getByText('HQ Spare Cage')).toBeInTheDocument();

    // Components with parent asset display name + tag
    expect(screen.getByText('32GB DDR5 RAM Module')).toBeInTheDocument();
    expect(screen.getByText('ThinkPad X1 Carbon (LAP-101)')).toBeInTheDocument();

    // Print region must never contain any raw UUID
    expect(printRegion.textContent ?? '').not.toMatch(UUID_REGEX);
  });

  it('renders clean empty states when the holder has no equipment', () => {
    render(
      <HolderEquipmentSheet
        equipment={buildFixture({
          summary: {
            asset_count: 0,
            license_seat_count: 0,
            accessory_line_count: 0,
            accessory_quantity_total: 0,
            component_line_count: 0,
            component_quantity_total: 0,
          },
          assets: [],
          license_seats: [],
          accessories: [],
          components: [],
        })}
      />,
    );

    expect(screen.getByText('No assets currently held.')).toBeInTheDocument();
    expect(screen.getByText('No license seats currently held.')).toBeInTheDocument();
    expect(screen.getByText('No accessories currently held.')).toBeInTheDocument();
    expect(screen.getByText('No components installed in held assets.')).toBeInTheDocument();
  });
});
