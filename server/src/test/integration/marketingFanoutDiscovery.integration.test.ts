/**
 * Marketing fan-out discovery: each job's discovery query returns exactly the
 * unsuspended tenants whose per-tenant job body has work to do.
 *
 * Requires the standard test DB; skipped automatically when no database is
 * reachable unless REQUIRE_DB=1.
 */
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { tenantDb } from '@alga-psa/db';

import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { describeWithDb } from '../../../test-utils/requireDb';
import { createTenant, createUser } from '../../../test-utils/testDataFactory';

import {
  expireStaleTargetsInternal,
  flipDuePostsInternal,
  listTenantsWithDuePostFlips,
  listTenantsWithStaleTargets,
} from '../../../../packages/marketing/src/lib/posts';
import {
  listTenantsWithDueSequenceSteps,
  sendDueSequenceStepsInternal,
} from '../../../../packages/marketing/src/lib/sequences';

const describeDb = await describeWithDb();

vi.mock('@alga-psa/email', () => ({ TenantEmailService: { getInstance: vi.fn() } }));

const HOUR = 3_600_000;
const GRACE_HOURS = 48;
const NOW = new Date('2026-01-10T12:00:00.000Z');
const hoursFromNow = (hours: number) => new Date(NOW.getTime() + hours * HOUR).toISOString();

let db: Knex;
const userIds = new Map<string, string>();

async function createTenantWithUser(name: string): Promise<string> {
  const tenant = await createTenant(db, name);
  userIds.set(tenant, await createUser(db, tenant, { username: `fanout.${tenant}` }));
  return tenant;
}

async function addTarget(tenant: string, row: {
  postId?: string;
  postStatus?: string;
  scheduledAt?: string | null;
  targetStatus?: string;
  updatedAt?: string;
}): Promise<void> {
  const tdb = tenantDb(db, tenant);
  const userId = userIds.get(tenant);
  const [content] = await tdb.table('marketing_content')
    .insert({ tenant, title: 'Content', body_markdown: 'Body', created_by: userId })
    .returning('content_id');
  const [channel] = await tdb.table('marketing_channels')
    .insert({ tenant, name: `Channel ${uuidv4()}`, platform: 'linkedin', created_by: userId })
    .returning('channel_id');
  const postId = row.postId ?? uuidv4();
  await tdb.table('social_posts').insert({
    tenant,
    post_id: postId,
    content_id: content.content_id,
    status: row.postStatus ?? 'scheduled',
    scheduled_at: row.scheduledAt === undefined ? hoursFromNow(-1) : row.scheduledAt,
    created_by: userId,
  });
  await tdb.table('social_post_targets').insert({
    tenant,
    post_id: postId,
    channel_id: channel.channel_id,
    status: row.targetStatus ?? 'scheduled',
    updated_at: row.updatedAt ?? NOW.toISOString(),
  });
}

/** The sequence has no steps, so processing a due enrollment completes it without sending. */
async function addEnrollment(tenant: string, row: {
  sequenceId?: string;
  sequenceStatus?: string;
  state?: string;
  nextSendAt?: string | null;
}): Promise<void> {
  const tdb = tenantDb(db, tenant);
  const sequenceId = row.sequenceId ?? uuidv4();
  const contactId = uuidv4();
  await tdb.table('contacts').insert({
    tenant,
    contact_name_id: contactId,
    full_name: 'Contact',
    email: `${contactId}@example.com`,
  });
  await tdb.table('marketing_sequences').insert({
    tenant,
    sequence_id: sequenceId,
    name: 'Sequence',
    status: row.sequenceStatus ?? 'active',
    created_by: userIds.get(tenant),
  });
  await tdb.table('marketing_sequence_enrollments').insert({
    tenant,
    sequence_id: sequenceId,
    contact_id: contactId,
    state: row.state ?? 'active',
    next_send_at: row.nextSendAt === undefined ? hoursFromNow(-1) : row.nextSendAt,
  });
}

async function suspend(tenant: string): Promise<void> {
  await tenantDb(db, tenant).table('tenants')
    .where({ tenant })
    .update({ suspended_at: NOW.toISOString(), suspended_reason: 'tenant_cancelled' });
}

/** Tenants, in id order, for which the per-tenant body reports work. */
async function tenantsWithWork(tenants: string[], run: (tenant: string) => Promise<number>): Promise<string[]> {
  const worked: string[] = [];
  for (const tenant of tenants) {
    if (await run(tenant) > 0) worked.push(tenant);
  }
  return worked.sort();
}

describeDb('marketing fan-out tenant discovery', () => {
  let dueA: string;
  let dueB: string;
  let idle: string;
  let notDue: string;
  let suspended: string;

  beforeAll(async () => {
    db = await createTestDbConnection({ runSeeds: false });
  }, 600_000);

  beforeEach(async () => {
    await db('social_post_targets').del();
    await db('marketing_sequence_enrollments').del();
    dueA = await createTenantWithUser('Due A');
    dueB = await createTenantWithUser('Due B');
    idle = await createTenantWithUser('No marketing data');
    notDue = await createTenantWithUser('Not due');
    suspended = await createTenantWithUser('Suspended');
    await suspend(suspended);
  });

  afterAll(async () => {
    await db?.destroy();
  });

  it('flip-due-posts: returns tenants with due targets only', async () => {
    const sharedPostId = uuidv4();
    await addTarget(dueA, { postId: sharedPostId });
    await addTarget(dueA, {});
    // The boundary is inclusive, and a published sibling does not hide a due target.
    await addTarget(dueB, { postStatus: 'published', scheduledAt: NOW.toISOString() });
    await addTarget(suspended, {});
    // Same post id as a due post in another tenant: must not match across tenants.
    await addTarget(notDue, { postId: sharedPostId, scheduledAt: hoursFromNow(1) });
    await addTarget(notDue, { postStatus: 'draft' });
    await addTarget(notDue, { scheduledAt: null });
    await addTarget(notDue, { targetStatus: 'awaiting-manual-publish' });

    const discovered = await listTenantsWithDuePostFlips(db, NOW);

    expect(discovered).toEqual([dueA, dueB].sort());
    expect(await tenantsWithWork(
      [dueA, dueB, idle, notDue],
      async (tenant) => (await flipDuePostsInternal(db, tenant, NOW)).flipped,
    )).toEqual(discovered);
    expect(await listTenantsWithDuePostFlips(db, NOW)).toEqual([]);
  });

  it('expire-stale-targets: returns tenants with targets past the grace period only', async () => {
    const stale = { targetStatus: 'awaiting-manual-publish', updatedAt: hoursFromNow(-GRACE_HOURS - 1) };
    await addTarget(dueA, stale);
    await addTarget(dueB, { ...stale, updatedAt: hoursFromNow(-GRACE_HOURS) });
    await addTarget(suspended, stale);
    await addTarget(notDue, { ...stale, updatedAt: hoursFromNow(-GRACE_HOURS + 1) });
    await addTarget(notDue, { ...stale, targetStatus: 'published' });

    const discovered = await listTenantsWithStaleTargets(db, GRACE_HOURS, NOW);

    expect(discovered).toEqual([dueA, dueB].sort());
    expect(await tenantsWithWork(
      [dueA, dueB, idle, notDue],
      async (tenant) => (await expireStaleTargetsInternal(db, tenant, GRACE_HOURS, NOW)).expired,
    )).toEqual(discovered);
    expect(await listTenantsWithStaleTargets(db, GRACE_HOURS, NOW)).toEqual([]);
  });

  it('send-sequence-steps: returns tenants with due enrollments only', async () => {
    const sharedSequenceId = uuidv4();
    await addEnrollment(dueA, { sequenceId: sharedSequenceId });
    await addEnrollment(dueB, { nextSendAt: NOW.toISOString() });
    await addEnrollment(suspended, {});
    // Same sequence id, paused here but active in another tenant.
    await addEnrollment(notDue, { sequenceId: sharedSequenceId, sequenceStatus: 'paused' });
    await addEnrollment(notDue, { nextSendAt: hoursFromNow(1) });
    await addEnrollment(notDue, { nextSendAt: null });
    await addEnrollment(notDue, { state: 'stopped' });

    const discovered = await listTenantsWithDueSequenceSteps(db, NOW);

    expect(discovered).toEqual([dueA, dueB].sort());
    expect(await tenantsWithWork([dueA, dueB, idle, notDue], async (tenant) => {
      const summary = await sendDueSequenceStepsInternal(db, tenant, {
        baseUrl: 'https://public.example.test',
        signingSecret: 'secret',
        now: NOW,
      });
      expect(summary.failed).toBe(0);
      return summary.completed;
    })).toEqual(discovered);
    expect(await listTenantsWithDueSequenceSteps(db, NOW)).toEqual([]);
  });
});
