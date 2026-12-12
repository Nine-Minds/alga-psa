import { beforeEach, describe, expect, it, vi } from 'vitest';

const TENANT = '11111111-1111-4111-8111-111111111111';
const WEBHOOK = '22222222-2222-4222-8222-222222222222';

vi.mock('server/src/lib/eventBus/publishers', () => ({
  publishWorkflowEvent: vi.fn(async () => undefined),
  publishEvent: vi.fn(async () => undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));

const insert = vi.hoisted(() => vi.fn());
const getById = vi.hoisted(() => vi.fn());
const update = vi.hoisted(() => vi.fn());
const countDeliveries = vi.hoisted(() => vi.fn(async () => 0));
vi.mock('@/lib/webhooks/webhookModel', async (orig) => {
  const actual: any = await orig();
  return { ...actual, webhookModel: { ...actual.webhookModel, insert, getById, update, countDeliveries } };
});

const row = (overrides: Record<string, unknown> = {}) => ({
  webhookId: WEBHOOK,
  tenant: TENANT,
  name: 'Hook',
  url: 'https://example.test/hook',
  method: 'POST',
  eventTypes: ['ticket.updated'],
  eventFilter: null as Record<string, unknown> | null,
  isActive: true,
  verifySsl: true,
  totalDeliveries: 0,
  successfulDeliveries: 0,
  failedDeliveries: 0,
  ...overrides,
});

async function makeService(stored: Record<string, unknown> = {}) {
  const { WebhookService } = await import('../../../lib/api/services/WebhookService');
  getById.mockResolvedValue(row(stored));
  insert.mockImplementation(async (input: any) => row({ eventTypes: input.eventTypes, eventFilter: input.eventFilter }));
  update.mockImplementation(async (_id: string, _tenant: string, input: any) => row({ ...stored, ...input }));
  const service: any = new WebhookService(
    { publish: vi.fn(async () => undefined) } as any,
    { log: vi.fn(async () => undefined) } as any,
  );
  vi.spyOn(service, 'validateWebhookUrl').mockResolvedValue(undefined);
  return service;
}

const createBody = (eventTypes: string[], eventFilter?: Record<string, unknown>) => ({
  name: 'Hook',
  url: 'https://example.test/hook',
  method: 'POST',
  event_types: eventTypes,
  ...(eventFilter ? { event_filter: eventFilter } : {}),
});

describe('WebhookService event_filter.entity_types validation', () => {
  beforeEach(() => {
    insert.mockReset();
    getById.mockReset();
    update.mockReset();
  });

  it('create rejects an entity no subscribed event type produces', async () => {
    const service = await makeService();
    await expect(
      service.createWebhook(createBody(['ticket.updated'], { entity_types: ['project'] }), TENANT, 'user-1'),
    ).rejects.toThrow(/entity_types .*project.* is not produced by any subscribed event type/);
    expect(insert).not.toHaveBeenCalled();
  });

  it('create rejects a partially unsubscribed entity list', async () => {
    const service = await makeService();
    await expect(
      service.createWebhook(
        createBody(['ticket.updated', 'client.created'], { entity_types: ['ticket', 'quote'] }),
        TENANT,
        'user-1',
      ),
    ).rejects.toThrow(/quote/);
    expect(insert).not.toHaveBeenCalled();
  });

  it('create accepts an entity list covered by the subscribed events', async () => {
    const service = await makeService();
    await expect(
      service.createWebhook(
        createBody(['ticket.updated', 'client.created'], { entity_types: ['ticket', 'client'] }),
        TENANT,
        'user-1',
      ),
    ).resolves.toBeDefined();
    expect(insert).toHaveBeenCalled();
  });
});

describe('WebhookService re-validates the stored filter when event_types change', () => {
  beforeEach(() => {
    insert.mockReset();
    getById.mockReset();
    update.mockReset();
  });

  it('rejects narrowing to an untaggable entity while a tags filter is stored', async () => {
    const service = await makeService({ eventTypes: ['ticket.updated', 'quote.sent'], eventFilter: { tags: ['vip'] } });
    await expect(
      service.updateWebhook(WEBHOOK, { event_types: ['quote.sent'] }, TENANT),
    ).rejects.toThrow(/event_filter\.tags requires at least one subscribed taggable entity/);
    expect(update).not.toHaveBeenCalled();
  });

  it('rejects narrowing away from a stored condition field', async () => {
    const service = await makeService({
      eventTypes: ['ticket.updated', 'quote.sent'],
      eventFilter: { conditions: [{ field: 'board_id', operator: 'equals', value: 'b-1' }] },
    });
    await expect(
      service.updateWebhook(WEBHOOK, { event_types: ['quote.sent'] }, TENANT),
    ).rejects.toThrow(/Unknown event_filter condition field "board_id"/);
    expect(update).not.toHaveBeenCalled();
  });

  it('rejects narrowing away from a stored entity_types entry', async () => {
    const service = await makeService({
      eventTypes: ['ticket.updated', 'client.created'],
      eventFilter: { entity_types: ['client'] },
    });
    await expect(
      service.updateWebhook(WEBHOOK, { event_types: ['ticket.updated'] }, TENANT),
    ).rejects.toThrow(/entity_types .*client.* is not produced by any subscribed event type/);
    expect(update).not.toHaveBeenCalled();
  });

  it('rejects a stored condition that predates the operator/value rules', async () => {
    const service = await makeService({
      eventTypes: ['ticket.updated'],
      // The old schema accepted a condition with no field; it can never be evaluated.
      eventFilter: { conditions: [{ operator: 'equals', value: 'x' }] },
    });
    await expect(
      service.updateWebhook(WEBHOOK, { event_types: ['ticket.created'] }, TENANT),
    ).rejects.toThrow(/event_filter\.conditions\[\]\.field is required/);
    expect(update).not.toHaveBeenCalled();
  });

  it('allows an event_types change the stored filter still fits', async () => {
    const service = await makeService({
      eventTypes: ['ticket.updated'],
      eventFilter: { conditions: [{ field: 'board_id', operator: 'equals', value: 'b-1' }], tags: ['vip'] },
    });
    await expect(
      service.updateWebhook(WEBHOOK, { event_types: ['ticket.updated', 'ticket.created'] }, TENANT),
    ).resolves.toBeDefined();
    expect(update).toHaveBeenCalled();
  });

  it('leaves an update that touches neither event_types nor event_filter alone', async () => {
    const service = await makeService({
      eventTypes: ['quote.sent'],
      // Stored before enforcement existed, and unevaluable now: renaming the
      // webhook or pausing it must still work.
      eventFilter: { tags: ['vip'] },
    });
    await expect(service.updateWebhook(WEBHOOK, { name: 'Renamed' }, TENANT)).resolves.toBeDefined();
    await expect(service.updateWebhook(WEBHOOK, { is_active: false }, TENANT)).resolves.toBeDefined();
  });

  it('still validates an explicitly written filter against the new event types', async () => {
    const service = await makeService({ eventTypes: ['ticket.updated'] });
    await expect(
      service.updateWebhook(
        WEBHOOK,
        { event_types: ['quote.sent'], event_filter: { tags: ['vip'] } },
        TENANT,
      ),
    ).rejects.toThrow(/event_filter\.tags/);
    expect(update).not.toHaveBeenCalled();
  });
});
