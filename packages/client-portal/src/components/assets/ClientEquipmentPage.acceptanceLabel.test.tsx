/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const result = vi.hoisted(() => ({ value: null as unknown }));

vi.mock('@alga-psa/client-portal/actions', () => ({
  getMyEquipment: vi.fn(async () => result.value),
  decideMyCheckoutAcceptance: vi.fn(),
}));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: unknown, vars?: Record<string, string>) =>
      (typeof fallback === 'string' ? fallback : key).replace(/\{\{(\w+)\}\}/g, (_m: string, name: string) => vars?.[name] ?? ''),
  }),
  useFormatters: () => ({ formatDate: (d: Date) => d.toISOString().slice(0, 10) }),
}));
vi.mock('../layout/ClientPortalPageContext', () => ({ useSetClientPortalHeader: () => undefined }));
vi.mock('@alga-psa/ui/components/DataTable', () => ({
  DataTable: ({ id, data, columns }: { id?: string; data: any[]; columns: any[] }) => (
    <table data-testid={id}>
      <tbody>
        {data.map((row) => (
          <tr key={row.checkout_id} data-testid={`row-${row.name}`}>
            {columns.map((col) => (
              <td key={col.dataIndex}>{col.render ? col.render(row[col.dataIndex], row) : String(row[col.dataIndex] ?? '')}</td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  ),
}));

import { decideMyCheckoutAcceptance } from '@alga-psa/client-portal/actions';
import { ClientEquipmentPage } from './ClientEquipmentPage';

const item = (name: string) => ({
  checkout_id: `co-${name}`,
  item_kind: 'asset' as const,
  name,
  detail: null,
  quantity: null,
  expected_checkin_at: null,
  is_overdue: false,
  acceptance_state: 'pending' as const,
  held_via_name: null,
  is_loaner: false,
});

describe('My equipment acceptance badge', () => {
  afterEach(cleanup);

  it('checks the signer before accepting and pins a refusal', async () => {
    result.value = {
      pending: [{ checkout_id: 'laptop', item_name: 'Laptop', agreement_text: 'Terms', agreement_hash: 'hash' }],
      groups: [], summary: { asset_count: 1, license_seat_count: 0, accessory_count: 0 },
    };
    vi.mocked(decideMyCheckoutAcceptance).mockRejectedValueOnce(new Error('save failed'));
    render(<ClientEquipmentPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Accept' }));
    const accept = await screen.findByRole('button', { name: 'Accept equipment' });
    fireEvent.click(accept);
    expect(decideMyCheckoutAcceptance).not.toHaveBeenCalled();
    expect(document.querySelector('[data-field-link]')?.textContent).toContain('Type your full name');
    fireEvent.change(screen.getByPlaceholderText('Your full name'), { target: { value: 'Dorothy Gale' } });
    fireEvent.click(accept);
    const failure = await screen.findByText("We couldn't save your response. Try again.");
    expect(failure.closest('[data-form-error-summary]')).toBeTruthy();
  });

  it('says "Waiting for you" only on the viewer\'s own pending items', async () => {
    result.value = {
      pending: [],
      groups: [
        { key: 'me', holder_kind: 'me', holder_name: 'Dorothy Gale', assets: [item('Own Monitor')], license_seats: [], accessories: [] },
        { key: 'c2', holder_kind: 'contact', holder_name: 'Hunk Farmhand', assets: [item('Report Scanner')], license_seats: [], accessories: [] },
      ],
      summary: { asset_count: 2, license_seat_count: 0, accessory_count: 0 },
    };
    render(<ClientEquipmentPage />);
    const own = await screen.findByTestId('row-Own Monitor');
    expect(within(own).getByText('Waiting for you')).toBeTruthy();
    const report = screen.getByTestId('row-Report Scanner');
    expect(within(report).getByText('Awaiting acceptance')).toBeTruthy();
    expect(within(report).queryByText('Waiting for you')).toBeNull();
  });
});
