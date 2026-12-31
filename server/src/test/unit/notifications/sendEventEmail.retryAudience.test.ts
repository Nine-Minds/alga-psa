import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const sendEmail = vi.fn();
type Row = Record<string, unknown>;
// Rows per table. `where()` / `whereNull()` filters are honoured, so a lookup of the wrong
// id, name or language returns nothing instead of whatever row the test set up.
const tables: { tenant_email_templates: Row[]; system_email_templates: Row[] } = { tenant_email_templates: [], system_email_templates: [] };
let failSystemLookupAfter: number | null = null;
let systemLookups = 0;
const ticketUpdates: Array<Record<string, unknown>> = [];
vi.mock('@alga-psa/db', () => {
  const makeChain = (table: string) => {
    const filters: Array<(r: Row) => boolean> = [];
    const rows = () => {
      const all = (tables as Record<string, Row[]>)[table];
      if (!all) return undefined;
      if (table === 'system_email_templates') {
        systemLookups += 1;
        if (failSystemLookupAfter !== null && systemLookups > failSystemLookupAfter) throw new Error('lookup failed');
      }
      return all.filter((r) => filters.every((f) => f(r)));
    };
    const chain: any = new Proxy(function () {}, {
      get(_target, prop) {
        if (prop === 'then') {
          return (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) => {
            try { return resolve(rows()?.[0]); } catch (e) { return reject(e); }
          };
        }
        if (prop === 'toSQL') return () => ({ sql: '', bindings: [] });
        if (prop === 'where') {
          return (cond: Row) => {
            filters.push((r) => Object.entries(cond).every(([k, v]) => (r[k] ?? null) === (v ?? null)));
            return chain;
          };
        }
        if (prop === 'whereNull') {
          return (col: string) => { filters.push((r) => (r[col] ?? null) === null); return chain; };
        }
        if (prop === 'first') return () => { try { return Promise.resolve(rows()?.[0]); } catch (e) { return Promise.reject(e); } };
        if (prop === 'update' && table === 'tickets') {
          return (payload: Record<string, unknown>) => {
            ticketUpdates.push(payload);
            return chain;
          };
        }
        return () => chain;
      },
    });
    return chain;
  };
  return { tenantDb: () => ({ table: (name: string) => makeChain(name) }) };
});

vi.mock('../../../lib/db/db', () => ({
  getConnection: async () => ({
    client: { config: { connection: { database: 'test' } } },
    schema: { hasTable: async () => true },
    raw: (sql: string, bindings?: unknown[]) => ({ sql, bindings }),
  }),
}));

vi.mock('@alga-psa/email', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/email')>()),
  TenantEmailService: { getInstance: () => ({ sendEmail }) },
  StaticTemplateProcessor: class {
    constructor(public subject: string, public html: string, public text: string) {}
  },
}));

vi.mock('@alga-psa/notifications/notifications/emailLocaleResolver', () => ({
  getUserInfoForEmail: async () => null,
  resolveEmailLocale: async () => 'en',
}));

import { EventEmailRetryQueue } from '../../../lib/notifications/EventEmailRetryQueue';

// The retry queue stores SendEmailParams as JSON and replays them through the real
// sendEventEmail. The audience field must survive, or a retried customer mail would
// silently turn into a staff-subject mail (and the reverse).
function createMockRedis() {
  const data = new Map<string, string>();
  const sets = new Map<string, Map<string, number>>();
  const members = (key: string) => {
    if (!sets.has(key)) sets.set(key, new Map());
    return sets.get(key)!;
  };

  return {
    _data: data,
    async get(key: string) {
      return data.get(key) ?? null;
    },
    async set(key: string, value: string) {
      data.set(key, value);
      return 'OK';
    },
    async del(key: string) {
      return data.delete(key) ? 1 : 0;
    },
    async zAdd(key: string, item: { score: number; value: string }) {
      members(key).set(item.value, item.score);
      return 1;
    },
    async zRem(key: string, member: string) {
      return members(key).delete(member) ? 1 : 0;
    },
    async zRangeByScore(key: string, min: number, max: number) {
      return [...members(key).entries()]
        .filter(([, score]) => score >= min && score <= max)
        .sort((a, b) => a[1] - b[1])
        .map(([value]) => value);
    },
    async zCard(key: string) {
      return members(key).size;
    },
    // Only two scripts exist: the recovery sweep (processing -> queue) and the claim
    // (queue -> processing). Both are keyed, so the key order tells them apart.
    async eval(_script: string, args: { keys: string[]; arguments: string[] }) {
      const [first, second] = args.keys;
      if (first.endsWith(':processing')) return 0; // nothing interrupted
      const id = args.arguments[0];
      if (!members(first).delete(id)) return 0;
      members(second).set(id, Number(args.arguments[1]));
      return 1;
    },
  };
}


const params = (ticketAudience?: 'client' | 'msp') => ({
  mailClass: 'ticket' as const,
  tenantId: '11111111-1111-1111-1111-111111111111',
  to: 'someone@example.test',
  subject: 'x',
  template: 'ticket-updated',
  context: { ticket: { id: '1042', ticket_number: '1042', title: 'Printer down' } },
  locale: 'en' as const,
  replyContext: { ticketId: 'ticket-uuid', threadId: 'thread-1' },
  ...(ticketAudience ? { ticketAudience } : {}),
});

describe('ticket subject audience survives the retry queue', () => {
  let redis: ReturnType<typeof createMockRedis>;
  let queue: any;

  beforeEach(async () => {
    sendEmail.mockReset().mockResolvedValue({ success: true, messageId: 'm1', rfcMessageId: '<m1@msp.test>' });
    tables.tenant_email_templates = [];
    tables.system_email_templates = [{ id: 's', name: 'ticket-updated', language_code: 'en', html_content: '<p>x</p>', subject: 'Ticket Updated: {{ticket.title}}' }];
    redis = createMockRedis();
    queue = new (EventEmailRetryQueue as any)({ checkIntervalMs: 1_000_000 });
    await queue.initialize(async () => redis);
  });
  afterEach(async () => {
    await queue.shutdown();
  });

  const replay = async (p: ReturnType<typeof params>) => {
    await queue.enqueue(p, { retryAfterMs: 1 });
    await new Promise((resolve) => setTimeout(resolve, 5));
    await queue.processReady();
    return sendEmail.mock.calls.at(-1)![0].templateProcessor.subject as string;
  };

  it('a queued client mail replays with the uniform subject', async () => {
    expect(await replay(params('client'))).toBe('[Ticket #1042] Printer down');
  });

  it('a queued staff mail replays with its event subject', async () => {
    expect(await replay(params('msp'))).toBe('[Ticket #1042] Ticket Updated: Printer down');
  });

  it('a queued mail with no audience replays as staff mail', async () => {
    expect(await replay(params())).toBe('[Ticket #1042] Ticket Updated: Printer down');
  });
});
