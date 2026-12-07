import { mkdir, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { join } from 'node:path';

/**
 * Downloads the N-able MSP Manager feeds the `mspmanager-odata` connector
 * reads. Deliberately separate from the connector: a connector is pure (files
 * in, package out) and must never hold credentials or touch the network, so
 * fetching lives here, in the CLI.
 *
 * Three rules this module exists to keep:
 *  - read-only: every request is a GET. There is no code path here that can
 *    issue PUT, POST, PATCH or DELETE, even though the API has write
 *    endpoints.
 *  - complete: OData paging is followed to the end (`@odata.nextLink`, else
 *    `$skip`), so a dump is never a silent first page.
 *  - credentials stay in memory: they are read from the environment or
 *    prompted for, sent only as a request header, and never written to the
 *    dump directory, a file, or any log line.
 */

/** Feeds the connector requires, plus `Users` for author names. */
export const MSPMANAGER_PULL_FEEDS = [
  'Customers',
  'Locations',
  'Contacts',
  'AssetsView',
  'TicketsView',
  'TicketsNotes',
  'TicketsResponses',
  'Users',
] as const;

export const MSPMANAGER_DEFAULT_BASE_URL = 'https://api.mspmanager.com/odata';

/**
 * All eight feed GETs declare `$top` as 10, 20 or 30 in the public OpenAPI.
 * Default to 30 and allow either smaller documented choice. Prefer the service's own
 * `@odata.nextLink` when supplied; page size is an upper bound, not a contract.
 */
export const MSPMANAGER_PAGE_SIZE = 30;

/** Hard stop so a service that never stops paging cannot spin forever. */
const MAX_PAGES_PER_FEED = 20_000;

export type MspManagerAuth =
  | { kind: 'apiKey'; apiKey: string }
  | { kind: 'basic'; username: string; password: string };

export interface MspManagerPullOptions {
  outDir: string;
  baseUrl?: string;
  auth: MspManagerAuth;
  pageSize?: number;
  /** Injected in tests; defaults to the global fetch. */
  fetchImpl?: typeof fetch;
  /** Progress lines; never receives a credential. */
  log?: (message: string) => void;
}

export interface MspManagerPullResult {
  outDir: string;
  feeds: Array<{ feed: string; file: string; records: number; pages: number }>;
}

/**
 * Credentials from the environment. `MSPMANAGER_API_KEY` is preferred; Basic
 * is the route N-able documents for Excel and Power BI, so it is accepted too.
 */
export function mspManagerAuthFromEnv(env: NodeJS.ProcessEnv = process.env): MspManagerAuth | null {
  const apiKey = env.MSPMANAGER_API_KEY?.trim();
  if (apiKey) return { kind: 'apiKey', apiKey };
  const username = env.MSPMANAGER_USERNAME?.trim();
  const password = env.MSPMANAGER_PASSWORD;
  if (username && password) return { kind: 'basic', username, password };
  return null;
}

/**
 * Prompt for credentials on a terminal. The secret is read with echo
 * suppressed where the TTY allows it, and is never written anywhere but the
 * request header.
 */
export async function promptMspManagerAuth(): Promise<MspManagerAuth> {
  const apiKey = (await prompt('MSP Manager API key (blank to use a username and password): ', true)).trim();
  if (apiKey) return { kind: 'apiKey', apiKey };
  const username = (await prompt('MSP Manager user name: ', false)).trim();
  const password = await prompt('MSP Manager password: ', true);
  if (!username || !password) {
    throw new Error('MSP Manager credentials are required; nothing was entered.');
  }
  return { kind: 'basic', username, password };
}

function prompt(question: string, secret: boolean): Promise<string> {
  const input = process.stdin;
  const output = process.stdout;
  if (!input.isTTY) {
    return Promise.reject(
      new Error(
        'No terminal is attached, so credentials cannot be prompted for. Set MSPMANAGER_API_KEY, or MSPMANAGER_USERNAME and MSPMANAGER_PASSWORD.'
      )
    );
  }
  const readline = createInterface({ input, output, terminal: true });
  return new Promise<string>((resolve) => {
    if (secret) {
      // Suppress echo for the secret so it never appears on screen, in a
      // scrollback buffer, or in a terminal recording.
      const muted = readline as unknown as { output: NodeJS.WriteStream; _writeToOutput?: (text: string) => void };
      muted._writeToOutput = (text: string) => {
        if (text.includes(question)) output.write(question);
        else if (text.includes('\n')) output.write('\n');
      };
    }
    readline.question(question, (answer) => {
      readline.close();
      if (secret) output.write('\n');
      resolve(answer);
    });
  });
}

/** The one place a credential becomes a header. */
function authHeaders(auth: MspManagerAuth): Record<string, string> {
  if (auth.kind === 'apiKey') {
    // Send only the configured authentication mechanism. Do not guess a
    // second scheme or duplicate the secret into another header.
    return {
      'X-API-Key': auth.apiKey,
    };
  }
  const encoded = Buffer.from(`${auth.username}:${auth.password}`, 'utf8').toString('base64');
  return { Authorization: `Basic ${encoded}` };
}

/**
 * Download every feed into `outDir` as `<Feed>.json`, in the OData envelope
 * shape the connector reads. Returns per-feed record and page counts.
 */
export async function pullMspManagerFeeds(
  options: MspManagerPullOptions
): Promise<MspManagerPullResult> {
  const baseUrl = (options.baseUrl ?? MSPMANAGER_DEFAULT_BASE_URL).replace(/\/+$/, '');
  const trustedEndpoint = new URL(`${baseUrl}/`);
  if (!['https:', 'http:'].includes(trustedEndpoint.protocol) || trustedEndpoint.username || trustedEndpoint.password) {
    throw new Error('MSP Manager endpoint must be an HTTP(S) URL without embedded credentials.');
  }
  const trustedUrl = (value: string): string => {
    const next = new URL(value, trustedEndpoint);
    if (next.origin !== trustedEndpoint.origin || !next.pathname.startsWith(trustedEndpoint.pathname)
      || next.username || next.password) {
      throw new Error('MSP Manager pagination left the trusted API endpoint; pull stopped.');
    }
    return next.toString();
  };
  const pageSize = options.pageSize ?? MSPMANAGER_PAGE_SIZE;
  if (![10, 20, 30].includes(pageSize)) {
    throw new Error(`Page size must be 10, 20 or 30, as required by the MSP Manager API; received ${String(pageSize)}.`);
  }
  const doFetch = options.fetchImpl ?? globalThis.fetch;
  if (typeof doFetch !== 'function') {
    throw new Error('No fetch implementation is available in this runtime.');
  }
  const log = options.log ?? (() => undefined);
  const headers = { ...authHeaders(options.auth), Accept: 'application/json' };

  await mkdir(options.outDir, { recursive: true });

  const feeds: MspManagerPullResult['feeds'] = [];
  for (const feed of MSPMANAGER_PULL_FEEDS) {
    const records: unknown[] = [];
    let url: string | null = `${baseUrl}/${feed}?$top=${pageSize}&$skip=0`;
    let pages = 0;

    while (url) {
      if (++pages > MAX_PAGES_PER_FEED) {
        throw new Error(`Feed ${feed} did not finish paging after ${MAX_PAGES_PER_FEED} pages; aborting.`);
      }
      // GET only. The pull never mutates the source account.
      // Refuse redirects before fetch can forward credentials. Operators can
      // explicitly configure a canonical endpoint if the service has moved.
      const response = await doFetch(trustedUrl(url), { method: 'GET', headers, redirect: 'error' });
      if (!response.ok) {
        // The URL is echoed without query credentials (there are none) and the
        // body is not, in case the service reflects the request.
        throw new Error(
          `MSP Manager returned ${response.status} ${response.statusText} for feed ${feed}. ` +
            (response.status === 401 || response.status === 403
              ? 'Check that the account\'s role has the "Read data via Public API" permission.'
              : 'The pull was stopped; no partial file was written.')
        );
      }
      const payload = (await response.json()) as { value?: unknown; '@odata.nextLink'?: unknown };
      if (!Array.isArray(payload?.value)) {
        throw new Error(`MSP Manager feed ${feed} did not return an OData "value" array.`);
      }
      const page = payload.value as unknown[];
      records.push(...page);

      const nextLink = typeof payload['@odata.nextLink'] === 'string' ? payload['@odata.nextLink'] : null;
      if (nextLink) {
        // A relative nextLink is resolved against the service root.
        url = trustedUrl(nextLink);
      } else if (page.length === pageSize) {
        // No nextLink and a full page: page by $skip until a short page ends it.
        url = `${baseUrl}/${feed}?$top=${pageSize}&$skip=${records.length}`;
      } else {
        url = null;
      }
    }

    const file = `${feed}.json`;
    // Only the records are written. The credential is not in the payload, in
    // the file name, or in any accompanying metadata.
    await writeFile(
      join(options.outDir, file),
      `${JSON.stringify({ value: records }, null, 2)}\n`,
      'utf8'
    );
    log(`${feed}: ${records.length} record(s) over ${pages} page(s) -> ${file}`);
    feeds.push({ feed, file, records: records.length, pages });
  }

  return { outDir: options.outDir, feeds };
}
