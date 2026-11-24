import axios, { type AxiosInstance } from 'axios';
import { z } from 'zod';
import { companySchema, deviceSchema, xcitiumId, XcitiumError, validateXcitiumToken, type XcitiumDevice } from './contracts';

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
 * Experimental public v1 adapter. The personal API token's compatibility with
 * auth type 4 still needs verification; do not probe other auth schemes.
 * Only inventory reads are exposed (device/load is a read-only POST).
 */
export class XcitiumApiClient {
  private readonly http: AxiosInstance;
  constructor(input: { instanceUrl: string; token: string }) {
    const token = validateXcitiumToken(input.token);
    this.http = axios.create({
      baseURL: `${normalizeXcitiumUrl(input.instanceUrl)}/api/rest/v1`,
      headers: { 'Content-Type': 'application/json', 'x-auth-type': '4', 'x-auth-token': token },
      timeout: 30_000, maxRedirects: 0, maxContentLength: 10 * 1024 * 1024,
    });
  }

  private async read(path: '/company' | '/device/load', params?: Record<string, number>, data?: unknown): Promise<unknown> {
    try {
      const response = await this.http.request({ method: data ? 'POST' : 'GET', url: path, params, data });
      return response.data;
    } catch (error) {
      const status = axios.isAxiosError(error) ? error.response?.status : undefined;
      if (status === 401) throw new XcitiumError('Xcitium rejected the token. Verify its type, expiry, and API authentication requirements.');
      if (status === 403) throw new XcitiumError('The Xcitium account does not have permission to read this resource.');
      if (status === 429) throw new XcitiumError('Xcitium rate limited this request. Please try again later.');
      // Never expose Axios config, credentials, response bodies or redirect URLs.
      throw new XcitiumError('Unable to read Xcitium inventory. Check the connection and API documentation.');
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
    throw new XcitiumError('Xcitium company pagination exceeded the preview limit.');
  }

  async listDevices(companyId: number): Promise<XcitiumDevice[]> {
    if (!xcitiumId.safeParse(companyId).success) throw new XcitiumError('Invalid Xcitium company ID.');
    const parsed = z.object({
      data: z.array(deviceSchema),
      pagination: z.object({
        currentPage: z.number().int(), pageCount: z.number().int().nonnegative(),
        itemCount: z.number().int().nonnegative(), offset: z.number().int().nonnegative(),
      }),
    }).safeParse(await this.read('/device/load', undefined, {
      search: { attributes: { companyIds: { value: [companyId] } } },
    }));
    if (!parsed.success) throw new XcitiumError('Xcitium returned invalid device data or missing pagination.');
    const { data, pagination } = parsed.data;
    // The docs describe response pagination but omit request pagination. Until
    // verified, reject partial inventories instead of guessing how to advance.
    if (pagination.currentPage !== 1 || pagination.pageCount > 1 || pagination.offset !== 0
      || pagination.itemCount !== data.length) {
      throw new XcitiumError('Device pagination needs verification. No devices were imported.');
    }
    if (data.some(device => device.company.id !== companyId) || new Set(data.map(d => d.id)).size !== data.length) {
      throw new XcitiumError('Xcitium returned devices outside the selected company or repeated device IDs.');
    }
    return data;
  }
}
