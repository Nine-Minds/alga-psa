import { beforeEach, describe, expect, it, vi } from 'vitest';

const { locals, outcomes, processRmmAlertEvent } = vi.hoisted(() => {
  const locals = [{
    external_alert_id: 'datto-open-1',
    status: 'active',
    metadata: { __alga_ingest_source: 'reconciliation' },
  }];
  /** What the pipeline reports back for a triggered event. */
  const outcomes = { triggered: 'ticket_created' };
  const processRmmAlertEvent = vi.fn(async (_ctx: any, event: any, _options?: any) => {
    if (event.kind === 'reset') {
      const alert = locals.find((row) => row.external_alert_id === event.externalAlertId);
      if (alert) alert.status = 'resolved';
      return { outcome: 'resolved', warnings: [] };
    }
    return { outcome: outcomes.triggered, warnings: [] };
  });
  return { locals, outcomes, processRmmAlertEvent };
});
vi.mock('./processRmmAlertEvent', () => ({ processRmmAlertEvent }));
vi.mock('@alga-psa/db', () => ({
  tenantDb: () => ({
    table: (tableName: string) => {
      const query = {
        where() { return this; },
        whereIn() { return this; },
        select: async () => tableName === 'rmm_alerts' ? locals : [],
      };
      return query;
    },
  }),
}));

import { registerRmmAlertFetcher, runRmmAlertReconciliation } from './reconciliation';

describe('active alert snapshot held IDs', () => {
  beforeEach(() => {
    processRmmAlertEvent.mockClear();
    locals[0].status = 'active';
    outcomes.triggered = 'ticket_created';
  });

  it('keeps a held native-feed alert open when its site is unmapped or muted', async () => {
    registerRmmAlertFetcher('datto', {
      async fetchActiveAlerts() { return []; },
      async fetchActiveAlertSnapshot() { return { events: [], heldExternalAlertIds: ['datto-open-1'] }; },
    });
    const result = await runRmmAlertReconciliation(
      { knex: {} as any },
      { tenantId: 'tenant-a', integrationId: 'integration-a', provider: 'datto' },
    );
    expect(result.resetsSynthesized).toBe(0);
    expect(processRmmAlertEvent).not.toHaveBeenCalled();
    expect(locals[0].status).toBe('active');
  });

  it('resets poller alerts absent from a successful native snapshot', async () => {
    registerRmmAlertFetcher('native-test', {
      async fetchActiveAlerts() { return []; },
      async fetchActiveAlertSnapshot() { return { events: [], heldExternalAlertIds: [] }; },
    });
    const result = await runRmmAlertReconciliation(
      { knex: {} as any },
      { tenantId: 'tenant-a', integrationId: 'integration-a', provider: 'native-test' },
    );
    expect(result.resetsSynthesized).toBe(1);
    expect(processRmmAlertEvent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ kind: 'reset', externalAlertId: 'datto-open-1' }),
    );
    expect(locals[0].status).toBe('resolved');
  });
});

describe('reconciliation outcome counts', () => {
  const event = (id: string, kind: 'triggered' | 'reset') => ({
    tenantId: 'tenant-a', integrationId: 'integration-a', provider: 'counts-test',
    kind, externalAlertId: id, severity: 'major', occurredAt: '2026-12-05T00:00:00.000Z', raw: {},
  });
  const triggered = (id: string) => event(id, 'triggered');
  const fetchArgs: Array<Record<string, unknown>> = [];

  beforeEach(() => {
    processRmmAlertEvent.mockClear();
    fetchArgs.length = 0;
    locals[0].status = 'active';
    registerRmmAlertFetcher('counts-test', {
      async fetchActiveAlerts() { return []; },
      async fetchActiveAlertSnapshot(args: any) {
        fetchArgs.push(args);
        return { events: [triggered('counts-1'), triggered('counts-2')] as any, heldExternalAlertIds: [] };
      },
    });
  });

  it('counts the alerts a rule ticketed', async () => {
    outcomes.triggered = 'ticket_created';
    const result = await runRmmAlertReconciliation(
      { knex: {} as any },
      { tenantId: 'tenant-a', integrationId: 'integration-a', provider: 'counts-test' },
    );
    expect(result).toMatchObject({ ingested: 2, ticketed: 2, recordedWithoutTicket: 0 });
    expect(fetchArgs[0]).toMatchObject({ retryUnticketed: false });
  });

  it('counts an alert no rule ticketed apart, and carries the retry to both seams', async () => {
    outcomes.triggered = 'recorded_only';
    const result = await runRmmAlertReconciliation(
      { knex: {} as any },
      { tenantId: 'tenant-a', integrationId: 'integration-a', provider: 'counts-test', retryUnticketed: true },
    );
    expect(result).toMatchObject({ ingested: 2, ticketed: 0, recordedWithoutTicket: 2 });
    // The fetcher needs it to re-offer; the pipeline needs it to stop treating
    // the live row as a settled redelivery.
    expect(fetchArgs[0]).toMatchObject({ retryUnticketed: true });
    expect(processRmmAlertEvent.mock.calls[0][2]).toMatchObject({ reprocessSuppressed: true, retryUnticketed: true });
  });

  it('counts recovery reported as a reset event, which never reaches the stale pass', async () => {
    // How a condition-derived fetcher reports recovery: an explicit reset in
    // its own events, with the still-firing alerts held back. Counting only
    // the stale pass would report zero resolved for every such provider.
    registerRmmAlertFetcher('counts-test', {
      async fetchActiveAlerts() { return []; },
      async fetchActiveAlertSnapshot() {
        return { events: [event('counts-1', 'reset'), event('counts-2', 'reset')] as any, heldExternalAlertIds: ['datto-open-1'] };
      },
    });
    const result = await runRmmAlertReconciliation(
      { knex: {} as any },
      { tenantId: 'tenant-a', integrationId: 'integration-a', provider: 'counts-test' },
    );
    expect(result).toMatchObject({ resolved: 2, resetsSynthesized: 0, ticketed: 0, recordedWithoutTicket: 0 });
  });
});
