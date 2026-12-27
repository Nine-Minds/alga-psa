import axios, { type AxiosInstance } from 'axios';
import { z } from 'zod';
import { xcitiumDeviceSelectionSchema, xcitiumUuid, type XcitiumDeviceSelection } from './deviceIdentity';
import { companySchema, deviceSchema, xcitiumId, XcitiumError, validateXcitiumToken, type XcitiumDevice,
  XCITIUM_COMPONENT_STATES, XCITIUM_MALWARE_STATUSES, XCITIUM_VIRUS_DB_STATES, XCITIUM_SCAN_STATES,
  type XcitiumDeviceSummary, type XcitiumSecurityStatus } from './contracts';

// Enrollment tokens stay inside this client and are never returned as inventory.
const remoteDeviceSchema = deviceSchema.extend({ mdm_token: z.string().max(4096).nullish() });

const epochSeconds = z.number().positive().max(8.64e12).optional().catch(undefined);
const summarySchema = z.object({ $I: z.object({ id: xcitiumId, uuid: xcitiumUuid.optional(),
  'uuid ': xcitiumUuid.optional(), os: z.object({ type: z.number().int() }),
  // The summary's `uptime` string has an unverified unit and is never read.
  is_requires_reboot: z.boolean().optional().catch(undefined),
  last_reboot: z.object({ time: epochSeconds, reason: z.string().max(4096).optional().catch(undefined) }).optional().catch(undefined),
}) });
const statusCode = z.union([z.number().int(), z.string().regex(/^-?\d{1,3}$/).transform(Number)]).optional().catch(undefined);
const securityStatusSchema = z.object({ $I: z.object({
  pagination: z.object({ count: z.number().int().nonnegative() }),
  data: z.array(z.object({
    av_installation_status: z.boolean().optional().catch(undefined),
    av_status: statusCode, fw_status: statusCode, containment_status: statusCode,
    malware_status: statusCode, av_db_state: statusCode, scan_state: statusCode, scan_date: epochSeconds,
  })).max(1),
}) });
const decode = <T extends Record<number, string>>(table: T, code: number | undefined): T[keyof T] | 'unknown' =>
  code !== undefined && Object.prototype.hasOwnProperty.call(table, code) ? table[code] as T[keyof T] : 'unknown';

const MONITOR_PAGE_SIZE = 100;
const unixSeconds = z.number().nonnegative().max(8.64e12).nullish();
const v2Pagination = z.object({ limit: z.number().int().positive(), offset: z.number().int().nonnegative(),
  count: z.number().int().nonnegative().max(1000) });
// Verified against a live device on 2026-12-08: status is the string ON or OFF.
const monitorStatePageSchema = z.object({ $I: z.object({
  pagination: v2Pagination,
  data: z.array(z.object({
    monitoring: z.object({ id: xcitiumId, name: z.string().max(1024).nullish() }),
    status: z.string().max(32), lastHitTime: unixSeconds, lastUpdateTime: unixSeconds,
  })).max(MONITOR_PAGE_SIZE),
}) });
const monitorDetailPageSchema = z.object({ $I: z.object({
  data: z.array(z.object({ data: z.string().max(20_000).nullish(), status: z.string().max(32).nullish(), time: unixSeconds })).max(20),
}) });
export interface XcitiumMonitorState {
  monitorId: number;
  name: string | null;
  /** Raw vendor state. Only the exact values ON and OFF are understood. */
  status: string;
  /** Unix seconds; null when the monitor has never triggered on this device. */
  lastHitAt: number | null;
  lastUpdatedAt: number | null;
}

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
   * Throws unless the v2 summary reports the same ID and UUID. Reboot fields are
   * optional: a malformed one is dropped without failing the identity check.
   */
  async getDeviceSummary(selection: XcitiumDeviceSelection): Promise<XcitiumDeviceSummary> {
    const selected = xcitiumDeviceSelectionSchema.parse(selection);
    const summary = summarySchema.safeParse(await this.readInventoryApi(`/devices/${selected.id}/summary`, undefined,
      'Unable to read the Xcitium device summary. Check the token’s access to the regional v2 API. Existing values were preserved.'));
    // The live API spells this field "uuid " (with a trailing space).
    if (!summary.success || summary.data.$I.id !== selected.id
      || (summary.data.$I.uuid ?? summary.data.$I['uuid ']) !== selected.uuid
      || (summary.data.$I.uuid && summary.data.$I['uuid '] && summary.data.$I.uuid !== summary.data.$I['uuid '])) {
      throw new XcitiumError('Xcitium device identity could not be verified. Existing values were preserved.');
    }
    const { os, is_requires_reboot: rebootRequired, last_reboot: lastReboot } = summary.data.$I;
    const reason = lastReboot?.reason?.trim().slice(0, 500);
    return { id: selected.id, uuid: selected.uuid, osType: os.type, rebootRequired,
      lastRebootAt: lastReboot?.time ? new Date(lastReboot.time * 1000).toISOString() : undefined,
      lastRebootReason: reason || undefined };
  }

  /** Undefined means unsupported OS; an empty array means verified empty inventory.
   * Pass the summary already read this sync so the device costs one summary request.
   */
  async getSoftwareInventory(selection: XcitiumDeviceSelection, verifiedSummary?: XcitiumDeviceSummary): Promise<Array<{ name: string; version?: string | null; publisher?: string | null }> | undefined> {
    const selected = xcitiumDeviceSelectionSchema.parse(selection);
    const summary = verifiedSummary ?? await this.getDeviceSummary(selected);
    if (summary.id !== selected.id || summary.uuid !== selected.uuid) {
      throw new XcitiumError('Xcitium software inventory device identity could not be verified. Existing inventory was preserved.');
    }
    const read = (url: string, data: unknown) => this.readInventoryApi(url, data,
      'Unable to read Xcitium software inventory. Check the token’s access to the regional v2 API. Existing inventory was preserved.');
    // Windows is the verified inventory transport; do not clear other platforms.
    if (summary.osType !== 3) return undefined;
    const rows: Array<{ name: string; version?: string | null; publisher?: string | null }> = [];
    let previousPage: string | undefined;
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
      // `id` is a catalog id and is 0 for most installed software, so rows have
      // no usable identity. A full page returned twice is the paging failure.
      const signature = JSON.stringify(data);
      if (data.length > 0 && signature === previousPage) throw new XcitiumError('Xcitium repeated a software inventory page. Existing inventory was preserved.');
      previousPage = signature;
      for (const item of data) rows.push({ name: item.name, version: item.version, publisher: item.vendor });
      if (rows.length === total) return rows;
    }
    throw new XcitiumError('Xcitium software inventory exceeded the supported limit. Existing inventory was preserved.');
  }

  /** One device's Client Security state. The row carries no device ID, so it is
   * accepted only when the ID filter matched exactly one device.
   */
  async getSecurityStatus(deviceId: number): Promise<XcitiumSecurityStatus> {
    if (!xcitiumId.safeParse(deviceId).success) throw new XcitiumError('Invalid Xcitium device ID.');
    const parsed = securityStatusSchema.safeParse(await this.readInventoryApi('/devices/load-with-ccs-details', {
      $S: { pagination: { limit: 1, offset: 0 }, attributes: { id: { value: [deviceId], type: 'in:enum' } } },
    }, 'Unable to read Xcitium security status. Check the token’s access to the regional v2 API. Existing values were preserved.'));
    if (!parsed.success || parsed.data.$I.pagination.count !== 1 || parsed.data.$I.data.length !== 1) {
      throw new XcitiumError('Xcitium did not return exactly one security status for this device. Existing values were preserved.');
    }
    const row = parsed.data.$I.data[0];
    return {
      antivirusInstalled: row.av_installation_status,
      antivirus: decode(XCITIUM_COMPONENT_STATES, row.av_status),
      firewall: decode(XCITIUM_COMPONENT_STATES, row.fw_status),
      containment: decode(XCITIUM_COMPONENT_STATES, row.containment_status),
      malware: decode(XCITIUM_MALWARE_STATUSES, row.malware_status),
      virusDb: decode(XCITIUM_VIRUS_DB_STATES, row.av_db_state),
      lastScanState: decode(XCITIUM_SCAN_STATES, row.scan_state),
      lastScanAt: row.scan_date ? new Date(row.scan_date * 1000).toISOString() : undefined,
    };
  }

  private async readInventoryApi(url: string, data: unknown, failure: string): Promise<unknown> {
    try {
      return (await this.inventoryHttp.request({ method: data ? 'POST' : 'GET', url, data })).data;
    } catch {
      throw new XcitiumError(failure);
    }
  }

  /** Every monitor assigned to one device with its current state (v2 `monitors/logs-by-device`).
   * Throws unless the whole listing validates, so a caller never treats a
   * partial read as "these monitors recovered".
   */
  async listMonitorStates(deviceId: number): Promise<XcitiumMonitorState[]> {
    if (!xcitiumId.safeParse(deviceId).success) throw new XcitiumError('Invalid Xcitium device ID.');
    const states: XcitiumMonitorState[] = [];
    const seen = new Set<number>();
    let total: number | undefined;
    for (let offset = 0; offset < 1000; offset += MONITOR_PAGE_SIZE) {
      const parsed = monitorStatePageSchema.safeParse(await this.readMonitorApi(`/monitors/logs-by-device/${deviceId}`, {
        $O: { columns: ['monitoring', 'status', 'hitCounters', 'lastHitTime', 'lastUpdateTime'] },
        $S: { pagination: { limit: MONITOR_PAGE_SIZE, offset } },
      }));
      if (!parsed.success) throw new XcitiumError('Xcitium returned invalid monitor data.');
      const { pagination, data } = parsed.data.$I;
      total ??= pagination.count;
      if (pagination.count !== total || pagination.offset !== offset
        || data.length !== Math.min(MONITOR_PAGE_SIZE, Math.max(0, total - offset))) {
        throw new XcitiumError('Xcitium returned incomplete or changing monitor data.');
      }
      for (const row of data) {
        if (seen.has(row.monitoring.id)) throw new XcitiumError('Xcitium repeated a monitor while paging.');
        seen.add(row.monitoring.id);
        states.push({ monitorId: row.monitoring.id, name: row.monitoring.name ?? null, status: row.status,
          lastHitAt: row.lastHitTime || null, lastUpdatedAt: row.lastUpdateTime || null });
      }
      if (states.length === total) return states;
    }
    throw new XcitiumError('Xcitium monitor data exceeded the supported limit.');
  }

  /** The vendor's description of the latest trigger ("RAM Monitor : Threshold is …").
   * Best effort: ticket text only, never used to decide an alert's state.
   */
  async getMonitorTriggerDetail(deviceId: number, monitorId: number): Promise<string | null> {
    if (!xcitiumId.safeParse(deviceId).success || !xcitiumId.safeParse(monitorId).success) return null;
    const parsed = monitorDetailPageSchema.safeParse(await this.readMonitorApi('/monitors/execution-log-details', {
      $O: { columns: ['data', 'status', 'time'] },
      $S: { pagination: { limit: 20, offset: 0 }, attributes: { monitorSetId: monitorId, deviceId } },
    }));
    if (!parsed.success) return null;
    const latest = parsed.data.$I.data.filter(entry => entry.status === 'ON' && entry.data?.trim())
      .sort((a, b) => (b.time ?? 0) - (a.time ?? 0))[0];
    return latest?.data?.trim().slice(0, 4000) ?? null;
  }

  private async readMonitorApi(url: string, data: unknown): Promise<unknown> {
    try {
      return (await this.inventoryHttp.request({ method: 'POST', url, data })).data;
    } catch (error) {
      const status = axios.isAxiosError(error) ? error.response?.status : undefined;
      if (status === 401 || status === 403) throw new XcitiumError('Xcitium rejected the token for monitor data. Check the token’s access to the regional v2 API.');
      if (status === 429) throw new XcitiumError('Xcitium rate limited this request. Please try again later.');
      throw new XcitiumError('Unable to read Xcitium monitor data.');
    }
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
