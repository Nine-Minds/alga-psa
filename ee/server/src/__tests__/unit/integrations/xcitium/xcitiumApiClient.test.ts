import { beforeEach, describe, expect, it, vi } from 'vitest';
import axios from 'axios';
import { XcitiumApiClient, normalizeXcitiumUrl } from '../../../../lib/integrations/xcitium/xcitiumApiClient';

vi.mock('axios', () => ({ default: { create: vi.fn(), isAxiosError: (error: any) => error.isAxiosError === true } }));
const request = vi.fn();
const host = 'example-msp.itsm-us1.comodo.com';
const makeClient = () => new XcitiumApiClient({ instanceUrl: host, token: 'synthetic-test-token' });
const device = { id: 10, name: 'TEST-PC', company: { id: 1 }, mdm_token: 'must-not-be-stored', active_components_html: '<script>bad</script>' };
const inventory = (data: unknown[] = [device]) => ({ data: { data, pagination: { currentPage: 1, pageCount: 1, offset: 0, itemCount: data.length } } });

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
  it('normalizes the known host and disables redirects', () => {
    expect(normalizeXcitiumUrl(host)).toBe(`https://${host}`);
    makeClient();
    expect(axios.create).toHaveBeenCalledWith(expect.objectContaining({ maxRedirects: 0, timeout: 30000,
      headers: { 'Content-Type': 'application/json', 'x-auth-type': '4', 'x-auth-token': 'synthetic-test-token' } }));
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
      data: { search: { attributes: { companyIds: { value: [1] } } } } }));
  });
  it.each([{ currentPage: 2 }, { pageCount: 2 }, { offset: 1 }, { itemCount: 100 }])('rejects incomplete device inventory %s', async pagination => {
    const response = inventory(); Object.assign(response.data.pagination, pagination);
    request.mockResolvedValue(response);
    await expect(makeClient().listDevices(1)).rejects.toThrow('pagination needs verification');
  });
  it('rejects missing pagination', async () => {
    request.mockResolvedValue({ data: { data: [device] } });
    await expect(makeClient().listDevices(1)).rejects.toThrow('missing pagination');
  });
  it.each([{ devices: [{ ...device, company: { id: 2 } }] }, { devices: [device, device] }])('rejects foreign-company devices and duplicate IDs', async ({ devices }) => {
    request.mockResolvedValue(inventory(devices));
    await expect(makeClient().listDevices(1)).rejects.toThrow('outside the selected company or repeated');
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
