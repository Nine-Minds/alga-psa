import { beforeEach, describe, expect, it, vi } from 'vitest';

type Row = Record<string, any>;

const h = vi.hoisted(() => {
  const state = {
    readable: true,
    updatable: true,
    readableAssets: null as Set<string> | null,
    userType: 'internal' as 'internal' | 'client',
    permissions: { read: true, update: true },
    assets: [] as Row[],
    checkouts: [] as Row[],
    assignments: [] as Row[],
    currentAssignee: 'contact-old' as string | null,
    published: [] as unknown[],
    assignmentWrites: 0,
    checkoutWrites: 0,
    checkinWrites: 0,
  };

  const tableName = (value: string) => value.split(' as ')[0];
  const columnName = (value: string) => (value.includes('.') ? value.split('.').pop()! : value);
  const trx: any = (tableSpec: string) => {
    const name = tableName(tableSpec);
    let rows =
      name === 'asset_assignments'
        ? [...state.assignments]
        : name === 'assets'
          ? [...state.assets]
          : name === 'checkouts'
            ? [...state.checkouts]
            : [{ tenant: 'tenant-1', contact_name_id: 'contact-new', client_id: 'client-1', full_name: 'New Contact' }];
    const query: any = {
      where(filters: Row) {
        rows = rows.filter((row) => Object.entries(filters).every(([key, value]) => row[columnName(key)] === value));
        return query;
      },
      select() { return query; },
      orderBy() { return query; },
      first() { return Promise.resolve(rows[0]); },
      then(resolve: (value: Row[]) => unknown, reject?: (reason: unknown) => unknown) {
        return Promise.resolve(rows).then(resolve, reject);
      },
    };
    return query;
  };
  trx.raw = () => ({});
  return { state, trx };
});

vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: any) => (...args: any[]) => fn({ user_id: 'user-1', user_type: h.state.userType }, { tenant: 'tenant-1' }, ...args),
  hasPermission: vi.fn(async (_user: unknown, _resource: string, action: 'read' | 'update') => h.state.permissions[action]),
}));

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: vi.fn(async () => ({ knex: h.trx })),
  withTransaction: vi.fn(async (_knex: unknown, callback: (trx: unknown) => Promise<unknown>) => callback(h.trx)),
  tenantDb: (conn: any, _tenant: string) => ({
    table: (table: string) => conn(table),
    tenantJoin: () => undefined,
  }),
}));

vi.mock('@alga-psa/authorization/assetReadAuthorization', () => ({
  loadReadableAssetById: vi.fn(async () => (h.state.readable ? { asset_id: 'asset-1', client_id: 'client-1' } : null)),
  createAssetReadContext: vi.fn(async () => ({ subject: { userId: 'user-1' } })),
  isAssetReadAllowed: vi.fn(async (_trx: unknown, _tenant: string, _ctx: unknown, asset: { asset_id: string }) => {
    if (h.state.readableAssets) return h.state.readableAssets.has(asset.asset_id);
    return h.state.readable;
  }),
  isAssetMutationAllowed: vi.fn(async () => h.state.readable && h.state.updatable),
}));

vi.mock('../lib/assetAssignment', () => ({
  setAssetAssignee: vi.fn(async (_trx, _tenant, _assetId, contactId) => {
    h.state.assignmentWrites += 1;
    const previousContactId = h.state.currentAssignee;
    h.state.currentAssignee = contactId;
    return { changed: previousContactId !== contactId, previousContactId, contactId };
  }),
}));

vi.mock('@alga-psa/shared/models/assetCheckoutModel', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/shared/models/assetCheckoutModel')>();
  return {
    ...actual,
    checkOut: vi.fn(async (_trx, tenant, item, holder, options) => {
      h.state.checkoutWrites += 1;
      return {
        checkout: {
          tenant,
          checkout_id: 'co-new',
          item_kind: item.kind,
          item_id: item.id,
          quantity: 1,
          holder_kind: holder.kind,
          holder_id: holder.id,
          client_id: 'client-1',
          checked_out_at: '2026-01-01T00:00:00.000Z',
          checked_out_by: options?.actorUserId ?? null,
          expected_checkin_at: null,
          checked_in_at: null,
          checked_in_by: null,
          checkout_note: options?.note ?? null,
          checkin_note: null,
          source: options?.source ?? 'manual',
          state: 'open',
          requested_by: null,
          approved_by: null,
          approved_at: null,
          rejection_note: null,
          acceptance_state: 'not_required',
          acceptance_request_id: null,
          origin_stock_location_id: null,
        },
        previousCheckout: null,
      };
    }),
    checkIn: vi.fn(async (_trx, tenant, checkoutId, options) => {
      h.state.checkinWrites += 1;
      return {
        checkout: {
          tenant,
          checkout_id: typeof checkoutId === 'string' ? checkoutId : 'co-1',
          item_kind: 'asset',
          item_id: 'asset-1',
          quantity: 1,
          holder_kind: 'contact',
          holder_id: 'contact-old',
          client_id: 'client-1',
          checked_out_at: '2026-01-01T00:00:00.000Z',
          checked_out_by: 'user-2',
          expected_checkin_at: null,
          checked_in_at: '2026-01-02T00:00:00.000Z',
          checked_in_by: options?.actorUserId ?? null,
          checkout_note: null,
          checkin_note: options?.note ?? null,
          source: 'manual',
          state: 'closed',
          requested_by: null,
          approved_by: null,
          approved_at: null,
          rejection_note: null,
          acceptance_state: 'not_required',
          acceptance_request_id: null,
          origin_stock_location_id: null,
        },
        status: options?.status ?? 'active',
        previousStatus: 'active',
        locationId: null,
        previousLocationId: null,
      };
    }),
  };
});

vi.mock('../lib/assetChangeEvents', () => ({
  publishAssetChanged: vi.fn(async (...args: unknown[]) => { h.state.published.push(args); }),
}));

import {
  createAssetReadContext,
  isAssetMutationAllowed,
  isAssetReadAllowed,
  loadReadableAssetById,
} from '@alga-psa/authorization/assetReadAuthorization';
import { checkIn, checkOut } from '@alga-psa/shared/models/assetCheckoutModel';
import { setAssetAssignee } from '../lib/assetAssignment';
import { publishAssetChanged } from '../lib/assetChangeEvents';
import { assignAssetContact, getAssetAssignments } from './assetAssignmentActions';
import { checkInAsset, checkOutAsset } from './assetCheckoutActions';

const assignment = {
  tenant: 'tenant-1', assignment_id: 'assignment-1', asset_id: 'asset-1', contact_name_id: 'contact-old',
  assigned_at: '2026-01-01T00:00:00.000Z', assigned_by_user_id: 'user-2', unassigned_at: null,
  unassigned_by_user_id: null, source: 'manual', note: 'private assignment note',
};

beforeEach(() => {
  h.state.readable = true;
  h.state.updatable = true;
  h.state.readableAssets = null;
  h.state.userType = 'internal';
  h.state.permissions = { read: true, update: true };
  h.state.assets = [
    { tenant: 'tenant-1', asset_id: 'asset-1', client_id: 'client-1' },
    { tenant: 'tenant-1', asset_id: 'asset-holder', client_id: 'client-1' },
  ];
  h.state.checkouts = [
    { tenant: 'tenant-1', checkout_id: 'co-1', item_kind: 'asset', item_id: 'asset-1', state: 'open' },
  ];
  h.state.assignments = [{ ...assignment }];
  h.state.currentAssignee = 'contact-old';
  h.state.published = [];
  h.state.assignmentWrites = 0;
  h.state.checkoutWrites = 0;
  h.state.checkinWrites = 0;
  vi.clearAllMocks();
});

describe('asset assignment and checkout record-level authorization (F072 / T010)', () => {
  it.each(['internal', 'client'] as const)('hides assignment details and blocks reassignment/checkout/check-in for a restricted %s user outside read scope', async (userType) => {
    h.state.userType = userType;
    h.state.readable = false;

    expect(await getAssetAssignments('asset-1')).toEqual([]);
    const assignResult = await assignAssetContact('asset-1', 'contact-new');
    const outResult = await checkOutAsset('asset-1', { kind: 'contact', id: 'contact-new' });
    const inResult = await checkInAsset('co-1');

    expect(assignResult).toMatchObject({ actionError: expect.any(String) });
    expect(outResult).toMatchObject({ actionError: expect.any(String) });
    expect(inResult).toMatchObject({ actionError: expect.stringMatching(/not found/i) });
    expect(h.state.currentAssignee).toBe('contact-old');
    expect(h.state.assignmentWrites).toBe(0);
    expect(h.state.checkoutWrites).toBe(0);
    expect(h.state.checkinWrites).toBe(0);
    expect(h.state.published).toEqual([]);
    expect(loadReadableAssetById).toHaveBeenCalledTimes(1);
    expect(createAssetReadContext).toHaveBeenCalledTimes(3);
    expect(isAssetReadAllowed).toHaveBeenCalledTimes(3);
    expect(isAssetMutationAllowed).not.toHaveBeenCalled();
    expect(setAssetAssignee).not.toHaveBeenCalled();
    expect(checkOut).not.toHaveBeenCalled();
    expect(checkIn).not.toHaveBeenCalled();
    expect(publishAssetChanged).not.toHaveBeenCalled();
  });

  it('refuses assign, checkOut, and checkIn when record-level read is allowed but record-level update is denied', async () => {
    h.state.readable = true;
    h.state.updatable = false;

    const assignResult = await assignAssetContact('asset-1', 'contact-new');
    const outResult = await checkOutAsset('asset-1', { kind: 'contact', id: 'contact-new' });
    const inResult = await checkInAsset('co-1');

    expect(assignResult).toMatchObject({ permissionError: expect.stringContaining('Cannot update assets') });
    expect(outResult).toMatchObject({ permissionError: expect.stringContaining('Cannot update assets') });
    expect(inResult).toMatchObject({ permissionError: expect.stringContaining('Cannot update assets') });
    expect(h.state.assignmentWrites).toBe(0);
    expect(h.state.checkoutWrites).toBe(0);
    expect(h.state.checkinWrites).toBe(0);
    expect(isAssetMutationAllowed).toHaveBeenCalledTimes(3);
    expect(setAssetAssignee).not.toHaveBeenCalled();
    expect(checkOut).not.toHaveBeenCalled();
    expect(checkIn).not.toHaveBeenCalled();
  });

  it('fails closed when checking out to an unreadable holder asset', async () => {
    h.state.readableAssets = new Set(['asset-1']);

    const outResult = await checkOutAsset('asset-1', { kind: 'asset', id: 'asset-holder' });

    expect(outResult).toMatchObject({ actionError: expect.stringMatching(/not found/i) });
    expect(h.state.checkoutWrites).toBe(0);
    expect(checkOut).not.toHaveBeenCalled();
  });

  it('returns assignment details and permits reassignment, checkout, and check-in when authorized', async () => {
    expect(await getAssetAssignments('asset-1')).toMatchObject([{ note: 'private assignment note', contact_name_id: 'contact-old' }]);
    expect(await assignAssetContact('asset-1', 'contact-new')).toEqual({ contact_name_id: 'contact-new', contact_name: 'New Contact' });
    const outResult = await checkOutAsset('asset-1', { kind: 'contact', id: 'contact-new' });
    const inResult = await checkInAsset('co-1');

    expect(h.state.currentAssignee).toBe('contact-new');
    expect(h.state.assignmentWrites).toBe(1);
    expect(h.state.checkoutWrites).toBe(1);
    expect(h.state.checkinWrites).toBe(1);
    expect(h.state.published).toHaveLength(1);
    expect(outResult).toMatchObject({ checkout: { checkout_id: 'co-new' } });
    expect(inResult).toMatchObject({ checkout: { checkout_id: 'co-1', state: 'closed' } });
    expect(setAssetAssignee).toHaveBeenCalledWith(h.trx, 'tenant-1', 'asset-1', 'contact-new', {
      actorUserId: 'user-1',
      source: 'manual',
    });
    expect(publishAssetChanged).toHaveBeenCalledTimes(1);
  });

  it('forwards source rmm with provider and note for suggestion acceptance and refuses forged non-rmm sources (F026)', async () => {
    await assignAssetContact('asset-1', 'contact-new', {
      source: 'rmm',
      provider: 'tacticalrmm',
      note: 'CORP\\jdoe',
    });
    expect(setAssetAssignee).toHaveBeenLastCalledWith(h.trx, 'tenant-1', 'asset-1', 'contact-new', {
      actorUserId: 'user-1',
      source: 'rmm',
      provider: 'tacticalrmm',
      note: 'CORP\\jdoe',
    });

    await assignAssetContact('asset-1', 'contact-new', {
      source: 'import' as any,
      provider: 'spoofed',
      note: 'spoofed note',
    });
    expect(setAssetAssignee).toHaveBeenLastCalledWith(h.trx, 'tenant-1', 'asset-1', 'contact-new', {
      actorUserId: 'user-1',
      source: 'manual',
      note: 'spoofed note',
    });
  });

  it('keeps the existing coarse read and update permission denials', async () => {
    h.state.permissions.read = false;
    const readResult = await getAssetAssignments('asset-1');
    expect(readResult).toMatchObject({ permissionError: expect.any(String) });

    h.state.permissions.update = false;
    const assignResult = await assignAssetContact('asset-1', 'contact-new');
    const outResult = await checkOutAsset('asset-1', { kind: 'contact', id: 'contact-new' });
    const inResult = await checkInAsset('co-1');
    expect(assignResult).toMatchObject({ permissionError: expect.any(String) });
    expect(outResult).toMatchObject({ permissionError: expect.any(String) });
    expect(inResult).toMatchObject({ permissionError: expect.any(String) });
    expect(loadReadableAssetById).not.toHaveBeenCalled();
    expect(createAssetReadContext).not.toHaveBeenCalled();
    expect(h.state.assignmentWrites).toBe(0);
    expect(h.state.checkoutWrites).toBe(0);
    expect(h.state.checkinWrites).toBe(0);
    expect(h.state.published).toEqual([]);
  });
});
