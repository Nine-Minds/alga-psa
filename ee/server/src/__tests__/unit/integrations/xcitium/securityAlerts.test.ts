import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchXcitiumSecurityAlertEvents } from '../../../../lib/integrations/xcitium/securityAlerts';
import { processXcitiumSecurityAlerts } from '../../../../lib/integrations/xcitium/alertIngestion';
import { processRmmAlertEvent } from '@alga-psa/shared/rmm/alerts/processRmmAlertEvent';

vi.mock('@alga-psa/shared/rmm/alerts/processRmmAlertEvent', () => ({ processRmmAlertEvent: vi.fn() }));
const scope = { tenantId: 'tenant-a', integrationId: 'integration-a', securityCustomerId: 'security-customer',
  endpointManagerCompanyId: '42', observedAt: '2026-12-02T12:00:00.000Z', fromTime: 1793520000000 };
const row = { id: 'alert-1', customer_id: scope.securityCustomerId, endpoint_id: 123, status: 1,
  component: 1, alert_name: 'Synthetic detection', device: 'SYNTHETIC-PC', data: { score: 9, event: { secret: 'never store' } } };
const page = (items: any[] = [row], next: any = {}) => ({ result: { items, next_key: next, prev_key: {} } });
const reader = () => ({ getActiveCustomerInfo: vi.fn().mockResolvedValue({ result: { id: scope.securityCustomerId } }),
  listAlerts: vi.fn().mockResolvedValue(page()) });
beforeEach(() => vi.clearAllMocks());

describe('Xcitium security alerts', () => {
  it('maps New and Closed to shared triggers/resets without assuming device IDs match', async () => {
    const api = reader(); api.listAlerts.mockResolvedValue(page([row, { ...row, id: 'closed', status: 3 }]));
    const events = await fetchXcitiumSecurityAlertEvents(api, scope);
    expect(events.map(e => e.kind)).toEqual(['triggered', 'reset']);
    expect(events[0]).toMatchObject({ sourceType: 'av', severity: 'critical', externalOrganizationId: '42',
      occurredAt: scope.observedAt, alertClass: 'Antivirus' });
    expect(events[0].externalDeviceId).toBeUndefined();
    expect(events[0].raw).toEqual({ securityCustomerId: scope.securityCustomerId, securityEndpointId: '123', component: 1, score: 9, status: 1 });
    expect(JSON.stringify(events)).not.toContain('never store');
    expect(api.listAlerts.mock.calls[0][0].filters.status).toBeNull();
  });
  it('keeps identity stable across closure and reopening', async () => {
    const api = reader();
    const open = (await fetchXcitiumSecurityAlertEvents(api, scope))[0];
    api.listAlerts.mockResolvedValue(page([{ ...row, status: 3 }]));
    const closed = (await fetchXcitiumSecurityAlertEvents(api, scope))[0];
    api.listAlerts.mockResolvedValue(page());
    const reopened = (await fetchXcitiumSecurityAlertEvents(api, scope))[0];
    expect(open.externalAlertId).toBe(closed.externalAlertId);
    expect(closed.externalAlertId).toBe(reopened.externalAlertId);
    expect(reopened.kind).toBe('triggered');
  });
  it('walks cursors even on short pages and rechecks customer scope', async () => {
    const api = reader();
    api.listAlerts.mockResolvedValueOnce(page([row], { id: 'cursor-1' }))
      .mockResolvedValueOnce(page([{ ...row, id: 'alert-2', status: 3 }]));
    expect(await fetchXcitiumSecurityAlertEvents(api, scope)).toHaveLength(2);
    expect(api.listAlerts).toHaveBeenNthCalledWith(2, expect.objectContaining({ next_key: { id: 'cursor-1' }, is_next: true }));
    expect(api.getActiveCustomerInfo).toHaveBeenCalledTimes(2);
  });
  it.each([0, 2, 4, '3', null])('rejects unverified status %s', async status => {
    const api = reader(); api.listAlerts.mockResolvedValue(page([{ ...row, status }]));
    await expect(fetchXcitiumSecurityAlertEvents(api, scope)).rejects.toThrow('invalid security alert');
  });
  it.each([0, 7, 256])('rejects unknown component %s', async component => {
    const api = reader(); api.listAlerts.mockResolvedValue(page([{ ...row, component }]));
    await expect(fetchXcitiumSecurityAlertEvents(api, scope)).rejects.toThrow();
  });
  it.each([[0, 'none'], [1, 'minor'], [4, 'moderate'], [7, 'major'], [9, 'critical']])('maps score %s with the local severity policy', async (score, severity) => {
    const api = reader(); api.listAlerts.mockResolvedValue(page([{ ...row, data: { score }, component: 255 }]));
    expect((await fetchXcitiumSecurityAlertEvents(api, scope))[0]).toMatchObject({ severity, alertClass: 'EXDR', sourceType: 'xcitium_security' });
  });
  it('does not infer resolution from an empty list', async () => {
    const api = reader(); api.listAlerts.mockResolvedValue(page([]));
    expect(await fetchXcitiumSecurityAlertEvents(api, scope)).toEqual([]);
  });
  it('rejects another active customer before fetching', async () => {
    const api = reader(); api.getActiveCustomerInfo.mockResolvedValue({ result: { id: 'other' } });
    await expect(fetchXcitiumSecurityAlertEvents(api, scope)).rejects.toThrow('customer changed');
    expect(api.listAlerts).not.toHaveBeenCalled();
  });
  it('rejects customer changes after paging, including empty responses', async () => {
    const api = reader(); api.listAlerts.mockResolvedValue(page([]));
    api.getActiveCustomerInfo.mockResolvedValueOnce({ result: { id: scope.securityCustomerId } }).mockResolvedValueOnce({ result: { id: 'other' } });
    await expect(fetchXcitiumSecurityAlertEvents(api, scope)).rejects.toThrow('customer changed');
  });
  it.each(['foreign', 'duplicate', 'failed-page', 'repeated-cursor', 'missing-cursor', 'empty-with-cursor'])('processes no events when a later page is %s', async failure => {
    const api = reader(); api.listAlerts.mockResolvedValueOnce(page([row], { id: 'cursor-1' }));
    if (failure === 'failed-page') api.listAlerts.mockRejectedValueOnce(new Error('Authorization: secret'));
    else if (failure === 'missing-cursor') api.listAlerts.mockResolvedValueOnce({ result: { items: [] } });
    else if (failure === 'empty-with-cursor') api.listAlerts.mockResolvedValueOnce(page([], { id: 'cursor-2' }));
    else api.listAlerts.mockResolvedValueOnce(page([{ ...row, id: failure === 'duplicate' ? row.id : 'alert-2',
      customer_id: failure === 'foreign' ? 'other' : row.customer_id }], failure === 'repeated-cursor' ? { id: 'cursor-1' } : {}));
    const error = await processXcitiumSecurityAlerts({} as any, api, scope).catch(error => error);
    expect(error).toBeInstanceOf(Error);
    expect(error.message).not.toContain('secret');
    expect(processRmmAlertEvent).not.toHaveBeenCalled();
  });
  it('submits a complete batch to shared ticket processing', async () => {
    const api = reader(); api.listAlerts.mockResolvedValue(page([{ ...row, status: 3 }]));
    await processXcitiumSecurityAlerts({} as any, api, scope);
    expect(processRmmAlertEvent).toHaveBeenCalledWith({}, expect.objectContaining({ kind: 'reset', provider: 'xcitium' }));
  });
  it('rejects a future polling window before reading', async () => {
    const api = reader();
    await expect(fetchXcitiumSecurityAlertEvents(api, { ...scope, fromTime: Date.parse(scope.observedAt) + 1 })).rejects.toThrow('window');
    expect(api.getActiveCustomerInfo).not.toHaveBeenCalled();
  });
});
