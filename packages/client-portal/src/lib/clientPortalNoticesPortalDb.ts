/**
 * Client Portal Notices: portal-side (read + dismiss) queries (plan pl-737e90f8, S4).
 *
 * Everything here is scoped by tenant through tenantDb, and the client and user are always
 * derived from the session by the caller of these helpers, never taken from a request.
 *
 * `applyNoticeVisibility` is the single predicate for "this notice is visible to this client
 * right now" (live + audience match). The portal read and the dismiss check both use it, so
 * they cannot disagree about visibility. Audience is resolved live (EXISTS over targets and
 * tag_mappings), never snapshotted, and EXISTS cannot duplicate a notice that matches through
 * several targets or tags.
 */
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { isNoticeDismissible, type NoticeContent, type NoticeSeverity } from './clientPortalNotices';
import { DISMISSALS_TABLE, NOTICES_TABLE, TARGETS_TABLE } from './clientPortalNoticesDb';

type Conn = Knex | Knex.Transaction;

/** Alias the notices table must carry in any query passed to applyNoticeVisibility. */
const N = 'n';

/**
 * Portal-facing notice. No MSP-only fields (created_by, targets, audience type, schedule).
 * `content` is the RAW locale map; the consumer (S5 layout) picks the locale with the pure
 * `resolveNoticeContent(content, userLocale)`, because the layout already owns the user's locale.
 */
export interface PortalNotice {
  notice_id: string;
  severity: NoticeSeverity;
  content: NoticeContent;
  link_url: string | null;
  /** isNoticeDismissible(): always false for critical, whatever is stored. */
  dismissible: boolean;
  created_at: Date;
}

/**
 * The session user's client: user -> contact_id -> contacts.client_id. Takes no client id from
 * anyone. Internal users, users without a contact, and contacts without a client all give null.
 */
export async function resolveSessionClientId(
  conn: Conn,
  tenant: string,
  user: { user_type?: string; contact_id?: string | null },
): Promise<string | null> {
  if (user.user_type !== 'client' || !user.contact_id) return null;
  const contact = await tenantDb(conn, tenant)
    .table('contacts')
    .where({ contact_name_id: user.contact_id })
    .first('client_id');
  return (contact?.client_id as string | null | undefined) ?? null;
}

/**
 * Constrains a query over `client_portal_notices as n` to notices live at `now` whose audience
 * includes `clientId`: audience_type 'all', OR a client target for it, OR a tag target whose
 * tag is mapped to it. Tenant is applied to every table involved.
 */
export function applyNoticeVisibility<T extends Knex.QueryBuilder>(
  conn: Conn,
  tenant: string,
  query: T,
  clientId: string,
  now: Date,
): T {
  const db = tenantDb(conn, tenant);
  // Same boundaries as isNoticeLive: starts_at <= now < ends_at, either side optional.
  query
    .where((w) => w.whereNull(`${N}.starts_at`).orWhere(`${N}.starts_at`, '<=', now))
    .where((w) => w.whereNull(`${N}.ends_at`).orWhere(`${N}.ends_at`, '>', now));

  query.where((audience) => {
    audience
      .where(`${N}.audience_type`, 'all')
      .orWhereExists(
        db.subquery(`${TARGETS_TABLE} as t`)
          .select(conn.raw('1'))
          .whereRaw(`t.notice_id = ${N}.notice_id`)
          .whereRaw(`t.tenant = ${N}.tenant`)
          .where('t.target_type', 'client')
          .where('t.target_id', clientId),
      )
      .orWhereExists(
        db.subquery(`${TARGETS_TABLE} as tt`)
          .select(conn.raw('1'))
          .join('tag_mappings as tm', function () {
            this.on('tm.tenant', '=', 'tt.tenant').andOn('tm.tag_id', '=', 'tt.target_id');
          })
          .whereRaw(`tt.notice_id = ${N}.notice_id`)
          .whereRaw(`tt.tenant = ${N}.tenant`)
          .where('tt.target_type', 'tag')
          .where('tm.tagged_type', 'client')
          .where('tm.tagged_id', clientId),
      );
  });
  return query;
}

/** Live, audience-matched notices this user has not dismissed: one query, severity then newest first. */
export async function listPortalNotices(
  conn: Conn,
  tenant: string,
  userId: string,
  clientId: string,
  now: Date,
): Promise<PortalNotice[]> {
  const db = tenantDb(conn, tenant);
  const query = db.table(`${NOTICES_TABLE} as ${N}`).select(
    `${N}.notice_id`, `${N}.severity`, `${N}.content`, `${N}.link_url`, `${N}.dismissible`, `${N}.created_at`,
  );
  applyNoticeVisibility(conn, tenant, query, clientId, now);
  query.whereNotExists(
    db.subquery(`${DISMISSALS_TABLE} as d`)
      .select(conn.raw('1'))
      .whereRaw(`d.notice_id = ${N}.notice_id`)
      .whereRaw(`d.tenant = ${N}.tenant`)
      .where('d.user_id', userId),
  );
  query
    .orderByRaw(`CASE ${N}.severity WHEN 'critical' THEN 0 WHEN 'warning' THEN 1 ELSE 2 END`)
    .orderBy(`${N}.created_at`, 'desc')
    .orderBy(`${N}.notice_id`, 'asc');

  const rows = (await query) as Array<Omit<PortalNotice, 'dismissible'> & { dismissible: boolean }>;
  return rows.map((r) => ({
    notice_id: r.notice_id,
    severity: r.severity,
    content: r.content,
    link_url: r.link_url,
    dismissible: isNoticeDismissible(r),
    created_at: r.created_at,
  }));
}

export type DismissOutcome = 'dismissed' | 'not_visible' | 'not_dismissible';

/**
 * Records a dismissal for (tenant, notice, user). Refuses, writing nothing, unless the notice is
 * visible to this client (same predicate as the read) and dismissible. Idempotent.
 */
export async function dismissPortalNotice(
  conn: Conn,
  tenant: string,
  userId: string,
  clientId: string,
  noticeId: string,
  now: Date,
): Promise<DismissOutcome> {
  const db = tenantDb(conn, tenant);
  const query = db.table(`${NOTICES_TABLE} as ${N}`)
    .select(`${N}.severity`, `${N}.dismissible`)
    .where(`${N}.notice_id`, noticeId);
  applyNoticeVisibility(conn, tenant, query, clientId, now);
  const notice = (await query.first()) as { severity: NoticeSeverity; dismissible: boolean } | undefined;
  if (!notice) return 'not_visible';
  if (!isNoticeDismissible(notice)) return 'not_dismissible';
  await db.table(DISMISSALS_TABLE)
    .insert({ tenant, notice_id: noticeId, user_id: userId })
    .onConflict(['tenant', 'notice_id', 'user_id'])
    .ignore();
  return 'dismissed';
}
