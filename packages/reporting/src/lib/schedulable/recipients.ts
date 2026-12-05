/**
 * Who may receive a scheduled report.
 *
 * An internal recipient is sent a document rendered with the OWNER's access, so
 * being an active user is not enough: the recipient must be allowed to see that
 * report themselves. Otherwise a technician without billing read is mailed
 * Deferred Revenue, and a client-restricted user is mailed other clients' rows.
 * Every internal recipient therefore goes through the same
 * `checkScheduledReportAccess` the owner does — at create, at update, and again
 * at every send, because entitlements move between the two.
 *
 * A contact recipient is a client's own person. Three conditions, all required:
 * the report opts in to being shareable, it is not financial, and the contact
 * belongs to the client the report is about.
 */
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import type { IUserWithRoles } from '@alga-psa/types';
import { permitsContactRecipients, type SchedulableReportMeta } from './catalog';
import {
  checkScheduledReportAccess,
  createReportAccessCaches,
  permissionCacheKey,
  type ReportAccessCaches,
  type TenantEntitlement,
} from './reportAccess';
import type { RecipientRefusalCode } from './types';

export interface ResolvedUserRecipient {
  userId: string;
  email: string | null;
  name: string;
  locale: string | null;
}

export interface ResolvedContactRecipient {
  contactId: string;
  email: string | null;
  name: string;
  clientId: string | null;
}

export interface RecipientRefusal {
  kind: 'user' | 'contact';
  id: string;
  /** English detail, recorded on the run for the log. */
  reason: string;
  /** The same refusal as a code, so every surface can say it in its own language. */
  code: RecipientRefusalCode;
}

export interface QualifiedRecipients {
  users: ResolvedUserRecipient[];
  contacts: ResolvedContactRecipient[];
  refused: RecipientRefusal[];
}

interface UserRow {
  user_id: string;
  email: string | null;
  first_name: string | null;
  last_name: string | null;
  user_type: string;
  is_inactive: boolean;
  tenant: string;
}

function displayName(row: UserRow): string {
  return [row.first_name, row.last_name].filter(Boolean).join(' ').trim() || (row.email ?? row.user_id);
}

export interface QualifyRecipientsInput {
  tenant: string;
  report: SchedulableReportMeta;
  /** The client the report is about; null for a tenant-wide report. */
  clientId: string | null;
  entitlement: TenantEntitlement;
  userIds: readonly string[];
  contactIds: readonly string[];
  caches?: ReportAccessCaches;
}

/**
 * Answer "does this user hold the report's permissions?" for a whole set of
 * users in one statement per permission, and seed the access rule's cache with
 * the result.
 *
 * The rule still decides; this only saves it from reading one person's roles at
 * a time. Opening the recipient picker in a 200-user workspace asked 200 role
 * questions before this existed.
 */
async function prefillPermissionCache(
  knex: Knex | Knex.Transaction,
  tenant: string,
  report: SchedulableReportMeta,
  userIds: readonly string[],
  caches: ReportAccessCaches,
): Promise<void> {
  if (!caches.permissions || userIds.length === 0) return;
  for (const permission of report.requiredPermissions) {
    const [resource, action] = permission.split(':');
    const db = tenantDb(knex, tenant);
    const query = db.table('user_roles as ur');
    db.tenantJoin(query, 'roles as r', 'ur.role_id', 'r.role_id');
    db.tenantJoin(query, 'role_permissions as rp', 'r.role_id', 'rp.role_id');
    db.tenantJoin(query, 'permissions as p', 'rp.permission_id', 'p.permission_id');
    const rows = await query
      .whereIn('ur.user_id', [...userIds])
      // MSP roles and MSP permissions only: the same portal filter hasPermission
      // applies for an internal user.
      .where('r.msp', true)
      .where('p.msp', true)
      .where('p.resource', resource)
      .where('p.action', action)
      .distinct('ur.user_id');
    const holders = new Set((rows as Array<{ user_id: string }>).map((row) => row.user_id));
    for (const userId of userIds) {
      caches.permissions.set(permissionCacheKey(userId, permission), holders.has(userId));
    }
  }
}

/**
 * Split the requested recipients into those who qualify and those who do not,
 * with a reason for each refusal. The caller decides whether a refusal is fatal
 * (it is at create/update) or a skip (it is at send time).
 */
export async function qualifyRecipients(
  knex: Knex | Knex.Transaction,
  input: QualifyRecipientsInput,
): Promise<QualifiedRecipients> {
  const db = tenantDb(knex, input.tenant);
  const result: QualifiedRecipients = { users: [], contacts: [], refused: [] };
  const caches = input.caches ?? createReportAccessCaches();

  if (input.userIds.length > 0) {
    const rows: UserRow[] = await db
      .table('users')
      .whereIn('user_id', [...input.userIds])
      .select('user_id', 'email', 'first_name', 'last_name', 'user_type', 'is_inactive', 'tenant');
    const byId = new Map(rows.map((row) => [row.user_id, row]));
    await prefillPermissionCache(knex, input.tenant, input.report, rows.map((row) => row.user_id), caches);

    for (const userId of input.userIds) {
      const row = byId.get(userId);
      if (!row) {
        result.refused.push({
          kind: 'user',
          id: userId,
          code: 'user_missing',
          reason: 'The user no longer exists',
        });
        continue;
      }
      if (!row.email) {
        result.refused.push({
          kind: 'user',
          id: userId,
          code: 'user_no_email',
          reason: 'The user has no email address',
        });
        continue;
      }
      const access = await checkScheduledReportAccess(knex, {
        tenant: input.tenant,
        user: row as unknown as IUserWithRoles,
        report: input.report,
        clientId: input.clientId,
        entitlement: input.entitlement,
        caches,
      });
      if (!access.ok) {
        result.refused.push({ kind: 'user', id: userId, code: access.reason, reason: access.detail });
        continue;
      }
      result.users.push({
        userId,
        email: row.email,
        name: displayName(row),
        locale: null,
      });
    }
  }

  if (input.contactIds.length > 0) {
    if (!permitsContactRecipients(input.report)) {
      for (const contactId of input.contactIds) {
        result.refused.push({
          kind: 'contact',
          id: contactId,
          code: input.report.financial ? 'financial_report' : 'not_shareable',
          reason: input.report.financial
            ? `${input.report.reportId} is a financial report and is never emailed to client contacts`
            : `${input.report.reportId} is not shareable with client contacts`,
        });
      }
      return result;
    }

    const rows = await db
      .table('contacts')
      .whereIn('contact_name_id', [...input.contactIds])
      .select('contact_name_id', 'email', 'full_name', 'client_id', 'is_inactive');

    const byId = new Map((rows as any[]).map((row) => [row.contact_name_id, row]));
    for (const contactId of input.contactIds) {
      const row = byId.get(contactId);
      if (!row) {
        result.refused.push({
          kind: 'contact',
          id: contactId,
          code: 'contact_missing',
          reason: 'The contact no longer exists',
        });
        continue;
      }
      if (row.is_inactive) {
        result.refused.push({
          kind: 'contact',
          id: contactId,
          code: 'contact_inactive',
          reason: 'The contact is inactive',
        });
        continue;
      }
      if (!row.email) {
        result.refused.push({
          kind: 'contact',
          id: contactId,
          code: 'contact_no_email',
          reason: 'The contact has no email address',
        });
        continue;
      }
      if (!input.clientId || row.client_id !== input.clientId) {
        result.refused.push({
          kind: 'contact',
          id: contactId,
          code: 'contact_other_client',
          reason: 'The contact belongs to a different client than the report',
        });
        continue;
      }
      result.contacts.push({
        contactId,
        email: row.email,
        name: row.full_name ?? row.email,
        clientId: row.client_id,
      });
    }
  }

  return result;
}

/**
 * Internal users who could legitimately be put on a schedule for this report:
 * the recipient picker offers only these, so the dialog cannot propose someone
 * the save would then refuse.
 */
export async function listEligibleUserRecipients(
  knex: Knex | Knex.Transaction,
  input: {
    tenant: string;
    report: SchedulableReportMeta;
    clientId: string | null;
    entitlement: TenantEntitlement;
    caches?: ReportAccessCaches;
  },
): Promise<ResolvedUserRecipient[]> {
  const rows: UserRow[] = await tenantDb(knex, input.tenant)
    .table('users')
    .where({ user_type: 'internal', is_inactive: false })
    .whereNotNull('email')
    .orderBy(['first_name', 'last_name'])
    .select('user_id', 'email', 'first_name', 'last_name', 'user_type', 'is_inactive', 'tenant');

  // One statement per required permission and one shared authorization probe for
  // the whole roster, instead of both per person.
  const caches = input.caches ?? createReportAccessCaches();
  await prefillPermissionCache(knex, input.tenant, input.report, rows.map((row) => row.user_id), caches);

  const eligible: ResolvedUserRecipient[] = [];
  for (const row of rows) {
    const access = await checkScheduledReportAccess(knex, {
      tenant: input.tenant,
      user: row as unknown as IUserWithRoles,
      report: input.report,
      clientId: input.clientId,
      entitlement: input.entitlement,
      caches,
    });
    if (access.ok) {
      eligible.push({ userId: row.user_id, email: row.email, name: displayName(row), locale: null });
    }
  }
  return eligible;
}

/**
 * Active contacts of one client that have an email address. The caller has
 * already established that the report may reach this client's contacts at all.
 */
export async function listClientContactOptions(
  knex: Knex | Knex.Transaction,
  tenant: string,
  clientId: string,
): Promise<ResolvedContactRecipient[]> {
  const rows = await tenantDb(knex, tenant)
    .table('contacts')
    .where({ client_id: clientId })
    .whereNot('is_inactive', true)
    .whereNotNull('email')
    .orderBy('full_name')
    .select('contact_name_id', 'email', 'full_name', 'client_id');
  return (rows as any[]).map((row) => ({
    contactId: row.contact_name_id,
    email: row.email,
    name: row.full_name ?? row.email,
    clientId: row.client_id,
  }));
}
