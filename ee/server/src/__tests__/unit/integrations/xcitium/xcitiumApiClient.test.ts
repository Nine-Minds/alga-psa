import { beforeEach, describe, expect, it, vi } from 'vitest';
import axios from 'axios';
import { XcitiumApiClient, normalizeXcitiumUrl } from '../../../../lib/integrations/xcitium/xcitiumApiClient';

vi.mock('axios', () => ({ default: { create: vi.fn(), isAxiosError: (error: any) => error.isAxiosError === true } }));
const request = vi.fn();
const host = 'example-msp.itsm-us1.comodo.com';
const makeClient = () => new XcitiumApiClient({ instanceUrl: host, token: 'synthetic-test-token' });
const device = { id: 10, name: 'TEST-PC', company: { id: 1 }, mdm_token: 'must-not-be-stored', active_components_html: '<script>bad</script>' };
const inventory = (data: unknown[] = [device]) => ({ data: { data, pagination: { currentPage: 0, pageSize: 200, pageCount: data.length ? 1 : 0, offset: 0, itemCount: data.length } } });

beforeEach(() => { vi.clearAllMocks(); request.mockReset(); vi.mocked(axios.create).mockReturnValue({ request } as any); });
describe('Xcitium inventory client', () => {
  it('retains and normalizes the documented UUID for device identity verification', async () => {
    request.mockResolvedValue(inventory([{ ...device, uuid: '{ABCDEF12-ABCD-4BCD-8BCD-ABCDEF123456}' }]));
    expect((await makeClient().listDevices(1))[0].uuid).toBe('abcdef12-abcd-4bcd-8bcd-abcdef123456');
  });
  it.each(['http://'+host, 'https://'+host+'/path', 'https://'+host+'?key=x', 'https://'+host+'#x',
    'https://user:pass@'+host, 'https://'+host+':444', 'https://127.0.0.1', 'https://'+host+'.evil.example', 'https://comodo.com'])('rejects unsafe host %s before creating a client', host => {
    expect(() => new XcitiumApiClient({ instanceUrl: host, token: 'test' })).toThrow();
    expect(axios.create).not.toHaveBeenCalled();
  });
  it('uses the verified staff-token authentication type, normalizes the host, and disables redirects', () => {
    expect(normalizeXcitiumUrl(host)).toBe(`https://${host}`);
    makeClient();
    expect(axios.create).toHaveBeenCalledWith(expect.objectContaining({ maxRedirects: 0, timeout: 30000,
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest', 'x-auth-type': '2', 'x-auth-token': 'synthetic-test-token' } }));
  });
  it('walks documented company pages', async () => {
    request.mockResolvedValueOnce({ data: { data: Array.from({ length: 200 }, (_, i) => ({ id: i + 1, name: `Company ${i}` })) } })
      .mockResolvedValueOnce({ data: { data: [{ id: 201, name: 'Last company' }] } });
    expect(await makeClient().listCompanies()).toHaveLength(201);
    expect(request).toHaveBeenLastCalledWith(expect.objectContaining({ url: '/company', params: { page: 2, 'page-size': 200 } }));
  });
  it('rejects repeating pages instead of looping or returning partial inventory', async () => {
    request.mockResolvedValue({ data: { data: Array.from({ length: 200 }, (_, i) => ({ id: i + 1, name: 'Company' })) } });
    await expect(makeClient().listCompanies()).rejects.toThrow('repeated');
    expect(request).toHaveBeenCalledTimes(2);
  });
  it.each([{}, { data: null }, { data: [{ id: 1 }] }, { data: [{ id: '1', name: 'Wrong ID type' }] }])('rejects malformed company payloads', async body => {
    request.mockResolvedValue({ data: body });
    await expect(makeClient().listCompanies()).rejects.toThrow('invalid company');
  });
  it('reads one selected company and strips enrollment secrets and HTML', async () => {
    request.mockResolvedValue(inventory());
    expect(await makeClient().listDevices(1)).toEqual([{ id: 10, name: 'TEST-PC', company: { id: 1 } }]);
    expect(request).toHaveBeenCalledWith(expect.objectContaining({ method: 'POST', url: '/device/load',
      data: { search: { sort: { id: 'desc' }, attributes: { company_id: { value: 1, type: 'eq:int', alias: 'company.id' } }, pagination: { pageSize: 200, currentPage: 0 } } } }));
  });
  it('treats a null hardware model as unavailable without weakening device identity checks', async () => {
    request.mockResolvedValue(inventory([{ ...device, model: null }]));
    const devices = await makeClient().listDevices(1);
    expect(devices[0].model).toBeUndefined();
    expect(devices[0].id).toBe(10);
    expect(devices[0].company.id).toBe(1);
  });
  it('retains enriched inventory and drops malformed optional fields without losing a device', async () => {
    request.mockResolvedValue(inventory([{ ...device,
      hardware: { serial_number: 'SYNTHETIC-SERIAL', system_model: 'Synthetic model', processor: null },
      cpu: null, ram: { total: 8192, usage_mb: 'bad' }, disks: [null, { name: 'C:', size: 1024, free: 512 }],
      net: { internal_ip_addresses: [null, '10.0.1.2'], external_ip_addresses: null },
      logged_in_user: 'HOST\\user', last_logged_at: 1700000000, os_type: 3, os_version: null,
      patches_available_count: 'many', third_party_upgradable_count: 4, patches_status: '2', third_party_patch_status: 1,
      securityClientStatus: [], formfactor: 'desktop', added_at: 1700000000, ccs_version: '12.6.0',
      is_ces_installed: 'yes', is_edr_installed: true, active_components: { AG: 1, AV: 'bad' },
    }]));
    const [result] = await makeClient().listDevices(1);
    expect(result).toMatchObject({ id: 10, hardware: { serial_number: 'SYNTHETIC-SERIAL', system_model: 'Synthetic model' },
      ram: { total: 8192 }, disks: [{ name: 'C:', size: 1024, free: 512 }],
      net: { internal_ip_addresses: ['10.0.1.2'] }, logged_in_user: 'HOST\\user', last_logged_at: 1700000000, os_type: 3,
      third_party_upgradable_count: 4, third_party_patch_status: 1, added_at: 1700000000, ccs_version: '12.6.0',
      is_edr_installed: true, active_components: { AG: 1 } });
    expect(result.cpu).toBeUndefined(); expect(result.os_version).toBeUndefined();
    expect(result.ram?.usage_mb).toBeUndefined(); expect(result.hardware?.processor).toBeUndefined();
    // Garbage in the newer optional fields is dropped, never fatal for the device.
    expect(result.patches_available_count).toBeUndefined(); expect(result.patches_status).toBeUndefined();
    expect(result.securityClientStatus).toBeUndefined(); expect(result.formfactor).toBeUndefined();
    expect(result.is_ces_installed).toBeUndefined();
    expect(JSON.stringify(result)).not.toMatch(/must-not-be-stored|active_components_html/);
  });
  it.each([{ currentPage: 1 }, { pageCount: 2 }, { pageCount: 0 }, { offset: 1 }, { itemCount: 100 }])('rejects incomplete device inventory %s', async pagination => {
    const response = inventory(); Object.assign(response.data.pagination, pagination);
    request.mockResolvedValue(response);
    await expect(makeClient().listDevices(1)).rejects.toThrow('incomplete or changing device pagination');
  });
  it('rejects missing pagination', async () => {
    request.mockResolvedValue({ data: { data: [device] } });
    await expect(makeClient().listDevices(1)).rejects.toThrow('missing pagination');
  });
  it('reads all company pages before returning inventory, preserving the company filter', async () => {
    const first = inventory([{ ...device, id: 30 }, { ...device, id: 20 }]);
    Object.assign(first.data.pagination, { pageSize: 2, pageCount: 2, itemCount: 3 });
    const second = inventory([device]);
    Object.assign(second.data.pagination, { pageSize: 2, pageCount: 2, itemCount: 3, currentPage: 1, offset: 2 });
    request.mockResolvedValueOnce(first).mockResolvedValueOnce(second);
    expect((await makeClient().listDevices(1)).map(d => d.id)).toEqual([30, 20, 10]);
    expect(request).toHaveBeenNthCalledWith(2, expect.objectContaining({ data: { search: {
      sort: { id: 'desc' }, attributes: { company_id: { value: 1, type: 'eq:int', alias: 'company.id' } },
      pagination: { pageSize: 200, currentPage: 1 },
    } } }));
  });
  it('accepts a complete empty company response', async () => {
    request.mockResolvedValue(inventory([]));
    expect(await makeClient().listDevices(1)).toEqual([]);
    expect(request).toHaveBeenCalledTimes(1);
  });
  it.each(['duplicate', 'foreign', 'changed-count', 'missing-row', 'failed-page'])('rejects %s on a later device page', async failure => {
    const first = inventory([{ ...device, id: 30 }]);
    Object.assign(first.data.pagination, { pageSize: 1, pageCount: 2, itemCount: 2 });
    const second = inventory([{ ...device, id: failure === 'duplicate' ? 30 : 20, company: { id: failure === 'foreign' ? 2 : 1 } }]);
    Object.assign(second.data.pagination, { pageSize: 1, pageCount: 2, itemCount: failure === 'changed-count' ? 3 : 2, currentPage: 1, offset: 1 });
    if (failure === 'missing-row') second.data.data = [];
    request.mockResolvedValueOnce(first);
    if (failure === 'failed-page') request.mockRejectedValueOnce({ isAxiosError: true, response: { status: 500 } });
    else request.mockResolvedValueOnce(second);
    await expect(makeClient().listDevices(1)).rejects.toThrow();
    expect(request).toHaveBeenCalledTimes(2);
  });
  it.each([{ devices: [{ ...device, company: { id: 2 } }] }, { devices: [device, device] }])('rejects foreign-company devices and duplicate IDs', async ({ devices }) => {
    request.mockResolvedValue(inventory(devices));
    await expect(makeClient().listDevices(1)).rejects.toThrow('outside the selected company or repeated');
  });
  it.each([401, 403])('identifies the JWT format rejection without exposing the upstream message on HTTP %s', async status => {
    request.mockRejectedValue({ isAxiosError: true, response: { status, data: {
      message: 'com.auth0.jwt.exceptions.JWTDecodeException: The token was expected to have 3 parts, but got 1. SECRET CUSTOMER-DATA',
    } } });
    const error = await makeClient().listCompanies().catch(error => error);
    expect(error.message).toContain('requires a JWT access token');
    expect(error.message).not.toMatch(/SECRET|CUSTOMER-DATA|JWTDecodeException/);
    expect(request).toHaveBeenCalledTimes(1);
  });
  it.each([null, '<html>Forbidden</html>', { message: 'Forbidden' }])('does not assume every 403 is an account permission problem', async data => {
    request.mockRejectedValue({ isAxiosError: true, response: { status: 403, data } });
    await expect(makeClient().listCompanies()).rejects.toThrow('Verify the API authentication method and token permissions.');
  });
  it.each([401, 403, 429, 500, 302])('does not leak credentials or response data on HTTP %s', async status => {
    request.mockRejectedValue({ isAxiosError: true, response: { status, data: 'CUSTOMER-DATA' }, config: { token: 'SECRET' } });
    const error = await makeClient().listCompanies().catch(error => error);
    expect(error).toBeInstanceOf(Error);
    expect(JSON.stringify(error)).not.toMatch(/SECRET|CUSTOMER-DATA/);
    expect(error.message).not.toMatch(/SECRET|CUSTOMER-DATA/);
    expect(request).toHaveBeenCalledTimes(1);
  });
});

describe('Xcitium remote link generation', () => {
  const selection = { id: 10, uuid: 'abcdef12-abcd-4bcd-8bcd-abcdef123456' };
  const remoteDevice = { ...device, uuid: selection.uuid };
  it.each(['crc', 'crcc'])('returns a fresh %s link for only the verified device', async scheme => {
    request.mockResolvedValueOnce(inventory([remoteDevice])).mockResolvedValueOnce({ data: {
      'must-not-be-stored': { status: 1, message: `${scheme}://synthetic-session` },
    } });
    await expect(makeClient().getRemoteControlUrl(1, selection)).resolves.toBe(`${scheme}://synthetic-session`);
    expect(request).toHaveBeenLastCalledWith(expect.objectContaining({ url: '/web-rtc/remote-control', method: 'POST', data: { mdmTokens: ['must-not-be-stored'] } }));
  });
  it.each([
    { uuid: '11111111-1111-4111-8111-111111111111' }, { is_deleted: true }, { mdm_token: null }, { company: { id: 2 } },
  ])('does not generate a link for an unverified or unavailable device', async patch => {
    request.mockResolvedValueOnce(inventory([{ ...remoteDevice, ...patch }]));
    await expect(makeClient().getRemoteControlUrl(1, selection)).rejects.toThrow();
    expect(request).toHaveBeenCalledTimes(1);
  });
  it.each(['javascript:alert(1)', 'https://example.test/', 'file:///tmp/test', 'crcc://bad\nvalue', 'crcc://'])('rejects unsafe launch URLs', async link => {
    request.mockResolvedValueOnce(inventory([remoteDevice])).mockResolvedValueOnce({ data: {
      'must-not-be-stored': { status: 1, message: link },
    } });
    await expect(makeClient().getRemoteControlUrl(1, selection)).rejects.toThrow('unsupported remote-control link');
  });
  it.each([2, 3, 4, 5, 6, 7, 99])('reports status %s without leaking the enrollment token or upstream message', async status => {
    request.mockResolvedValueOnce(inventory([remoteDevice])).mockResolvedValueOnce({ data: {
      'must-not-be-stored': { status, message: 'secret-upstream-message' },
    } });
    await expect(makeClient().getRemoteControlUrl(1, selection)).rejects.toThrow();
  });
});

it('retains the readable OS name separately from its numeric build', async () => {
  request.mockResolvedValue(inventory([{ ...device, os_name: 'Microsoft Windows 11 Pro (x64)', os_version: '10.0.26200' }]));
  expect((await makeClient().listDevices(1))[0]).toMatchObject({ os_name: 'Microsoft Windows 11 Pro (x64)', os_version: '10.0.26200' });
});

describe('Xcitium monitor states', () => {
  const row = (id: number, status = 'OFF', lastHitTime = 0) => ({ monitoring: { id, name: `Monitor ${id}`, link: '/monitoring/list' },
    status, lastHitTime, lastUpdateTime: 1796763918, hitCounters: { last24h: 0 } });
  const page = (data: unknown[], count = data.length, offset = 0) => ({ data: { $I: { data, pagination: { limit: 100, offset, count } } } });

  it('reads every monitor of a device from the regional v2 gateway', async () => {
    request.mockResolvedValue(page([row(74, 'ON', 1796770785), row(75)]));
    expect(await makeClient().listMonitorStates(969)).toEqual([
      { monitorId: 74, name: 'Monitor 74', status: 'ON', lastHitAt: 1796770785, lastUpdatedAt: 1796763918 },
      { monitorId: 75, name: 'Monitor 75', status: 'OFF', lastHitAt: null, lastUpdatedAt: 1796763918 },
    ]);
    expect(request).toHaveBeenCalledWith(expect.objectContaining({ method: 'POST', url: '/monitors/logs-by-device/969',
      data: expect.objectContaining({ $S: { pagination: { limit: 100, offset: 0 } } }) }));
  });
  it('walks pages until the reported total is reached', async () => {
    request.mockResolvedValueOnce(page(Array.from({ length: 100 }, (_, i) => row(i + 1)), 101))
      .mockResolvedValueOnce(page([row(101)], 101, 100));
    expect(await makeClient().listMonitorStates(969)).toHaveLength(101);
    expect(request).toHaveBeenLastCalledWith(expect.objectContaining({ data: expect.objectContaining({ $S: { pagination: { limit: 100, offset: 100 } } }) }));
  });
  it.each([
    ['a malformed body', { data: { $I: { data: [{ status: 'ON' }], pagination: { limit: 100, offset: 0, count: 1 } } } }, 'invalid monitor data'],
    ['a short page', page([row(74)], 2), 'incomplete or changing'],
    ['a repeated monitor', page([row(74), row(74)]), 'repeated a monitor'],
  ])('rejects %s instead of returning a partial listing', async (_name, body, message) => {
    request.mockResolvedValue(body);
    await expect(makeClient().listMonitorStates(969)).rejects.toThrow(message);
  });
  it('reports an unreadable listing without exposing the transport error', async () => {
    request.mockRejectedValue(Object.assign(new Error('secret-bearing axios error'), { isAxiosError: true, response: { status: 500 } }));
    await expect(makeClient().listMonitorStates(969)).rejects.toThrow('Unable to read Xcitium monitor data.');
    await expect(makeClient().listMonitorStates(0)).rejects.toThrow('Invalid Xcitium device ID.');
  });
  it('returns the newest ON description and tolerates a missing or malformed log', async () => {
    request.mockResolvedValueOnce({ data: { $I: { data: [
      { data: 'old trigger', status: 'ON', time: 10 }, { data: ' RAM Monitor : usage is 24% ', status: 'ON', time: 30 },
      { data: 'recovered', status: 'OFF', time: 40 },
    ] } } });
    expect(await makeClient().getMonitorTriggerDetail(969, 74)).toBe('RAM Monitor : usage is 24%');
    expect(request).toHaveBeenCalledWith(expect.objectContaining({ url: '/monitors/execution-log-details',
      data: expect.objectContaining({ $S: { pagination: { limit: 20, offset: 0 }, attributes: { monitorSetId: 74, deviceId: 969 } } }) }));
    request.mockResolvedValueOnce({ data: { unexpected: true } });
    expect(await makeClient().getMonitorTriggerDetail(969, 74)).toBeNull();
  });
});

describe('Xcitium device summary and security status', () => {
  const selection = { id: 969, uuid: 'abcdef12-abcd-4bcd-8bcd-abcdef123456' };
  const summary = (fields: Record<string, unknown> = {}) => ({ data: { $I: { id: 969, 'uuid ': selection.uuid, os: { type: 3 },
    is_requires_reboot: true, uptime: '173148472', last_reboot: { time: 1796070200, reason: '  Synthetic restart  ' }, ...fields } } });
  const ccs = (row: Record<string, unknown> = {}, count = 1, data: unknown[] = [{ name: 'SYNTHETIC', owner: 'x', av_installation_status: true,
    av_status: 1, fw_status: 2, containment_status: 4, av_db_state: 6, malware_status: 2, scan_state: 7, scan_date: 1796070200, ...row }]) =>
    ({ data: { $I: { data, pagination: { limit: 1, offset: 0, count } } } });

  it('reads reboot facts from the identity-verified summary and ignores the vendor uptime', async () => {
    request.mockResolvedValue(summary());
    expect(await makeClient().getDeviceSummary(selection)).toEqual({ id: 969, uuid: selection.uuid, osType: 3,
      rebootRequired: true, lastRebootAt: new Date(1796070200 * 1000).toISOString(), lastRebootReason: 'Synthetic restart' });
    expect(request).toHaveBeenCalledWith(expect.objectContaining({ method: 'GET', url: '/devices/969/summary' }));
  });
  it('drops malformed reboot fields without weakening the identity check', async () => {
    request.mockResolvedValue(summary({ is_requires_reboot: 'yes', last_reboot: { time: 'soon', reason: 'x'.repeat(900) } }));
    const result = await makeClient().getDeviceSummary(selection);
    expect(result).toMatchObject({ rebootRequired: undefined, lastRebootAt: undefined });
    expect(result.lastRebootReason).toHaveLength(500);
    request.mockResolvedValue(summary({ last_reboot: null, is_requires_reboot: undefined }));
    expect(await makeClient().getDeviceSummary(selection)).toMatchObject({ rebootRequired: undefined, lastRebootAt: undefined, lastRebootReason: undefined });
  });
  it.each([
    ['another ID', summary({ id: 970 })],
    ['another UUID', summary({ 'uuid ': '11111111-1111-4111-8111-111111111111' })],
    ['conflicting UUID spellings', summary({ uuid: '11111111-1111-4111-8111-111111111111' })],
    ['a missing OS', summary({ os: undefined })],
    ['a malformed body', { data: { unexpected: true } }],
  ])('rejects a summary with %s', async (_name, body) => {
    request.mockResolvedValue(body);
    await expect(makeClient().getDeviceSummary(selection)).rejects.toThrow('identity could not be verified');
  });
  it('reports an unreadable summary without exposing the transport error', async () => {
    request.mockRejectedValue({ isAxiosError: true, response: { status: 500, data: 'CUSTOMER-DATA' } });
    const error = await makeClient().getDeviceSummary(selection).catch(error => error);
    expect(error.message).toContain('Unable to read the Xcitium device summary');
    expect(error.message).not.toMatch(/CUSTOMER-DATA/);
  });
  it('reuses a verified summary so software inventory costs no second summary request', async () => {
    request.mockResolvedValue({ data: { $I: { data: [{ id: 1, name: 'Synthetic App' }], pagination: { count: 1, limit: 200, offset: 0 } } } });
    const client = makeClient();
    expect(await client.getSoftwareInventory(selection, { id: 969, uuid: selection.uuid, osType: 3 })).toEqual([{ name: 'Synthetic App', version: undefined, publisher: undefined }]);
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith(expect.objectContaining({ method: 'POST', url: '/devices/windows/list-software-inventory/969' }));
    expect(await client.getSoftwareInventory(selection, { id: 969, uuid: selection.uuid, osType: 1 })).toBeUndefined();
    await expect(client.getSoftwareInventory(selection, { id: 970, uuid: selection.uuid, osType: 3 })).rejects.toThrow('identity');
    expect(request).toHaveBeenCalledTimes(1);
  });
  const verified = { id: 969, uuid: selection.uuid, osType: 3 };
  const softwarePage = (data: unknown[], count: number, offset = 0) => ({ data: { $I: { data, pagination: { count, limit: 200, offset } } } });
  it('keeps every software row when the vendor reports catalog id 0 for most of them', async () => {
    request.mockResolvedValue(softwarePage([{ id: 21337, name: 'Browser', version: '1' }, { id: 0, name: 'Agent', vendor: 'V' },
      { id: 0, name: 'VPN', version: '7' }, { id: 0, name: 'Agent', vendor: 'V' }], 4));
    expect(await makeClient().getSoftwareInventory(selection, verified)).toEqual([
      { name: 'Browser', version: '1', publisher: undefined }, { name: 'Agent', version: undefined, publisher: 'V' },
      { name: 'VPN', version: '7', publisher: undefined }, { name: 'Agent', version: undefined, publisher: 'V' }]);
  });
  it('walks software pages and rejects a page returned twice', async () => {
    const full = (seed: number) => Array.from({ length: 200 }, (_, i) => ({ id: 0, name: `App ${seed}-${i}` }));
    request.mockResolvedValueOnce(softwarePage(full(1), 401)).mockResolvedValueOnce(softwarePage(full(2), 401, 200))
      .mockResolvedValueOnce(softwarePage([{ id: 0, name: 'Last' }], 401, 400));
    expect(await makeClient().getSoftwareInventory(selection, verified)).toHaveLength(401);
    request.mockReset();
    request.mockResolvedValueOnce(softwarePage(full(1), 401)).mockResolvedValueOnce(softwarePage(full(1), 401, 200));
    await expect(makeClient().getSoftwareInventory(selection, verified)).rejects.toThrow('repeated a software inventory page');
  });
  it('rejects a short or changing software page instead of storing a partial inventory', async () => {
    request.mockResolvedValue(softwarePage([{ id: 0, name: 'Only' }], 2));
    await expect(makeClient().getSoftwareInventory(selection, verified)).rejects.toThrow('incomplete or changing software inventory');
  });
  it('reads the summary itself when none is supplied', async () => {
    request.mockResolvedValueOnce(summary({ os: { type: 1 } }));
    expect(await makeClient().getSoftwareInventory(selection)).toBeUndefined();
    expect(request).toHaveBeenCalledTimes(1);
  });
  it('decodes one device security status with the documented code tables', async () => {
    request.mockResolvedValue(ccs());
    expect(await makeClient().getSecurityStatus(969)).toEqual({ antivirusInstalled: true, antivirus: 'active', firewall: 'not_active',
      containment: 'sandbox_with_baseline', malware: 'requires_attention', virusDb: 'empty_db', lastScanState: 'starting',
      lastScanAt: new Date(1796070200 * 1000).toISOString() });
    expect(request).toHaveBeenCalledWith(expect.objectContaining({ method: 'POST', url: '/devices/load-with-ccs-details',
      data: { $S: { pagination: { limit: 1, offset: 0 }, attributes: { id: { value: [969], type: 'in:enum' } } } } }));
  });
  it('maps unknown, malformed and missing codes to unknown instead of failing', async () => {
    request.mockResolvedValue(ccs({ av_installation_status: 'yes', av_status: 9, fw_status: '-1', containment_status: null,
      malware_status: 'bad', av_db_state: 0, scan_state: 4, scan_date: 0 }));
    expect(await makeClient().getSecurityStatus(969)).toEqual({ antivirusInstalled: undefined, antivirus: 'unknown', firewall: 'error',
      containment: 'unknown', malware: 'unknown', virusDb: 'unknown', lastScanState: 'unknown', lastScanAt: undefined });
  });
  it.each([
    ['no match', ccs({}, 0, [])],
    ['a count above one', ccs({}, 2)],
    ['a count without a row', ccs({}, 1, [])],
    ['a non-object row', ccs({}, 1, ['row'])],
    ['missing pagination', { data: { $I: { data: [{ av_status: 1 }] } } }],
    ['a malformed body', { data: '<html>' }],
  ])('rejects %s instead of guessing', async (_name, body) => {
    request.mockResolvedValue(body);
    await expect(makeClient().getSecurityStatus(969)).rejects.toThrow('exactly one security status');
  });
  it('rejects an invalid ID before any request and hides transport errors', async () => {
    await expect(makeClient().getSecurityStatus(0)).rejects.toThrow('Invalid Xcitium device ID.');
    expect(request).not.toHaveBeenCalled();
    request.mockRejectedValue({ isAxiosError: true, response: { status: 403, data: 'CUSTOMER-DATA' } });
    await expect(makeClient().getSecurityStatus(969)).rejects.toThrow('Unable to read Xcitium security status');
  });
});
