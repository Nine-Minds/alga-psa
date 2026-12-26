import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mapXcitiumAlertObservation } from '../../../../lib/integrations/xcitium/alertAdapter';
import { processXcitiumAlertBatch } from '../../../../lib/integrations/xcitium/alertIngestion';
import type { NormalizedRmmAlertEvent } from '@alga-psa/shared/rmm/alerts/contracts';

const h = vi.hoisted(() => {
  const state = {
    statusIsClosed: true,
    untouched: true,
    autoResolve: true,
    alertStatus: 'active',
    afterCommit: [] as Array<{ fn: () => Promise<unknown>; label: string }>,
    updates: [] as Array<{ table: string; patch: Record<string, unknown> }>,
    inserts: [] as Array<{ table: string; row: Record<string, unknown> }>,
  };
  return { state, publishWorkflowEvent: vi.fn(async (_arg: unknown) => undefined) };
});

const TICKET_ID = 'ticket-1';
const STATUS_ID = '11111111-1111-4111-8111-111111111111';
const RULE_ID = 'rule-1';

vi.mock('@alga-psa/db', () => ({
  withTransaction: async (_knex: unknown, fn: (trx: unknown) => Promise<unknown>) => fn({}),
  registerAfterCommit: (_trx: unknown, fn: () => Promise<unknown>, label: string) => {
    h.state.afterCommit.push({ fn, label });
  },
  tenantDb: () => ({
    table: (name: string) => {
      const qb: any = {
        where: () => qb,
        forUpdate: () => qb,
        update: (patch: Record<string, unknown>) => {
          h.state.updates.push({ table: name, patch });
          if (name === 'rmm_alerts' && typeof patch.status === 'string') h.state.alertStatus = patch.status;
          // Awaited directly (row count) or chained to `.returning('*')`, as applyTicketPatch does for the ticket row.
          return {
            then: (resolve: (value: unknown) => unknown, reject?: (error: unknown) => unknown) => Promise.resolve(1).then(resolve, reject),
            returning: async () => [{ ticket_id: TICKET_ID, ...patch }],
          };
        },
        insert: async (row: Record<string, unknown>) => {
          h.state.inserts.push({ table: name, row });
        },
        first: async () => {
          switch (name) {
            case 'rmm_alerts':
              return { alert_id: 'alert-1', status: h.state.alertStatus, ticket_id: TICKET_ID, matched_rule_id: RULE_ID, asset_id: null };
            case 'tickets':
              return { ticket_id: TICKET_ID };
            case 'rmm_alert_rules':
              return {
                rule_id: RULE_ID,
                actions: { createTicket: true, autoResolveTicket: h.state.autoResolve, autoResolveStatusId: STATUS_ID },
              };
            case 'statuses':
              return { is_closed: h.state.statusIsClosed };
            default:
              return undefined;
          }
        },
      };
      return qb;
    },
  }),
}));

vi.mock('@alga-psa/event-bus/publishers', () => ({ publishWorkflowEvent: h.publishWorkflowEvent }));
vi.mock('@alga-psa/shared/rmm/alerts/untouched', () => ({ isTicketUntouched: async () => h.state.untouched }));
vi.mock('@alga-psa/shared/rmm/alerts/ticketCreator', () => ({
  addAlertInternalNote: async () => undefined,
  createTicketForAlert: async () => undefined,
  providerLabel: (p: string) => p,
}));
vi.mock('@alga-psa/shared/lib/tickets/ticketLifecycleEvents', () => ({
  captureTicketTransitionSnapshot: async () => ({}),
  publishTicketTransitionsAfterCommit: async () => [],
}));
vi.mock('@alga-psa/shared/lib/ticketStatusClock', () => ({ ticketStatusClockPatch: () => ({}) }));
vi.mock('@alga-psa/shared/lib/tickets/ticketUpdateStamp', () => ({ ticketUpdateStamp: () => ({}) }));

import { processRmmAlertEvent } from '@alga-psa/shared/rmm/alerts/processRmmAlertEvent';

const event: NormalizedRmmAlertEvent = {
  kind: 'reset',
  tenantId: 'tenant-1',
  integrationId: 'int-1',
  provider: 'xcitium',
  externalAlertId: 'ext-1',
  severity: 'critical',
  occurredAt: '2026-10-16T00:00:00.000Z',
  raw: {},
};

async function run() {
  const result = await processRmmAlertEvent({ knex: {} as any }, event);
  expect(result.outcome).toBe('resolved');
  // Nothing publishes until the transaction commits.
  expect(h.publishWorkflowEvent).not.toHaveBeenCalled();
  for (const { fn } of h.state.afterCommit) await fn();
}

describe('Xcitium explicit resolution through the shared ticket pipeline', () => {
  beforeEach(() => {
    h.state.statusIsClosed = true;
    h.state.untouched = true;
    h.state.autoResolve = true;
    h.state.alertStatus = 'active';
    h.state.afterCommit = [];
    h.state.updates = [];
    h.state.inserts = [];
    h.publishWorkflowEvent.mockClear();
  });

  it('rejects incomplete batches before touching alerts or tickets', async () => {
    await expect(processXcitiumAlertBatch({ knex: {} as any }, { tenantId: 'tenant-1', integrationId: 'int-1' },
      { complete: false, observations: [] })).rejects.toThrow('Incomplete');
    expect(h.state.updates).toEqual([]);
  });

  it('does not close tickets when a complete feed has no observations', async () => {
    expect(await processXcitiumAlertBatch({ knex: {} as any }, { tenantId: 'tenant-1', integrationId: 'int-1' },
      { complete: true, observations: [] })).toEqual([]);
    expect(h.state.updates).toEqual([]);
  });

  it('validates every observation before processing an earlier valid closure', async () => {
    await expect(processXcitiumAlertBatch({ knex: {} as any }, { tenantId: 'tenant-1', integrationId: 'int-1' },
      { complete: true, observations: [
        { id: 'alert', companyId: 'company', product: 'itdr', status: 'closed', severity: 'major', occurredAt: '2026-11-24T15:00:00Z', message: 'Synthetic' },
        { status: 'unknown' },
      ] })).rejects.toThrow('Invalid');
    expect(h.state.updates).toEqual([]);
  });

  it('emits exactly one after-commit TICKET_CLOSED (system actor, toState = target status) for a closed status', async () => {
    await run();
    expect(h.publishWorkflowEvent).toHaveBeenCalledTimes(1);
    const arg = h.publishWorkflowEvent.mock.calls[0][0] as any;
    expect(arg.eventType).toBe('TICKET_CLOSED');
    expect(arg.payload.ticketId).toBe(TICKET_ID);
    expect(arg.ctx.actor).toEqual({ actorType: 'SYSTEM' });
    expect(arg.ctx.tenantId).toBe('tenant-1');
    expect(arg.toState).toBe(STATUS_ID);
    expect(h.state.updates.some((u) => u.table === 'rmm_alerts' && u.patch.status === 'auto_resolved')).toBe(true);
  });

  it('emits no TICKET_CLOSED when the target status is not closed', async () => {
    h.state.statusIsClosed = false;
    await run();
    expect(h.state.afterCommit).toHaveLength(0);
    expect(h.publishWorkflowEvent).not.toHaveBeenCalled();
  });

  it('skips a repeated reset without closing or publishing the ticket twice', async () => {
    await run();
    expect(h.state.alertStatus).toBe('auto_resolved');
    const updatesAfterReset = [...h.state.updates];
    const hooksAfterReset = [...h.state.afterCommit];

    const result = await processRmmAlertEvent({ knex: {} as any }, event);

    expect(result).toMatchObject({ outcome: 'skipped', alertId: 'alert-1' });
    expect(h.state.updates).toEqual(updatesAfterReset);
    expect(h.state.afterCommit).toEqual(hooksAfterReset);
    expect(h.publishWorkflowEvent).toHaveBeenCalledTimes(1);
  });
  it.each(['rmm', 'av', 'edr', 'itdr'])('closes the linked ticket for explicit %s resolution or closure', async product => {
    for (const status of ['resolved', 'closed']) {
      h.state.alertStatus = 'active';
      h.state.updates = [];
      const normalized = mapXcitiumAlertObservation({
        id: 'synthetic-alert', companyId: 'synthetic-company', product, status,
        severity: 'major', occurredAt: '2026-11-24T15:00:00Z', message: 'Synthetic alert',
      }, { tenantId: 'tenant-1', integrationId: 'int-1' });
      await processRmmAlertEvent({ knex: {} as any }, normalized);
      expect(h.state.updates.some(u => u.table === 'tickets' && u.patch.status_id === STATUS_ID)).toBe(true);
    }
  });

  it('resolves the alert without closing a ticket a technician has changed', async () => {
    h.state.untouched = false;
    await run();
    expect(h.state.updates.some(u => u.table === 'tickets')).toBe(false);
  });

  it('respects rules with automatic ticket closure disabled', async () => {
    h.state.autoResolve = false;
    await run();
    expect(h.state.updates.some(u => u.table === 'tickets')).toBe(false);
  });

});
