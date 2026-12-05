import axios, { type AxiosInstance } from 'axios';
import { z } from 'zod';
import { xcitiumDeviceSelectionSchema, xcitiumUuid, type XcitiumDeviceSelection } from './deviceIdentity';
import { companySchema, deviceSchema, xcitiumId, XcitiumError, validateXcitiumToken, type XcitiumDevice } from './contracts';

// Enrollment tokens stay inside this client and are never returned as inventory.
const remoteDeviceSchema = deviceSchema.extend({ mdm_token: z.string().max(4096).nullish() });

/** Only known Endpoint Manager host families; never send a token to an arbitrary URL. */
export function normalizeXcitiumUrl(value: string): string {
  try {
    const raw = value.trim();
    const url = new URL(raw.includes('://') ? raw : `https://${raw}`);
    if (url.protocol !== 'https:' || url.username || url.password || url.port
      || url.pathname !== '/' || url.search || url.hash
      || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.(?:itsm-us1|itsm-eu1|cmdm)\.comodo\.com$/.test(url.hostname)) {
      throw new Error('invalid');
    }
    return url.origin;
  } catch {
    throw new XcitiumError('Enter an HTTPS Xcitium Endpoint Manager host without a path, port, or credentials.');
  }
}

/**
 * Public v1 adapter using auth type 2, verified with a staff API token against
 * company and device endpoints. No automatic fallback to other authentication schemes.
 * Inventory reads and on-demand remote link generation are exposed. No session is opened by this client.
 */
export class XcitiumApiClient {
  private readonly http: AxiosInstance;
  private readonly inventoryHttp: AxiosInstance;
  constructor(input: { instanceUrl: string; token: string }) {
    const token = validateXcitiumToken(input.token);
    const origin = normalizeXcitiumUrl(input.instanceUrl);
    this.http = axios.create({
      baseURL: `${origin}/api/rest/v1`,
      // Without the AJAX header this legacy endpoint silently ignores search
      // and pagination and returns an unfiltered default page.
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest', 'x-auth-type': '2', 'x-auth-token': token },
      timeout: 30_000, maxRedirects: 0, maxContentLength: 10 * 1024 * 1024,
    });
    // Vendor-documented regional gateways. Never forward credentials to a
    // caller-provided gateway or follow redirects between regions.
    this.inventoryHttp = axios.create({
      baseURL: `https://${new URL(origin).hostname.endsWith('.itsm-us1.comodo.com')
        ? 'api-gw.itsm-us1.comodo.com' : 'api-gw.cmdm.comodo.com'}/api/v2/itsm`,
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest',
        Authorization: `CONESSO ${token}`, 'User-Agent': 'AlgaPSA/1.0' },
      timeout: 30_000, maxRedirects: 0, maxContentLength: 10 * 1024 * 1024,
    });
  }

  /** Called only after the company inventory validates this selected identity.
   * Undefined means unsupported OS; an empty array means verified empty inventory.
   */
  async getSoftwareInventory(selection: XcitiumDeviceSelection): Promise<Array<{ name: string; version?: string | null; publisher?: string | null }> | undefined> {
    const selected = xcitiumDeviceSelectionSchema.parse(selection);
    const read = async (url: string, data?: unknown) => {
      try {
        return (await this.inventoryHttp.request({ method: data ? 'POST' : 'GET', url, data })).data;
      } catch {
        throw new XcitiumError('Unable to read Xcitium software inventory. Check the token’s access to the regional v2 API. Existing inventory was preserved.');
      }
    };
    const summary = z.object({ $I: z.object({ id: xcitiumId, uuid: xcitiumUuid.optional(),
      'uuid ': xcitiumUuid.optional(), os: z.object({ type: z.number().int() }) }) }).safeParse(
      await read(`/devices/${selected.id}/summary`),
    );
    // The live API spells this field "uuid " (with a trailing space).
    if (!summary.success || summary.data.$I.id !== selected.id
      || (summary.data.$I.uuid ?? summary.data.$I['uuid ']) !== selected.uuid
      || (summary.data.$I.uuid && summary.data.$I['uuid '] && summary.data.$I.uuid !== summary.data.$I['uuid '])) {
      throw new XcitiumError('Xcitium software inventory device identity could not be verified. Existing inventory was preserved.');
    }
    // Windows is the verified inventory transport; do not clear other platforms.
    if (summary.data.$I.os.type !== 3) return undefined;
    const rows: Array<{ name: string; version?: string | null; publisher?: string | null }> = [];
    const seen = new Set<number>();
    let total: number | undefined;
    for (let offset = 0; offset < 20_000; offset += 200) {
      const parsed = z.object({ $I: z.object({
        pagination: z.object({ count: z.number().int().nonnegative().max(20_000),
          limit: z.literal(200), offset: z.number().int().nonnegative() }),
        data: z.array(z.object({ id: z.number().int().safe(), name: z.string().trim().min(1).max(1024),
          vendor: z.string().max(1024).nullish(), version: z.string().max(1024).nullish() })).max(200),
      }) }).safeParse(await read(`/devices/windows/list-software-inventory/${selected.id}`,
        { $S: { pagination: { limit: 200, offset } } }));
      if (!parsed.success) throw new XcitiumError('Xcitium returned invalid software inventory. Existing inventory was preserved.');
      const { pagination, data } = parsed.data.$I;
      total ??= pagination.count;
      if (pagination.count !== total || pagination.offset !== offset
        || data.length !== Math.min(200, Math.max(0, total - offset))) {
        throw new XcitiumError('Xcitium returned incomplete or changing software inventory. Existing inventory was preserved.');
      }
      for (const item of data) {
        if (seen.has(item.id)) throw new XcitiumError('Xcitium repeated a software entry. Existing inventory was preserved.');
        seen.add(item.id);
        rows.push({ name: item.name, version: item.version, publisher: item.vendor });
      }
      if (rows.length === total) return rows;
    }
    throw new XcitiumError('Xcitium software inventory exceeded the supported limit. Existing inventory was preserved.');
  }

  private async read(path: '/company' | '/device/load' | '/web-rtc/remote-control', params?: Record<string, number>, data?: unknown): Promise<unknown> {
    try {
      const response = await this.http.request({ method: data ? 'POST' : 'GET', url: path, params, data });
      return response.data;
    } catch (error) {
      const status = axios.isAxiosError(error) ? error.response?.status : undefined;
      if ((status === 401 || status === 403) && axios.isAxiosError(error)) {
        const body: unknown = error.response?.data;
        const messages = body && typeof body === 'object'
          ? [(body as Record<string, unknown>).message, (body as Record<string, unknown>).error] : [];
        if (messages.some(message => typeof message === 'string'
          && message.includes('JWTDecodeException') && message.includes('The token was expected to have 3 parts'))) {
          throw new XcitiumError('Xcitium reports that this authentication method requires a JWT access token. Verify that the endpoint supports staff API tokens.');
        }
      }
      if (status === 401) throw new XcitiumError('Xcitium rejected the token. Verify its type, expiry, and API authentication requirements.');
      if (status === 403) throw new XcitiumError('Xcitium rejected the request (HTTP 403). Verify the API authentication method and token permissions.');
      if (status === 429) throw new XcitiumError('Xcitium rate limited this request. Please try again later.');
      // Never expose Axios config, credentials, response bodies or redirect URLs.
      throw new XcitiumError('Unable to complete the Xcitium request. Check the connection and API documentation.');
    }
  }

  async listCompanies() {
    const companies: z.infer<typeof companySchema>[] = [];
    const seen = new Set<number>();
    for (let page = 1; page <= 100; page++) {
      const parsed = z.object({ data: z.array(companySchema).max(200) }).safeParse(
        await this.read('/company', { page, 'page-size': 200 }),
      );
      if (!parsed.success) throw new XcitiumError('Xcitium returned an invalid company list.');
      for (const company of parsed.data.data) {
        if (seen.has(company.id)) throw new XcitiumError('Xcitium repeated a company while paging. Inventory was not imported.');
        seen.add(company.id);
        companies.push(company);
      }
      if (parsed.data.data.length < 200) return companies;
    }
    throw new XcitiumError('Xcitium company pagination exceeded the supported limit.');
  }

  async listDevices(companyId: number): Promise<XcitiumDevice[]> {
    return (await this.loadDevices(companyId)).map(device => deviceSchema.parse(device));
  }

  async getRemoteControlUrl(companyId: number, selection: XcitiumDeviceSelection): Promise<string> {
    const selected = xcitiumDeviceSelectionSchema.safeParse(selection);
    if (!selected.success) throw new XcitiumError('Re-import this device to verify its Xcitium identity before connecting.');
    const device = (await this.loadDevices(companyId)).find(item => item.id === selected.data.id);
    if (!device || device.uuid !== selected.data.uuid || device.is_deleted || !device.mdm_token) {
      throw new XcitiumError('The selected Xcitium device is unavailable or its identity has changed. Refresh the device before connecting.');
    }
    const response = await this.read('/web-rtc/remote-control', undefined, { mdmTokens: [device.mdm_token] });
    const entry = z.object({ status: z.number().int(), message: z.string().optional() }).safeParse(
      response && typeof response === 'object' ? (response as Record<string, unknown>)[device.mdm_token] : undefined,
    );
    if (!entry.success) throw new XcitiumError('Xcitium returned an invalid remote-control response.');
    if (entry.data.status !== 1) {
      const messages: Record<number, string> = {
        2: 'The Xcitium device is offline.', 3: 'The Xcitium device has been deleted.',
        4: 'This device does not support Xcitium remote control.',
        5: 'This device is outside the Xcitium token’s access scope.',
        6: 'Xcitium denied remote-control access to this device.',
        7: 'Remote control is disabled in the Xcitium portal.',
      };
      throw new XcitiumError(messages[entry.data.status] ?? 'Xcitium could not generate a remote-control link.');
    }
    // CRC is documented; CRCC is verified against the current desktop client.
    // These opaque links may contain session credentials: never persist or log them.
    const link = entry.data.message;
    // eslint-disable-next-line no-control-regex -- reject control characters in native-client URLs
    if (!link || link.length > 16384 || !/^crcc?:\/\/[^\s\x00-\x1f\x7f]+$/i.test(link)) {
      throw new XcitiumError('Xcitium returned an unsupported remote-control link.');
    }
    return link;
  }

  private async loadDevices(companyId: number): Promise<z.infer<typeof remoteDeviceSchema>[]> {
    if (!xcitiumId.safeParse(companyId).success) throw new XcitiumError('Invalid Xcitium company ID.');
    const devices: z.infer<typeof remoteDeviceSchema>[] = [];
    const seen = new Set<number>();
    let expected: { itemCount: number; pageCount: number; pageSize: number } | undefined;
    for (let page = 0; page < 100; page++) {
      const parsed = z.object({
        data: z.array(remoteDeviceSchema).max(200),
        pagination: z.object({
          currentPage: z.number().int().nonnegative(), pageCount: z.number().int().nonnegative(),
          pageSize: z.number().int().positive().max(200),
          itemCount: z.number().int().nonnegative(), offset: z.number().int().nonnegative(),
        }),
      }).safeParse(await this.read('/device/load', undefined, {
        // Verified against the portal's own device-list request. The older
        // public companyIds filter was silently ignored by the live endpoint.
        search: {
          sort: { id: 'desc' },
          attributes: { company_id: { value: companyId, type: 'eq:int', alias: 'company.id' } },
          pagination: { pageSize: 200, currentPage: page },
        },
      }));
      if (!parsed.success) throw new XcitiumError('Xcitium returned invalid device data or missing pagination.');
      const { data, pagination } = parsed.data;
      for (const device of data) {
        if (device.company.id !== companyId || seen.has(device.id)) {
          throw new XcitiumError('Xcitium returned devices outside the selected company or repeated device IDs. No devices were imported.');
        }
        seen.add(device.id);
      }
      const pageCount = Math.ceil(pagination.itemCount / pagination.pageSize);
      const expectedLength = Math.min(pagination.pageSize, Math.max(0, pagination.itemCount - pagination.offset));
      if (pagination.currentPage !== page || pagination.offset !== page * pagination.pageSize
        || pagination.pageCount !== pageCount || pageCount > 100 || data.length !== expectedLength
        || (expected && (pagination.itemCount !== expected.itemCount || pagination.pageCount !== expected.pageCount
          || pagination.pageSize !== expected.pageSize))) {
        throw new XcitiumError('Xcitium returned incomplete or changing device pagination. No devices were imported.');
      }
      expected ??= pagination;
      devices.push(...data);
      if (page + 1 >= pageCount) {
        if (devices.length !== pagination.itemCount) throw new XcitiumError('Xcitium returned incomplete device inventory. No devices were imported.');
        return devices;
      }
    }
    throw new XcitiumError('Xcitium device pagination exceeded the supported limit. No devices were imported.');
  }
}
