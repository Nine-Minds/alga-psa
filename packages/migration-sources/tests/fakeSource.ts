/**
 * A fake paged OData source, so the pull can be exercised end to end without a
 * network: the transport is injected, so the client's policy, paging, retry and
 * error mapping are all still the real ones.
 */
import type { SafeResponse } from '@alga-psa/core/net/safeFetch';
import type { PullRequestFn } from '../src/transport';

export interface FakeRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
}

export interface FakeReply {
  status?: number;
  headers?: Record<string, string>;
  body?: unknown;
  /** Returned verbatim when set, for a non-JSON body such as `$count`. */
  text?: string;
}

export interface FakeSourceOptions {
  /** Records per feed, keyed by entity set name. */
  feeds: Record<string, Record<string, unknown>[]>;
  pageSize?: number;
  /** Replies queued ahead of the feeds, in order; for retries and failures. */
  scripted?: FakeReply[];
  /** Absolute next links the source advertises instead of `$skip` paging. */
  nextLinkBase?: string;
}

export interface FakeSource {
  request: PullRequestFn;
  requests: FakeRequest[];
}

const reply = (status: number, body: unknown, headers: Record<string, string> = {}): SafeResponse => {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    status,
    headers,
    body: (async function* stream() { yield new TextEncoder().encode(text); })(),
    destroy: () => undefined,
  };
};

/** Matches `$filter=Col ge 2026-01-01T00:00:00Z or …` the way OData means it. */
function applyFilter(records: Record<string, unknown>[], filter: string | null): Record<string, unknown>[] {
  if (!filter) return records;
  const clauses = filter.split(' or ').map((clause) => /^(\w+) ge (.+)$/.exec(clause.trim())).filter(Boolean);
  if (clauses.length === 0) return records;
  return records.filter((record) => clauses.some((clause) => {
    const [, column, value] = clause!;
    const actual = record[column];
    return typeof actual === 'string' && Date.parse(actual) >= Date.parse(value);
  }));
}

export function createFakeSource(options: FakeSourceOptions): FakeSource {
  const pageSize = options.pageSize ?? 2;
  const scripted = [...(options.scripted ?? [])];
  const requests: FakeRequest[] = [];

  const request: PullRequestFn = async ({ url, method = 'GET', headers }) => {
    requests.push({ url: url.toString(), method, headers: (headers ?? {}) as Record<string, string> });
    const next = scripted.shift();
    if (next) {
      return reply(next.status ?? 200, next.text ?? next.body ?? {}, next.headers ?? {});
    }
    const parsed = new URL(url.toString());
    const countEndpoint = parsed.pathname.endsWith('/$count');
    const feedName = decodeURIComponent(
      (countEndpoint ? parsed.pathname.replace(/\/\$count$/, '') : parsed.pathname).split('/').pop() ?? '',
    );
    const all = options.feeds[feedName];
    if (!all) return reply(404, { error: 'no such feed' });
    const filtered = applyFilter(all, parsed.searchParams.get('$filter'));
    if (countEndpoint) return reply(200, String(filtered.length));

    const skip = Number(parsed.searchParams.get('$skip') ?? 0);
    const top = Number(parsed.searchParams.get('$top') ?? pageSize);
    const page = filtered.slice(skip, skip + top);
    const select = parsed.searchParams.get('$select')?.split(',');
    const body: Record<string, unknown> = {
      value: select
        ? page.map((record) => Object.fromEntries(select.map((column) => [column, record[column]])))
        : page,
    };
    if (parsed.searchParams.get('$count') === 'true') body['@odata.count'] = filtered.length;
    if (options.nextLinkBase && skip + top < filtered.length) {
      body['@odata.nextLink'] = `${options.nextLinkBase}/${feedName}?$top=${top}&$skip=${skip + top}`;
    }
    return reply(200, body);
  };

  return { request, requests };
}

/** A lookup that answers with one public address, so no DNS is involved. */
export const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];
