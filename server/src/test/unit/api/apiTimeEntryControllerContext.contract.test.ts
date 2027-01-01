// @vitest-environment node
/**
 * T011 (F003, F007, F008, F016, F018):
 * Every ApiTimeEntryController method (and ApiTimeSheetController approval methods)
 * must pass the exact AuthenticatedApiRequest context produced by assertManualProductAccess
 * (carrying apiKeyId and viaPrincipalUserId) to the service — never an ad-hoc { userId, user, tenant } literal.
 */
import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const state = vi.hoisted(() => ({
  keyRecord: {
    user_id: 'owner-user-1',
    tenant: '11111111-1111-4111-8111-111111111111',
    api_key_id: '22222222-2222-4222-8222-222222222222',
  },
  authContext: {
    userId: 'effective-user-1',
    viaPrincipalUserId: '33333333-3333-4333-8333-333333333333',
    user: {
      user_id: 'effective-user-1',
      tenant: '11111111-1111-4111-8111-111111111111',
      user_type: 'internal',
    },
  },
  timeEntryCalls: new Map<string, any[]>(),
  timeSheetCalls: new Map<string, any[]>(),
}));

const recordCall = (bucket: Map<string, any[]>, method: string, ctx: any) => {
  const list = bucket.get(method) ?? [];
  list.push(ctx);
  bucket.set(method, list);
};

vi.mock('@/lib/services/apiKeyServiceForApi', () => ({
  ApiKeyServiceForApi: {
    validateApiKeyForTenant: vi.fn(async () => state.keyRecord),
    validateApiKeyAnyTenant: vi.fn(async () => state.keyRecord),
  },
}));

vi.mock('@/lib/api/middleware/apiContextPermission', () => ({
  hasApiContextPermission: vi.fn(async () => true),
}));

vi.mock('@/lib/db', () => ({
  runWithTenant: vi.fn(async (_tenant: string, fn: () => Promise<any>) => fn()),
}));

vi.mock('@/lib/db/db', () => ({
  getConnection: vi.fn(async () => ({})),
}));

vi.mock('@/lib/api/middleware/apiMiddleware', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/middleware/apiMiddleware')>();
  return {
    ...actual,
    buildAuthenticatedApiContext: vi.fn(async () => state.authContext),
  };
});

vi.mock('@/lib/api/services/TimeEntryService', () => ({
  TimeEntryService: class MockTimeEntryService {
    async searchTimeEntries(_params: any, ctx: any) { recordCall(state.timeEntryCalls, 'searchTimeEntries', ctx); return { data: [], total: 0 }; }
    async getTimeEntryStatistics(_params: any, ctx: any) { recordCall(state.timeEntryCalls, 'getTimeEntryStatistics', ctx); return {}; }
    async startTimeTracking(_data: any, ctx: any) { recordCall(state.timeEntryCalls, 'startTimeTracking', ctx); return { session_id: 's1' }; }
    async stopTimeTracking(_id: string, _data: any, ctx: any) { recordCall(state.timeEntryCalls, 'stopTimeTracking', ctx); return { entry_id: 'e1' }; }
    async cancelTimeTracking(_id: string, ctx: any) { recordCall(state.timeEntryCalls, 'cancelTimeTracking', ctx); return { session_id: 's1', status: 'discarded' }; }
    async getActiveSession(_userId: string, ctx: any) { recordCall(state.timeEntryCalls, 'getActiveSession', ctx); return null; }
    async approveTimeEntries(_data: any, ctx: any) { recordCall(state.timeEntryCalls, 'approveTimeEntries', ctx); return { approved_count: 1, results: [] }; }
    async requestChanges(_data: any, ctx: any) { recordCall(state.timeEntryCalls, 'requestChanges', ctx); return []; }
    async getTimeEntryTemplates(ctx: any) { recordCall(state.timeEntryCalls, 'getTimeEntryTemplates', ctx); return []; }
    async bulkCreateTimeEntries(_data: any, ctx: any) { recordCall(state.timeEntryCalls, 'bulkCreateTimeEntries', ctx); return []; }
    async bulkUpdateTimeEntries(_data: any, ctx: any) { recordCall(state.timeEntryCalls, 'bulkUpdateTimeEntries', ctx); return []; }
    async bulkDeleteTimeEntries(_data: any, ctx: any) { recordCall(state.timeEntryCalls, 'bulkDeleteTimeEntries', ctx); return []; }
  },
}));

vi.mock('@/lib/api/restExportResponse', () => ({
  restExportResponse: vi.fn(async (_request: any, ctx: any) => { recordCall(state.timeEntryCalls, 'restExportResponse', ctx); return new Response('[]'); }),
}));

vi.mock('@/lib/api/services/TimeSheetService', () => ({
  TimeSheetService: class MockTimeSheetService {
    async approveTimeSheet(_id: string, _data: any, ctx: any) { recordCall(state.timeSheetCalls, 'approveTimeSheet', ctx); return { id: _id }; }
    async requestChanges(_id: string, _data: any, ctx: any) { recordCall(state.timeSheetCalls, 'requestChanges', ctx); return { id: _id }; }
    async bulkApprove(_data: any, ctx: any) { recordCall(state.timeSheetCalls, 'bulkApprove', ctx); return []; }
  },
}));

import { ApiTimeEntryController } from '@/lib/api/controllers/ApiTimeEntryController';
import { ApiTimeSheetController } from '@/lib/api/controllers/ApiTimeSheetController';

const UUID_A = '44444444-4444-4444-8444-444444444444';
const UUID_B = '55555555-5555-4555-8555-555555555555';

function makeRequest(url: string, init: { method?: string; body?: unknown } = {}) {
  return new NextRequest(url, {
    method: init.method ?? 'GET',
    headers: {
      'x-api-key': 'test-key',
      'x-tenant-id': state.keyRecord.tenant,
      ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
}

describe('T011: ApiTimeEntryController and ApiTimeSheetController context propagation', () => {
  const expectedContext = {
    userId: state.authContext.userId,
    viaPrincipalUserId: state.authContext.viaPrincipalUserId,
    tenant: state.keyRecord.tenant,
    user: state.authContext.user,
    apiKeyId: state.keyRecord.api_key_id,
  };

  beforeEach(() => {
    state.timeEntryCalls.clear();
    state.timeSheetCalls.clear();
  });

  it('static contract: ApiTimeEntryController never builds a literal { userId, user, tenant } context', () => {
    const repoRoot = path.resolve(__dirname, '../../../../..');
    const source = fs.readFileSync(
      path.join(repoRoot, 'server/src/lib/api/controllers/ApiTimeEntryController.ts'),
      'utf8',
    );
    expect(source).not.toMatch(/userId:\s*user\.user_id,\s*user,\s*tenant:/);
    // Only assertManualProductAccess itself constructs the context literal (carrying apiKeyId).
    const contextLiterals = source.match(/userId:\s*apiAuthContext\.userId/g) ?? [];
    expect(contextLiterals).toHaveLength(1);
    expect(source).toContain('apiKeyId: keyRecord.api_key_id');
  });

  it('passes the exact assertManualProductAccess context (with apiKeyId and viaPrincipalUserId) across every ApiTimeEntryController method', async () => {
    const controller = new ApiTimeEntryController();
    vi.spyOn(controller as any, 'assertProductApiAccess').mockResolvedValue(undefined);

    const cases: Array<{ name: string; serviceMethod: string; run: () => Promise<Response> }> = [
      {
        name: 'search',
        serviceMethod: 'searchTimeEntries',
        run: () => controller.search()(makeRequest('http://localhost/api/v1/time-entries/search?query=abc')),
      },
      {
        name: 'stats',
        serviceMethod: 'getTimeEntryStatistics',
        run: () => controller.stats()(makeRequest('http://localhost/api/v1/time-entries/stats')),
      },
      {
        name: 'export',
        serviceMethod: 'restExportResponse',
        run: () => controller.export()(makeRequest('http://localhost/api/v1/time-entries/export?format=json')),
      },
      {
        name: 'startTracking',
        serviceMethod: 'startTimeTracking',
        run: () =>
          controller.startTracking()(
            makeRequest('http://localhost/api/v1/time-entries/start-tracking', {
              method: 'POST',
              body: { work_item_type: 'ticket', work_item_id: UUID_A, service_id: UUID_B },
            }),
          ),
      },
      {
        name: 'stopTracking',
        serviceMethod: 'stopTimeTracking',
        run: () =>
          controller.stopTracking()(
            makeRequest(`http://localhost/api/v1/time-entries/stop-tracking/${UUID_A}`, {
              method: 'POST',
              body: { notes: 'done' },
            }),
          ),
      },
      {
        name: 'cancelTracking',
        serviceMethod: 'cancelTimeTracking',
        run: () =>
          controller.cancelTracking()(
            makeRequest(`http://localhost/api/v1/time-entries/cancel-tracking/${UUID_A}`, { method: 'POST' }),
          ),
      },
      {
        name: 'getActiveSession',
        serviceMethod: 'getActiveSession',
        run: () => controller.getActiveSession()(makeRequest('http://localhost/api/v1/time-entries/active-session')),
      },
      {
        name: 'approve',
        serviceMethod: 'approveTimeEntries',
        run: () =>
          controller.approve()(
            makeRequest('http://localhost/api/v1/time-entries/approve', {
              method: 'POST',
              body: { entry_ids: [UUID_A] },
            }),
          ),
      },
      {
        name: 'requestChanges',
        serviceMethod: 'requestChanges',
        run: () =>
          controller.requestChanges()(
            makeRequest('http://localhost/api/v1/time-entries/request-changes', {
              method: 'POST',
              body: { entry_ids: [UUID_A], change_reason: 'fix notes' },
            }),
          ),
      },
      {
        name: 'getTemplates',
        serviceMethod: 'getTimeEntryTemplates',
        run: () => controller.getTemplates()(makeRequest('http://localhost/api/v1/time-entries/templates')),
      },
      {
        name: 'bulkCreate',
        serviceMethod: 'bulkCreateTimeEntries',
        run: () =>
          controller.bulkCreate()(
            makeRequest('http://localhost/api/v1/time-entries/bulk', {
              method: 'POST',
              body: {
                entries: [
                  {
                    work_item_type: 'ticket',
                    work_item_id: UUID_A,
                    service_id: UUID_B,
                    start_time: '2026-01-05T09:00:00Z',
                    end_time: '2026-01-05T10:00:00Z',
                  },
                ],
              },
            }),
          ),
      },
      {
        name: 'bulkUpdate',
        serviceMethod: 'bulkUpdateTimeEntries',
        run: () =>
          controller.bulkUpdate()(
            makeRequest('http://localhost/api/v1/time-entries/bulk', {
              method: 'PUT',
              body: { entries: [{ entry_id: UUID_A, data: { notes: 'updated' } }] },
            }),
          ),
      },
      {
        name: 'bulkDelete',
        serviceMethod: 'bulkDeleteTimeEntries',
        run: () =>
          controller.bulkDelete()(
            makeRequest('http://localhost/api/v1/time-entries/bulk', {
              method: 'DELETE',
              body: { entry_ids: [UUID_A] },
            }),
          ),
      },
    ];

    for (const c of cases) {
      const res = await c.run();
      expect(res.status, `${c.name} returned ${res.status}`).toBeLessThan(400);
      const recorded = state.timeEntryCalls.get(c.serviceMethod);
      expect(recorded, `${c.name} did not call ${c.serviceMethod}`).toHaveLength(1);
      expect(recorded![0], `${c.name} context mismatch`).toEqual(expectedContext);
    }
  });

  it('passes the exact assertManualProductAccess context in ApiTimeSheetController approve, requestChanges, and bulkApprove', async () => {
    const controller = new ApiTimeSheetController();
    vi.spyOn(controller as any, 'assertProductApiAccess').mockResolvedValue(undefined);

    const approveRes = await controller.approve()(
      makeRequest(`http://localhost/api/v1/time-sheets/${UUID_A}/approve`, {
        method: 'POST',
        body: { approval_notes: 'ok' },
      }),
    );
    expect(approveRes.status).toBeLessThan(400);
    expect(state.timeSheetCalls.get('approveTimeSheet')?.[0]).toEqual(expectedContext);

    const changesRes = await controller.requestChanges()(
      makeRequest(`http://localhost/api/v1/time-sheets/${UUID_A}/request-changes`, {
        method: 'POST',
        body: { change_reason: 'missing notes' },
      }),
    );
    expect(changesRes.status).toBeLessThan(400);
    expect(state.timeSheetCalls.get('requestChanges')?.[0]).toEqual(expectedContext);

    const bulkRes = await controller.bulkApprove()(
      makeRequest('http://localhost/api/v1/time-sheets/bulk-approve', {
        method: 'POST',
        body: { time_sheet_ids: [UUID_A] },
      }),
    );
    expect(bulkRes.status).toBeLessThan(400);
    expect(state.timeSheetCalls.get('bulkApprove')?.[0]).toEqual(expectedContext);
  });
});
