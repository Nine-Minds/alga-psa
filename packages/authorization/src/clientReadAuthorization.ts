import type { Knex } from 'knex';
import type { IUserWithRoles } from '@alga-psa/types';
import { resolveAuthorizationSubjectForUser } from './assetReadAuthorization';
import { BuiltinAuthorizationKernelProvider, BundleAuthorizationKernelProvider,
  RequestLocalAuthorizationCache, createAuthorizationKernel } from './kernel';
import { resolveBundleNarrowingRulesForEvaluation } from './bundles/service';

/** Record policy supplements the caller's coarse RBAC check for every client operation. */
export async function createClientAccessDecider(
  conn: Knex | Knex.Transaction, tenant: string, user: IUserWithRoles,
  action: 'read' | 'update' | 'delete' = 'read',
) {
  const decide = await createClientScopedDecider(conn, tenant, user, 'client', action);
  return (client: { client_id?: string | null; client_name?: string | null }) =>
    decide(client.client_id, client.client_id);
}

export async function createContactReadDecider(
  conn: Knex | Knex.Transaction, tenant: string, user: IUserWithRoles,
) {
  const decide = await createClientScopedDecider(conn, tenant, user, 'contact', 'read');
  return (contact: { contact_name_id: string; client_id: string }) =>
    decide(contact.contact_name_id, contact.client_id);
}

async function createClientScopedDecider(
  conn: Knex | Knex.Transaction, tenant: string, user: IUserWithRoles,
  type: 'client' | 'contact', action: 'read' | 'update' | 'delete',
) {
  const subject = await resolveAuthorizationSubjectForUser(conn, tenant, user);
  const kernel = createAuthorizationKernel({
    builtinProvider: new BuiltinAuthorizationKernelProvider(),
    bundleProvider: new BundleAuthorizationKernelProvider({
      resolveRules: input => resolveBundleNarrowingRulesForEvaluation(conn, input),
    }),
    rbacEvaluator: async () => true,
  });
  const requestCache = new RequestLocalAuthorizationCache();
  return async (id?: string | null, clientId?: string | null) => {
    if (!id || !clientId) return { allowed: false, redactedFields: [] as string[] };
    const decision = await kernel.authorizeResource({ subject,
      resource: { type, action, id },
      record: { id, clientId }, requestCache, knex: conn });
    return { allowed: decision.allowed, redactedFields: [...(decision.redactedFields ?? [])] };
  };
}
