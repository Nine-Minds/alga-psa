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
} from '@alga-psa/types';
import {
  externalLinkSite,
  renderExternalLinkUrl,
  resolveExternalSystem,
  safeExternalUrl,
} from '@alga-psa/types';
import {
  TICKET_ACTIVITY_ENTITY,
  TICKET_ACTIVITY_EVENT,
  TICKET_ACTIVITY_SOURCE,
  writeTicketActivity,
} from '../../lib/ticketActivity';
import { publishEvent } from '@alga-psa/event-bus/publishers';
import { resolveActorEffects, type CreateTicketActor } from './createTicketWithSideEffects';

/**
 * Shared validation + persistence for external entity links.
 *
 * Kept outside the `'use server'` action module so ticket/comment create paths
 * (REST service, inbound integrations) can write links in the same transaction
 * as the owning entity. See
 * docs/plans/2026-09-13-ticket-external-system-link-plan.md §3 §6.
 *
 * Lives in `shared/` (not `packages/tickets`) because `applyCreatedFromTemplateEffects` writes links
 * and shared must not import `@alga-psa/tickets`; `packages/tickets` re-exports this module.
 * See docs/plans/2026-11-09-hudu-doc-links-plan.md §2.5.
 */

export type ExternalLinkErrorCode =
  | 'ticket_not_found'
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

export interface AddExternalLinkInput {
  portal_visible?: boolean;
  ticket_id: string;
  entity_type?: ExternalEntityLinkEntityType;
  /** Required when entity_type === 'comment'. */
  comment_id?: string | null;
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

export async function requireTicket(
  conn: Knex | Knex.Transaction,
  tenant: string,
  ticketId: string,
): Promise<{ ticket_id: string }> {
  const ticket = await tenantTable(conn, tenant, 'tickets')
    .where({ ticket_id: ticketId })
    .select('ticket_id')
    .first();
  if (!ticket) {
    throw new ExternalLinkValidationError('ticket_not_found', 'Ticket not found');
  }
  return ticket;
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

function normalizeEntityType(value: unknown): ExternalEntityLinkEntityType {
  if (value == null) {
    return 'ticket';
  }
  if (
    typeof value !== 'string'
    || !(EXTERNAL_ENTITY_LINK_ENTITY_TYPES as readonly string[]).includes(value)
  ) {
    throw new ExternalLinkValidationError('invalid_entity_type', "Entity type must be 'ticket' or 'comment'");
  }
  return value as ExternalEntityLinkEntityType;
}

/**
 * Require a safe destination unless the registry explicitly supports retained
 * text identities. An explicit unsafe URL is never accepted.
 */
export function assertLinkDestination(
  definition: ExternalSystemDefinition | null,
  link: Pick<IExternalEntityLink, 'external_id' | 'realm' | 'url'>,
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
 * The pure rules every link target obeys, with no ticket/comment lookups: external id present, system
 * resolves, `url` is a safe http(s) URL, and the link has somewhere clickable to go. A blank realm is
 * read from the URL when the system's template recognises it; a supplied one is kept. Used by
 * `prepareExternalLink` (ticket links) and by ticket-template save validation.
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
  const realm = externalLinkSite(definition, { external_id: externalId, realm: input.realm, url });
  assertLinkDestination(definition, { external_id: externalId, realm, url });
  return { definition, system: definition.key, external_id: externalId, realm, url };
}

export interface PreparedExternalLink {
  portal_visible: boolean;
  entity_type: ExternalEntityLinkEntityType;
  entity_id: string;
  ticket_id: string;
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
  metadata: Record<string, unknown> | null;
}

/**
 * Validate and normalize one link input. Throws ExternalLinkValidationError on
 * any expected failure so callers can map to a structured action/API error.
 */
export async function prepareExternalLink(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: AddExternalLinkInput,
): Promise<PreparedExternalLink> {
  const entityType = normalizeEntityType(input.entity_type);
  const relationship = normalizeRelationship(input.relationship);
  const portalVisible = validatePortalVisibility(input.portal_visible, entityType);

  // external_id is checked before the system lookup so a missing id never costs a query.
  if (typeof input.external_id !== 'string' || !input.external_id.trim()) {
    throw new ExternalLinkValidationError('external_id_required', 'External ID is required');
  }
  const tenantSystems = await loadTenantExternalSystems(conn, tenant);
  const target = validateLinkTarget(tenantSystems, input);

  await requireTicket(conn, tenant, input.ticket_id);

  let entityId = input.ticket_id;
  if (entityType === 'comment') {
    const commentId = input.comment_id?.trim();
    if (!commentId) {
      throw new ExternalLinkValidationError('comment_not_found', 'Comment ID is required for comment links');
    }
    const comment = await tenantTable(conn, tenant, 'comments')
      .where({ comment_id: commentId, ticket_id: input.ticket_id })
      .select('comment_id')
      .first();
    if (!comment) {
      throw new ExternalLinkValidationError('comment_not_found', 'Comment not found on this ticket');
    }
    entityId = commentId;
  }

  return {
    portal_visible: portalVisible,
    entity_type: entityType,
    entity_id: entityId,
    ticket_id: input.ticket_id,
    system: target.system,
    external_id: target.external_id,
    external_parent_id: input.external_parent_id?.trim() || null,
    realm: target.realm,
    url: target.url,
    title: input.title?.trim() || null,
    relationship,
    actor: input.actor ?? null,
    external_status: input.external_status ?? null,
    external_updated_at: input.external_updated_at ?? null,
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
    const rows: Pick<IExternalEntityLink, 'external_id' | 'realm' | 'url'>[] =
      await scope(q).select('external_id', 'realm', 'url');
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
 * Publish a link lifecycle event after the write transaction commits. Best
 * effort: a broker outage must not roll back a persisted link.
 */
export async function publishExternalLinkEvent(
  eventType: 'TICKET_EXTERNAL_LINK_ADDED' | 'TICKET_EXTERNAL_LINK_UPDATED' | 'TICKET_EXTERNAL_LINK_REMOVED',
  tenant: string,
  row: IExternalEntityLink,
  userId: string | null,
): Promise<void> {
  try {
    await publishEvent({
      eventType,
      payload: {
        tenantId: tenant,
        occurredAt: new Date().toISOString(),
        ...(userId ? { actorUserId: userId, userId } : {}),
        ticketId: row.ticket_id,
        linkId: row.link_id,
        entityType: row.entity_type,
        entityId: row.entity_id,
        system: row.system,
        externalId: row.external_id,
        externalParentId: row.external_parent_id ?? null,
        realm: row.realm ?? null,
        relationship: row.relationship,
      },
    });
  } catch (error) {
    console.error('[externalLinks] failed to publish event', { eventType, error });
  }
}

/**
 * Atomically create the inline links for a ticket/comment create. Each inserted
 * link gets its planned audit entry in this same transaction; events are
 * published by the caller only after the transaction commits. Any conflict (a
 * second origin, a duplicate external record, an unusable destination) throws
 * and rolls the whole entity creation back.
 */
export async function persistExternalLinksForCreate(
  trx: Knex.Transaction,
  tenant: string,
  ticketId: string,
  links: Array<Omit<AddExternalLinkInput, 'ticket_id'>> | null | undefined,
  actor: CreateTicketActor,
): Promise<IExternalEntityLink[]> {
  if (!links || links.length === 0) {
    return [];
  }
  const { actorUserId, activityActor } = resolveActorEffects(actor);
  const tenantSystems = await loadTenantExternalSystems(trx, tenant);
  const inserted: IExternalEntityLink[] = [];
  for (const link of links) {
    // Imports and inline entity creation never share links; use an authorized explicit link mutation.
    const prepared = await prepareExternalLink(trx, tenant, { ...link, ticket_id: ticketId, portal_visible: false });
    const row = await insertExternalLink(trx, tenant, prepared, actorUserId);

    await writeTicketActivity(trx, {
      tenant,
      ticketId: row.ticket_id,
      eventType: TICKET_ACTIVITY_EVENT.EXTERNAL_LINK_ADDED,
      entityType: TICKET_ACTIVITY_ENTITY.SYSTEM,
      entityId: row.link_id,
      actor: activityActor,
      source: TICKET_ACTIVITY_SOURCE.EXTERNAL_LINK,
      occurredAt: new Date().toISOString(),
      details: {
        system: row.system,
        system_label: resolveExternalSystem(tenantSystems, row.system)?.label ?? row.system,
        system_label_key: resolveExternalSystem(tenantSystems, row.system)?.labelKey,
        external_id: row.external_id,
        realm: row.realm ?? null,
        relationship: row.relationship,
        entity_type: row.entity_type,
        portal_visible: row.portal_visible === true,
        ...(row.title ? { title: row.title } : {}),
      },
    });

    inserted.push(row);
  }
  return inserted;
}
