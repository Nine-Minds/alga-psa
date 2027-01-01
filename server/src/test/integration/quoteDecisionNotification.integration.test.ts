/**
 * Quote decision MSP notification (T001–T005).
 *
 * Real Postgres. The decision seam runs through `decideQuote`; the in-app rows
 * are written by the real notification helper, while the email notification
 * service is mocked so we can assert one sales-class email per recipient and
 * exercise send failures without SMTP.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';

import { tenantDb, withTransaction } from '@alga-psa/db';
import { registerJobEnqueuer } from '@alga-psa/core';
import { createTestDbConnection } from '../../../test-utils/dbConfig';

interface RecordedJob {
  jobName: string;
  data: Record<string, unknown>;
}
const enqueuedJobs: RecordedJob[] = [];

async function runQuoteDecisionNotificationHandler(
  tenantId: string,
  quoteId: string,
  decisionId: string,
): Promise<void> {
  const { quoteDecisionMspNotificationHandler } = await import(
    '../../../src/lib/jobs/handlers/quoteDecisionMspNotificationHandler'
  );
  await quoteDecisionMspNotificationHandler({ tenantId, quoteId, decisionId });
}

vi.mock('server/src/lib/utils/getSecret', () => ({
  getSecret: vi.fn(async (_key: string, envVar?: string, fallback?: string) =>
    (envVar && process.env[envVar]) || fallback || ''),
}));

vi.mock('@alga-psa/core/secrets', () => ({
  getSecret: vi.fn(async (_key: string, envVar?: string, fallback?: string) =>
    (envVar && process.env[envVar]) || fallback || ''),
  getSecretProviderInstance: vi.fn(async () => ({ getAppSecret: async () => '' })),
  secretProvider: {
    getSecret: vi.fn(async (_key: string, envVar?: string, fallback?: string) =>
      (envVar && process.env[envVar]) || fallback || ''),
  },
}));

const { loggerError } = vi.hoisted(() => ({ loggerError: vi.fn() }));
vi.mock('@alga-psa/core/logger', () => {
  const stub = { info: vi.fn(), warn: vi.fn(), error: loggerError, debug: vi.fn() };
  return { default: stub, logger: stub };
});

vi.mock('@alga-psa/notifications/realtime/internalNotificationBroadcaster', () => ({
  broadcastNotification: vi.fn(async () => undefined),
  broadcastNotificationRead: vi.fn(async () => undefined),
  broadcastAllNotificationsRead: vi.fn(async () => undefined),
  broadcastUnreadCount: vi.fn(async () => undefined),
}));

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn(async () => undefined),
  publishWorkflowEvent: vi.fn(async () => undefined),
}));

const emailSend = vi.fn();
vi.mock('@alga-psa/notifications/notifications/email', () => ({
  getEmailNotificationService: () => ({
    sendNotification: (...args: unknown[]) => emailSend(...args),
  }),
}));

// The actions barrel wraps exports in auth helpers at module scope; provide a
// pass-through so importing it does not need a real session.
vi.mock('@alga-psa/auth', () => {
  const wrap = (fn: any) => async (...args: any[]) =>
    fn({ user_id: 'test', tenant: 'test', user_type: 'internal', roles: [] }, { tenant: 'test' }, ...args);
  return { withAuth: wrap, withOptionalAuth: wrap, hasPermission: async () => true };
});

vi.mock('@alga-psa/tenancy/server', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/tenancy/server')>();
  return {
    ...actual,
    resolveTenantAppBase: vi.fn(async () => ({ baseUrl: 'https://msp.example.test', source: 'canonical' })),
  };
});

let testDb: Knex;
let db: Knex;

// Test seam for the opportunity-owner lookup. `opportunities.owner_id` is NOT NULL,
// so a null owner (and a failing query) cannot be seeded; instead the service's
// tenant-scoped `opportunities` lookup is stubbed while this is set.
let opportunityLookupStub: 'null-owner' | 'throw' | null = null;

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    createTenantKnex: vi.fn(async (tenant?: string) => ({ knex: testDb, tenant })),
    getConnection: vi.fn(async () => testDb),
    tenantDb: (...args: Parameters<typeof actual.tenantDb>) => {
      const real: any = actual.tenantDb(...args);
      return new Proxy(real, {
        get(target, prop) {
          if (prop === 'table') {
            return (name: string, ...rest: unknown[]) => {
              if (name === 'opportunities' && opportunityLookupStub) {
                const stub: any = {
                  where: () => stub,
                  first: async () => {
                    if (opportunityLookupStub === 'throw') throw new Error('opportunity lookup failed');
                    return { owner_id: null };
                  },
                };
                return stub;
              }
              return target.table(name, ...rest);
            };
          }
          const value = target[prop];
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    },
  };
});

const tenantsToCleanup = new Set<string>();

const tt = (tenantId: string, table: string) => tenantDb(db, tenantId).table(table);
const tenantRows = () =>
  tenantDb(db, '__test_tenant_fixture__').unscoped('tenants', 'test fixture creates and removes tenant rows');

async function cleanupTenant(tenantId: string) {
  for (const table of [
    'internal_notifications', 'quote_decision_notification_deliveries',
    'quote_decisions', 'quote_activities', 'quote_items', 'quotes', 'opportunities',
    'user_notification_preferences', 'next_number', 'user_roles',
    'role_permissions', 'roles', 'permissions', 'users', 'contacts', 'clients', 'tenant_settings',
  ]) {
    await tt(tenantId, table).del();
  }
  await tenantRows().where({ tenant: tenantId }).del();
}

async function createTenantFixture() {
  const tenantId = uuidv4();
  tenantsToCleanup.add(tenantId);
  await tenantRows().insert({
    tenant: tenantId,
    client_name: `Quote notify ${tenantId.slice(0, 8)}`,
    email: `t-${tenantId.slice(0, 8)}@example.com`,
  });
  return tenantId;
}

async function addUser(
  tenantId: string,
  opts: { userType?: 'internal' | 'client'; isInactive?: boolean; email?: string } = {},
) {
  const userId = uuidv4();
  await tt(tenantId, 'users').insert({
    tenant: tenantId,
    user_id: userId,
    username: `u-${userId.slice(0, 8)}`,
    hashed_password: 'not-used',
    user_type: opts.userType ?? 'internal',
    email: opts.email ?? `u-${userId.slice(0, 8)}@example.com`,
    is_inactive: opts.isInactive ?? false,
  });
  return userId;
}

async function addClient(tenantId: string) {
  const clientId = uuidv4();
  await tt(tenantId, 'clients').insert({
    tenant: tenantId,
    client_id: clientId,
    client_name: `Client ${clientId.slice(0, 6)}`,
  });
  return clientId;
}

async function addContact(tenantId: string, clientId: string) {
  const contactId = uuidv4();
  await tt(tenantId, 'contacts').insert({
    tenant: tenantId,
    contact_name_id: contactId,
    full_name: 'Casey Contact',
    email: `c-${contactId.slice(0, 6)}@example.com`,
    client_id: clientId,
  });
  return contactId;
}

async function addQuote(
  tenantId: string,
  clientId: string,
  opts: {
    status?: string; createdBy?: string | null; quoteNumber?: string; version?: number; total?: number;
    opportunityId?: string | null;
  } = {},
) {
  const quoteId = uuidv4();
  await tt(tenantId, 'quotes').insert({
    tenant: tenantId,
    quote_id: quoteId,
    client_id: clientId,
    title: 'Decision fixture',
    status: opts.status ?? 'sent',
    quote_number: opts.quoteNumber ?? 'Q-100',
    version: opts.version ?? 1,
    total_amount: opts.total ?? 15000,
    currency_code: 'USD',
    created_by: opts.createdBy ?? null,
    opportunity_id: opts.opportunityId ?? null,
  });
  return quoteId;
}

async function addOpportunity(tenantId: string, clientId: string, ownerId: string) {
  const opportunityId = uuidv4();
  await tt(tenantId, 'opportunities').insert({
    tenant: tenantId,
    opportunity_id: opportunityId,
    opportunity_number: `OPP-${opportunityId.slice(0, 8)}`,
    client_id: clientId,
    title: 'Owner fixture',
    opportunity_type: 'new_logo',
    owner_id: ownerId,
    currency_code: 'USD',
    last_activity_at: new Date(),
    created_by: ownerId,
  });
  return opportunityId;
}

async function addSentActivity(tenantId: string, quoteId: string, performedBy: string | null) {
  await tt(tenantId, 'quote_activities').insert({
    tenant: tenantId,
    quote_id: quoteId,
    activity_type: 'sent',
    description: 'Quote sent',
    performed_by: performedBy,
  });
}

async function decide(input: Record<string, unknown>) {
  const { decideQuote } = await import('@alga-psa/billing/services');
  return decideQuote(input as never);
}

const notificationsFor = (tenantId: string) =>
  tt(tenantId, 'internal_notifications').where({ category: 'quotes' });
const notificationsForUsers = async (tenantId: string, userIds: string[]) =>
  tt(tenantId, 'internal_notifications').whereIn('user_id', userIds).orderBy('user_id', 'asc');

describe('quote decision MSP notification', () => {
  beforeAll(async () => {
    db = await createTestDbConnection();
    testDb = db;
    registerJobEnqueuer(async (jobName, data) => {
      enqueuedJobs.push({ jobName, data });
      return { jobId: uuidv4(), scheduledJobId: null };
    });
  });
  beforeEach(() => {
    enqueuedJobs.length = 0;
    emailSend.mockReset();
    emailSend.mockResolvedValue({ status: 'sent' });
    loggerError.mockReset();
  });
  afterEach(async () => {
    for (const tenantId of tenantsToCleanup) await cleanupTenant(tenantId);
    tenantsToCleanup.clear();
  });
  afterAll(async () => {
    if (db) await db.destroy();
  });

  it('T001: accepting through the access link notifies creator and last sender in-app and by sales email', async () => {
    const tenantId = await createTenantFixture();
    const clientId = await addClient(tenantId);
    const contactId = await addContact(tenantId, clientId);
    const creator = await addUser(tenantId, { email: 'creator@example.com' });
    const sender = await addUser(tenantId, { email: 'sender@example.com' });
    const quoteId = await addQuote(tenantId, clientId, { createdBy: creator });
    await addSentActivity(tenantId, quoteId, sender);

    const result: any = await decide({
      tenantId,
      quoteId,
      action: 'accept',
      actor: { kind: 'access_link', linkId: uuidv4(), contactId, email: 'casey@example.com' },
      signer: { name: 'Casey Signer', email: 'casey@example.com', title: 'CFO' },
    });

    expect(result.status).toBe('decided');

    // The decision request only enqueues; it never sends email inline.
    expect(enqueuedJobs).toEqual([
      {
        jobName: 'quote-decision-msp-notification',
        data: { tenantId, quoteId, decisionId: result.decisionId },
      },
    ]);
    expect(emailSend).not.toHaveBeenCalled();
    expect(await notificationsFor(tenantId)).toHaveLength(0);

    await runQuoteDecisionNotificationHandler(tenantId, quoteId, result.decisionId);

    const rows = await notificationsForUsers(tenantId, [creator, sender]);
    expect(rows).toHaveLength(2);
    expect(rows.map((row: any) => row.user_id).sort()).toEqual([creator, sender].sort());
    for (const row of rows) {
      expect(row.template_name).toBe('quote-accepted');
      expect(row.type).toBe('success');
      expect(row.link).toBe(`/msp/billing?tab=quotes&quoteId=${quoteId}&mode=detail`);
      expect(row.metadata).toMatchObject({
        quote_id: quoteId,
        decision_id: result.decisionId,
        decision: 'accepted',
        method: 'email_link',
      });
      expect(row.title).toContain('Q-100');
      expect(row.message).toContain('Casey Signer');
    }
    expect(await notificationsFor(tenantId)).toHaveLength(2);

    const subtype = await db('notification_subtypes').where({ name: 'Quote Accepted' }).first('id');
    expect(emailSend).toHaveBeenCalledTimes(2);
    const byUser = new Map(emailSend.mock.calls.map((call) => [call[0].userId, call[0]]));
    for (const [userId, email] of [[creator, 'creator@example.com'], [sender, 'sender@example.com']] as const) {
      const call = byUser.get(userId);
      expect(call).toMatchObject({
        mailClass: 'sales',
        tenant: tenantId,
        templateName: 'quote-accepted-msp-email',
        subtypeId: Number(subtype.id),
        emailAddress: email,
      });
      expect(String(call.data.quoteUrl)).toContain(`/msp/billing?tab=quotes&quoteId=${quoteId}`);
    }
  });

  it('T002: a rolled-back decision creates no notification and sends no email', async () => {
    const tenantId = await createTenantFixture();
    const clientId = await addClient(tenantId);
    const creator = await addUser(tenantId);
    const sender = await addUser(tenantId);
    const quoteId = await addQuote(tenantId, clientId, { createdBy: creator });
    await addSentActivity(tenantId, quoteId, sender);

    await expect(
      withTransaction(testDb, async (trx) => {
        const { decideQuote } = await import('@alga-psa/billing/services');
        const result = await decideQuote(
          {
            tenantId,
            quoteId,
            action: 'accept',
            actor: { kind: 'access_link', linkId: uuidv4(), email: 'casey@example.com' },
          } as never,
          trx,
        );
        expect((result as any).status).toBe('decided');
        throw new Error('force rollback');
      }),
    ).rejects.toThrow('force rollback');

    expect(enqueuedJobs).toHaveLength(0);
    expect(await tt(tenantId, 'internal_notifications')).toHaveLength(0);
    expect(await tt(tenantId, 'quote_decisions')).toHaveLength(0);
    expect(emailSend).not.toHaveBeenCalled();
  });

  it('T003: a rejection uses the rejected template and warning type', async () => {
    const tenantId = await createTenantFixture();
    const clientId = await addClient(tenantId);
    const creator = await addUser(tenantId);
    const sender = await addUser(tenantId);
    const quoteId = await addQuote(tenantId, clientId, { createdBy: creator });
    await addSentActivity(tenantId, quoteId, sender);

    const result: any = await decide({
      tenantId,
      quoteId,
      action: 'reject',
      actor: { kind: 'access_link', linkId: uuidv4(), email: 'casey@example.com' },
      comment: 'Too expensive this quarter',
    });

    expect(result.status).toBe('decided');
    expect(enqueuedJobs).toEqual([
      {
        jobName: 'quote-decision-msp-notification',
        data: { tenantId, quoteId, decisionId: result.decisionId },
      },
    ]);
    expect(emailSend).not.toHaveBeenCalled();

    await runQuoteDecisionNotificationHandler(tenantId, quoteId, result.decisionId);

    const rows = await notificationsForUsers(tenantId, [creator, sender]);
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.template_name).toBe('quote-rejected');
      expect(row.type).toBe('warning');
      expect(row.message).toContain('Too expensive this quarter');
    }
    expect(emailSend).toHaveBeenCalledTimes(2);
    expect(emailSend.mock.calls[0][0].templateName).toBe('quote-rejected-msp-email');
  });

  it('T003: an msp_marked acceptance excludes the acting user', async () => {
    const tenantId = await createTenantFixture();
    const clientId = await addClient(tenantId);
    const creator = await addUser(tenantId);
    const sender = await addUser(tenantId);
    const actor = await addUser(tenantId);
    const quoteId = await addQuote(tenantId, clientId, { createdBy: creator });
    await addSentActivity(tenantId, quoteId, sender);

    const result: any = await decide({
      tenantId,
      quoteId,
      action: 'accept',
      actor: { kind: 'msp_user', userId: actor },
      comment: 'Verbal OK',
    });

    expect(result.status).toBe('decided');
    // An msp_marked decision still enqueues exactly once; the actor exclusion is
    // applied when the handler resolves recipients.
    expect(enqueuedJobs).toHaveLength(1);
    expect(enqueuedJobs[0]).toEqual({
      jobName: 'quote-decision-msp-notification',
      data: { tenantId, quoteId, decisionId: result.decisionId },
    });
    expect(emailSend).not.toHaveBeenCalled();

    await runQuoteDecisionNotificationHandler(tenantId, quoteId, result.decisionId);

    const rows = await notificationsForUsers(tenantId, [creator, sender, actor]);
    expect(rows.map((row: any) => row.user_id).sort()).toEqual([creator, sender].sort());
    expect(rows.every((row: any) => row.template_name === 'quote-accepted')).toBe(true);
    expect(emailSend).toHaveBeenCalledTimes(2);
    expect(emailSend.mock.calls.map((call) => call[0].userId).sort()).toEqual([creator, sender].sort());
  });

  it('T004: an email failure is logged and does not fail the decision or the in-app channel', async () => {
    const tenantId = await createTenantFixture();
    const clientId = await addClient(tenantId);
    const creator = await addUser(tenantId);
    const sender = await addUser(tenantId);
    const quoteId = await addQuote(tenantId, clientId, { createdBy: creator });
    await addSentActivity(tenantId, quoteId, sender);
    emailSend.mockRejectedValue(new Error('smtp down'));

    const result: any = await decide({
      tenantId,
      quoteId,
      action: 'accept',
      actor: { kind: 'access_link', linkId: uuidv4(), email: 'casey@example.com' },
    });

    expect(result.status).toBe('decided');
    expect(enqueuedJobs).toHaveLength(1);
    expect(emailSend).not.toHaveBeenCalled();

    await runQuoteDecisionNotificationHandler(tenantId, quoteId, result.decisionId);

    expect(await notificationsForUsers(tenantId, [creator, sender])).toHaveLength(2);
    expect(emailSend).toHaveBeenCalledTimes(2);
    expect(loggerError).toHaveBeenCalled();
    const messages = loggerError.mock.calls.map((call) => String(call[0]));
    expect(messages.some((message) => message.includes('email failed'))).toBe(true);
  });

  it('T005: rerunning the notification for the same decision delivers once per recipient and channel', async () => {
    const tenantId = await createTenantFixture();
    const clientId = await addClient(tenantId);
    const creator = await addUser(tenantId);
    const sender = await addUser(tenantId);
    const quoteId = await addQuote(tenantId, clientId, { createdBy: creator });
    await addSentActivity(tenantId, quoteId, sender);

    const result: any = await decide({
      tenantId,
      quoteId,
      action: 'accept',
      actor: { kind: 'access_link', linkId: uuidv4(), email: 'casey@example.com' },
    });
    expect(result.status).toBe('decided');
    expect(enqueuedJobs).toHaveLength(1);
    expect(emailSend).not.toHaveBeenCalled();

    // Simulates the job running plus the email-link finalization retry: the
    // ledger makes duplicate deliveries a no-op.
    await runQuoteDecisionNotificationHandler(tenantId, quoteId, result.decisionId);
    await runQuoteDecisionNotificationHandler(tenantId, quoteId, result.decisionId);

    expect(await notificationsForUsers(tenantId, [creator, sender])).toHaveLength(2);
    expect(emailSend).toHaveBeenCalledTimes(2);
  });

  it('de-duplicates the creator when they were also the last sender', async () => {
    const tenantId = await createTenantFixture();
    const clientId = await addClient(tenantId);
    const user = await addUser(tenantId);
    const quoteId = await addQuote(tenantId, clientId, { createdBy: user });
    await addSentActivity(tenantId, quoteId, user);

    const result: any = await decide({
      tenantId,
      quoteId,
      action: 'accept',
      actor: { kind: 'access_link', linkId: uuidv4(), email: 'casey@example.com' },
    });
    expect(result.status).toBe('decided');
    expect(enqueuedJobs).toHaveLength(1);
    expect(emailSend).not.toHaveBeenCalled();

    await runQuoteDecisionNotificationHandler(tenantId, quoteId, result.decisionId);

    expect(await notificationsForUsers(tenantId, [user])).toHaveLength(1);
    expect(emailSend).toHaveBeenCalledTimes(1);
  });

  it('notifies nobody when the only candidates are inactive or not internal', async () => {
    const tenantId = await createTenantFixture();
    const clientId = await addClient(tenantId);
    const inactiveCreator = await addUser(tenantId, { isInactive: true });
    const clientSender = await addUser(tenantId, { userType: 'client' });
    const quoteId = await addQuote(tenantId, clientId, { createdBy: inactiveCreator });
    await addSentActivity(tenantId, quoteId, clientSender);

    const result: any = await decide({
      tenantId,
      quoteId,
      action: 'accept',
      actor: { kind: 'access_link', linkId: uuidv4(), email: 'casey@example.com' },
    });
    expect(result.status).toBe('decided');
    // The seam still enqueues; the handler finds no eligible recipients.
    expect(enqueuedJobs).toHaveLength(1);
    expect(emailSend).not.toHaveBeenCalled();

    await runQuoteDecisionNotificationHandler(tenantId, quoteId, result.decisionId);

    expect(await tt(tenantId, 'internal_notifications')).toHaveLength(0);
    expect(emailSend).not.toHaveBeenCalled();
  });

  it('returns from the decision without waiting on SMTP: only an enqueue happens inline', async () => {
    const tenantId = await createTenantFixture();
    const clientId = await addClient(tenantId);
    const creator = await addUser(tenantId);
    const sender = await addUser(tenantId);
    const quoteId = await addQuote(tenantId, clientId, { createdBy: creator });
    await addSentActivity(tenantId, quoteId, sender);
    // A never-resolving send would hang the request if the seam awaited email.
    emailSend.mockImplementation(() => new Promise(() => undefined));

    const result: any = await decide({
      tenantId,
      quoteId,
      action: 'accept',
      actor: { kind: 'access_link', linkId: uuidv4(), email: 'casey@example.com' },
    });

    expect(result.status).toBe('decided');
    expect(enqueuedJobs).toEqual([
      {
        jobName: 'quote-decision-msp-notification',
        data: { tenantId, quoteId, decisionId: result.decisionId },
      },
    ]);
    expect(emailSend).not.toHaveBeenCalled();
  });


  describe('opportunity owner recipient', () => {
    const acceptViaLink = () => ({
      action: 'accept',
      actor: { kind: 'access_link', linkId: uuidv4(), email: 'casey@example.com' },
    });

    const ledgerRows = (tenantId: string, decisionId: string) =>
      tt(tenantId, 'quote_decision_notification_deliveries').where({ decision_id: decisionId });
    const channelsByUser = (rows: any[]) =>
      rows.map((row) => `${row.user_id}:${row.channel}`).sort();

    afterEach(() => {
      opportunityLookupStub = null;
    });

    async function setup(
      opts: { owner?: 'distinct' | 'creator' | 'sender'; ownerOpts?: Parameters<typeof addUser>[1] } = {},
    ) {
      const tenantId = await createTenantFixture();
      const clientId = await addClient(tenantId);
      const creator = await addUser(tenantId);
      const sender = await addUser(tenantId);
      const owner = opts.owner === 'creator' ? creator
        : opts.owner === 'sender' ? sender
        : await addUser(tenantId, opts.ownerOpts);
      const opportunityId = await addOpportunity(tenantId, clientId, owner);
      const quoteId = await addQuote(tenantId, clientId, { createdBy: creator, opportunityId });
      await addSentActivity(tenantId, quoteId, sender);
      return { tenantId, clientId, creator, sender, owner, opportunityId, quoteId };
    }

    async function expectDelivered(tenantId: string, decisionId: string, users: string[]) {
      const unique = [...new Set(users)].sort();
      const rows = await notificationsForUsers(tenantId, unique);
      expect(rows.map((row: any) => row.user_id).sort()).toEqual(unique);
      expect(await notificationsFor(tenantId)).toHaveLength(unique.length);
      expect(emailSend.mock.calls.map((call) => call[0].userId).sort()).toEqual(unique);
      expect(channelsByUser(await ledgerRows(tenantId, decisionId))).toEqual(
        unique.flatMap((id) => [`${id}:email`, `${id}:in_app`]).sort(),
      );
    }

    it('1: a distinct owner is notified in addition to creator and sender', async () => {
      const f = await setup();
      const result: any = await decide({ tenantId: f.tenantId, quoteId: f.quoteId, ...acceptViaLink() });
      expect(result.status).toBe('decided');
      await runQuoteDecisionNotificationHandler(f.tenantId, f.quoteId, result.decisionId);
      await expectDelivered(f.tenantId, result.decisionId, [f.creator, f.sender, f.owner]);
    });

    it('2: an owner who is also the creator is notified once per channel', async () => {
      const f = await setup({ owner: 'creator' });
      const result: any = await decide({ tenantId: f.tenantId, quoteId: f.quoteId, ...acceptViaLink() });
      await runQuoteDecisionNotificationHandler(f.tenantId, f.quoteId, result.decisionId);
      await expectDelivered(f.tenantId, result.decisionId, [f.creator, f.sender]);
    });

    it('3: an owner who is also the last sender is notified once per channel', async () => {
      const f = await setup({ owner: 'sender' });
      const result: any = await decide({ tenantId: f.tenantId, quoteId: f.quoteId, ...acceptViaLink() });
      await runQuoteDecisionNotificationHandler(f.tenantId, f.quoteId, result.decisionId);
      await expectDelivered(f.tenantId, result.decisionId, [f.creator, f.sender]);
    });

    it('4: a quote without an opportunity notifies only creator and sender', async () => {
      const tenantId = await createTenantFixture();
      const clientId = await addClient(tenantId);
      const creator = await addUser(tenantId);
      const sender = await addUser(tenantId);
      const bystander = await addUser(tenantId);
      await addOpportunity(tenantId, clientId, bystander); // exists, but not linked
      const quoteId = await addQuote(tenantId, clientId, { createdBy: creator });
      await addSentActivity(tenantId, quoteId, sender);
      const result: any = await decide({ tenantId, quoteId, ...acceptViaLink() });
      await runQuoteDecisionNotificationHandler(tenantId, quoteId, result.decisionId);
      await expectDelivered(tenantId, result.decisionId, [creator, sender]);
      expect(loggerError).not.toHaveBeenCalled();
    });

    it('5: a null owner (stubbed lookup; owner_id is NOT NULL) still notifies creator and sender', async () => {
      const f = await setup();
      const result: any = await decide({ tenantId: f.tenantId, quoteId: f.quoteId, ...acceptViaLink() });
      opportunityLookupStub = 'null-owner';
      await runQuoteDecisionNotificationHandler(f.tenantId, f.quoteId, result.decisionId);
      await expectDelivered(f.tenantId, result.decisionId, [f.creator, f.sender]);
    });

    it('5b: a failing owner lookup is non-fatal and still notifies creator and sender', async () => {
      const f = await setup();
      const result: any = await decide({ tenantId: f.tenantId, quoteId: f.quoteId, ...acceptViaLink() });
      opportunityLookupStub = 'throw';
      await runQuoteDecisionNotificationHandler(f.tenantId, f.quoteId, result.decisionId);
      await expectDelivered(f.tenantId, result.decisionId, [f.creator, f.sender]);
    });

    it('6: an inactive owner is excluded and the others are delivered', async () => {
      const f = await setup({ ownerOpts: { isInactive: true } });
      const result: any = await decide({ tenantId: f.tenantId, quoteId: f.quoteId, ...acceptViaLink() });
      await runQuoteDecisionNotificationHandler(f.tenantId, f.quoteId, result.decisionId);
      await expectDelivered(f.tenantId, result.decisionId, [f.creator, f.sender]);
    });

    it('6b: a non-internal owner is excluded and the others are delivered', async () => {
      const f = await setup({ ownerOpts: { userType: 'client' } });
      const result: any = await decide({ tenantId: f.tenantId, quoteId: f.quoteId, ...acceptViaLink() });
      await runQuoteDecisionNotificationHandler(f.tenantId, f.quoteId, result.decisionId);
      await expectDelivered(f.tenantId, result.decisionId, [f.creator, f.sender]);
    });

    it('7: a rejection does not notify the owner', async () => {
      const f = await setup();
      const result: any = await decide({
        tenantId: f.tenantId,
        quoteId: f.quoteId,
        action: 'reject',
        actor: { kind: 'access_link', linkId: uuidv4(), email: 'casey@example.com' },
        comment: 'No',
      });
      await runQuoteDecisionNotificationHandler(f.tenantId, f.quoteId, result.decisionId);
      await expectDelivered(f.tenantId, result.decisionId, [f.creator, f.sender]);
      expect(await notificationsForUsers(f.tenantId, [f.owner])).toHaveLength(0);
    });

    it('8: an msp_marked acceptance by the owner excludes the owner (actor removal runs after the owner is added)', async () => {
      const f = await setup();
      // Make the acting MSP user the opportunity owner.
      const result: any = await decide({
        tenantId: f.tenantId,
        quoteId: f.quoteId,
        action: 'accept',
        actor: { kind: 'msp_user', userId: f.owner },
        comment: 'Verbal OK',
      });
      expect(result.status).toBe('decided');
      await runQuoteDecisionNotificationHandler(f.tenantId, f.quoteId, result.decisionId);
      await expectDelivered(f.tenantId, result.decisionId, [f.creator, f.sender]);
      expect(await notificationsForUsers(f.tenantId, [f.owner])).toHaveLength(0);
    });

    it('9: running the job twice leaves ledger, notification and email counts unchanged', async () => {
      const f = await setup();
      const result: any = await decide({ tenantId: f.tenantId, quoteId: f.quoteId, ...acceptViaLink() });
      await runQuoteDecisionNotificationHandler(f.tenantId, f.quoteId, result.decisionId);
      await runQuoteDecisionNotificationHandler(f.tenantId, f.quoteId, result.decisionId);
      await expectDelivered(f.tenantId, result.decisionId, [f.creator, f.sender, f.owner]);
      expect(emailSend).toHaveBeenCalledTimes(3);
      expect(await ledgerRows(f.tenantId, result.decisionId)).toHaveLength(6);
    });

    it('10: an owner with the quote-accepted email subtype disabled still gets the in-app notification but no email', async () => {
      const f = await setup();
      const subtype = await db('notification_subtypes').where({ name: 'Quote Accepted' }).first('id');
      await tt(f.tenantId, 'user_notification_preferences').insert({
        tenant: f.tenantId,
        user_id: f.owner,
        subtype_id: Number(subtype.id),
        is_enabled: false,
      });
      // The real email service (preference checks live in packages/notifications)
      // is mocked in this file; emulate its per-user subtype preference gate.
      const sentEmails: string[] = [];
      emailSend.mockImplementation(async (params: any) => {
        const pref = await tt(f.tenantId, 'user_notification_preferences')
          .where({ user_id: params.userId, subtype_id: params.subtypeId })
          .first('is_enabled');
        if (pref && pref.is_enabled === false) return { status: 'skipped' };
        sentEmails.push(params.userId);
        return { status: 'sent' };
      });
      const result: any = await decide({ tenantId: f.tenantId, quoteId: f.quoteId, ...acceptViaLink() });
      await runQuoteDecisionNotificationHandler(f.tenantId, f.quoteId, result.decisionId);

      expect(await notificationsForUsers(f.tenantId, [f.owner])).toHaveLength(1);
      // The owner goes through the same email path (user id + subtype id) as the others.
      const ownerCall = emailSend.mock.calls.find((call) => call[0].userId === f.owner);
      expect(ownerCall?.[0]).toMatchObject({ mailClass: 'sales', subtypeId: Number(subtype.id) });
      expect(sentEmails.sort()).toEqual([f.creator, f.sender].sort());
    });

    it('11: a deleted opportunity (unlinked first; the FK prevents a dangling link, and a failing lookup is covered by 5b) does not suppress creator/sender notifications', async () => {
      const f = await setup();
      const result: any = await decide({ tenantId: f.tenantId, quoteId: f.quoteId, ...acceptViaLink() });
      await tt(f.tenantId, 'quotes').where({ quote_id: f.quoteId }).update({ opportunity_id: null });
      await tt(f.tenantId, 'opportunities').where({ opportunity_id: f.opportunityId }).del();
      await runQuoteDecisionNotificationHandler(f.tenantId, f.quoteId, result.decisionId);
      await expectDelivered(f.tenantId, result.decisionId, [f.creator, f.sender]);
      expect(await tt(f.tenantId, 'quote_decisions').where({ decision_id: result.decisionId })).toHaveLength(1);
    });
  });
});
