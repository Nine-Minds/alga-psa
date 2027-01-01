'use server';

import { canSearchTicketOrigins } from '@alga-psa/authorization/ticketSearchAuthorization';
import type { Knex } from 'knex';
import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import { withAuth, hasPermission } from '@alga-psa/auth';
import type {
  ITenantExternalSystem,
  ITicketExternalEntityLink,
  IUserWithRoles,
  TicketLinkEntityType,
} from '@alga-psa/types';
import {
  TICKET_ACTIVITY_ACTOR,
  TICKET_ACTIVITY_ENTITY,
  TICKET_ACTIVITY_EVENT,
  TICKET_ACTIVITY_SOURCE,
  writeTicketActivity,
} from '@alga-psa/shared/lib/ticketActivity';
import {
  listExternalSystems as buildSystemDefinitions,
  resolveExternalSystem,
} from '../../lib/externalSystems';
import {
  CUSTOM_EXTERNAL_SYSTEM_KEY_PATTERN,
  TICKET_LINK_ENTITY_TYPES,
  isMspPrincipalUserType,
} from '@alga-psa/types';
import { authorizeTicketRecordAccess } from '../../lib/ticketRecordAuthorization';
import {
  ExternalLinkValidationError,
  applyExternalLinkUpdate,
  deleteExternalLinkRow,
  findLinksByExternalRecord,
  insertExternalLink,
  isExternalLinkChanged,
  loadTenantExternalSystems,
  lockExternalLink,
  prepareExternalLink,
  publishExternalLinkEvent,
  selectReadableLinks,
  toExternalLinkView,
  type AddExternalLinkInput,
  type ExternalLinkView,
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

export interface ITicketExternalLinkView extends ExternalLinkView {
  portal_visible?: boolean;
  ticket_id: string;
  entity_type: TicketLinkEntityType;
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
 * permission is not enough. Reject anyone but MSP staff and the tenant's own
 * service principals before touching the tenant-scoped tables.
 */
function assertInternalUser(user: { user_type?: string }): void {
  if (!isMspPrincipalUserType(user?.user_type)) {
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
  row: ITicketExternalEntityLink,
  tenantSystems: readonly ITenantExternalSystem[],
): ITicketExternalLinkView {
  return {
    ...toExternalLinkView(row, tenantSystems),
    portal_visible: row.portal_visible === true,
    ticket_id: row.ticket_id,
    entity_type: row.entity_type,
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
      return (rows as ITicketExternalEntityLink[]).map((row) => toView(row, systems));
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
        const row = await insertExternalLink(trx, tenant, prepared, user.user_id) as ITicketExternalEntityLink;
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
        const existing = await lockExternalLink<ITicketExternalEntityLink>(trx, tenant, linkId, TICKET_LINK_ENTITY_TYPES);
        await authorizeTicketAccess(user, trx, tenant, existing.ticket_id, 'update');

        const row = await applyExternalLinkUpdate(trx, tenant, existing, patch) as ITicketExternalEntityLink;
        const systems = await loadTenantExternalSystems(trx, tenant);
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
        return { row, systems, changed: isExternalLinkChanged(existing, row) };
      });
      if (result.changed) await publishExternalLinkEvent('TICKET_EXTERNAL_LINK_UPDATED', tenant, result.row, user.user_id);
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
        const existing = await lockExternalLink<ITicketExternalEntityLink>(trx, tenant, linkId, TICKET_LINK_ENTITY_TYPES);
        await authorizeTicketAccess(user, trx, tenant, existing.ticket_id, 'update');
        await deleteExternalLinkRow(trx, tenant, linkId);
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
        return existing;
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
      const { knex } = await createTenantKnex();
      if (!await canSearchTicketOrigins(knex, tenant, user)) return null;
      return await withTransaction(knex, async (trx) => {
        const { links, systems } = await findLinksByExternalRecord<ITicketExternalEntityLink>(
          trx, tenant, input, TICKET_LINK_ENTITY_TYPES,
        );
        if (links.length === 0) return null;

        // Authorize each owning ticket before leaking link data.
        const readable = await selectReadableLinks(
          links,
          (row) => row.ticket_id,
          (row) => authorizeTicketAccess(user, trx, tenant, row.ticket_id, 'read'),
          (error) => externalLinkActionErrorFrom(error) !== null,
        );

        const candidates = readable.map((row) => ({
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
