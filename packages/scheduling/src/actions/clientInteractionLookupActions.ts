'use server';

import { projectClientForSubject } from '@alga-psa/auth/lib/clientBillingProjection';
import { withAuth, hasPermission } from '@alga-psa/auth';
import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import {
  BuiltinAuthorizationKernelProvider,
  BundleAuthorizationKernelProvider,
  RequestLocalAuthorizationCache,
  createAuthorizationKernel,
  type AuthorizationRecord,
} from '@alga-psa/authorization/kernel';
import { createClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import { resolveNarrowedReadScope } from '@alga-psa/authorization/readScope';
import {
  projectRecordByRedactions,
  type RedactableRecordSource,
} from '@alga-psa/authorization/recordProjection';
import type { Knex } from 'knex';
import type { IClient, IInteraction, IUserWithRoles } from '@alga-psa/types';

const SCHEDULING_CLIENT_SOURCE: RedactableRecordSource = {
  resource: ['client', 'clients'],
  identifier: ['client_id', 'clients.client_id', 'values.client_id', 'id'],
  fields: {},
  derived: {},
};

const SCHEDULING_INTERACTION_SOURCE: RedactableRecordSource = {
  resource: ['interaction', 'interactions'],
  identifier: ['interaction_id', 'interactions.interaction_id', 'values.interaction_id', 'id'],
  fields: {},
  derived: {
    client_name: ['client_id', 'clients', 'clients.client_id', 'clients.client_name'],
    contact_name: ['contact_name_id', 'contacts', 'contacts.contact_name_id', 'contacts.full_name'],
  },
};

/**
 * Single record-aware scheduling lookup boundary for `client` and `interaction`.
 *
 * Enforces in one place:
 *  1. Internal-only principal rule (`user_type === 'internal'`).
 *  2. Coarse RBAC (`client:read` / `interaction:read`).
 *  3. Candidate loading inside `trx`.
 *  4. Record-level kernel read authorization (client scope + resource bundle/resolver rules).
 *  5. Field redaction projection before returning.
 *
 * Returns `null` both when the record does not exist and when record-level policy denies it,
 * so callers cannot distinguish out-of-scope IDs from missing IDs.
 */
async function loadAuthorizedSchedulingLookup<T extends Record<string, any>>(input: {
  trx: Knex.Transaction;
  tenant: string;
  user: IUserWithRoles;
  resource: 'client' | 'interaction';
  recordId: string;
  loadCandidate: () => Promise<T | null>;
  toAuthorizationRecord: (candidate: T) => AuthorizationRecord;
  clientIdOf: (candidate: T) => string | null;
  projectionSource: RedactableRecordSource;
}): Promise<T | null> {
  const { trx, tenant, user, resource, recordId } = input;

  if (user.user_type !== 'internal') {
    throw new Error('Permission denied: scheduling lookup actions are internal-only');
  }
  if (!(await hasPermission(user, resource, 'read', trx))) {
    throw new Error(`Permission denied: cannot read ${resource}`);
  }

  const candidate = await input.loadCandidate();
  if (!candidate) return null;

  const requestCache = new RequestLocalAuthorizationCache();
  const clientId = input.clientIdOf(candidate);

  // Client-scope enforcement: client lookups must pass `client` scope; interaction lookups
  // pointing at a client must also pass `client` scope (e.g. client-portfolio bundles).
  const clientScope = await createClientScopeContext(trx, tenant, user, requestCache);
  if (resource === 'client') {
    if (!(await clientScope.permits('client', recordId))) return null;
  } else if (clientId) {
    if (!(await clientScope.permits('client', clientId))) return null;
  } else if ((await clientScope.narrowing('client')).narrowed) {
    // No client to check: a client-narrowed reader cannot be shown the record.
    return null;
  }

  // Evaluate the resource's own kernel read decision (captures closed baselines, non-client
  // templates such as `own`, built-in resolvers, and `hide_sensitive_fields` redactions).
  const narrowedScope = await resolveNarrowedReadScope(trx, {
    tenant,
    user,
    resourceType: resource,
    action: 'read',
    requestCache,
  });

  let projected: T = candidate;
  if (narrowedScope) {
    const kernel = createAuthorizationKernel({
      builtinProvider: new BuiltinAuthorizationKernelProvider(),
      bundleProvider: new BundleAuthorizationKernelProvider({
        resolveRules: async () => narrowedScope.bundleRules,
      }),
      rbacEvaluator: async () => true,
    });
    const decision = await kernel.authorizeResource({
      subject: narrowedScope.subject,
      resource: { type: resource, action: 'read', id: recordId },
      record: input.toAuthorizationRecord(candidate),
      requestCache,
      knex: trx as Knex,
    });
    if (!decision.allowed) return null;

    const redactedFields = decision.redactedFields ?? [];
    if (redactedFields.length > 0) {
      const result = projectRecordByRedactions(redactedFields, candidate, input.projectionSource);
      if (result === null) return null;
      projected = result as T;
    }
  }

  return projected;
}

export const getSchedulingClientById = withAuth(async (
  user,
  { tenant },
  clientId: string
): Promise<IClient | null> => {
  const { knex } = await createTenantKnex();

  return withTransaction(knex, async (trx: Knex.Transaction) => {
    const client = await loadAuthorizedSchedulingLookup<IClient>({
      trx,
      tenant,
      user,
      resource: 'client',
      recordId: clientId,
      loadCandidate: async () => {
        const result = await (tenantDb(trx, tenant) as any)
          .table('clients')
          .select('*')
          .where({ client_id: clientId })
          .first();
        return (result ?? null) as IClient | null;
      },
      toAuthorizationRecord: (candidate) => ({
        id: candidate.client_id,
        clientId: candidate.client_id,
      }),
      clientIdOf: (candidate) => candidate.client_id ?? null,
      projectionSource: SCHEDULING_CLIENT_SOURCE,
    });

    return projectClientForSubject(user, client, trx);
  });
});

export const getSchedulingInteractionById = withAuth(async (
  user,
  { tenant },
  interactionId: string
): Promise<IInteraction> => {
  const { knex } = await createTenantKnex();

  const interaction = await withTransaction(knex, async (trx: Knex.Transaction) =>
    loadAuthorizedSchedulingLookup<any>({
      trx,
      tenant,
      user,
      resource: 'interaction',
      recordId: interactionId,
      loadCandidate: async () => {
        const scopedDb = tenantDb(trx, tenant) as any;
        const query = scopedDb.table('interactions').select(
          'interactions.*',
          trx.raw('COALESCE(it.type_name, sit.type_name) as type_name'),
          trx.raw('COALESCE(it.icon, sit.icon) as icon'),
          'contacts.full_name as contact_name',
          'clients.client_name',
          'users.username as user_name',
          'statuses.name as status_name',
          'statuses.is_closed as is_status_closed'
        );
        scopedDb.tenantJoin(query, 'interaction_types as it', 'interactions.type_id', 'it.type_id', { type: 'left' });
        query.leftJoin('system_interaction_types as sit', function (this: any) {
          this.on('interactions.type_id', '=', 'sit.type_id');
        });
        scopedDb.tenantJoin(query, 'contacts', 'interactions.contact_name_id', 'contacts.contact_name_id', { type: 'left' });
        scopedDb.tenantJoin(query, 'clients', 'interactions.client_id', 'clients.client_id', { type: 'left' });
        scopedDb.tenantJoin(query, 'users', 'interactions.user_id', 'users.user_id', { type: 'left' });
        scopedDb.tenantJoin(query, 'statuses', 'interactions.status_id', 'statuses.status_id', { type: 'left' });
        const row = await query.where('interactions.interaction_id', interactionId).first();
        return row ?? null;
      },
      toAuthorizationRecord: (candidate) => ({
        id: candidate.interaction_id,
        clientId: candidate.client_id ?? null,
        ownerUserId: candidate.user_id ?? null,
        assignedUserIds: candidate.user_id ? [candidate.user_id] : [],
      }),
      clientIdOf: (candidate) => candidate.client_id ?? null,
      projectionSource: SCHEDULING_INTERACTION_SOURCE,
    })
  );

  if (!interaction) {
    throw new Error('Interaction not found');
  }

  return {
    ...interaction,
    type_name: interaction.type_name?.toLowerCase() || null,
  } as IInteraction;
});
