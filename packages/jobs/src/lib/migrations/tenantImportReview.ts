import { createHash } from 'node:crypto';
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { dateTriggerSourceDefinitions } from '@alga-psa/event-schemas';
import { AmpSqliteReader } from '@alga-psa/migration-sdk';
import { AMP_ENTITY_TABLES, type AmpEntityType } from '@alga-psa/migration-spec';
import { findOwnWork, receivedSources } from './tenantImportFreshness';
import { findReplacements } from './tenantImportReplacements';
import { UNFINISHED_CLOCKS, changedOnArrival, sortedGaps } from './transferBlockers';
import { preflightWorkspaceTransfer } from './workspaceTransferPreflight';
import { REVIEW_REPORT, type NamedRecords, type ReviewedRole, type TenantImportReview } from './types';

const folded = (value: unknown): string => String(value ?? '').trim().toLowerCase();
/** Rows an admin is shown by name; the count beside them is always the whole number. */
const NAMED = 50;

type Validation = NonNullable<Parameters<typeof preflightWorkspaceTransfer>[3]>['validation'];

/**
 * Reads the whole package against the tenant that would receive it, and writes nothing.
 *
 * Nothing here is authority: the import checks the tenant again when it is started and once
 * more under a lock before its first write.
 */
export async function reviewTenantImport(knex: Knex, tenant: string, input: {
  packagePath: string; validation: Validation;
}): Promise<TenantImportReview> {
  const report = await preflightWorkspaceTransfer(knex, input.packagePath, tenant, { existingTarget: true, validation: input.validation });
  const own = tenantDb(knex, tenant);
  const target = await own.table('tenants').first('product_code', 'suspended_at', 'suspended_reason');
  const blockers = report.issues.map(({ code, entity }) => ({ code, ...(entity ? { entity } : {}) }));
  // AlgaDesk has no screens for most of what a full export holds.
  if ((target?.product_code ?? 'psa') !== 'psa') blockers.push({ code: 'TENANT_PRODUCT_UNSUPPORTED' });
  // Cancelled, or held for another import: open that one to resume or confirm it.
  if (target?.suspended_at) blockers.push({ code: 'TENANT_SUSPENDED' });
  // Not for a package that could not be read at all.
  if (report.package.manifest && await comesFromReceivedSource(knex, tenant, input.packagePath)) blockers.push({ code: 'SOURCE_ALREADY_IMPORTED' });
  const found = blockers.length ? [] : await findOwnWork(knex, tenant);

  const review: Omit<TenantImportReview, 'fingerprint'> = {
    state: blockers.length ? 'blocked' : found.length ? 'not_fresh' : 'ready',
    digest: report.package.sha256,
    packageId: report.package.manifest?.package_id ?? '',
    exportedAt: report.package.manifest?.export_completed_at ?? report.package.manifest?.created_at ?? null,
    counts: Object.fromEntries(Object.entries(report.stagedCounts).filter((entry): entry is [string, number] => Number(entry[1]) > 0)),
    gaps: sortedGaps([...report.gaps, ...changedOnArrival({ ...report.stagedCounts, [UNFINISHED_CLOCKS]: report.unfinishedClocks })]),
    blockers,
    found,
    people: { arriving: 0, matched: [], activeElsewhere: [] },
    duplicates: [],
    rolesChanging: [],
  };
  if (review.state === 'ready') Object.assign(review, await comparePeopleAndNames(knex, tenant, input.packagePath), await dateReminders(knex, tenant));
  return withFingerprint(review);
}

export function withFingerprint(review: Omit<TenantImportReview, 'fingerprint'>): TenantImportReview {
  return { ...review, fingerprint: createHash('sha256').update(JSON.stringify({ ...review, fingerprint: undefined })).digest('hex') };
}

/**
 * What the daily scan can start on imported records. The packaged workflows arrive paused, and nothing but a
 * workflow listens to the scan's events (a check-in that is due also sends email, but check-outs do not
 * travel), so only the workflows that are active here already are left.
 */
async function dateReminders(knex: Knex, tenant: string): Promise<Pick<TenantImportReview, 'reminders'>> {
  const events = new Set<unknown>(dateTriggerSourceDefinitions.flatMap(source => 'domainEvent' in source ? [source.domainEvent.eventType] : []));
  const own = tenantDb(knex, tenant), reminders: string[] = [];
  for (const { workflow_id, name } of await own.table('workflow_definitions').where({ status: 'published', is_paused: false }).orderBy('name').select('workflow_id', 'name')) {
    const trigger = (await own.table('workflow_definition_versions').where({ workflow_id }).orderBy('version', 'desc').first('definition_json'))?.definition_json?.trigger;
    if (trigger?.type === 'date' || (trigger?.type === 'event' && events.has(trigger.eventName))) reminders.push(String(name));
  }
  return reminders.length ? { reminders } : {};
}

/** An earlier import brought records of the same source; see `receivedSources`. */
async function comesFromReceivedSource(knex: Knex, tenant: string, packagePath: string): Promise<boolean> {
  const received = await receivedSources(knex, tenant);
  if (!received.size) return false;
  const reader = new AmpSqliteReader(packagePath);
  try {
    const tables = new Set<string>(reader.tableNames());
    // `entity` is always a constant of the format.
    return AMP_ENTITY_TABLES.some(entity => tables.has(entity) && (reader.validationDatabase
      .prepare(`SELECT DISTINCT external_identifier_namespace AS namespace FROM ${entity}`).all() as Array<{ namespace: unknown }>)
      .some(row => received.has(String(row.namespace))));
  } finally {
    reader.close();
  }
}

async function comparePeopleAndNames(knex: Knex, tenant: string, packagePath: string):
Promise<Pick<TenantImportReview, 'people' | 'duplicates' | 'replaces' | 'rolesChanging'>> {
  const own = tenantDb(knex, tenant);
  const reader = new AmpSqliteReader(packagePath);
  try {
    const tables = new Set<string>(reader.tableNames());
    const rows = (entity: AmpEntityType) => tables.has(entity) ? reader.readRows(entity) : [];

    const accounts = new Set((await own.table('users').select('email', 'user_type')).map(user => `${user.user_type}:${folded(user.email)}`));
    const matched: string[] = [], internal: string[] = [];
    let arriving = 0;
    for (const person of rows('people')) {
      const email = folded(person.email);
      if (email && accounts.delete(`${person.principal_type}:${email}`)) { matched.push(email); continue; }
      arriving += 1;
      if (email && person.principal_type === 'internal' && person.inactive !== 1) internal.push(email);
    }

    const replaces = await findReplacements(knex, tenant, rows);
    const becomesOne = new Set(replaces?.records.map(({ entity, packageRecordId }) => `${entity}:${packageRecordId}`));
    const duplicates: NamedRecords[] = [];
    for (const [entity, table, column, name] of [
      ['organizations', 'clients', 'client_name', (row: Record<string, unknown>) => row.name],
      ['contacts', 'contacts', 'full_name', (row: Record<string, unknown>) => [row.first_name, row.last_name].filter(Boolean).join(' ')],
      ['services', 'service_catalog', 'service_name', (row: Record<string, unknown>) => row.name],
      ['teams', 'teams', 'team_name', (row: Record<string, unknown>) => row.name],
      ['invoice_layouts', 'invoice_templates', 'name', (row: Record<string, unknown>) => row.name],
      ['quote_layouts', 'quote_document_templates', 'name', (row: Record<string, unknown>) => row.name],
      ['discounts', 'discounts', 'discount_name', (row: Record<string, unknown>) => row.name],
      ['contract_templates', 'contract_templates', 'template_name', (row: Record<string, unknown>) => row.name],
      ['contract_line_presets', 'contract_line_presets', 'preset_name', (row: Record<string, unknown>) => row.name],
      ['marketplace_pricing_policies', 'marketplace_pricing_policies', 'policy_name', (row: Record<string, unknown>) => row.name],
    ] as const) {
      if (!await knex.schema.hasTable(table)) continue;
      const here = new Set((await own.table(table).pluck(column)).map(folded).filter(Boolean));
      if (!here.size) continue;
      // A policy with the key of one that is here gets another key.
      const keys = new Set(entity === 'marketplace_pricing_policies' ? await own.table(table).pluck('policy_key') : []);
      // The product's own service is one row on both sides, not two.
      here.delete('miscellaneous / one-time charge');
      const names = new Set<string>();
      let count = 0;
      for (const row of rows(entity)) {
        const packaged = name(row);
        if (!(here.has(folded(packaged)) || keys.has(row.key)) || becomesOne.has(`${entity}:${row.package_record_id}`)) continue;
        count += 1;
        if (names.size < NAMED) names.add(String(packaged));
      }
      if (count) duplicates.push({ area: entity, count, names: [...names] });
    }

    return {
      people: { arriving, matched, activeElsewhere: await activeInAnotherTenant(knex, tenant, internal) },
      duplicates,
      ...(replaces ? { replaces } : {}),
      rolesChanging: await rolesChanging(knex, tenant, rows),
    };
  } finally {
    reader.close();
  }
}

/** Internal emails are unique across tenants, so one that is in use elsewhere cannot be activated here. */
async function activeInAnotherTenant(knex: Knex, tenant: string, emails: string[]): Promise<string[]> {
  const found = new Set<string>();
  for (let offset = 0; offset < emails.length; offset += 500) {
    const batch = emails.slice(offset, offset + 500);
    const taken: Array<{ email: string }> = await tenantDb(knex, tenant)
      .unscoped('users', 'internal user emails are unique across tenants, as when one is created by hand')
      .where({ user_type: 'internal', is_inactive: false }).whereNot({ tenant })
      .whereRaw(`lower(email) in (${batch.map(() => '?').join(', ')})`, batch).select('email');
    for (const { email } of taken) found.add(folded(email));
  }
  return [...found];
}

/**
 * Roles that exist on both sides and whose permissions differ. The main Admin role only gains. So do
 * the roles of whoever starts the import, which the screen says: it need not be who uploaded the package.
 */
async function rolesChanging(knex: Knex, tenant: string,
  rows: (entity: AmpEntityType) => Iterable<Record<string, unknown>>): Promise<ReviewedRole[]> {
  const own = tenantDb(knex, tenant);
  const side = (msp: unknown, client: unknown) => `${msp === true || msp === 1}/${client === true || client === 1}`;
  const permissions = new Map<string, string>();
  for (const row of rows('permissions')) permissions.set(String(row.package_record_id), `${row.resource}:${row.action}:${side(row.internal, row.external)}`);
  const packaged = new Map<string, Set<string>>();
  for (const row of rows('role_grants')) {
    const role = String(row.role_package_record_id), permission = permissions.get(String(row.permission_package_record_id));
    if (permission) (packaged.get(role) ?? packaged.set(role, new Set()).get(role)!).add(permission);
  }
  const catalog = new Map((await own.table('permissions').select('permission_id', 'resource', 'action', 'msp', 'client'))
    .map(row => [row.permission_id, `${row.resource}:${row.action}:${side(row.msp, row.client)}`]));
  const known = new Set(catalog.values());
  const roles = await own.table('roles').whereNull('managed_by').select('role_id', 'role_name', 'msp', 'client');
  const changing: ReviewedRole[] = [];
  // Paired as the import pairs them: the role spelled the same first, and one that is spelled otherwise only when no other is.
  const incoming = [...rows('roles')], paired = new Set<string>();
  const sameSide = (existing: Record<string, unknown>, row: Record<string, unknown>) => side(existing.msp, existing.client) === side(row.internal, row.external);
  const spelledSame = (existing: Record<string, unknown>, row: Record<string, unknown>) => existing.role_name === row.name && sameSide(existing, row);
  for (const row of incoming) {
    const role = roles.find(existing => spelledSame(existing, row)) ?? roles.find(existing => folded(existing.role_name) === folded(row.name)
      && sameSide(existing, row) && !paired.has(existing.role_id) && !incoming.some(other => spelledSame(existing, other)));
    if (!role) continue;
    paired.add(role.role_id);
    const gainsOnly = role.msp && folded(role.role_name) === 'admin';
    const here = new Set((await own.table('role_permissions').where({ role_id: role.role_id }).pluck('permission_id')).map(id => catalog.get(id)));
    const there = new Set([...(packaged.get(String(row.package_record_id)) ?? [])].filter(permission => known.has(permission)));
    if ([...there].some(permission => !here.has(permission)) || (!gainsOnly && [...here].some(permission => permission && !there.has(permission)))) {
      changing.push({ name: String(role.role_name), side: role.msp ? 'staff' : 'client_portal' });
    }
  }
  return changing;
}

export async function loadReview(knex: Knex, tenant: string, jobId: string): Promise<TenantImportReview | null> {
  const row = await tenantDb(knex, tenant).table('migration_reports').where({ migration_job_id: jobId, report_type: REVIEW_REPORT }).first('summary');
  return row ? (typeof row.summary === 'string' ? JSON.parse(row.summary) : row.summary) as TenantImportReview : null;
}

export async function saveReport(knex: Knex, tenant: string, jobId: string, type: string, summary: unknown): Promise<void> {
  const own = tenantDb(knex, tenant);
  await own.table('migration_reports').where({ migration_job_id: jobId, report_type: type }).delete();
  await own.table('migration_reports').insert({ tenant, migration_job_id: jobId, report_type: type, summary: JSON.stringify(summary) });
}
