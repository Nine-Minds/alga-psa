import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { hasPermission } from '@alga-psa/auth/rbac';
import type { IUserWithRoles } from '@alga-psa/types';
import { resolveNarrowedReadScope, applyReadScope } from '@alga-psa/authorization/readScope';
import { RequestLocalAuthorizationCache } from '@alga-psa/authorization/kernel';
import {
  createClientRelationshipSqlAdapter, createContactRelationshipSqlAdapter,
  createInteractionRelationshipSqlAdapter, createTicketRelationshipSqlAdapter,
} from '@alga-psa/authorization/clientScopeSqlAdapters';

const adapters = {
  client: createClientRelationshipSqlAdapter,
  contact: createContactRelationshipSqlAdapter,
  interaction: createInteractionRelationshipSqlAdapter,
  ticket: createTicketRelationshipSqlAdapter,
};

/** The ledger has no independent ACL. Anchor restricted reads in the actual
 * interaction and narrow each related record before returning its fields. */
export async function callAccess(knex: Knex, tenant: string, user: IUserWithRoles) {
  const db = tenantDb(knex, tenant);
  const requestCache = new RequestLocalAuthorizationCache();
  async function permission(resourceType: keyof typeof adapters, action = 'read') {
    if (user.user_type !== 'internal' || !await hasPermission(user, resourceType, action, knex)) return false;
    const scope = await resolveNarrowedReadScope(knex, { tenant, user, resourceType, action, requestCache });
    if (!scope) return true;
    // Compact summaries cannot safely project arbitrary field redactions.
    if (scope.bundleRules.some(rule => rule.redactedFields?.length || rule.constraintKey === 'hide_sensitive_fields')) {
      return (query: Knex.QueryBuilder) => { query.whereRaw('1 = 0'); };
    }
    return (query: Knex.QueryBuilder, alias: string) =>
      applyReadScope(query, scope, { resourceType, action, adapter: adapters[resourceType](alias) });
  }
  const [interaction, client, contact, ticket] = await Promise.all([
    permission('interaction'), permission('client'), permission('contact'), permission('ticket'),
  ]);
  const unrestrictedParties = client === true && contact === true;
  const canReadQueue = interaction === true && unrestrictedParties;
  function calls() {
    const query = db.table('telephony_call_records as tcr');
    if (!interaction) return query.whereRaw('1 = 0');
    if (!canReadQueue) {
      db.tenantJoin(query, 'interactions as i', 'tcr.interaction_id', 'i.interaction_id');
      if (typeof interaction === 'function') interaction(query, 'i');
    }
    if (typeof client === 'function') {
      db.tenantJoin(query, 'clients as permitted_client', 'tcr.matched_client_id', 'permitted_client.client_id');
      client(query, 'permitted_client');
    }
    if (typeof contact === 'function') {
      const allowed = db.table('contacts').select('contact_name_id');
      contact(allowed, 'contacts');
      query.where(q => q.whereNull('tcr.matched_contact_id').orWhereIn('tcr.matched_contact_id', allowed));
    }
    if (typeof ticket === 'function') {
      const allowed = db.table('tickets').select('ticket_id');
      ticket(allowed, 'tickets');
      query.where(q => q.whereNull('tcr.ticket_id').orWhereIn('tcr.ticket_id', allowed));
    }
    return query;
  }

  const canReadCall = Boolean(interaction && client && contact);
  return {
    calls, canReadQueue, canReadCall, ticket, client, contact, permission,
    async call(id: string, lock = false) {
      if (!canReadCall) return undefined;
      const query = calls().where('tcr.call_record_id', id);
      if (lock) query.forUpdate('tcr');
      return query.first('tcr.*');
    },
  };
}
