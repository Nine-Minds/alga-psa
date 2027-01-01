import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  listForEventType: vi.fn(),
  enqueue: vi.fn(),
  getByEntity: vi.fn(),
  getConnection: vi.fn(),
  handlers: new Map<string, Set<(e: unknown) => Promise<void>>>(),
}));

vi.mock('@/lib/eventBus', () => ({
  getEventBus: () => ({
    subscribe: async (type: string, handler: any) => {
      if (!state.handlers.has(type)) state.handlers.set(type, new Set());
      state.handlers.get(type)!.add(handler);
    },
    unsubscribe: async (type: string, handler: any) => state.handlers.get(type)?.delete(handler),
  }),
}));
vi.mock('@/lib/webhooks/webhookModel', () => ({
  webhookModel: { listForEventType: (...a: unknown[]) => state.listForEventType(...a) },
}));
vi.mock('@/lib/webhooks/WebhookDeliveryQueue', () => ({
  WebhookDeliveryQueue: { getInstance: () => ({ enqueue: (...a: unknown[]) => state.enqueue(...a) }) },
}));
vi.mock('@/lib/db/db', () => ({
  getConnection: (...a: unknown[]) => state.getConnection(...a),
}));
vi.mock('@alga-psa/tags/models/tagMapping', () => ({
  default: { getByEntity: (...a: unknown[]) => state.getByEntity(...a) },
}));

import {
  assetWebhookSubscriber,
  checkoutWebhookSubscriber,
  clientLocationWebhookSubscriber,
  clientWebhookSubscriber,
  contactWebhookSubscriber,
} from '../entityWebhookSubscribers';
import { matchesEntityIds } from '@/lib/webhooks/eventFilter';
import { buildEntityWebhookPayload, toSnakeFieldPath } from '../webhook/webhookEntityPayload';

const TENANT = '11111111-1111-4111-8111-111111111111';
const CLIENT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OTHER_CLIENT = 'abababab-abab-4bab-8bab-abababababab';
const CONTACT = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const LOCATION = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const EVENT_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const TS = '2026-10-20T10:00:00.000Z';

const busEvent = (eventType: string, payload: Record<string, unknown>) => ({
  id: EVENT_ID,
  timestamp: TS,
  eventType,
  payload: { tenantId: TENANT, ...payload },
});

const sub = (over: Record<string, unknown> = {}) => ({
  webhookId: 'w1',
  eventFilter: null,
  payloadFields: null,
  ...over,
});

const TAG_DB = { tag: 'knex' };

beforeEach(() => {
  state.listForEventType.mockReset();
  state.enqueue.mockReset();
  state.getByEntity.mockReset();
  state.getConnection.mockReset();
  state.listForEventType.mockResolvedValue([sub()]);
  state.getConnection.mockResolvedValue(TAG_DB);
  state.getByEntity.mockResolvedValue([]);
});

type Row = [
  string, // description
  typeof clientWebhookSubscriber,
  string, // internal event
  Record<string, unknown>, // domain payload
  string, // public event
  Record<string, unknown>, // expected data
];

const ROWS: Row[] = [
  ['client created', clientWebhookSubscriber, 'CLIENT_CREATED', { clientId: CLIENT, clientName: 'Acme' }, 'client.created', { client_id: CLIENT }],
  [
    'client updated carries changed_fields (snake_case)',
    clientWebhookSubscriber,
    'CLIENT_UPDATED',
    { clientId: CLIENT, updatedFields: ['clientName', 'properties.accountManager'], changes: {} },
    'client.updated',
    { client_id: CLIENT, changed_fields: ['client_name', 'properties.account_manager'] },
  ],
  [
    'client updated without field names has no changed_fields',
    clientWebhookSubscriber,
    'CLIENT_UPDATED',
    { clientId: CLIENT },
    'client.updated',
    { client_id: CLIENT },
  ],
  ['CLIENT_STATUS_CHANGED -> client.updated (no changed_fields)', clientWebhookSubscriber, 'CLIENT_STATUS_CHANGED', { clientId: CLIENT, previousStatus: 'a', newStatus: 'b' }, 'client.updated', { client_id: CLIENT }],
  ['CONTACT_PRIMARY_SET -> client.updated for the client', clientWebhookSubscriber, 'CONTACT_PRIMARY_SET', { clientId: CLIENT, contactId: CONTACT }, 'client.updated', { client_id: CLIENT }],
  ['CLIENT_ARCHIVED -> client.deactivated', clientWebhookSubscriber, 'CLIENT_ARCHIVED', { clientId: CLIENT }, 'client.deactivated', { client_id: CLIENT }],
  ['CLIENT_DELETED -> client.deleted', clientWebhookSubscriber, 'CLIENT_DELETED', { clientId: CLIENT }, 'client.deleted', { client_id: CLIENT }],
  ['CLIENT_MERGED -> client.deleted for the SOURCE id', clientWebhookSubscriber, 'CLIENT_MERGED', { sourceClientId: CLIENT, targetClientId: OTHER_CLIENT }, 'client.deleted', { client_id: CLIENT }],
  ['contact created (with client)', contactWebhookSubscriber, 'CONTACT_CREATED', { contactId: CONTACT, clientId: CLIENT, fullName: 'A B' }, 'contact.created', { contact_id: CONTACT, client_id: CLIENT }],
  ['contact created (client-less)', contactWebhookSubscriber, 'CONTACT_CREATED', { contactId: CONTACT, fullName: 'A B' }, 'contact.created', { contact_id: CONTACT }],
  [
    'contact updated',
    contactWebhookSubscriber,
    'CONTACT_UPDATED',
    { contactId: CONTACT, clientId: CLIENT, updatedFields: ['fullName'] },
    'contact.updated',
    { contact_id: CONTACT, client_id: CLIENT, changed_fields: ['full_name'] },
  ],
  ['CONTACT_ARCHIVED -> contact.deactivated (no changed_fields)', contactWebhookSubscriber, 'CONTACT_ARCHIVED', { contactId: CONTACT, clientId: CLIENT, updatedFields: ['x'] }, 'contact.deactivated', { contact_id: CONTACT, client_id: CLIENT }],
  ['CONTACT_DELETED -> contact.deleted', contactWebhookSubscriber, 'CONTACT_DELETED', { contactId: CONTACT, clientId: CLIENT }, 'contact.deleted', { contact_id: CONTACT, client_id: CLIENT }],
  ['location created', clientLocationWebhookSubscriber, 'CLIENT_LOCATION_CREATED', { locationId: LOCATION, clientId: CLIENT }, 'client_location.created', { location_id: LOCATION, client_id: CLIENT }],
  [
    'location updated',
    clientLocationWebhookSubscriber,
    'CLIENT_LOCATION_UPDATED',
    { locationId: LOCATION, clientId: CLIENT, updatedFields: ['addressLine1'] },
    'client_location.updated',
    { location_id: LOCATION, client_id: CLIENT, changed_fields: ['address_line1'] },
  ],
  ['location deactivated', clientLocationWebhookSubscriber, 'CLIENT_LOCATION_DEACTIVATED', { locationId: LOCATION, clientId: CLIENT }, 'client_location.deactivated', { location_id: LOCATION, client_id: CLIENT }],
  ['location deleted', clientLocationWebhookSubscriber, 'CLIENT_LOCATION_DELETED', { locationId: LOCATION, clientId: CLIENT }, 'client_location.deleted', { location_id: LOCATION, client_id: CLIENT }],
];

describe('entity webhook subscribers: per-event mapping and payload shape', () => {
  it.each(ROWS)('%s', async (_d, subscriber, internal, domain, publicEvent, expectedData) => {
    await subscriber.handle(busEvent(internal, domain));

    expect(state.listForEventType).toHaveBeenCalledTimes(1);
    expect(state.listForEventType).toHaveBeenCalledWith(TENANT, publicEvent);
    expect(state.enqueue).toHaveBeenCalledTimes(1);
    expect(state.enqueue).toHaveBeenCalledWith({
      webhookId: 'w1',
      eventId: EVENT_ID,
      eventType: publicEvent,
      occurredAt: TS,
      tenantId: TENANT,
      payload: expectedData,
      attempt: 1,
      deliverAt: expect.any(Number),
    });
  });

  it('payload never carries a record body, only ids and changed_fields', () => {
    const data = buildEntityWebhookPayload('contact', 'CONTACT_UPDATED', 'contact.updated', {
      tenantId: TENANT,
      contactId: CONTACT,
      clientId: CLIENT,
      fullName: 'Secret Name',
      email: 'x@y.z',
      changes: { fullName: { previous: 'a', new: 'b' } },
      updatedFields: ['fullName'],
    });
    expect(Object.keys(data!).sort()).toEqual(['changed_fields', 'client_id', 'contact_id']);
  });

  it('ignores events that do not identify the entity', async () => {
    await contactWebhookSubscriber.handle(busEvent('CONTACT_CREATED', { fullName: 'x' }));
    await clientWebhookSubscriber.handle({ not: 'an event' });
    await clientWebhookSubscriber.handle(busEvent('CLIENT_MERGED', { clientId: CLIENT })); // merge needs sourceClientId
    expect(state.enqueue).not.toHaveBeenCalled();
  });

  it('ignores internal events the subscriber does not map', async () => {
    await clientWebhookSubscriber.handle(busEvent('CLIENT_OWNER_ASSIGNED', { clientId: CLIENT }));
    expect(state.listForEventType).not.toHaveBeenCalled();
  });

  it('does not enqueue when nobody subscribes', async () => {
    state.listForEventType.mockResolvedValue([]);
    await clientWebhookSubscriber.handle(busEvent('CLIENT_CREATED', { clientId: CLIENT }));
    expect(state.enqueue).not.toHaveBeenCalled();
  });

  it('swallows errors (a failed lookup must not break the bus handler)', async () => {
    state.listForEventType.mockRejectedValue(new Error('db down'));
    await expect(
      clientWebhookSubscriber.handle(busEvent('CLIENT_CREATED', { clientId: CLIENT })),
    ).resolves.toBeUndefined();
  });

  it('registers one handler per internal event and unregisters them', async () => {
    state.handlers.clear();
    await contactWebhookSubscriber.register();
    expect([...state.handlers.keys()].sort()).toEqual(
      ['CONTACT_ARCHIVED', 'CONTACT_CREATED', 'CONTACT_DELETED', 'CONTACT_UPDATED'],
    );
    await contactWebhookSubscriber.unregister();
    for (const set of state.handlers.values()) expect(set.size).toBe(0);
  });
});

describe('entity_ids filter', () => {
  it('contact: matches the contact id OR the parent client id', async () => {
    state.listForEventType.mockResolvedValue([
      sub({ webhookId: 'by-contact', eventFilter: { entity_ids: [CONTACT] } }),
      sub({ webhookId: 'by-client', eventFilter: { entity_ids: [CLIENT] } }),
      sub({ webhookId: 'other', eventFilter: { entity_ids: [OTHER_CLIENT] } }),
      sub({ webhookId: 'all', eventFilter: null }),
      sub({ webhookId: 'empty', eventFilter: { entity_ids: [] } }),
    ]);
    await contactWebhookSubscriber.handle(
      busEvent('CONTACT_UPDATED', { contactId: CONTACT, clientId: CLIENT, updatedFields: ['fullName'] }),
    );
    expect(state.enqueue.mock.calls.map((c) => c[0].webhookId).sort()).toEqual(
      ['all', 'by-client', 'by-contact', 'empty'],
    );
  });

  it('client_location: matches the location id OR the parent client id', async () => {
    state.listForEventType.mockResolvedValue([
      sub({ webhookId: 'by-location', eventFilter: { entity_ids: [LOCATION] } }),
      sub({ webhookId: 'by-client', eventFilter: { entity_ids: [CLIENT] } }),
      sub({ webhookId: 'other', eventFilter: { entity_ids: [OTHER_CLIENT] } }),
    ]);
    await clientLocationWebhookSubscriber.handle(
      busEvent('CLIENT_LOCATION_DELETED', { locationId: LOCATION, clientId: CLIENT }),
    );
    expect(state.enqueue.mock.calls.map((c) => c[0].webhookId).sort()).toEqual(['by-client', 'by-location']);
  });

  it('client: matches the client id only', async () => {
    state.listForEventType.mockResolvedValue([
      sub({ webhookId: 'match', eventFilter: { entity_ids: [CLIENT] } }),
      sub({ webhookId: 'miss', eventFilter: { entity_ids: [CONTACT] } }),
    ]);
    await clientWebhookSubscriber.handle(busEvent('CLIENT_CREATED', { clientId: CLIENT }));
    expect(state.enqueue.mock.calls.map((c) => c[0].webhookId)).toEqual(['match']);
  });

  it('a client-less contact matches only its own id (parent filter cannot match)', () => {
    expect(matchesEntityIds([CLIENT], [CONTACT, undefined])).toBe(false);
    expect(matchesEntityIds([CONTACT], [CONTACT, undefined])).toBe(true);
  });

  it('merge uses the source client id for the filter', async () => {
    state.listForEventType.mockResolvedValue([
      sub({ webhookId: 'source', eventFilter: { entity_ids: [CLIENT] } }),
      sub({ webhookId: 'target', eventFilter: { entity_ids: [OTHER_CLIENT] } }),
    ]);
    await clientWebhookSubscriber.handle(
      busEvent('CLIENT_MERGED', { sourceClientId: CLIENT, targetClientId: OTHER_CLIENT }),
    );
    expect(state.enqueue.mock.calls.map((c) => c[0].webhookId)).toEqual(['source']);
  });
});

describe('conditions filter', () => {
  it('gates the enqueue on the full payload (AND across conditions)', async () => {
    state.listForEventType.mockResolvedValue([
      sub({
        webhookId: 'client-match',
        eventFilter: { conditions: [{ field: 'client_id', operator: 'equals', value: CLIENT }] },
      }),
      sub({
        webhookId: 'client-miss',
        eventFilter: { conditions: [{ field: 'client_id', operator: 'equals', value: OTHER_CLIENT }] },
      }),
      sub({
        webhookId: 'changed-fields',
        eventFilter: { conditions: [{ field: 'changed_fields', operator: 'contains', value: 'full_name' }] },
      }),
      sub({
        webhookId: 'both',
        eventFilter: {
          conditions: [
            { field: 'client_id', operator: 'equals', value: CLIENT },
            { field: 'changed_fields', operator: 'contains', value: 'email' },
          ],
        },
      }),
      sub({
        webhookId: 'absent-field',
        eventFilter: { conditions: [{ field: 'nope', operator: 'not_equals', value: 'x' }] },
      }),
    ]);

    await contactWebhookSubscriber.handle(
      busEvent('CONTACT_UPDATED', { contactId: CONTACT, clientId: CLIENT, updatedFields: ['fullName'] }),
    );

    expect(state.enqueue.mock.calls.map((c) => c[0].webhookId).sort()).toEqual(
      ['changed-fields', 'client-match'],
    );
  });

  it('is evaluated before the payload allowlist strips the field', async () => {
    state.listForEventType.mockResolvedValue([
      sub({
        webhookId: 'ids-only',
        payloadFields: { contact: [] },
        eventFilter: { conditions: [{ field: 'client_id', operator: 'equals', value: CLIENT }] },
      }),
    ]);

    await contactWebhookSubscriber.handle(
      busEvent('CONTACT_UPDATED', { contactId: CONTACT, clientId: CLIENT, updatedFields: ['fullName'] }),
    );

    expect(state.enqueue).toHaveBeenCalledTimes(1);
    expect(state.enqueue.mock.calls[0][0].payload).toEqual({ contact_id: CONTACT });
  });
});

describe('tags filter', () => {
  it('resolves contact tags tenant-scoped and delivers on any-of, case-insensitively', async () => {
    state.getByEntity.mockResolvedValue([{ tag_text: 'VIP' }, { tag_text: 'billing' }]);
    state.listForEventType.mockResolvedValue([
      sub({ webhookId: 'vip', eventFilter: { tags: ['vip'] } }),
      sub({ webhookId: 'other', eventFilter: { tags: ['onsite'] } }),
      sub({ webhookId: 'any-of', eventFilter: { tags: ['onsite', 'BILLING'] } }),
      sub({ webhookId: 'no-tag-filter', eventFilter: null }),
    ]);

    await contactWebhookSubscriber.handle(busEvent('CONTACT_CREATED', { contactId: CONTACT, clientId: CLIENT }));

    expect(state.enqueue.mock.calls.map((c) => c[0].webhookId).sort()).toEqual(
      ['any-of', 'no-tag-filter', 'vip'],
    );
    // One lookup for the whole event, memoized across subscribers.
    expect(state.getByEntity).toHaveBeenCalledTimes(1);
    expect(state.getByEntity).toHaveBeenCalledWith(TAG_DB, TENANT, CONTACT, 'contact');
    expect(state.getConnection).toHaveBeenCalledWith(TENANT);
  });

  it('does not touch the database when no subscriber has a tags filter', async () => {
    state.listForEventType.mockResolvedValue([
      sub({ eventFilter: { entity_ids: [CLIENT] } }),
      sub({ webhookId: 'w2', eventFilter: null }),
    ]);

    await clientWebhookSubscriber.handle(busEvent('CLIENT_CREATED', { clientId: CLIENT }));

    expect(state.enqueue).toHaveBeenCalledTimes(2);
    expect(state.getConnection).not.toHaveBeenCalled();
    expect(state.getByEntity).not.toHaveBeenCalled();
  });

  it('resolves client tags against the client tagged_type', async () => {
    state.getByEntity.mockResolvedValue([{ tag_text: 'Strategic' }]);
    state.listForEventType.mockResolvedValue([sub({ eventFilter: { tags: ['strategic'] } })]);

    await clientWebhookSubscriber.handle(busEvent('CLIENT_UPDATED', { clientId: CLIENT }));

    expect(state.getByEntity).toHaveBeenCalledWith(TAG_DB, TENANT, CLIENT, 'client');
    expect(state.enqueue).toHaveBeenCalledTimes(1);
  });

  it('never delivers for client_location, which is not taggable', async () => {
    state.listForEventType.mockResolvedValue([
      sub({ webhookId: 'tagged', eventFilter: { tags: ['vip'] } }),
      sub({ webhookId: 'untagged', eventFilter: null }),
    ]);

    await clientLocationWebhookSubscriber.handle(
      busEvent('CLIENT_LOCATION_CREATED', { locationId: LOCATION, clientId: CLIENT }),
    );

    expect(state.enqueue.mock.calls.map((c) => c[0].webhookId)).toEqual(['untagged']);
    expect(state.getByEntity).not.toHaveBeenCalled();
  });
});

describe('payload allowlist', () => {
  it('keeps the entity id regardless of the allowlist and strips unselected optional keys', async () => {
    state.listForEventType.mockResolvedValue([
      sub({ webhookId: 'ids-only', payloadFields: { contact: [] } }),
      sub({ webhookId: 'with-client', payloadFields: { contact: ['client_id'] } }),
      sub({ webhookId: 'other-entity', payloadFields: { ticket: ['title'] } }),
    ]);
    await contactWebhookSubscriber.handle(
      busEvent('CONTACT_UPDATED', { contactId: CONTACT, clientId: CLIENT, updatedFields: ['fullName'] }),
    );
    const byId = Object.fromEntries(state.enqueue.mock.calls.map((c) => [c[0].webhookId, c[0].payload]));
    expect(byId['ids-only']).toEqual({ contact_id: CONTACT });
    expect(byId['with-client']).toEqual({ contact_id: CONTACT, client_id: CLIENT });
    expect(byId['other-entity']).toEqual({ contact_id: CONTACT, client_id: CLIENT, changed_fields: ['full_name'] });
  });
});

describe('toSnakeFieldPath', () => {
  it('converts per segment', () => {
    expect(toSnakeFieldPath('addressLine1')).toBe('address_line1');
    expect(toSnakeFieldPath('properties.accountManager')).toBe('properties.account_manager');
    expect(toSnakeFieldPath('email')).toBe('email');
  });
});

describe('quote webhooks', () => {
  it('matches quote IDs as well as client IDs', async () => {
    const { quoteWebhookSubscriber } = await import('../entityWebhookSubscribers');
    state.listForEventType.mockResolvedValue([sub({ eventFilter: { entity_ids: [LOCATION] } })]);
    await quoteWebhookSubscriber.handle(busEvent('QUOTE_SENT', { quoteId: LOCATION, clientId: CLIENT }));
    expect(state.enqueue).toHaveBeenCalledTimes(1);
    expect(state.enqueue).toHaveBeenCalledWith(expect.objectContaining({ payload: { quote_id: LOCATION, client_id: CLIENT } }));
  });

  it('filters by client and projects carried fields while retaining the quote ID', async () => {
    const { quoteWebhookSubscriber } = await import('../entityWebhookSubscribers');
    state.listForEventType.mockResolvedValue([
      sub({ eventFilter: { entity_ids: [CLIENT] }, payloadFields: { quote: ['selected_optional_item_ids'] } }),
      sub({ webhookId: 'other', eventFilter: { entity_ids: [OTHER_CLIENT] } }),
    ]);
    await quoteWebhookSubscriber.handle(busEvent('QUOTE_ACCEPTED', {
      quoteId: LOCATION, clientId: CLIENT, acceptedByName: 'A', selectedOptionalItemIds: [CONTACT],
    }));
    expect(state.listForEventType).toHaveBeenCalledWith(TENANT, 'quote.accepted');
    expect(state.enqueue).toHaveBeenCalledTimes(1);
    expect(state.enqueue).toHaveBeenCalledWith(expect.objectContaining({
      tenantId: TENANT, webhookId: 'w1', eventType: 'quote.accepted',
      payload: { quote_id: LOCATION, selected_optional_item_ids: [CONTACT] },
    }));
  });
});

describe('asset webhooks (F108, F109)', () => {
  const ASSET = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
  const CHECKOUT = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
  const VENDOR = '12121212-1212-4121-8121-121212121212';

  function mockAssetDb(row: Record<string, unknown> | null) {
    const first = vi.fn().mockResolvedValue(row);
    const qb: any = { first };
    const where = vi.fn().mockReturnValue(qb);
    qb.where = where;
    qb.andWhere = where;
    const knexFn: any = vi.fn().mockReturnValue(qb);
    knexFn.raw = vi.fn();
    state.getConnection.mockResolvedValue(knexFn);
    return { knexFn, where, first };
  }

  it('maps asset.created, asset.updated, asset.deleted, asset.checked_out, and asset.checked_in', async () => {
    const hydratedRow = {
      name: 'Latitude 7440',
      asset_tag: 'AST-100',
      serial_number: 'SN-7440',
      asset_type: 'workstation',
      status: 'active',
      location_id: LOCATION,
      client_id: CLIENT,
      created_at: new Date('2026-10-01T00:00:00.000Z'),
      updated_at: new Date('2026-10-10T00:00:00.000Z'),
      purchase_cost: '189900',
      purchase_cost_currency: 'USD',
      purchase_date: new Date('2026-09-15T00:00:00.000Z'),
      order_number: 'PO-42',
      vendor_id: VENDOR,
    };
    mockAssetDb(hydratedRow);

    await assetWebhookSubscriber.handle(
      busEvent('ASSET_CREATED', {
        assetId: ASSET,
        clientId: CLIENT,
        assetType: 'workstation',
        serialNumber: 'SN-7440',
        createdAt: TS,
      }),
    );
    expect(state.enqueue).toHaveBeenLastCalledWith(
      expect.objectContaining({
        eventType: 'asset.created',
        payload: expect.objectContaining({
          asset_id: ASSET,
          client_id: CLIENT,
          name: 'Latitude 7440',
          asset_tag: 'AST-100',
          serial_number: 'SN-7440',
          asset_type: 'workstation',
          status: 'active',
          created_at: TS,
        }),
      }),
    );
    expect(state.enqueue.mock.calls.at(-1)![0].payload).not.toHaveProperty('purchase_cost');
    expect(state.enqueue.mock.calls.at(-1)![0].payload).not.toHaveProperty('vendor_id');

    state.enqueue.mockClear();
    await assetWebhookSubscriber.handle(
      busEvent('ASSET_UPDATED', {
        assetId: ASSET,
        clientId: CLIENT,
        updatedAt: TS,
        updatedFields: ['assetTag', 'serialNumber'],
      }),
    );
    expect(state.enqueue).toHaveBeenLastCalledWith(
      expect.objectContaining({
        eventType: 'asset.updated',
        payload: expect.objectContaining({
          asset_id: ASSET,
          client_id: CLIENT,
          changed_fields: ['asset_tag', 'serial_number'],
          updated_at: TS,
        }),
      }),
    );

    state.enqueue.mockClear();
    state.getConnection.mockClear();
    await assetWebhookSubscriber.handle(
      busEvent('ASSET_DELETED', {
        assetId: ASSET,
        clientId: CLIENT,
        timestamp: TS,
      }),
    );
    expect(state.getConnection).not.toHaveBeenCalled();
    expect(state.enqueue).toHaveBeenLastCalledWith(
      expect.objectContaining({
        eventType: 'asset.deleted',
        payload: {
          asset_id: ASSET,
          client_id: CLIENT,
          deleted_at: TS,
        },
      }),
    );

    state.enqueue.mockClear();
    await assetWebhookSubscriber.handle(
      busEvent('ASSET_CHECKED_OUT', {
        checkoutId: CHECKOUT,
        itemKind: 'asset',
        itemId: ASSET,
        assetId: ASSET,
        clientId: CLIENT,
        quantity: 1,
        holderKind: 'contact',
        holderId: CONTACT,
        holderName: 'Jane Doe',
        expectedCheckinAt: '2026-11-01T00:00:00.000Z',
        checkedOutAt: TS,
        source: 'manual',
        acceptanceState: 'not_required',
        note: 'New hire laptop',
        transfer: false,
      }),
    );
    expect(state.enqueue).toHaveBeenLastCalledWith(
      expect.objectContaining({
        eventType: 'asset.checked_out',
        payload: expect.objectContaining({
          asset_id: ASSET,
          client_id: CLIENT,
          name: 'Latitude 7440',
          asset_tag: 'AST-100',
          checkout_id: CHECKOUT,
          item_kind: 'asset',
          item_id: ASSET,
          quantity: 1,
          holder_kind: 'contact',
          holder_id: CONTACT,
          holder_name: 'Jane Doe',
          expected_checkin_at: '2026-11-01T00:00:00.000Z',
          checked_out_at: TS,
          source: 'manual',
          acceptance_state: 'not_required',
          note: 'New hire laptop',
          transfer: false,
        }),
      }),
    );

    state.enqueue.mockClear();
    await assetWebhookSubscriber.handle(
      busEvent('ASSET_CHECKED_IN', {
        checkoutId: CHECKOUT,
        itemKind: 'asset',
        itemId: ASSET,
        assetId: ASSET,
        clientId: CLIENT,
        quantity: 1,
        holderKind: 'contact',
        holderId: CONTACT,
        holderName: 'Jane Doe',
        checkedInAt: TS,
        source: 'manual',
        acceptanceState: 'not_required',
        status: 'in_stock',
        previousStatus: 'active',
        locationId: LOCATION,
        note: 'Returned clean',
      }),
    );
    expect(state.enqueue).toHaveBeenLastCalledWith(
      expect.objectContaining({
        eventType: 'asset.checked_in',
        payload: expect.objectContaining({
          asset_id: ASSET,
          client_id: CLIENT,
          checkout_id: CHECKOUT,
          checked_in_at: TS,
          status: 'in_stock',
          previous_status: 'active',
          location_id: LOCATION,
          note: 'Returned clean',
        }),
      }),
    );
  });

  it('filters by asset_id, client_id, and conditions, and only exposes commercial fields when opted in', async () => {
    const dbMock = mockAssetDb({
      name: 'Precision 5680',
      asset_tag: 'AST-5680',
      serial_number: 'SN-5680',
      asset_type: 'workstation',
      status: 'active',
      location_id: null,
      client_id: CLIENT,
      created_at: TS,
      updated_at: TS,
      purchase_cost: '299900',
      purchase_cost_currency: 'USD',
      purchase_date: '2026-08-01T00:00:00.000Z',
      order_number: 'PO-5680',
      vendor_id: VENDOR,
    });

    state.listForEventType.mockResolvedValue([
      sub({ webhookId: 'by-asset-default', eventFilter: { entity_ids: [ASSET] }, payloadFields: null }),
      sub({
        webhookId: 'by-client-commercial',
        eventFilter: {
          entity_ids: [CLIENT],
          conditions: [{ field: 'holder_kind', operator: 'equals', value: 'contact' }],
        },
        payloadFields: { asset: ['name', 'purchase_cost', 'purchase_cost_currency', 'order_number', 'vendor_id'] },
      }),
      sub({
        webhookId: 'narrowed',
        eventFilter: null,
        payloadFields: { asset: ['holder_name'] },
      }),
      sub({
        webhookId: 'wrong-client',
        eventFilter: { entity_ids: [OTHER_CLIENT] },
      }),
      sub({
        webhookId: 'wrong-condition',
        eventFilter: { conditions: [{ field: 'holder_kind', operator: 'equals', value: 'user' }] },
      }),
    ]);

    await assetWebhookSubscriber.handle(
      busEvent('ASSET_CHECKED_OUT', {
        checkoutId: CHECKOUT,
        itemKind: 'asset',
        itemId: ASSET,
        assetId: ASSET,
        clientId: CLIENT,
        quantity: 1,
        holderKind: 'contact',
        holderId: CONTACT,
        holderName: 'Jane Doe',
        checkedOutAt: TS,
        source: 'manual',
        acceptanceState: 'not_required',
      }),
    );

    // Memoized: one DB hydration per event across all subscribers.
    expect(dbMock.first).toHaveBeenCalledTimes(1);

    const byId = Object.fromEntries(state.enqueue.mock.calls.map((c) => [c[0].webhookId, c[0].payload]));
    expect(Object.keys(byId).sort()).toEqual(['by-asset-default', 'by-client-commercial', 'narrowed']);

    expect(byId['by-asset-default']).toMatchObject({
      asset_id: ASSET,
      client_id: CLIENT,
      name: 'Precision 5680',
      holder_name: 'Jane Doe',
    });
    for (const field of ['purchase_cost', 'purchase_cost_currency', 'purchase_date', 'order_number', 'vendor_id']) {
      expect(byId['by-asset-default']).not.toHaveProperty(field);
    }

    expect(byId['by-client-commercial']).toEqual({
      asset_id: ASSET,
      name: 'Precision 5680',
      purchase_cost: 299900,
      purchase_cost_currency: 'USD',
      order_number: 'PO-5680',
      vendor_id: VENDOR,
    });

    expect(byId['narrowed']).toEqual({
      asset_id: ASSET,
      holder_name: 'Jane Doe',
    });
  });

  it('ignores ASSET_CHECKED_OUT and ASSET_CHECKED_IN without assetId or for non-asset item kinds', async () => {
    await assetWebhookSubscriber.handle(
      busEvent('ASSET_CHECKED_OUT', {
        checkoutId: CHECKOUT,
        itemKind: 'license',
        itemId: LOCATION,
        clientId: CLIENT,
        holderKind: 'contact',
        holderId: CONTACT,
        checkedOutAt: TS,
        source: 'manual',
        acceptanceState: 'not_required',
      }),
    );
    await assetWebhookSubscriber.handle(
      busEvent('ASSET_CHECKED_IN', {
        checkoutId: CHECKOUT,
        itemKind: 'product',
        itemId: LOCATION,
        assetId: ASSET,
        clientId: CLIENT,
        holderKind: 'contact',
        holderId: CONTACT,
        checkedInAt: TS,
        source: 'manual',
        acceptanceState: 'not_required',
      }),
    );

    expect(state.listForEventType).not.toHaveBeenCalled();
    expect(state.enqueue).not.toHaveBeenCalled();
  });
});

describe('checkout webhooks (S24: checkout.requested, checkout.approved, checkout.rejected; S31: accepted, declined)', () => {
  const ASSET = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
  const CHECKOUT = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
  const REQUESTER = '22222222-2222-4222-8222-222222222222';
  const APPROVER = '33333333-3333-4333-8333-333333333333';
  const VENDOR = '12121212-1212-4121-8121-121212121212';

  function mockAssetDb(row: Record<string, unknown> | null) {
    const first = vi.fn().mockResolvedValue(row);
    const qb: any = { first };
    const where = vi.fn().mockReturnValue(qb);
    qb.where = where;
    qb.andWhere = where;
    const knexFn: any = vi.fn().mockReturnValue(qb);
    knexFn.raw = vi.fn();
    state.getConnection.mockResolvedValue(knexFn);
    return { knexFn, where, first };
  }

  it('maps CHECKOUT_REQUESTED, CHECKOUT_APPROVED, and CHECKOUT_REJECTED, filters by checkout_id/asset_id/client_id, and protects commercial fields', async () => {
    mockAssetDb({
      name: 'Loaner ThinkPad',
      asset_tag: 'MSP-009',
      serial_number: 'SN-MSP-009',
      asset_type: 'workstation',
      status: 'active',
      location_id: null,
      client_id: CLIENT,
      created_at: TS,
      updated_at: TS,
      purchase_cost: '150000',
      purchase_cost_currency: 'USD',
      purchase_date: TS,
      order_number: 'PO-MSP-9',
      vendor_id: VENDOR,
    });

    state.listForEventType.mockResolvedValue([
      sub({ webhookId: 'by-checkout', eventFilter: { entity_ids: [CHECKOUT] }, payloadFields: null }),
      sub({ webhookId: 'by-asset', eventFilter: { entity_ids: [ASSET] }, payloadFields: { checkout: ['asset_id', 'holder_name', 'purchase_cost'] } }),
      sub({ webhookId: 'by-client', eventFilter: { entity_ids: [CLIENT] }, payloadFields: null }),
      sub({ webhookId: 'wrong-client', eventFilter: { entity_ids: [OTHER_CLIENT] }, payloadFields: null }),
    ]);

    await checkoutWebhookSubscriber.handle(
      busEvent('CHECKOUT_REQUESTED', {
        checkoutId: CHECKOUT,
        itemKind: 'asset',
        itemId: ASSET,
        assetId: ASSET,
        clientId: CLIENT,
        quantity: 1,
        holderKind: 'user',
        holderId: REQUESTER,
        holderName: 'Morgan Tech',
        source: 'manual',
        acceptanceState: 'not_required',
        requestedByUserId: REQUESTER,
        requestedAt: TS,
        note: 'Field kit request',
      }),
    );

    const reqById = Object.fromEntries(state.enqueue.mock.calls.map((c) => [c[0].webhookId, c[0]]));
    expect(Object.keys(reqById).sort()).toEqual(['by-asset', 'by-checkout', 'by-client']);
    expect(reqById['by-checkout'].eventType).toBe('checkout.requested');
    expect(reqById['by-checkout'].payload).toMatchObject({
      checkout_id: CHECKOUT,
      asset_id: ASSET,
      client_id: CLIENT,
      name: 'Loaner ThinkPad',
      holder_kind: 'user',
      holder_id: REQUESTER,
      holder_name: 'Morgan Tech',
      requested_by_user_id: REQUESTER,
      requested_at: TS,
      note: 'Field kit request',
    });
    expect(reqById['by-checkout'].payload).not.toHaveProperty('purchase_cost');
    expect(reqById['by-asset'].payload).toEqual({
      checkout_id: CHECKOUT,
      asset_id: ASSET,
      holder_name: 'Morgan Tech',
      purchase_cost: 150000,
    });

    state.enqueue.mockClear();
    state.listForEventType.mockResolvedValue([sub()]);
    await checkoutWebhookSubscriber.handle(
      busEvent('CHECKOUT_APPROVED', {
        checkoutId: CHECKOUT,
        itemKind: 'asset',
        itemId: ASSET,
        assetId: ASSET,
        clientId: CLIENT,
        quantity: 1,
        holderKind: 'user',
        holderId: REQUESTER,
        holderName: 'Morgan Tech',
        source: 'manual',
        acceptanceState: 'not_required',
        requestedByUserId: REQUESTER,
        approvedByUserId: APPROVER,
        approvedAt: TS,
        note: 'Approved by manager',
      }),
    );
    expect(state.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'checkout.approved',
        payload: expect.objectContaining({
          checkout_id: CHECKOUT,
          asset_id: ASSET,
          approved_by_user_id: APPROVER,
          approved_at: TS,
        }),
      }),
    );

    // Non-asset (license) checkout rejection safely skips asset hydration.
    state.enqueue.mockClear();
    state.getConnection.mockClear();
    await checkoutWebhookSubscriber.handle(
      busEvent('CHECKOUT_REJECTED', {
        checkoutId: CHECKOUT,
        itemKind: 'license',
        itemId: LOCATION,
        clientId: CLIENT,
        quantity: 1,
        holderKind: 'user',
        holderId: REQUESTER,
        holderName: 'Morgan Tech',
        source: 'manual',
        requestedByUserId: REQUESTER,
        rejectedByUserId: APPROVER,
        rejectedAt: TS,
        rejectionNote: 'Use shared seat',
      }),
    );
    expect(state.getConnection).not.toHaveBeenCalled();
    expect(state.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'checkout.rejected',
        payload: expect.objectContaining({
          checkout_id: CHECKOUT,
          item_kind: 'license',
          item_id: LOCATION,
          client_id: CLIENT,
          rejected_by_user_id: APPROVER,
          rejected_at: TS,
          rejection_note: 'Use shared seat',
        }),
      }),
    );
  });

  it('maps CHECKOUT_CHECKIN_REQUESTED to checkout.checkin_requested with the requester and time', async () => {
    mockAssetDb({ name: 'Loaner ThinkPad', asset_tag: 'MSP-009' });
    state.enqueue.mockClear();
    await checkoutWebhookSubscriber.handle(
      busEvent('CHECKOUT_CHECKIN_REQUESTED', {
        checkoutId: CHECKOUT,
        itemKind: 'asset',
        itemId: ASSET,
        assetId: ASSET,
        clientId: CLIENT,
        quantity: 1,
        holderKind: 'user',
        holderId: REQUESTER,
        holderName: 'Morgan Tech',
        source: 'manual',
        checkinRequestedByUserId: REQUESTER,
        checkinRequestedAt: TS,
      }),
    );
    expect(state.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'checkout.checkin_requested',
        payload: expect.objectContaining({
          checkout_id: CHECKOUT,
          asset_id: ASSET,
          client_id: CLIENT,
          holder_kind: 'user',
          holder_id: REQUESTER,
          checkin_requested_by_user_id: REQUESTER,
          checkin_requested_at: TS,
        }),
      }),
    );
  });

  it('maps CHECKOUT_ACCEPTED and CHECKOUT_DECLINED to checkout.accepted / checkout.declined without signer email or hash', async () => {
    mockAssetDb({ name: 'Loaner ThinkPad', asset_tag: 'MSP-009' });
    state.enqueue.mockClear();
    const base = {
      checkoutId: CHECKOUT,
      itemKind: 'asset',
      itemId: ASSET,
      assetId: ASSET,
      clientId: CLIENT,
      holderKind: 'contact',
      holderId: REQUESTER,
      acceptanceRequestId: '44444444-4444-4444-8444-444444444444',
      method: 'msp_marked',
    };
    await checkoutWebhookSubscriber.handle(
      busEvent('CHECKOUT_ACCEPTED', {
        ...base,
        signerName: 'Morgan Tech',
        signerEmail: 'morgan@example.com',
        agreementHash: 'abc',
        acceptedAt: TS,
      }),
    );
    await checkoutWebhookSubscriber.handle(
      busEvent('CHECKOUT_DECLINED', { ...base, method: 'email_link', comment: 'Not mine', declinedAt: TS }),
    );
    const calls = state.enqueue.mock.calls.map((c: any[]) => c[0]);
    const accepted = calls.find((c: any) => c.eventType === 'checkout.accepted');
    const declined = calls.find((c: any) => c.eventType === 'checkout.declined');
    expect(accepted.payload).toMatchObject({
      checkout_id: CHECKOUT, asset_id: ASSET, client_id: CLIENT, method: 'msp_marked',
      signer_name: 'Morgan Tech', accepted_at: TS, acceptance_state: 'accepted',
    });
    expect(accepted.payload).not.toHaveProperty('signer_email');
    expect(accepted.payload).not.toHaveProperty('agreement_hash');
    expect(declined.payload).toMatchObject({
      checkout_id: CHECKOUT, method: 'email_link', declined_at: TS, acceptance_state: 'declined',
    });
    expect(declined.payload).not.toHaveProperty('comment');
  });
});
