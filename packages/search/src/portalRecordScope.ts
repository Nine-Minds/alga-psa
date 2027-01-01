import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import logger from '@alga-psa/core/logger';
import { DEFAULT_CLIENT_PORTAL_CONFIG, isClientUserType } from '@alga-psa/types';
import {
  applyAssetVisibilityFilter,
  applyProjectVisibilityFilter,
  type ContactVisibilityContext,
} from '@alga-psa/authorization/portal/visibility';
import { getClientContactVisibilityContext } from '@alga-psa/authorization/portal/visibility.server';

import type { SearchAclPrincipal } from './acl';

/**
 * What a client-portal subject may read of projects and assets, for search: the portal's own
 * contact filters (`applyProjectVisibilityFilter`, `applyAssetVisibilityFilter`) plus the project
 * page's rules for phases and tasks (client-project-details.ts).
 */

export type PortalRecordType = 'project' | 'project_phase' | 'project_task' | 'asset';

/** The task fields the portal shows when a project's config does not name them. */
const DEFAULT_VISIBLE_TASK_FIELDS = ['task_name', 'due_date', 'status'];

function portalSubjects(acl: SearchAclPrincipal) {
  return (acl.policySubjects ?? []).filter((entry) => isClientUserType(entry.user.user_type));
}

/** True when any subject is a client-portal user, including one side of an act-as pair. */
export function requiresPortalScope(acl: SearchAclPrincipal): boolean {
  return acl.isInternal === false || portalSubjects(acl).length > 0;
}

const pendingScopes = new WeakMap<SearchAclPrincipal, Promise<ContactVisibilityContext[] | null>>();
const resolvedScopes = new WeakMap<SearchAclPrincipal, ContactVisibilityContext[] | null>();

/**
 * One visibility context per client-portal subject, resolved once per principal. `[]` when no
 * subject is a portal user; `null` when a context cannot be resolved, which readers treat as
 * "nothing is visible".
 */
export function loadPortalScope(
  knex: Knex,
  acl: SearchAclPrincipal,
): Promise<ContactVisibilityContext[] | null> {
  let pending = pendingScopes.get(acl);
  if (!pending) {
    pending = resolvePortalScope(knex, acl).then((scope) => {
      resolvedScopes.set(acl, scope);
      return scope;
    });
    pendingScopes.set(acl, pending);
  }
  return pending;
}

/** The scope `loadPortalScope` resolved, for synchronous SQL compilers; null when it never did. */
export function peekPortalScope(acl: SearchAclPrincipal): ContactVisibilityContext[] | null {
  return resolvedScopes.get(acl) ?? null;
}

async function resolvePortalScope(
  knex: Knex,
  acl: SearchAclPrincipal,
): Promise<ContactVisibilityContext[] | null> {
  if (!requiresPortalScope(acl)) return [];
  const tenant = acl.tenant;
  const subjects = portalSubjects(acl);
  if (!tenant || subjects.length === 0) return null;
  try {
    return await Promise.all(subjects.map((entry) => {
      if (!entry.user.contact_id) throw new Error('Portal user has no contact');
      return getClientContactVisibilityContext(knex as Knex.Transaction, tenant, entry.user.contact_id);
    }));
  } catch (error) {
    logger.warn('[SearchACL] Failed to resolve portal visibility; failing closed', {
      tenant,
      userId: acl.userId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

const configSql = (projectAlias: string) => `coalesce(${projectAlias}.client_portal_config::jsonb, ?::jsonb)`;

function configFlagSql(knex: Knex, projectAlias: string, flag: 'show_phases' | 'show_tasks'): Knex.Raw {
  return knex.raw(
    `coalesce(${configSql(projectAlias)} ->> '${flag}', 'false') = 'true'`,
    [JSON.stringify(DEFAULT_CLIENT_PORTAL_CONFIG)],
  );
}

/** Whether a task's project shows `field` of its tasks in the portal. */
export function portalTaskFieldSql(
  knex: Knex,
  projectAlias: string,
  field: 'task_name' | 'description',
): Knex.Raw {
  return knex.raw(
    `coalesce(nullif(${configSql(projectAlias)} -> 'visible_task_fields', 'null'::jsonb), ?::jsonb) @> '["${field}"]'::jsonb`,
    [JSON.stringify(DEFAULT_CLIENT_PORTAL_CONFIG), JSON.stringify(DEFAULT_VISIBLE_TASK_FIELDS)],
  );
}

export interface PortalRecordAliases {
  project?: string;
  asset?: string;
  /** `project_status_mappings`, inner joined: a task with no mapping is hidden. */
  statusMapping?: string;
}

/** Narrow a query that already joins the record's source rows, once per portal subject. */
export function applyPortalRecordScope(
  query: Knex.QueryBuilder,
  knex: Knex,
  scopes: readonly ContactVisibilityContext[],
  type: PortalRecordType,
  aliases: PortalRecordAliases,
): void {
  if (scopes.length === 0) return;
  for (const visibility of scopes) {
    if (type === 'asset') {
      applyAssetVisibilityFilter(query, visibility, {
        clientColumn: `${aliases.asset}.client_id`,
        contactColumn: `${aliases.asset}.contact_name_id`,
        sharedWorkspace: { sharedWorkspaceIdColumn: `${aliases.asset}.asset_id` },
      });
    } else {
      applyProjectVisibilityFilter(query, visibility, {
        clientColumn: `${aliases.project}.client_id`,
        contactColumn: `${aliases.project}.contact_name_id`,
      });
    }
  }
  if (type === 'asset') return;
  const project = aliases.project!;
  query.where(`${project}.is_inactive`, false);
  if (type === 'project_phase') query.whereRaw('?', [configFlagSql(knex, project, 'show_phases')]);
  if (type === 'project_task') {
    query
      .whereRaw('?', [configFlagSql(knex, project, 'show_tasks')])
      // The portal would show no title for the task without its name.
      .whereRaw('?', [portalTaskFieldSql(knex, project, 'task_name')])
      .where(`${aliases.statusMapping}.is_visible`, true);
  }
}

/** The portal-visible source rows of `type`, and the column an index row's `object_id` names. */
export function portalRecordQuery(
  knex: Knex,
  tenant: string,
  scopes: readonly ContactVisibilityContext[],
  type: PortalRecordType,
): { query: Knex.QueryBuilder; idColumn: string; projectAlias: string } {
  const db = tenantDb(knex, tenant);
  const aliases: PortalRecordAliases = { project: 'pv_p', asset: 'pv_a', statusMapping: 'pv_psm' };
  let query: Knex.QueryBuilder;
  let idColumn: string;
  if (type === 'asset') {
    query = db.table('assets as pv_a');
    idColumn = 'pv_a.asset_id';
  } else if (type === 'project') {
    query = db.table('projects as pv_p');
    idColumn = 'pv_p.project_id';
  } else if (type === 'project_phase') {
    query = db.table('project_phases as pv_ph');
    db.tenantJoin(query, 'projects as pv_p', 'pv_p.project_id', 'pv_ph.project_id');
    idColumn = 'pv_ph.phase_id';
  } else {
    query = db.table('project_tasks as pv_pt');
    db.tenantJoin(query, 'project_phases as pv_ph', 'pv_ph.phase_id', 'pv_pt.phase_id');
    db.tenantJoin(query, 'projects as pv_p', 'pv_p.project_id', 'pv_ph.project_id');
    db.tenantJoin(query, 'project_status_mappings as pv_psm', 'pv_psm.project_status_mapping_id', 'pv_pt.project_status_mapping_id');
    idColumn = 'pv_pt.task_id';
  }
  applyPortalRecordScope(query, knex, scopes, type, aliases);
  return { query, idColumn, projectAlias: 'pv_p' };
}

/** Which of `ids` the portal subjects may read, and for tasks whether they see the description. */
export async function portalVisibleRecords(
  knex: Knex,
  tenant: string,
  scopes: readonly ContactVisibilityContext[],
  type: PortalRecordType,
  ids: readonly string[],
): Promise<Map<string, { descriptionVisible: boolean }>> {
  if (ids.length === 0) return new Map();
  const { query, idColumn, projectAlias } = portalRecordQuery(knex, tenant, scopes, type);
  const rows = (await query.whereIn(idColumn, [...ids]).select(
    `${idColumn} as id`,
    type === 'project_task'
      ? knex.raw('(?) as description_visible', [portalTaskFieldSql(knex, projectAlias, 'description')])
      : knex.raw('true as description_visible'),
  )) as Array<{ id: string; description_visible: boolean }>;
  return new Map(rows.map((row) => [row.id, { descriptionVisible: row.description_visible === true }]));
}
