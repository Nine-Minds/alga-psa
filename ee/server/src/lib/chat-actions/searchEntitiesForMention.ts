'use server';

import { ticketOriginSearch } from '@alga-psa/shared/lib/tickets/originSearch';
import { canSearchTicketOrigins } from '@alga-psa/authorization/ticketSearchAuthorization';
import { createTicketReadScope } from '@alga-psa/authorization/ticketScopeAuthorization';
import { hasPermission } from '@alga-psa/auth/rbac';
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { createTenantKnex } from '@/lib/db';
import { getCurrentUser } from '@alga-psa/user-composition/actions';

export type MentionableEntityType =
  | 'ticket'
  | 'client'
  | 'contact'
  | 'project'
  | 'asset'
  | 'user';

export type MentionableEntity = {
  type: MentionableEntityType;
  id: string;
  displayName: string;
  /**
   * Core name used for auto-select equality / prefix checks. Defaults to
   * displayName if omitted. For entities whose displayName is decorated
   * (e.g., "#TIC001 - title", "Name (tag)"), this should be the bare name
   * the user is most likely to type verbatim.
   */
  matchName?: string;
  secondaryText?: string;
};

export type MentionSearchResults = {
  [K in MentionableEntityType]?: MentionableEntity[];
};

export async function searchEntitiesForMention(
  query: string,
): Promise<MentionSearchResults> {
  const user = await getCurrentUser();
  if (!user?.tenant) {
    return {};
  }

  const { knex } = await createTenantKnex();
  const db = tenantDb(knex, user.tenant);
  const limit = 5;

  // Split the query into words so that "Acme Corp" still matches rows named
  // "Acme" plus additional words — each word becomes a separate substring
  // condition, all ANDed together. Empty queries (user just typed "@") fall
  // back to a single "%"-only pattern that matches anything.
  const words = query
    .toLowerCase()
    .split(/\s+/)
    .map((w) => w.trim())
    .filter((w) => w.length > 0)
    .slice(0, 10);
  const patterns = words.length > 0 ? words.map((w) => `%${w}%`) : ['%'];

  // Applies `fields LIKE pattern` for every word (ANDed) against the OR of
  // all provided raw field expressions (each containing a `?` placeholder).
  const applyWordFilters = (
    qb: Knex.QueryBuilder,
    fieldExpressions: string[],
  ) => {
    for (const pattern of patterns) {
      qb.andWhere(function () {
        for (let i = 0; i < fieldExpressions.length; i += 1) {
          if (i === 0) {
            this.whereRaw(fieldExpressions[i], [pattern]);
          } else {
            this.orWhereRaw(fieldExpressions[i], [pattern]);
          }
        }
      });
    }
  };

  const [tickets, clients, contacts, projects, assets, users] = await Promise.all([
    // Origin numbers participate in each word's OR group, within ticket read scope.
    (async () => {
      if (!await hasPermission(user, 'ticket', 'read', knex)) return [];
      const readable = await createTicketReadScope(knex, user.tenant, user);
      const searchOrigins = await canSearchTicketOrigins(knex, user.tenant, user);
      const qb = db.table('tickets')
        .select('ticket_id', 'ticket_number', 'title', 'status_id');
      readable.apply(qb, 'tickets');
      for (const pattern of patterns) {
        qb.andWhere(function() {
          this.whereRaw('LOWER(title) LIKE ?', [pattern])
            .orWhereRaw('CAST(ticket_number AS TEXT) LIKE ?', [pattern]);
          if (searchOrigins) this.orWhereExists(ticketOriginSearch(knex, user.tenant, pattern, false, 'tickets'));
        });
      }
      return qb.orderBy('ticket_number', 'desc').limit(limit).catch(() => []);
    })(),

    // Clients: search by client_name
    (() => {
      const qb = db.table('clients')
        .select('client_id', 'client_name')
        .andWhere('is_inactive', false);
      applyWordFilters(qb, ['LOWER(client_name) LIKE ?']);
      return qb.orderBy('client_name').limit(limit).catch(() => []);
    })(),

    // Contacts: search by full_name and email
    (() => {
      const qb = db.table('contacts')
        .select('contact_name_id', 'full_name', 'email');
      applyWordFilters(qb, [
        'LOWER(full_name) LIKE ?',
        'LOWER(email) LIKE ?',
      ]);
      return qb.orderBy('full_name').limit(limit).catch(() => []);
    })(),

    // Projects: search by project_name
    (() => {
      const qb = db.table('projects')
        .select('project_id', 'project_name', 'status');
      applyWordFilters(qb, ['LOWER(project_name) LIKE ?']);
      return qb.orderBy('project_name').limit(limit).catch(() => []);
    })(),

    // Assets: search by name and asset_tag
    (() => {
      const qb = db.table('assets')
        .select('asset_id', 'name', 'asset_tag', 'asset_type');
      applyWordFilters(qb, [
        'LOWER(name) LIKE ?',
        'LOWER(asset_tag) LIKE ?',
      ]);
      return qb.orderBy('name').limit(limit).catch(() => []);
    })(),

    // Users: search by name, username, email
    (() => {
      const qb = db.table('users')
        .select('user_id', 'username', 'first_name', 'last_name', 'email')
        .andWhere('user_type', 'internal')
        .andWhere('is_inactive', false);
      applyWordFilters(qb, [
        'LOWER(username) LIKE ?',
        'LOWER(first_name) LIKE ?',
        'LOWER(last_name) LIKE ?',
        "LOWER(CONCAT(first_name, ' ', last_name)) LIKE ?",
      ]);
      return qb.orderBy('first_name').limit(limit).catch(() => []);
    })(),
  ]);

  const results: MentionSearchResults = {};

  if (tickets.length > 0) {
    results.ticket = tickets.map((t) => ({
      type: 'ticket' as const,
      id: t.ticket_id,
      displayName: `#${t.ticket_number} - ${t.title}`,
      matchName: t.title,
    }));
  }

  if (clients.length > 0) {
    results.client = clients.map((c) => ({
      type: 'client' as const,
      id: c.client_id,
      displayName: c.client_name,
    }));
  }

  if (contacts.length > 0) {
    results.contact = contacts.map((c) => ({
      type: 'contact' as const,
      id: c.contact_name_id,
      displayName: c.full_name,
      secondaryText: c.email || undefined,
    }));
  }

  if (projects.length > 0) {
    results.project = projects.map((p) => ({
      type: 'project' as const,
      id: p.project_id,
      displayName: p.project_name,
      secondaryText: p.status || undefined,
    }));
  }

  if (assets.length > 0) {
    results.asset = assets.map((a) => ({
      type: 'asset' as const,
      id: a.asset_id,
      displayName: a.asset_tag ? `${a.name} (${a.asset_tag})` : a.name,
      matchName: a.name,
      secondaryText: a.asset_type || undefined,
    }));
  }

  if (users.length > 0) {
    results.user = users.map((u) => {
      const fullName = [u.first_name, u.last_name].filter(Boolean).join(' ').trim();
      return {
        type: 'user' as const,
        id: u.user_id,
        displayName: fullName || u.username || u.email,
        secondaryText: u.email || undefined,
      };
    });
  }

  return results;
}
