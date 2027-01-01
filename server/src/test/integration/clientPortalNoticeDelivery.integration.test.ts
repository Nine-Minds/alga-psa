/**
 * T002-T006: client portal notice delivery (read) and dismissal against a real migrated
 * database (plan pl-737e90f8, S4). Runs the real actions; only auth and the connection
 * source are stubbed.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';
import { describeWithDb } from '../../../test-utils/requireDb';
import { createTenant, createClient, createUser, createContact } from '../../../test-utils/testDataFactory';

const describeDb = await describeWithDb();

let db: Knex;
let currentUser: any;

vi.mock('@alga-psa/auth', () => ({
  withAuth: (action: any) => async (...args: any[]) => action(currentUser, { tenant: currentUser.tenant }, ...args),
  hasPermission: vi.fn(async () => true),
}));

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return { ...actual, createTenantKnex: async () => ({ knex: db, tenant: currentUser.tenant }) };
});

const NOTICES = 'client_portal_notices';
const TARGETS = 'client_portal_notice_targets';
const DISMISSALS = 'client_portal_notice_dismissals';

const HOUR = 3_600_000;

describeDb('client portal notice delivery (DB-backed)', () => {
  let tenant: string;
  let tenantB: string;
  let admin: any;
  let clientA: string;
  let clientB: string;
  let clientC: string;
  let tag1: string;
  let tag2: string;
  let user1: any; // client A
  let user2: any; // client A
  let userB: any; // client B
  let userC: any; // client C (two tags)
  let internal: any;
  let noContact: any;
  let userOtherTenant: any;
  let actions: typeof import('../../../../packages/client-portal/src/actions/client-portal-actions/clientPortalNoticeActions');

  async function clientUser(t: string, clientId: string) {
    const contactId = await createContact(db, t, clientId);
    const userId = await createUser(db, t, { user_type: 'client', contact_id: contactId });
    return { user_id: userId, tenant: t, user_type: 'client', contact_id: contactId };
  }

  beforeAll(async () => {
    wireLocalTestDbEnv();
    db = await createTestDbConnection();
    tenant = await createTenant(db);
    tenantB = await createTenant(db);
    const adminId = await createUser(db, tenant);
    admin = { user_id: adminId, tenant, user_type: 'internal' };
    clientA = await createClient(db, tenant, 'Acme Alpha');
    clientB = await createClient(db, tenant, 'Beta Corp');
    clientC = await createClient(db, tenant, 'Gamma LLC');
    const clientOther = await createClient(db, tenantB, 'Other Tenant Co');
    tag1 = uuidv4();
    tag2 = uuidv4();
    for (const id of [tag1, tag2]) {
      await db('tag_definitions').insert({ tenant, tag_id: id, tag_text: `t-${id.slice(0, 6)}`, tagged_type: 'client' });
      await db('tag_mappings').insert({ tenant, mapping_id: uuidv4(), tag_id: id, tagged_id: clientC, tagged_type: 'client' });
    }
    user1 = await clientUser(tenant, clientA);
    user2 = await clientUser(tenant, clientA);
    userB = await clientUser(tenant, clientB);
    userC = await clientUser(tenant, clientC);
    userOtherTenant = await clientUser(tenantB, clientOther);
    const internalId = await createUser(db, tenant);
    internal = { user_id: internalId, tenant, user_type: 'internal' };
    const orphanId = await createUser(db, tenant, { user_type: 'client' });
    noContact = { user_id: orphanId, tenant, user_type: 'client', contact_id: null };
    actions = await import('../../../../packages/client-portal/src/actions/client-portal-actions/clientPortalNoticeActions');
  }, 240_000);

  afterAll(async () => {
    if (!db) return;
    for (const t of [tenant, tenantB]) {
      await db(DISMISSALS).where({ tenant: t }).delete();
      await db(TARGETS).where({ tenant: t }).delete();
      await db(NOTICES).where({ tenant: t }).delete();
      await db('tag_mappings').where({ tenant: t }).delete();
      await db('tag_definitions').where({ tenant: t }).delete();
      await db('users').where({ tenant: t }).update({ contact_id: null });
      await db('contacts').where({ tenant: t }).delete();
      await db('clients').where({ tenant: t }).delete();
      await db('users').where({ tenant: t }).delete();
      await db('tenants').where({ tenant: t }).delete();
    }
    await db.destroy().catch(() => undefined);
  }, 60_000);

  const as = (u: any) => { currentUser = u; };

  /** Create through the real MSP action (as admin), then restore the caller. */
  async function create(over: Record<string, unknown> = {}, t = tenant): Promise<string> {
    const prev = currentUser;
    currentUser = t === tenant ? admin : { ...userOtherTenant, user_type: 'internal' };
    const res: any = await actions.createClientPortalNotice({
      severity: 'info',
      content: { default: { message: 'm' } },
      dismissible: true,
      audience_type: 'all',
      ...over,
    } as any);
    currentUser = prev;
    expect(res.success).toBe(true);
    return res.noticeId;
  }

  async function ids(u: any): Promise<string[]> {
    as(u);
    const res: any = await actions.getActiveClientPortalNotices();
    return res.map((n: any) => n.notice_id);
  }

  async function reset() {
    await db(DISMISSALS).whereIn('tenant', [tenant, tenantB]).delete();
    await db(TARGETS).whereIn('tenant', [tenant, tenantB]).delete();
    await db(NOTICES).whereIn('tenant', [tenant, tenantB]).delete();
  }

  it('T002: shown only inside its live window; open-ended is shown', async () => {
    await reset();
    const now = Date.now();
    const iso = (ms: number) => new Date(now + ms).toISOString();
    const future = await create({ starts_at: iso(HOUR) });
    const past = await create({ starts_at: iso(-2 * HOUR), ends_at: iso(-HOUR) });
    const inside = await create({ starts_at: iso(-HOUR), ends_at: iso(HOUR) });
    const open = await create({});
    const result = await ids(user1);
    expect(result).toContain(inside);
    expect(result).toContain(open);
    expect(result).not.toContain(future);
    expect(result).not.toContain(past);

    // Boundary: ends_at exactly now is expired, starts_at exactly now is live (isNoticeLive semantics).
    const fixed = new Date('2030-01-01T00:00:00.000Z');
    vi.useFakeTimers({ toFake: ['Date'], now: fixed });
    try {
      const endsNow = await create({ starts_at: '2029-01-01T00:00:00Z', ends_at: fixed.toISOString() });
      const startsNow = await create({ starts_at: fixed.toISOString() });
      const r = await ids(user1);
      expect(r).not.toContain(endsNow);
      expect(r).toContain(startsNow);
    } finally {
      vi.useRealTimers();
    }
  });

  it('T003: audiences resolve; one row per notice; ordering; client id comes only from the contact', async () => {
    await reset();
    const all = await create({ severity: 'info' });
    const forA = await create({ severity: 'warning', audience_type: 'clients', audience_client_ids: [clientA] });
    const forTags = await create({ severity: 'critical', dismissible: false, audience_type: 'tags', audience_tag_ids: [tag1, tag2] });
    const forB = await create({ severity: 'warning', audience_type: 'clients', audience_client_ids: [clientB] });

    // Client A: all + explicit client; critical-tag notice not targeted at it.
    expect(await ids(user1)).toEqual([forA, all]);
    // Client C: matches the tag notice through BOTH tags but it appears once; critical first.
    expect(await ids(userC)).toEqual([forTags, all]);
    // Client B.
    expect(await ids(userB)).toEqual([forB, all]);

    // Newest first within a severity.
    const older = await create({ severity: 'warning', audience_type: 'clients', audience_client_ids: [clientA] });
    await db(NOTICES).where({ tenant, notice_id: older }).update({ created_at: new Date(Date.now() - 5 * HOUR) });
    expect(await ids(user1)).toEqual([forA, older, all]);

    // Tag mapping changes take effect immediately (live resolution).
    await db('tag_mappings').where({ tenant, tagged_id: clientC }).delete();
    expect(await ids(userC)).toEqual([all]);

    // A client outside every audience gets [] when only targeted notices exist.
    await db(NOTICES).where({ tenant, audience_type: 'all' }).delete();
    expect(await ids(userC)).toEqual([]);

    // A client id smuggled in as an argument or on the session object is ignored: only the contact counts.
    as({ ...user1, client_id: clientB });
    const smuggled: any = await (actions.getActiveClientPortalNotices as any)({ clientId: clientB }, clientB);
    expect(smuggled.map((n: any) => n.notice_id)).toEqual([forA, older]);

    // No-client users: internal, no contact, contact with no client.
    expect(await ids(internal)).toEqual([]);
    expect(await ids(noContact)).toEqual([]);
    const lonelyContact = uuidv4();
    await db('contacts').insert({ tenant, contact_name_id: lonelyContact, client_id: null, full_name: 'No Client', email: 'nc@x.example' });
    expect(await ids({ ...user1, contact_id: lonelyContact })).toEqual([]);
    as(internal);
    const forInternal: any = await actions.dismissClientPortalNotice(forA);
    expect(forInternal).toEqual({ success: false, code: 'not_found' });

    // DTO carries no MSP-only fields.
    as(user1);
    const dto: any = (await actions.getActiveClientPortalNotices())[0];
    expect(Object.keys(dto).sort()).toEqual(['content', 'created_at', 'dismissible', 'link_url', 'notice_id', 'severity']);
  });

  it('T004: tenants are isolated for read and dismiss', async () => {
    await reset();
    const inA = await create({});
    expect(await ids(userOtherTenant)).toEqual([]);
    as(userOtherTenant);
    expect(await actions.dismissClientPortalNotice(inA)).toEqual({ success: false, code: 'not_found' });
    expect(await db(DISMISSALS).where({ notice_id: inA })).toHaveLength(0);
    // And B's own notice is not visible to tenant A.
    const inB = await create({}, tenantB);
    expect(await ids(user1)).toEqual([inA]);
    expect(await ids(userOtherTenant)).toEqual([inB]);
  });

  it('T005: dismissal is per user, persistent, idempotent, and cleared by a content edit', async () => {
    await reset();
    const id = await create({});
    as(user1);
    expect(await actions.dismissClientPortalNotice(id)).toEqual({ success: true });
    expect(await ids(user1)).toEqual([]);
    expect(await ids(user2)).toEqual([id]);
    expect(await ids(user1)).toEqual([]); // fresh read
    expect(await actions.dismissClientPortalNotice(id)).toEqual({ success: true });
    const rows = await db(DISMISSALS).where({ tenant, notice_id: id });
    expect(rows).toHaveLength(1);
    expect(rows[0].user_id).toBe(user1.user_id);

    as(admin);
    const upd: any = await actions.updateClientPortalNotice(id, {
      severity: 'info', content: { default: { message: 'edited' } }, dismissible: true, audience_type: 'all',
    } as any);
    expect(upd.success).toBe(true);
    expect(await ids(user1)).toEqual([id]);
  });

  it('T005: a dismissal stops hiding a notice once it is escalated to critical or made non-dismissible', async () => {
    await reset();
    const escalated = await create({ severity: 'warning' });
    const locked = await create({ severity: 'info' });
    as(user1);
    expect(await actions.dismissClientPortalNotice(escalated)).toEqual({ success: true });
    expect(await actions.dismissClientPortalNotice(locked)).toEqual({ success: true });
    expect(await ids(user1)).toEqual([]);

    // Severity- and flag-only edits keep the dismissal rows (content is unchanged)...
    as(admin);
    const toCritical: any = await actions.updateClientPortalNotice(escalated, {
      severity: 'critical', content: { default: { message: 'm' } }, dismissible: false, audience_type: 'all',
    } as any);
    const toFixed: any = await actions.updateClientPortalNotice(locked, {
      severity: 'info', content: { default: { message: 'm' } }, dismissible: false, audience_type: 'all',
    } as any);
    expect(toCritical.success && toFixed.success).toBe(true);
    expect(await db(DISMISSALS).where({ tenant, user_id: user1.user_id })).toHaveLength(2);

    // ...but neither notice can be dismissed any more, so both are shown again, critical first.
    const list: any = await (as(user1), actions.getActiveClientPortalNotices());
    expect(list.map((n: any) => n.notice_id)).toEqual([escalated, locked]);
    expect(list.every((n: any) => n.dismissible === false)).toBe(true);
  });

  it('T006: critical and non-dismissible are refused; invisible notices are refused; nothing written', async () => {
    await reset();
    const critical = await create({ severity: 'critical', dismissible: false });
    // Stored column true for critical (bypass the write-side normalizer).
    await db(NOTICES).where({ tenant, notice_id: critical }).update({ dismissible: true });
    const fixedWarning = await create({ severity: 'warning', dismissible: false });
    const scheduled = await create({ starts_at: new Date(Date.now() + HOUR).toISOString() });
    const elsewhere = await create({ audience_type: 'clients', audience_client_ids: [clientB] });

    as(user1);
    const list: any = await actions.getActiveClientPortalNotices();
    const dto = list.find((n: any) => n.notice_id === critical);
    expect(dto.dismissible).toBe(false);
    expect(list.find((n: any) => n.notice_id === fixedWarning).dismissible).toBe(false);

    expect(await actions.dismissClientPortalNotice(critical)).toEqual({ success: false, code: 'not_dismissible' });
    expect(await actions.dismissClientPortalNotice(fixedWarning)).toEqual({ success: false, code: 'not_dismissible' });
    expect(await actions.dismissClientPortalNotice(scheduled)).toEqual({ success: false, code: 'not_found' });
    expect(await actions.dismissClientPortalNotice(elsewhere)).toEqual({ success: false, code: 'not_found' });
    expect(await actions.dismissClientPortalNotice(uuidv4())).toEqual({ success: false, code: 'not_found' });
    expect(await actions.dismissClientPortalNotice('not-a-uuid')).toEqual({ success: false, code: 'not_found' });
    expect(await db(DISMISSALS).where({ tenant })).toHaveLength(0);
  });
});
