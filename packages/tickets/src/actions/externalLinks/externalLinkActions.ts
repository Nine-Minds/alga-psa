'use server';

import { canSearchTicketOrigins } from '@alga-psa/authorization/ticketSearchAuthorization';
import type { Knex } from 'knex';
import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import { withAuth, hasPermission } from '@alga-psa/auth';
import type {
  ExternalEntityLinkEntityType,
  ExternalLinkRelationship,
  ExternalSystemActor,
  IExternalEntityLink,
  ITenantExternalSystem,
  IUserWithRoles,
} from '@alga-psa/types';
import {
  TICKET_ACTIVITY_ACTOR,
  TICKET_ACTIVITY_ENTITY,
  TICKET_ACTIVITY_EVENT,
  TICKET_ACTIVITY_SOURCE,
  writeTicketActivity,
} from '@alga-psa/shared/lib/ticketActivity';
import {
  externalLinkSite,
  listExternalSystems as buildSystemDefinitions,
  renderExternalLinkUrl,
  resolveExternalSystem,
  safeExternalUrl,
} from '../../lib/externalSystems';
import { CUSTOM_EXTERNAL_SYSTEM_KEY_PATTERN } from '@alga-psa/types';
import { authorizeTicketRecordAccess } from '../../lib/ticketRecordAuthorization';
import {
  ExternalLinkValidationError,
  assertLinkDestination,
  assertNoLinkConflict,
  insertExternalLink,
  loadTenantExternalSystems,
  prepareExternalLink,
  publishExternalLinkEvent,
  validatePortalVisibility,
  type AddExternalLinkInput,
  type UpdateExternalLinkPatch,
} from './externalLinkPersistence';
import {
  externalLinkActionError,
  externalLinkActionErrorFrom,
  type ExternalLinkActionError,
} from './externalLinkErrors';

/**
 * Ticket/comment external system links.
 *
 * Read is gated by `ticket:read`; mutation by `ticket:update`. Comment links
 * authorize against the owning ticket. Event publishing is deferred to after
 * the transaction commits and is best-effort — a broker outage must not roll
 * back a persisted link.
 */

export interface ExternalLinkDisplay {
  /** Readable system name (never a raw key). */
  label: string;
  icon: string;
  /** Resolved link-out, or null when there is nothing safe to open. */
  href: string | null;
  /** Human label for the realm field, when the system declares one. */
  realmLabel: string | null;
}

export interface ITicketExternalLinkView {
  portal_visible?: boolean;
  link_id: string;
  ticket_id: string;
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
  display: ExternalLinkDisplay;
}

export interface ExternalSystemOption {
  key: string;
  label: string;
  labelKey?: string;
  icon: string;
  urlTemplate?: string;
  alternateUrlTemplates?: readonly string[];
  realmPathSegments?: number;
  allowTextIdentity?: boolean;
  realmLabel?: string;
  realmLabelKey?: string;
  originCategory: string;
  isCustom: boolean;
  url_template: string | null;
}

function tenantTable(conn: Knex | Knex.Transaction, tenant: string, table: string) {
  return tenantDb(conn, tenant).table(table);
}

/**
 * External links and custom systems are MSP-only (plan §5): client-portal
 * contacts also hold coarse `ticket:read`/`ticket:update`, so possession of the
 * permission is not enough. Reject any non-internal session before touching the
 * tenant-scoped tables.
 */
function assertInternalUser(user: { user_type?: string }): void {
  if (user?.user_type !== 'internal') {
    throw new Error('Permission denied: external link actions are internal-only');
  }
}

/**
 * Enforce the same per-record ticket authorization `getTicketById` applies.
 * Client-portal visibility and relationship/bundle narrowing are evaluated for
 * the owning ticket, not just the coarse `ticket:read|update` permission.
 */
async function authorizeTicketAccess(
  user: IUserWithRoles,
  trx: Knex | Knex.Transaction,
  tenant: string,
  ticketId: string,
  action: 'read' | 'update',
): Promise<void> {
  try {
    // Mutation responses also include the external identity. Refuse a write
    // whose response would disclose an identifier hidden by the read policy.
    if (action === 'update' && !await canSearchTicketOrigins(trx, tenant, user)) {
      throw new Error('Permission denied: Cannot access ticket links');
    }
    // Bundle rules match actions exactly. Ticket read restrictions must also
    // protect link mutations, even when no update-specific rule is configured.
    await authorizeTicketRecordAccess({
      trx,
      tenant,
      user,
      ticketId,
      action: 'read',
    });
    if (action === 'update') {
      await authorizeTicketRecordAccess({ trx, tenant, user, ticketId, action });
    }
  } catch (error) {
    // Preserve the structured not-found result the action layer already exposes;
    // `Permission denied` errors are mapped to permissionError by the caller.
    if (error instanceof Error && error.message === 'Ticket not found') {
      throw new ExternalLinkValidationError('ticket_not_found', 'Ticket not found');
    }
    throw error;
  }
}

function toView(
  row: IExternalEntityLink,
  tenantSystems: readonly ITenantExternalSystem[],
): ITicketExternalLinkView {
  const definition = resolveExternalSystem(tenantSystems, row.system);
  return {
    portal_visible: row.portal_visible === true,
    link_id: row.link_id ?? '',
    ticket_id: row.ticket_id,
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

export const getTicketExternalLinks = withAuth(
  async (user, { tenant }, ticketId: string): Promise<ITicketExternalLinkView[] | ExternalLinkActionError> => {
    try {
      assertInternalUser(user);
      if (!(await hasPermission(user, 'ticket', 'read'))) {
        throw new Error('Permission denied: Cannot read ticket links');
      }
      const { knex } = await createTenantKnex();
      if (!await canSearchTicketOrigins(knex, tenant, user)) return [];
      const [rows, systems] = await withTransaction(knex, async (trx) => {
        await authorizeTicketAccess(user, trx, tenant, ticketId, 'read');
        return Promise.all([
          tenantTable(trx, tenant, 'external_entity_links')
            .where({ ticket_id: ticketId })
            .orderBy([
              { column: 'entity_type', order: 'asc' },
              { column: 'created_at', order: 'asc' },
            ]),
          loadTenantExternalSystems(trx, tenant),
        ]);
      });
      return (rows as IExternalEntityLink[]).map((row) => toView(row, systems));
    } catch (error) {
      const expected = externalLinkActionErrorFrom(error);
      if (expected) {
        return expected;
      }
      throw error;
    }
  },
);

export const addExternalLink = withAuth(
  async (user, { tenant }, input: AddExternalLinkInput): Promise<ITicketExternalLinkView | ExternalLinkActionError> => {
    try {
      assertInternalUser(user);
      if (!(await hasPermission(user, 'ticket', 'update'))) {
        throw new Error('Permission denied: Cannot update ticket links');
      }
      const { knex } = await createTenantKnex();
      const result = await withTransaction(knex, async (trx) => {
        await authorizeTicketAccess(user, trx, tenant, input.ticket_id, 'update');
        const prepared = await prepareExternalLink(trx, tenant, input);
        const row = await insertExternalLink(trx, tenant, prepared, user.user_id);
        const systems = await loadTenantExternalSystems(trx, tenant);
        await writeTicketActivity(trx, {
          tenant,
          ticketId: row.ticket_id,
          eventType: TICKET_ACTIVITY_EVENT.EXTERNAL_LINK_ADDED,
          entityType: TICKET_ACTIVITY_ENTITY.SYSTEM,
          entityId: row.link_id,
          actor: {
            actorType: TICKET_ACTIVITY_ACTOR.USER,
            userId: user.user_id,
            displayName: [user.first_name, user.last_name].filter(Boolean).join(' ').trim() || user.username,
          },
          source: TICKET_ACTIVITY_SOURCE.EXTERNAL_LINK,
          occurredAt: new Date().toISOString(),
          details: {
            system: row.system,
            system_label: resolveExternalSystem(systems, row.system)?.label ?? row.system,
            system_label_key: resolveExternalSystem(systems, row.system)?.labelKey,
            external_id: row.external_id,
            realm: row.realm ?? null,
            relationship: row.relationship,
            entity_type: row.entity_type,
            portal_visible: row.portal_visible === true,
          },
        });
        return { row, systems };
      });
      await publishExternalLinkEvent('TICKET_EXTERNAL_LINK_ADDED', tenant, result.row, user.user_id);
      return toView(result.row, result.systems);
    } catch (error) {
      const expected = externalLinkActionErrorFrom(error);
      if (expected) {
        return expected;
      }
      throw error;
    }
  },
);

export const updateExternalLink = withAuth(
  async (user, { tenant }, linkId: string, patch: UpdateExternalLinkPatch): Promise<ITicketExternalLinkView | ExternalLinkActionError> => {
    try {
      assertInternalUser(user);
      if (!(await hasPermission(user, 'ticket', 'update'))) {
        throw new Error('Permission denied: Cannot update ticket links');
      }
      const { knex } = await createTenantKnex();
      const result = await withTransaction(knex, async (trx) => {
        const existing = await tenantTable(trx, tenant, 'external_entity_links')
          .where({ link_id: linkId })
          .forUpdate()
          .first();
        if (!existing) {
          throw new ExternalLinkValidationError('link_not_found', 'External link not found');
        }
        await authorizeTicketAccess(user, trx, tenant, existing.ticket_id, 'update');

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
              entity_type: existing.entity_type,
              entity_id: existing.entity_id,
              system: existing.system,
              external_parent_id: existing.external_parent_id ?? null,
              ...target,
              relationship,
            },
            linkId,
          );
          updates.relationship = relationship;
        }

        if (patch.title !== undefined) updates.title = patch.title?.trim() || null;
        if (patch.actor !== undefined) updates.actor = patch.actor;
        if (patch.external_status !== undefined) updates.external_status = patch.external_status;
        if (patch.external_updated_at !== undefined) updates.external_updated_at = patch.external_updated_at;
        if (patch.last_synced_at !== undefined) updates.last_synced_at = patch.last_synced_at;
        if (patch.metadata !== undefined) updates.metadata = patch.metadata;

        // Apply the registry destination contract on edits as well as creates.
        // Retained source identities may have no URL.
        assertLinkDestination(definition, target);

        const [row] = await tenantTable(trx, tenant, 'external_entity_links')
          .where({ link_id: linkId })
          .update(updates)
          .returning('*');
        if (patch.portal_visible !== undefined && patch.portal_visible !== (existing.portal_visible === true)) {
          await writeTicketActivity(trx, {
            tenant,
            ticketId: row.ticket_id,
            eventType: TICKET_ACTIVITY_EVENT.EXTERNAL_LINK_UPDATED,
            entityType: TICKET_ACTIVITY_ENTITY.SYSTEM,
            entityId: row.link_id,
            actor: {
              actorType: TICKET_ACTIVITY_ACTOR.USER,
              userId: user.user_id,
              displayName: [user.first_name, user.last_name].filter(Boolean).join(' ').trim() || user.username,
            },
            source: TICKET_ACTIVITY_SOURCE.EXTERNAL_LINK,
            occurredAt: new Date().toISOString(),
            changes: { portal_visible: { old: existing.portal_visible === true, new: row.portal_visible } },
            details: {
              system: row.system,
              system_label: resolveExternalSystem(systems, row.system)?.label ?? 'External record',
              system_label_key: resolveExternalSystem(systems, row.system)?.labelKey,
              external_id: row.external_id,
              realm: row.realm ?? null,
            },
          });
        }
        return { row: row as IExternalEntityLink, systems };
      });
      await publishExternalLinkEvent('TICKET_EXTERNAL_LINK_UPDATED', tenant, result.row, user.user_id);
      return toView(result.row, result.systems);
    } catch (error) {
      const expected = externalLinkActionErrorFrom(error);
      if (expected) {
        return expected;
      }
      throw error;
    }
  },
);

export const removeExternalLink = withAuth(
  async (user, { tenant }, linkId: string): Promise<{ link_id: string } | ExternalLinkActionError> => {
    try {
      assertInternalUser(user);
      if (!(await hasPermission(user, 'ticket', 'update'))) {
        throw new Error('Permission denied: Cannot update ticket links');
      }
      const { knex } = await createTenantKnex();
      const removed = await withTransaction(knex, async (trx) => {
        const existing = await tenantTable(trx, tenant, 'external_entity_links')
          .where({ link_id: linkId })
          .forUpdate()
          .first();
        if (!existing) {
          throw new ExternalLinkValidationError('link_not_found', 'External link not found');
        }
        await authorizeTicketAccess(user, trx, tenant, existing.ticket_id, 'update');
        await tenantTable(trx, tenant, 'external_entity_links').where({ link_id: linkId }).del();
        const systems = await loadTenantExternalSystems(trx, tenant);
        await writeTicketActivity(trx, {
          tenant,
          ticketId: existing.ticket_id,
          eventType: TICKET_ACTIVITY_EVENT.EXTERNAL_LINK_REMOVED,
          entityType: TICKET_ACTIVITY_ENTITY.SYSTEM,
          entityId: linkId,
          actor: {
            actorType: TICKET_ACTIVITY_ACTOR.USER,
            userId: user.user_id,
            displayName: [user.first_name, user.last_name].filter(Boolean).join(' ').trim() || user.username,
          },
          source: TICKET_ACTIVITY_SOURCE.EXTERNAL_LINK,
          occurredAt: new Date().toISOString(),
          details: {
            system: existing.system,
            system_label: resolveExternalSystem(systems, existing.system)?.label ?? existing.system,
            system_label_key: resolveExternalSystem(systems, existing.system)?.labelKey,
            external_id: existing.external_id,
            realm: existing.realm ?? null,
            relationship: existing.relationship,
            entity_type: existing.entity_type,
          },
        });
        return existing as IExternalEntityLink;
      });
      await publishExternalLinkEvent('TICKET_EXTERNAL_LINK_REMOVED', tenant, removed, user.user_id);
      return { link_id: linkId };
    } catch (error) {
      const expected = externalLinkActionErrorFrom(error);
      if (expected) {
        return expected;
      }
      throw error;
    }
  },
);

export interface TicketExternalLinkMatch {
  ticket_id: string;
  link: ITicketExternalLinkView;
}

/** The record exists on several sites, each linked to its own ticket; the caller has to name the site. */
export interface AmbiguousTicketExternalLink {
  ambiguous: true;
  candidates: TicketExternalLinkMatch[];
}

/**
 * Find the ticket that carries an external record. The oldest link wins within one site. `realm`
 * narrows to a site ('' selects links without one); when it is omitted and readable tickets on
 * different sites match, the result is ambiguous rather than a guess. A link stored without a site is
 * on the one its URL names.
 */
export const findTicketByExternalLink = withAuth(
  async (
    user,
    { tenant },
    input: { system: string; external_id: string; external_parent_id?: string | null; realm?: string | null },
  ): Promise<TicketExternalLinkMatch | AmbiguousTicketExternalLink | null | ExternalLinkActionError> => {
    try {
      assertInternalUser(user);
      if (!(await hasPermission(user, 'ticket', 'read'))) {
        throw new Error('Permission denied: Cannot read ticket links');
      }
      const externalId = input.external_id?.trim();
      if (!input.system || !externalId) {
        throw new ExternalLinkValidationError('external_id_required', 'External ID is required');
      }
      const { knex } = await createTenantKnex();
      if (!await canSearchTicketOrigins(knex, tenant, user)) return null;
      return await withTransaction(knex, async (trx) => {
        const query = tenantTable(trx, tenant, 'external_entity_links')
          .where({ system: input.system, external_id: externalId });
        if (input.external_parent_id != null) {
          query.where({ external_parent_id: input.external_parent_id });
        }
        query.orderBy([{ column: 'entity_type', order: 'asc' }, { column: 'created_at', order: 'asc' }]);
        const rows = (await query) as IExternalEntityLink[];
        const systems = await loadTenantExternalSystems(trx, tenant);
        const definition = resolveExternalSystem(systems, input.system);
        const oldestPerSite = new Map<string, IExternalEntityLink>();
        for (const row of rows) {
          const site = externalLinkSite(definition, row) ?? '';
          if (input.realm != null && site !== input.realm.trim()) continue;
          if (!oldestPerSite.has(site)) oldestPerSite.set(site, row);
        }
        if (oldestPerSite.size === 0) {
          return null;
        }

        // Authorize each owning ticket before leaking link data. A ticket the caller cannot read must
        // not surface as an ambiguity either.
        const readable = new Map<string, IExternalEntityLink>();
        let refusal: unknown;
        for (const row of oldestPerSite.values()) {
          if (readable.has(row.ticket_id)) continue;
          try {
            await authorizeTicketAccess(user, trx, tenant, row.ticket_id, 'read');
            readable.set(row.ticket_id, row);
          } catch (error) {
            if (!externalLinkActionErrorFrom(error)) throw error;
            refusal ??= error;
          }
        }
        if (readable.size === 0) throw refusal;

        const candidates = [...readable.values()].map((row) => ({
          ticket_id: row.ticket_id,
          link: toView(row, systems),
        }));
        return candidates.length > 1 ? { ambiguous: true, candidates } : candidates[0];
      });
    } catch (error) {
      const expected = externalLinkActionErrorFrom(error);
      if (expected) {
        return expected;
      }
      throw error;
    }
  },
);

export const listExternalSystems = withAuth(
  async (user, { tenant }): Promise<ExternalSystemOption[] | ExternalLinkActionError> => {
    try {
      assertInternalUser(user);
      if (!(await hasPermission(user, 'ticket', 'update'))) {
        throw new Error('Permission denied: Cannot read external systems');
      }
      const { knex } = await createTenantKnex();
      const rows = await loadTenantExternalSystems(knex, tenant);
      const definitions = buildSystemDefinitions(rows);
      const customKeys = new Set(rows.map((row) => row.key));
      return definitions.map((definition) => ({
        key: definition.key,
        label: definition.label,
        labelKey: definition.labelKey,
        icon: definition.icon,
        urlTemplate: definition.urlTemplate,
        alternateUrlTemplates: definition.alternateUrlTemplates,
        realmPathSegments: definition.realmPathSegments,
        allowTextIdentity: definition.allowTextIdentity,
        realmLabel: definition.realmLabel,
        realmLabelKey: definition.realmLabelKey,
        originCategory: definition.originCategory,
        isCustom: customKeys.has(definition.key),
        url_template: rows.find((row) => row.key === definition.key)?.url_template ?? null,
      }));
    } catch (error) {
      const expected = externalLinkActionErrorFrom(error);
      if (expected) {
        return expected;
      }
      throw error;
    }
  },
);

export const upsertTenantExternalSystem = withAuth(
  async (
    user,
    { tenant },
    input: { key: string; label: string; url_template?: string | null },
  ): Promise<{ key: string; label: string; url_template: string | null } | ExternalLinkActionError> => {
    try {
      assertInternalUser(user);
      if (!(await hasPermission(user, 'ticket', 'update'))) {
        throw new Error('Permission denied: Cannot manage external systems');
      }
      const key = input.key?.trim() ?? '';
      if (!CUSTOM_EXTERNAL_SYSTEM_KEY_PATTERN.test(key)) {
        throw new ExternalLinkValidationError('invalid_system_key', 'Custom system keys must match custom:<slug>');
      }
      const label = input.label?.trim();
      if (!label) {
        throw new ExternalLinkValidationError('system_label_required', 'System label is required');
      }
      const urlTemplate = input.url_template?.trim() || null;
      if (urlTemplate && !/^https?:\/\//i.test(urlTemplate)) {
        throw new ExternalLinkValidationError('invalid_url', 'URL template must start with http:// or https://');
      }

      const { knex } = await createTenantKnex();
      const [row] = await tenantTable(knex, tenant, 'tenant_external_systems')
        .insert({ tenant, key, label, url_template: urlTemplate })
        .onConflict(['tenant', 'key'])
        // Citus rejects STABLE functions (knex.fn.now() → CURRENT_TIMESTAMP) inside
        // ON CONFLICT DO UPDATE SET on distributed tables — must pass a literal.
        .merge({ label, url_template: urlTemplate, updated_at: new Date().toISOString() })
        .returning('*');
      return { key: row.key, label: row.label, url_template: row.url_template ?? null };
    } catch (error) {
      const expected = externalLinkActionErrorFrom(error);
      if (expected) {
        return expected;
      }
      throw error;
    }
  },
);

export const deleteTenantExternalSystem = withAuth(
  async (user, { tenant }, key: string): Promise<{ key: string } | ExternalLinkActionError> => {
    try {
      assertInternalUser(user);
      if (!(await hasPermission(user, 'ticket', 'update'))) {
        throw new Error('Permission denied: Cannot manage external systems');
      }
      const { knex } = await createTenantKnex();
      const inUse = await tenantTable(knex, tenant, 'external_entity_links')
        .where({ system: key })
        .count<{ count: string }>('link_id as count')
        .first();
      const inUseByTemplates = await tenantTable(knex, tenant, 'ticket_template_links')
        .where({ system: key })
        .count<{ count: string }>('template_link_id as count')
        .first();
      const count = Number(inUse?.count ?? 0) + Number(inUseByTemplates?.count ?? 0);
      if (count > 0) {
        return externalLinkActionError('system_in_use', {
          messageKey: 'features/tickets:externalLinks.errors.systemInUseCount',
          messageParams: { count },
        });
      }
      const deleted = await tenantTable(knex, tenant, 'tenant_external_systems').where({ key }).del();
      if (!deleted) {
        throw new ExternalLinkValidationError('system_not_found', 'Unknown external system');
      }
      return { key };
    } catch (error) {
      const expected = externalLinkActionErrorFrom(error);
      if (expected) {
        return expected;
      }
      throw error;
    }
  },
);
