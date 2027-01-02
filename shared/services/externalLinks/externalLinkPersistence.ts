import { isDeepStrictEqual } from 'node:util';
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import {
  EXTERNAL_ENTITY_LINK_ENTITY_TYPES,
  EXTERNAL_LINK_IDENTITY_RELATIONSHIPS,
  EXTERNAL_LINK_RELATIONSHIPS,
  type ExternalEntityLinkEntityType,
  type ExternalLinkRelationship,
  type ExternalSystemActor,
  type ExternalSystemDefinition,
  type IExternalEntityLink,
  type ITenantExternalSystem,
  externalLinkSite,
  renderExternalLinkUrl,
  resolveExternalSystem,
  safeExternalUrl,
} from '@alga-psa/types';

/**
 * Validation and persistence for external links, whatever owns them: a ticket, a project, a project
 * task, or a comment on a ticket or task. Nothing here checks permissions; the ticket and project
 * action layers authorize the owner first.
 *
 * Kept outside the `'use server'` action modules so create paths (REST services, inbound webhooks) can
 * write links in the same transaction as the owning entity. Events, timeline entries and changes by
 * trusted code are in `./externalLinkLifecycle.ts`; the ticket layer on top is
 * `../tickets/externalLinkPersistence.ts`. See docs/plans/2026-09-13-ticket-external-system-link-plan.md
 * and docs/plans/2026-11-09-hudu-doc-links-plan.md §2.5.
 */

export type ExternalLinkErrorCode =
  | 'ticket_not_found'
  | 'project_not_found'
  | 'task_not_found'
  | 'comment_not_found'
  | 'link_not_found'
  | 'system_not_found'
  | 'external_id_required'
  | 'invalid_url'
  | 'invalid_relationship'
  | 'invalid_entity_type'
  | 'origin_exists'
  | 'duplicate_external_link'
  | 'ambiguous_external_link'
  | 'system_in_use'
  | 'invalid_system_key'
  | 'system_label_required'
  | 'url_required'
  | 'invalid_visibility';

export class ExternalLinkValidationError extends Error {
  readonly code: ExternalLinkErrorCode;

  constructor(code: ExternalLinkErrorCode, message: string) {
    super(message);
    this.name = 'ExternalLinkValidationError';
    this.code = code;
  }
}

/** The external record and how it relates to its owner; the same for every kind of owner. */
export interface ExternalLinkFields {
  portal_visible?: boolean;
  system: string;
  external_id: string;
  external_parent_id?: string | null;
  realm?: string | null;
  url?: string | null;
  title?: string | null;
  relationship?: ExternalLinkRelationship;
  actor?: ExternalSystemActor | null;
  external_status?: string | null;
  external_updated_at?: string | null;
  last_synced_at?: string | null;
  metadata?: Record<string, unknown> | null;
}

export interface UpdateExternalLinkPatch {
  portal_visible?: boolean;
  relationship?: ExternalLinkRelationship;
  url?: string | null;
  title?: string | null;
  actor?: ExternalSystemActor | null;
  external_status?: string | null;
  external_updated_at?: string | null;
  last_synced_at?: string | null;
  metadata?: Record<string, unknown> | null;
}

function tenantTable(conn: Knex | Knex.Transaction, tenant: string, table: string): Knex.QueryBuilder {
  return tenantDb(conn, tenant).table(table);
}

export async function loadTenantExternalSystems(
  conn: Knex | Knex.Transaction,
  tenant: string,
): Promise<ITenantExternalSystem[]> {
  return tenantTable(conn, tenant, 'tenant_external_systems').select('*');
}

/** What a link is being put on. A comment names its ticket or task too, so it cannot be reached through another. */
export type LinkOwnerTarget =
  | { entity_type: 'ticket'; ticket_id: string }
  | { entity_type: 'comment'; ticket_id: string; comment_id?: string | null }
  | { entity_type: 'project'; project_id: string }
  | { entity_type: 'project_task'; task_id: string }
  | { entity_type: 'project_task_comment'; task_id: string; comment_id?: string | null };

/** The identity and owner columns of a link row; only the columns its type owns are set (EXTERNAL_LINK_OWNER_COLUMNS). */
export interface ExternalLinkOwner {
  entity_type: ExternalEntityLinkEntityType;
  entity_id: string;
  ticket_id?: string;
  project_id?: string;
  task_id?: string;
}

/** Resolve a target to its owner columns, or throw the structured not-found error for the missing part. */
export async function resolveLinkOwner(
  conn: Knex | Knex.Transaction,
  tenant: string,
  target: LinkOwnerTarget,
): Promise<ExternalLinkOwner> {
  switch (target.entity_type) {
    case 'ticket':
    case 'comment': {
      const ticketId = target.ticket_id;
      if (!(await tenantTable(conn, tenant, 'tickets').where({ ticket_id: ticketId }).first('ticket_id'))) {
        throw new ExternalLinkValidationError('ticket_not_found', 'Ticket not found');
      }
      if (target.entity_type === 'ticket') {
        return { entity_type: 'ticket', entity_id: ticketId, ticket_id: ticketId };
      }
      const commentId = requireCommentId(target.comment_id);
      const comment = await tenantTable(conn, tenant, 'comments')
        .where({ comment_id: commentId, ticket_id: ticketId })
        .first('comment_id');
      if (!comment) {
        throw new ExternalLinkValidationError('comment_not_found', 'Comment not found on this ticket');
      }
      return { entity_type: 'comment', entity_id: commentId, ticket_id: ticketId };
    }
    case 'project': {
      const projectId = target.project_id;
      if (!(await tenantTable(conn, tenant, 'projects').where({ project_id: projectId }).first('project_id'))) {
        throw new ExternalLinkValidationError('project_not_found', 'Project not found');
      }
      return { entity_type: 'project', entity_id: projectId, project_id: projectId };
    }
    case 'project_task':
    case 'project_task_comment': {
      const taskId = target.task_id;
      const db = tenantDb(conn, tenant);
      const query = db.table('project_tasks as pt');
      db.tenantJoin(query, 'project_phases as pp', 'pt.phase_id', 'pp.phase_id');
      const task: { project_id: string } | undefined = await query.where('pt.task_id', taskId).first('pp.project_id');
      if (!task) {
        throw new ExternalLinkValidationError('task_not_found', 'Task not found');
      }
      const owner = { project_id: task.project_id, task_id: taskId };
      if (target.entity_type === 'project_task') {
        return { ...owner, entity_type: 'project_task', entity_id: taskId };
      }
      const commentId = requireCommentId(target.comment_id);
      const comment = await tenantTable(conn, tenant, 'project_task_comments')
        .where({ task_comment_id: commentId, task_id: taskId })
        .whereNull('deleted_at')
        .first('task_comment_id');
      if (!comment) {
        throw new ExternalLinkValidationError('comment_not_found', 'Comment not found on this task');
      }
      return { ...owner, entity_type: 'project_task_comment', entity_id: commentId };
    }
  }
}

function requireCommentId(commentId: string | null | undefined): string {
  const trimmed = commentId?.trim();
  if (!trimmed) {
    throw new ExternalLinkValidationError('comment_not_found', 'Comment ID is required for comment links');
  }
  return trimmed;
}

/** An entity type from a caller, held to the types that caller may link. The first one is the default. */
export function normalizeLinkEntityType<T extends ExternalEntityLinkEntityType>(
  value: unknown,
  allowed: readonly [T, ...T[]],
): T {
  if (value == null) return allowed[0];
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
    throw new ExternalLinkValidationError(
      'invalid_entity_type',
      `Entity type must be ${allowed.map((type) => `'${type}'`).join(' or ')}`,
    );
  }
  return value as T;
}

export function validatePortalVisibility(value: unknown, entityType: ExternalEntityLinkEntityType): boolean {
  if (value !== undefined && typeof value !== 'boolean') {
    throw new ExternalLinkValidationError('invalid_visibility', 'Visibility must be a boolean');
  }
  if (value === true && entityType !== 'ticket') {
    throw new ExternalLinkValidationError('invalid_visibility', 'Only ticket-level links can be shared');
  }
  return value === true;
}

function normalizeRelationship(value: unknown): ExternalLinkRelationship {
  if (value == null) {
    return 'reference';
  }
  if (
    typeof value !== 'string'
    || !(EXTERNAL_LINK_RELATIONSHIPS as readonly string[]).includes(value)
  ) {
    throw new ExternalLinkValidationError(
      'invalid_relationship',
      "Relationship must be 'origin', 'mirror', or 'reference'",
    );
  }
  return value as ExternalLinkRelationship;
}

/**
 * Require a safe destination unless the registry explicitly supports retained
 * text identities. An explicit unsafe URL is never accepted.
 */
export function assertLinkDestination(
  definition: ExternalSystemDefinition | null,
  link: Pick<IExternalEntityLink, 'external_id' | 'realm' | 'url'> & { entity_type?: ExternalEntityLinkEntityType },
): void {
  if (definition?.allowTextIdentity && !link.url) return;
  if (!renderExternalLinkUrl(definition, link)) {
    throw new ExternalLinkValidationError(
      'url_required',
      'A clickable URL is required: provide an explicit URL or the fields the external system template needs',
    );
  }
}

export interface LinkTargetInput {
  /** Set for a stored link, because a project has its own address in a system. Templates have no owner yet. */
  entity_type?: ExternalEntityLinkEntityType;
  system: string;
  external_id: string;
  realm?: string | null;
  url?: string | null;
}

export interface ValidatedLinkTarget {
  definition: ExternalSystemDefinition;
  system: string;
  external_id: string;
  realm: string | null;
  url: string | null;
}

/**
 * The pure rules every link target obeys, with no owner lookups: external id present, system
 * resolves, `url` is a safe http(s) URL, and the link has somewhere clickable to go. A blank realm is
 * read from the URL when the system's template recognises it; a supplied one is kept. Used by
 * `prepareExternalLinkFor` (stored links) and by ticket-template save validation.
 */
export function validateLinkTarget(
  tenantSystems: readonly ITenantExternalSystem[],
  input: LinkTargetInput,
): ValidatedLinkTarget {
  const externalId = typeof input.external_id === 'string' ? input.external_id.trim() : '';
  if (!externalId) {
    throw new ExternalLinkValidationError('external_id_required', 'External ID is required');
  }

  const definition = resolveExternalSystem(tenantSystems, input.system);
  if (!definition) {
    throw new ExternalLinkValidationError(
      'system_not_found',
      `Unknown external system '${input.system}'`,
    );
  }

  let url: string | null = null;
  if (input.url != null && input.url !== '') {
    url = safeExternalUrl(input.url);
    if (!url) {
      throw new ExternalLinkValidationError('invalid_url', 'URL must be a valid http(s) URL');
    }
  }

  // The site is part of the record's identity, so a URL that names it fills a blank realm.
  const realm = externalLinkSite(definition, { entity_type: input.entity_type, external_id: externalId, realm: input.realm, url });
  assertLinkDestination(definition, { entity_type: input.entity_type, external_id: externalId, realm, url });
  return { definition, system: definition.key, external_id: externalId, realm, url };
}

export interface PreparedExternalLink extends ExternalLinkOwner {
  portal_visible: boolean;
  system: string;
  external_id: string;
  external_parent_id: string | null;
  realm: string | null;
  url: string | null;
  title: string | null;
  relationship: ExternalLinkRelationship;
  actor: ExternalSystemActor | null;
  external_status: string | null;
  external_updated_at: string | null;
  last_synced_at?: string;
  metadata: Record<string, unknown> | null;
}

/**
 * Validate and normalize one link input. Throws ExternalLinkValidationError on
 * any expected failure so callers can map to a structured action/API error.
 */
export async function prepareExternalLinkFor(
  conn: Knex | Knex.Transaction,
  tenant: string,
  target: LinkOwnerTarget,
  input: ExternalLinkFields,
): Promise<PreparedExternalLink> {
  const relationship = normalizeRelationship(input.relationship);
  const portalVisible = validatePortalVisibility(input.portal_visible, target.entity_type);

  // external_id is checked before the system lookup so a missing id never costs a query.
  if (typeof input.external_id !== 'string' || !input.external_id.trim()) {
    throw new ExternalLinkValidationError('external_id_required', 'External ID is required');
  }
  const tenantSystems = await loadTenantExternalSystems(conn, tenant);
  const record = validateLinkTarget(tenantSystems, { ...input, entity_type: target.entity_type });
  const owner = await resolveLinkOwner(conn, tenant, target);

  return {
    ...owner,
    portal_visible: portalVisible,
    system: record.system,
    external_id: record.external_id,
    external_parent_id: input.external_parent_id?.trim() || null,
    realm: record.realm,
    url: record.url,
    title: input.title?.trim() || null,
    relationship,
    actor: input.actor ?? null,
    external_status: input.external_status ?? null,
    external_updated_at: input.external_updated_at ?? null,
    ...(input.last_synced_at ? { last_synced_at: input.last_synced_at } : {}),
    metadata: input.metadata ?? null,
  };
}

export function isUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: string }).code === '23505';
}

export function uniqueViolationTargets(error: unknown): string {
  const constraint = (error as { constraint?: string }).constraint ?? '';
  return constraint;
}

export interface LinkConflictCandidate {
  entity_type: ExternalEntityLinkEntityType;
  entity_id: string;
  system: string;
  external_id: string;
  external_parent_id: string | null;
  realm: string | null;
  url: string | null;
  relationship: ExternalLinkRelationship;
}

/**
 * The relationship-scoped uniqueness rule, mirroring the partial unique indexes
 * (docs/plans/2026-11-09-hudu-doc-links-plan.md §2.1):
 *  - `origin` / `mirror` are identity links: one Alga entity per external record per level
 *    (`external_entity_links_external_unique`, which only covers origin and mirror rows), and at most
 *    one origin per entity.
 *  - `reference` is a citation: many entities may cite one record, but an entity cites it once
 *    (`external_entity_links_reference_unique`).
 * A record is its system, site, parent and external id. The site is compared exactly as typed; for a
 * link stored without one it is the site its URL names, which the indexes cannot see.
 * `excludeLinkId` lets an update re-run the check for the row being changed.
 */
export async function assertNoLinkConflict(
  conn: Knex | Knex.Transaction,
  tenant: string,
  candidate: LinkConflictCandidate,
  excludeLinkId?: string,
): Promise<void> {
  const isLinked = async (scope: (query: Knex.QueryBuilder) => Knex.QueryBuilder): Promise<boolean> => {
    const q = tenantTable(conn, tenant, 'external_entity_links')
      .where({
        entity_type: candidate.entity_type,
        system: candidate.system,
        external_id: candidate.external_id,
      })
      .whereRaw("COALESCE(external_parent_id, '') = ?", [candidate.external_parent_id ?? '']);
    if (excludeLinkId) q.whereNot({ link_id: excludeLinkId });
    const rows: Pick<IExternalEntityLink, 'entity_type' | 'external_id' | 'realm' | 'url'>[] =
      await scope(q).select('entity_type', 'external_id', 'realm', 'url');
    if (rows.length === 0) return false;
    if (rows.some((row) => (row.realm ?? '') === (candidate.realm ?? ''))) return true;
    const definition = resolveExternalSystem(await loadTenantExternalSystems(conn, tenant), candidate.system);
    const site = externalLinkSite(definition, candidate);
    return rows.some((row) => externalLinkSite(definition, row) === site);
  };

  if (!(EXTERNAL_LINK_IDENTITY_RELATIONSHIPS as readonly string[]).includes(candidate.relationship)) {
    if (await isLinked((q) => q.where({ entity_id: candidate.entity_id, relationship: 'reference' }))) {
      throw new ExternalLinkValidationError(
        'duplicate_external_link',
        'That external record is already linked',
      );
    }
    return;
  }

  if (await isLinked((q) => q.whereIn('relationship', [...EXTERNAL_LINK_IDENTITY_RELATIONSHIPS]))) {
    throw new ExternalLinkValidationError(
      'duplicate_external_link',
      'That external record is already linked',
    );
  }

  if (candidate.relationship === 'origin') {
    const q = tenantTable(conn, tenant, 'external_entity_links')
      .where({
        entity_type: candidate.entity_type,
        entity_id: candidate.entity_id,
        relationship: 'origin',
      })
      .select('link_id');
    if (excludeLinkId) q.whereNot({ link_id: excludeLinkId });
    if (await q.first()) {
      throw new ExternalLinkValidationError('origin_exists', 'This entity already has an origin link');
    }
  }
}

/**
 * Insert a prepared link. Conflicts surface as structured errors and abort the
 * surrounding transaction — a conflicting link must roll back the entity it was
 * created with, never be silently dropped. The DB uniqueness indexes are the
 * backstop; the pre-checks give a clean error instead of a raw 23505.
 */
export async function insertExternalLink(
  trx: Knex.Transaction,
  tenant: string,
  prepared: PreparedExternalLink,
  createdBy: string | null,
): Promise<IExternalEntityLink> {
  await assertNoLinkConflict(trx, tenant, prepared);

  try {
    const [row] = await tenantTable(trx, tenant, 'external_entity_links')
      .insert({
        tenant,
        ...prepared,
        created_by: createdBy,
      })
      .returning('*');
    return row;
  } catch (error) {
    if (isUniqueViolation(error)) {
      const target = uniqueViolationTargets(error);
      if (target.includes('origin')) {
        throw new ExternalLinkValidationError('origin_exists', 'This entity already has an origin link');
      }
      throw new ExternalLinkValidationError(
        'duplicate_external_link',
        'That external record is already linked',
      );
    }
    throw error;
  }
}

/**
 * Apply a patch to a link row the caller has locked and authorized. Identity (system, id, site, parent)
 * never changes; a new relationship, or a new URL that names another site, re-runs the uniqueness rule.
 */
export async function applyExternalLinkUpdate(
  trx: Knex.Transaction,
  tenant: string,
  existing: IExternalEntityLink,
  patch: UpdateExternalLinkPatch,
): Promise<IExternalEntityLink> {
  const updates: Record<string, unknown> = { updated_at: trx.fn.now() };
  if (patch.portal_visible !== undefined) {
    updates.portal_visible = validatePortalVisibility(patch.portal_visible, existing.entity_type);
  }

  if (patch.url !== undefined) {
    if (patch.url === null || patch.url === '') {
      updates.url = null;
    } else {
      const safe = safeExternalUrl(patch.url);
      if (!safe) {
        throw new ExternalLinkValidationError('invalid_url', 'URL must be a valid http(s) URL');
      }
      updates.url = safe;
    }
  }
  const systems = await loadTenantExternalSystems(trx, tenant);
  const definition = resolveExternalSystem(systems, existing.system);
  const target = {
    entity_type: existing.entity_type,
    external_id: existing.external_id,
    realm: existing.realm ?? null,
    url: updates.url !== undefined ? (updates.url as string | null) : (existing.url ?? null),
  };

  const relationship = patch.relationship ?? existing.relationship;
  if (relationship !== existing.relationship
    || externalLinkSite(definition, target) !== externalLinkSite(definition, existing)) {
    // Identity (origin/mirror) and citation (reference) links follow different uniqueness
    // rules, so changing the relationship re-runs the pre-check for the new one. So does a new
    // URL on a link stored without a site, because the URL then says which record it is.
    await assertNoLinkConflict(
      trx,
      tenant,
      {
        entity_id: existing.entity_id,
        system: existing.system,
        external_parent_id: existing.external_parent_id ?? null,
        ...target,
        relationship,
      },
      existing.link_id,
    );
    updates.relationship = relationship;
  }

  if (patch.title !== undefined) updates.title = patch.title?.trim() || null;
  if (patch.actor !== undefined) updates.actor = patch.actor;
  if (patch.external_status !== undefined) updates.external_status = patch.external_status;
  if (patch.external_updated_at !== undefined) updates.external_updated_at = patch.external_updated_at;
  if (patch.last_synced_at !== undefined) updates.last_synced_at = patch.last_synced_at;
  if (patch.metadata !== undefined) updates.metadata = patch.metadata;

  // Apply the registry destination contract to edits that can change where the link goes. A sync must
  // still be able to stamp a link whose system has lost its address pattern since.
  if (patch.url !== undefined || patch.relationship !== undefined) assertLinkDestination(definition, target);

  const [row] = await tenantTable(trx, tenant, 'external_entity_links')
    .where({ link_id: existing.link_id })
    .update(updates)
    .returning('*');
  return row;
}

/**
 * Whether an update is worth announcing. One that only says when the link was last synced is not: each
 * event starts workflows and webhooks, and would come back from an integration that echoes them.
 */
export function isExternalLinkChanged(before: IExternalEntityLink, after: IExternalEntityLink): boolean {
  const announced = ({ last_synced_at: _synced, updated_at: _updated, ...link }: IExternalEntityLink) => link;
  return !isDeepStrictEqual(announced(before), announced(after));
}

/** Load a link for writing. A link of another record family does not exist for the caller. */
export async function lockExternalLink<Row extends IExternalEntityLink = IExternalEntityLink>(
  trx: Knex.Transaction,
  tenant: string,
  linkId: string,
  entityTypes: readonly ExternalEntityLinkEntityType[] = EXTERNAL_ENTITY_LINK_ENTITY_TYPES,
): Promise<Row> {
  const existing = await tenantTable(trx, tenant, 'external_entity_links')
    .where({ link_id: linkId })
    .whereIn('entity_type', [...entityTypes])
    .forUpdate()
    .first();
  if (!existing) {
    throw new ExternalLinkValidationError('link_not_found', 'External link not found');
  }
  return existing;
}

export async function deleteExternalLinkRow(trx: Knex.Transaction, tenant: string, linkId: string): Promise<void> {
  await tenantTable(trx, tenant, 'external_entity_links').where({ link_id: linkId }).del();
}

/** A task link carries its task's project, so it follows the task when the task changes project. */
export async function moveTaskLinksToProject(
  trx: Knex | Knex.Transaction,
  tenant: string,
  taskIds: readonly string[],
  projectId: string,
): Promise<void> {
  if (taskIds.length === 0) return;
  await tenantTable(trx, tenant, 'external_entity_links')
    .whereIn('task_id', [...taskIds])
    .update({ project_id: projectId });
}

export interface ExternalRecordLookup {
  system: string;
  external_id: string;
  external_parent_id?: string | null;
  /** Narrows to one site; '' selects links without one. Omitted: every site. */
  realm?: string | null;
}

/**
 * The links that carry an external record, the oldest one per site, among the given link types. A link
 * stored without a site is on the one its URL names.
 */
export async function findLinksByExternalRecord<Row extends IExternalEntityLink = IExternalEntityLink>(
  conn: Knex | Knex.Transaction,
  tenant: string,
  lookup: ExternalRecordLookup,
  entityTypes: readonly ExternalEntityLinkEntityType[],
): Promise<{ links: Row[]; systems: ITenantExternalSystem[] }> {
  const externalId = lookup.external_id?.trim();
  if (!lookup.system || !externalId) {
    throw new ExternalLinkValidationError('external_id_required', 'External ID is required');
  }
  const query = tenantTable(conn, tenant, 'external_entity_links')
    .where({ system: lookup.system, external_id: externalId })
    .whereIn('entity_type', [...entityTypes]);
  if (lookup.external_parent_id != null) {
    query.where({ external_parent_id: lookup.external_parent_id });
  }
  query.orderBy([{ column: 'entity_type', order: 'asc' }, { column: 'created_at', order: 'asc' }]);
  const rows: Row[] = await query;
  const systems = await loadTenantExternalSystems(conn, tenant);
  const definition = resolveExternalSystem(systems, lookup.system);
  const oldestPerSite = new Map<string, Row>();
  for (const row of rows) {
    const site = externalLinkSite(definition, row) ?? '';
    if (lookup.realm != null && site !== lookup.realm.trim()) continue;
    if (!oldestPerSite.has(site)) oldestPerSite.set(site, row);
  }
  return { links: [...oldestPerSite.values()], systems };
}

/**
 * Of the links that carry one external record, the first per owner the caller may read. Links the caller
 * cannot read must not surface as an ambiguity either; when none is readable the first refusal is thrown.
 */
export async function selectReadableLinks<Row extends IExternalEntityLink>(
  links: readonly Row[],
  ownerId: (row: Row) => string,
  authorize: (row: Row) => Promise<void>,
  isRefusal: (error: unknown) => boolean,
): Promise<Row[]> {
  const readable = new Map<string, Row>();
  let refusal: unknown;
  for (const row of links) {
    if (readable.has(ownerId(row))) continue;
    try {
      await authorize(row);
      readable.set(ownerId(row), row);
    } catch (error) {
      if (!isRefusal(error)) throw error;
      refusal ??= error;
    }
  }
  if (readable.size === 0 && links.length > 0) throw refusal;
  return [...readable.values()];
}

/** A link as actions and the API return it: the stored values plus how to show it. */
export interface ExternalLinkView {
  link_id: string;
  entity_type: ExternalEntityLinkEntityType;
  entity_id: string;
  system: string;
  external_id: string;
  external_parent_id: string | null;
  realm: string | null;
  url: string | null;
  title?: string | null;
  relationship: ExternalLinkRelationship;
  actor: ExternalSystemActor | null;
  external_status: string | null;
  external_updated_at: string | null;
  last_synced_at: string | null;
  metadata: Record<string, unknown> | null;
  created_at: string | null;
  updated_at: string | null;
  display: {
    /** Readable system name (never a raw key). */
    label: string;
    icon: string;
    /** Resolved link-out, or null when there is nothing safe to open. */
    href: string | null;
    /** Human label for the realm field, when the system declares one. */
    realmLabel: string | null;
  };
}

export function toExternalLinkView(
  row: IExternalEntityLink,
  tenantSystems: readonly ITenantExternalSystem[],
): ExternalLinkView {
  const definition = resolveExternalSystem(tenantSystems, row.system);
  return {
    link_id: row.link_id ?? '',
    entity_type: row.entity_type,
    entity_id: row.entity_id,
    system: row.system,
    external_id: row.external_id,
    external_parent_id: row.external_parent_id ?? null,
    realm: row.realm ?? null,
    url: row.url ?? null,
    title: row.title ?? null,
    relationship: row.relationship,
    actor: row.actor ?? null,
    external_status: row.external_status ?? null,
    external_updated_at: row.external_updated_at ?? null,
    last_synced_at: row.last_synced_at ?? null,
    metadata: row.metadata ?? null,
    created_at: row.created_at ?? null,
    updated_at: row.updated_at ?? null,
    display: {
      label: definition?.label ?? row.system,
      icon: definition?.icon ?? 'Link',
      href: renderExternalLinkUrl(definition, row),
      realmLabel: definition?.realmLabel ?? null,
    },
  };
}
