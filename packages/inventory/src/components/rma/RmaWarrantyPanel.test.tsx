// @vitest-environment jsdom
// T029: the warranty panel offers exactly the actions the state machine allows for each status.

import React from 'react';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { fireEvent } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RmaWarrantyPanel, deadUnitDeadlineBadge } from './RmaWarrantyPanel';
import { WARRANTY_ACTIONS, allowedWarrantyActions, nextWarrantyStatus } from '../../lib/rma/stateMachine';

vi.mock('../../actions', () => {
  const fn = () => vi.fn(async () => ({}));
  return {
    approveWarrantyClaim: fn(), cancelWarrantyClaim: fn(), closeWarrantyRma: fn(), denyWarrantyClaim: fn(),
    markDeviceReceived: fn(), receiveVendorReplacement: fn(), recordVendorCredit: fn(), recordVendorNonReturnCharge: fn(), recordVendorRepair: fn(),
    returnDeviceToClient: fn(), shipToVendor: fn(), shipDeadUnitToVendor: fn(), confirmVendorReceipt: fn(),
    listRmaCaseEvents: vi.fn(async () => eventFixture.rows),
  };
});
const eventFixture = vi.hoisted(() => ({ rows: [] as any[] }));
vi.mock('react-hot-toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const t = (key: string, fallback?: string, values?: Record<string, unknown>) =>
    (fallback ?? key).replace(/{{(\w+)}}/g, (_m, n) => String(values?.[n] ?? ''));
  return { useTranslation: () => ({ t }) };
});
vi.mock('@alga-psa/ui/components/labels/useLabelPrint', () => ({
  useLabelPrint: () => ({ print: vi.fn(), isPrinting: false }),
}));
vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: React.forwardRef<HTMLButtonElement, any>(({ children, variant, size, ...props }, ref) => <button ref={ref} {...props}>{children}</button>),
}));
vi.mock('@alga-psa/ui/components/Dialog', () => ({ DialogFooter: ({ children }: any) => <div>{children}</div>, Dialog: () => null }));
vi.mock('@alga-psa/ui/components/Input', () => ({ Input: () => null }));
vi.mock('@alga-psa/ui/components/TextArea', () => ({ TextArea: () => null }));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  // The real component always renders a "nothing selected" row for `placeholder` (even when
  // `options` has no `value: ''` entry of its own); without an `<option value="">` here, a native
  // <select> would silently fall back to selecting the first real option instead.
  default: ({ id, value, placeholder, options, onValueChange }: any) => (
    <select id={id} value={value} onChange={(e) => onValueChange(e.target.value)}>
      <option value="">{placeholder ?? ''}</option>
      {options?.map((o: any) => <option key={o.value} value={o.value}>{o.label}</option>)}
    </select>
  ),
}));
vi.mock('@alga-psa/ui/components/DatePicker', () => ({ DatePicker: () => null }));
vi.mock('@alga-psa/ui/components/CurrencyPicker', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/components/Badge', () => ({ Badge: ({ children }: any) => <span>{children}</span> }));

afterEach(() => { cleanup(); eventFixture.rows = []; });

const STATUSES = [
  'warranty_review', 'open', 'awaiting_return', 'returned', 'sent_to_vendor', 'replacement_received',
  'replacement_deployed', 'dead_unit_owed', 'replaced', 'repaired', 'credited', 'charged', 'closed',
] as const;

const base = {
  rma_id: '0e7f4c70-0000-4000-8000-000000000001',
  rma_number: 'RMA-00007',
  rma_reference: 'VND-1',
  rma_type: 'standard',
  returned_unit_id: null,
  asset_id: 'a1b2c3d4-0000-4000-8000-000000000002',
  asset_name: 'Dell Laptop',
  asset_serial_number: 'SN123',
  ticket_id: 'a1b2c3d4-0000-4000-8000-000000000003',
  ticket_number: 'T-100',
  client_name: 'Acme',
  vendor_name: 'Dell',
  warranty_outcome: 'covered',
  return_by: '2026-12-01',
  outbound_carrier: 'UPS',
  outbound_tracking_number: '1Z999',
};

const renderedActions = () =>
  Array.from(document.querySelectorAll('#rma-warranty-actions button'))
    .map((b) => b.id)
    .filter((id) => id.startsWith('rma-warranty-action-'))
    .map((id) => id.replace('rma-warranty-action-', ''))
    .sort();

describe('RmaWarrantyPanel (T029)', () => {
  it.each(STATUSES)('status %s offers exactly the state-machine actions', (status) => {
    render(<RmaWarrantyPanel rma={{ ...base, status } as any} vendors={[]} locations={[]} onChanged={vi.fn()} />);
    const expected = [...allowedWarrantyActions(status as any, base.rma_type as any)].sort();
    expect(renderedActions()).toEqual(expected);
    for (const a of expected) expect(nextWarrantyStatus(status as any, a, base.rma_type as any)).not.toBeNull();
    for (const a of WARRANTY_ACTIONS.filter((x) => !expected.includes(x))) {
      expect(document.getElementById(`rma-warranty-action-${a}`)).toBeNull();
    }
  });

  it('warranty_review offers approve/deny/cancel and never a generic close', () => {
    render(<RmaWarrantyPanel rma={{ ...base, status: 'warranty_review' } as any} vendors={[]} locations={[]} onChanged={vi.fn()} />);
    expect(renderedActions()).toEqual(['approve_advance', 'approve_standard', 'cancel', 'deny']);
  });

  it('shows decision, vendor case, shipping, return-by and links to asset and ticket', () => {
    render(<RmaWarrantyPanel rma={{ ...base, status: 'sent_to_vendor' } as any} vendors={[]} locations={[]} onChanged={vi.fn()} />);
    const text = document.getElementById('rma-warranty-panel')!.textContent!;
    expect(text).toContain('Covered');
    expect(text).toContain('VND-1');
    expect(text).toContain('UPS · 1Z999');
    expect(document.getElementById('rma-warranty-asset-link')!.getAttribute('href')).toContain(base.asset_id);
    expect(document.getElementById('rma-warranty-ticket-link')!.getAttribute('href')).toContain(base.ticket_id);
    expect(screen.getByText(/Ticket: T-100/)).toBeTruthy();
  });

  it('renders a persisted vendor non-return charge as an identified history event with amount and currency', async () => {
    eventFixture.rows = [{
      event_id: 'event-charge-1', event_type: 'closed', occurred_at: '2026-11-01T12:00:00Z', actor_user_id: 'operator',
      actor_name: 'Inventory Operator', from_status: 'replaced', to_status: 'closed', note: 'Vendor declined return',
      payload: { resolution: 'vendor_non_return_charge', amount: '125.50', currency_code: 'USD' },
    }];
    render(<RmaWarrantyPanel rma={{ ...base, rma_type: 'advance_replacement', status: 'closed' } as any} vendors={[]} locations={[]} onChanged={vi.fn()} />);
    await waitFor(() => expect(document.getElementById('rma-event-event-charge-1')?.textContent).toContain('Vendor non-return charge recorded'));
    expect(document.getElementById('rma-event-event-charge-1')?.textContent).toContain('125.50 USD');
    expect(document.getElementById('rma-event-event-charge-1')?.textContent).toContain('Vendor declined return');
  });

  it('exposes print actions, and the mirror action only with a ticket, a composition callback and a reference', () => {
    const { unmount } = render(<RmaWarrantyPanel rma={{ ...base, status: 'open' } as any} vendors={[]} locations={[]} onChanged={vi.fn()} />);
    expect(document.getElementById('rma-warranty-print-tag')).toBeTruthy();
    expect(document.getElementById('rma-warranty-print-slip')).toBeTruthy();
    expect(document.getElementById('rma-warranty-mirror-ticket')).toBeNull();
    unmount();
    render(<RmaWarrantyPanel rma={{ ...base, status: 'open' } as any} vendors={[]} locations={[]} onChanged={vi.fn()} onMirrorToTicket={vi.fn()} />);
    expect(document.getElementById('rma-warranty-mirror-ticket')).toBeTruthy();
    cleanup();
    render(<RmaWarrantyPanel rma={{ ...base, ticket_id: null, status: 'open' } as any} vendors={[]} locations={[]} onChanged={vi.fn()} onMirrorToTicket={vi.fn()} />);
    expect(document.getElementById('rma-warranty-mirror-ticket')).toBeNull();
    expect(document.getElementById('rma-warranty-ticket-link')).toBeNull();
  });

  it('shows the vendor-case system picker only when systems are supplied, and passes the selection to onMirrorToTicket', () => {
    const onMirror = vi.fn(async () => undefined);
    const { unmount } = render(<RmaWarrantyPanel rma={{ ...base, status: 'open' } as any} vendors={[]} locations={[]} onChanged={vi.fn()} onMirrorToTicket={onMirror} />);
    expect(document.getElementById('rma-warranty-mirror-system')).toBeNull();
    fireEvent.click(document.getElementById('rma-warranty-mirror-ticket')!);
    expect(onMirror).toHaveBeenLastCalledWith(expect.anything(), undefined);
    unmount();

    render(
      <RmaWarrantyPanel
        rma={{ ...base, status: 'open' } as any}
        vendors={[]}
        locations={[]}
        onChanged={vi.fn()}
        onMirrorToTicket={onMirror}
        vendorCaseSystems={[{ key: 'custom:dell', label: 'Dell portal' }]}
      />,
    );
    const picker = document.getElementById('rma-warranty-mirror-system') as HTMLSelectElement;
    expect(picker).toBeTruthy();
    fireEvent.change(picker, { target: { value: 'custom:dell' } });
    fireEvent.click(document.getElementById('rma-warranty-mirror-ticket')!);
    expect(onMirror).toHaveBeenLastCalledWith(expect.objectContaining({ rma_id: base.rma_id }), 'custom:dell');
  });

  it('reopens the picker on the already-mirrored system instead of resetting to generic', () => {
    const onMirror = vi.fn(async () => undefined);
    const systems = [{ key: 'custom:dell', label: 'Dell portal' }];

    // Known at first render (e.g. the caller already resolved it before mounting this panel).
    const { unmount } = render(
      <RmaWarrantyPanel
        rma={{ ...base, status: 'open' } as any}
        vendors={[]}
        locations={[]}
        onChanged={vi.fn()}
        onMirrorToTicket={onMirror}
        vendorCaseSystems={systems}
        selectedVendorCaseSystem="custom:dell"
      />,
    );
    expect((document.getElementById('rma-warranty-mirror-system') as HTMLSelectElement).value).toBe('custom:dell');
    fireEvent.click(document.getElementById('rma-warranty-mirror-ticket')!);
    expect(onMirror).toHaveBeenLastCalledWith(expect.anything(), 'custom:dell');
    unmount();
    cleanup();

    // Resolved asynchronously after mount (the real composition-root lookup): the picker must not
    // stay stuck on the placeholder/generic value once the caller's effect delivers the answer.
    const { rerender } = render(
      <RmaWarrantyPanel
        rma={{ ...base, status: 'open' } as any}
        vendors={[]}
        locations={[]}
        onChanged={vi.fn()}
        onMirrorToTicket={onMirror}
        vendorCaseSystems={systems}
      />,
    );
    expect((document.getElementById('rma-warranty-mirror-system') as HTMLSelectElement).value).toBe('');
    rerender(
      <RmaWarrantyPanel
        rma={{ ...base, status: 'open' } as any}
        vendors={[]}
        locations={[]}
        onChanged={vi.fn()}
        onMirrorToTicket={onMirror}
        vendorCaseSystems={systems}
        selectedVendorCaseSystem="custom:dell"
      />,
    );
    expect((document.getElementById('rma-warranty-mirror-system') as HTMLSelectElement).value).toBe('custom:dell');
  });

  it('never offers "generic" twice: the picker options are exactly the tenant\'s systems, with no explicit empty-value entry', () => {
    render(
      <RmaWarrantyPanel
        rma={{ ...base, status: 'open' } as any}
        vendors={[]}
        locations={[]}
        onChanged={vi.fn()}
        onMirrorToTicket={vi.fn()}
        vendorCaseSystems={[{ key: 'custom:dell', label: 'Dell portal' }]}
      />,
    );
    const picker = document.getElementById('rma-warranty-mirror-system') as HTMLSelectElement;
    const labels = Array.from(picker.options).map((o) => o.textContent);
    // Exactly one "Generic link" row (the placeholder), not a second one duplicated into `options`.
    expect(labels.filter((l) => l === 'Generic link')).toHaveLength(1);
    expect(labels).toEqual(['Generic link', 'Dell portal']);
  });

  describe('advance-replacement dead-unit leg', () => {
    const advance = { ...base, rma_type: 'advance_replacement' };
    const todayYmd = () => {
      const d = new Date();
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    };
    const shift = (days: number) => {
      const d = new Date();
      d.setDate(d.getDate() + days);
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    };

    it.each(['replaced', 'repaired'])('offers "Ship dead unit to vendor" on an advance-track %s case', (status) => {
      render(<RmaWarrantyPanel rma={{ ...advance, status } as any} vendors={[]} locations={[]} onChanged={vi.fn()} />);
      expect(renderedActions()).toContain('ship_dead_unit_to_vendor');
      expect(document.getElementById('rma-warranty-action-ship_dead_unit_to_vendor')!.textContent).toBe('Ship dead unit to vendor');
      expect(renderedActions()).toContain('return_to_client');
    });

    it('does not offer the dead-unit steps on the standard track', () => {
      render(<RmaWarrantyPanel rma={{ ...base, status: 'replaced' } as any} vendors={[]} locations={[]} onChanged={vi.fn()} />);
      expect(renderedActions()).not.toContain('ship_dead_unit_to_vendor');
    });

    it('offers "Vendor received dead unit" and close (never return to client) once the dead unit is shipped', () => {
      render(<RmaWarrantyPanel rma={{ ...advance, status: 'dead_unit_owed' } as any} vendors={[]} locations={[]} onChanged={vi.fn()} />);
      expect(renderedActions()).toEqual(['close', 'confirm_vendor_receipt']);
      expect(document.getElementById('rma-warranty-action-confirm_vendor_receipt')!.textContent).toBe('Vendor received dead unit');
    });

    const ids = ['rma-warranty-dead-unit-approaching', 'rma-warranty-dead-unit-not_shipped', 'rma-warranty-dead-unit-shipped_late'];
    const shownIds = () => ids.filter((i) => !!document.getElementById(i));
    const mount = (over: Record<string, unknown>) => {
      cleanup();
      render(<RmaWarrantyPanel rma={{ ...advance, calendar_today: todayYmd(), ...over } as any} vendors={[]} locations={[]} onChanged={vi.fn()} />);
    };

    it('renders "not yet shipped" for a past-due replaced case, "shipped late" for a late shipment, nothing for an on-time one; close stays available', () => {
      mount({ status: 'replaced', return_by: shift(-1) });
      expect(shownIds()).toEqual([ids[1]]);
      expect(renderedActions()).toContain('charge_vendor_non_return');
      expect(document.getElementById(ids[1])!.textContent).toContain('Dead unit not yet shipped, was due');
      expect(renderedActions()).toContain('close');
      mount({ status: 'dead_unit_owed', return_by: shift(-3), outbound_shipped_at: new Date(`${shift(-1)}T12:00:00`).toISOString() });
      expect(shownIds()).toEqual([ids[2]]);
      expect(document.getElementById(ids[2])!.textContent).toContain('Dead unit shipped late, was due');
      expect(renderedActions()).toContain('close');
      mount({ status: 'dead_unit_owed', return_by: shift(-1), outbound_shipped_at: new Date(`${shift(-3)}T12:00:00`).toISOString() });
      expect(shownIds()).toEqual([]);
      mount({ status: 'replaced', return_by: todayYmd() });
      expect(shownIds()).toEqual([ids[0]]);
      expect(renderedActions()).not.toContain('charge_vendor_non_return');
      mount({ status: 'replaced', return_by: shift(7) });
      expect(shownIds()).toEqual([ids[0]]);
      expect(renderedActions()).not.toContain('charge_vendor_non_return');
      mount({ status: 'replaced', return_by: shift(8) });
      expect(shownIds()).toEqual([]);
    });

    // rma_cases.return_by is a Postgres DATE with no type parser: at runtime it is a Date (local midnight) or an ISO timestamp.
    const asDate = (ymd: string) => { const [y, m, d] = ymd.split('-').map(Number); return new Date(y, m - 1, d); };
    const asIso = (ymd: string) => `${ymd}T00:00:00.000Z`;
    it.each([
      ['Date object', asDate],
      ['ISO timestamp string', asIso],
    ])('badge works when return_by arrives as a %s (past, today, future)', (_n, wrap) => {
      const show = (ymd: string) => {
        mount({ status: 'replaced', return_by: wrap(ymd) });
        return !!document.getElementById('rma-warranty-dead-unit-not_shipped');
      };
      expect(show(shift(-1))).toBe(true);
      expect(show(todayYmd())).toBe(false);
      expect(show(shift(1))).toBe(false);
    });
  });
});

// T012: the full §2.4 truth table against the pure decision function.
describe('deadUnitDeadlineBadge (PRD §2.4)', () => {
  const today = new Date(2026, 9, 10, 9, 0, 0); // 2026-10-10 local
  const at = (y: number, m: number, d: number, h = 12, min = 0) => new Date(Date.UTC(y, m - 1, d, h, min));
  const adv = (over: Record<string, unknown>) => ({ rma_type: 'advance_replacement', status: 'replaced', return_by: '2026-10-05', outbound_shipped_at: null, ...over }) as any;
  const run = (over: Record<string, unknown>) => deadUnitDeadlineBadge(adv(over), today);

  it.each(['replaced', 'repaired'])('%s past due -> not_shipped', (status) => {
    expect(run({ status })).toEqual({ kind: 'not_shipped', dueYmd: '2026-10-05' });
  });
  it('due today and through seven calendar days is approaching; day eight is clear', () => {
    expect(deadUnitDeadlineBadge(adv({ return_by: '2026-10-10' }), '2026-10-10')).toEqual({ kind: 'approaching', dueYmd: '2026-10-10' });
    expect(deadUnitDeadlineBadge(adv({ return_by: '2026-10-17' }), '2026-10-10')).toEqual({ kind: 'approaching', dueYmd: '2026-10-17' });
    expect(deadUnitDeadlineBadge(adv({ return_by: '2026-10-18' }), '2026-10-10')).toBeNull();
    expect(run({ return_by: '2026-10-11' })).toMatchObject({ kind: 'approaching' });
    expect(run({ return_by: '2026-12-01' })).toBeNull();
  });
  it('uses the server calendar date even when the browser is on another calendar day', () => {
    const previousZone = process.env.TZ;
    process.env.TZ = 'Pacific/Honolulu';
    try {
      expect(deadUnitDeadlineBadge(adv({ return_by: '2026-11-02T00:00:00.000Z' }), '2026-11-02')).toEqual({
        kind: 'approaching', dueYmd: '2026-11-02',
      });
      expect(deadUnitDeadlineBadge(adv({ return_by: '2026-11-01T00:00:00.000Z' }), '2026-11-02')).toEqual({
        kind: 'not_shipped', dueYmd: '2026-11-01',
      });
      expect(deadUnitDeadlineBadge({ ...adv({ status: 'dead_unit_owed', return_by: '2026-11-01' }), outbound_shipped_at: '2026-11-02T02:00:00.000Z' } as any, '2026-11-02', 'America/Los_Angeles')).toBeNull();
    } finally {
      if (previousZone === undefined) delete process.env.TZ;
      else process.env.TZ = previousZone;
    }
  });
  it('dead_unit_owed shipped on time (even with today past due) -> none', () => {
    expect(run({ status: 'dead_unit_owed', outbound_shipped_at: at(2026, 10, 3) })).toBeNull();
  });
  it('dead_unit_owed shipped on the due day -> none, the day after -> shipped_late', () => {
    expect(run({ status: 'dead_unit_owed', outbound_shipped_at: at(2026, 10, 5, 23, 59) })).toBeNull();
    expect(run({ status: 'dead_unit_owed', outbound_shipped_at: at(2026, 10, 6, 0, 1) })).toEqual({ kind: 'shipped_late', dueYmd: '2026-10-05' });
  });
  it('standard track never shows a badge, in any status', () => {
    for (const status of ['open', 'warranty_review', 'awaiting_return', 'returned', 'sent_to_vendor', 'replaced', 'repaired', 'credited', 'dead_unit_owed', 'closed']) {
      expect(run({ rma_type: 'standard', status, outbound_shipped_at: at(2026, 10, 9) })).toBeNull();
    }
  });
  it('other advance statuses show nothing', () => {
    for (const status of ['open', 'credited', 'closed']) expect(run({ status })).toBeNull();
  });
  it('no return_by never shows a badge', () => {
    expect(run({ return_by: null })).toBeNull();
    expect(run({ return_by: undefined })).toBeNull();
    expect(run({ status: 'dead_unit_owed', return_by: null, outbound_shipped_at: at(2026, 10, 9) })).toBeNull();
  });
  it('dead_unit_owed without a ship time shows nothing', () => {
    expect(run({ status: 'dead_unit_owed', outbound_shipped_at: null })).toBeNull();
  });
  it('accepts Date and ISO-string inputs for return_by and outbound_shipped_at', () => {
    const lateShip = at(2026, 10, 7);
    for (const returnBy of ['2026-10-05', new Date(2026, 9, 5), '2026-10-05T00:00:00.000Z']) {
      expect(run({ return_by: returnBy })).toMatchObject({ kind: 'not_shipped', dueYmd: '2026-10-05' });
      for (const shipped of [lateShip, lateShip.toISOString()]) {
        expect(run({ status: 'dead_unit_owed', return_by: returnBy, outbound_shipped_at: shipped })).toMatchObject({ kind: 'shipped_late' });
      }
    }
  });
  it('a late-evening ship time stays on its calendar day', () => {
    const lateEvening = at(2026, 10, 5, 23, 45);
    expect(run({ status: 'dead_unit_owed', outbound_shipped_at: lateEvening })).toBeNull();
    expect(run({ status: 'dead_unit_owed', outbound_shipped_at: lateEvening.toISOString() })).toBeNull();
  });
});
