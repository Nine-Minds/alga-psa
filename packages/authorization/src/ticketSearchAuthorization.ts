import type { Knex } from 'knex';
import { RequestLocalAuthorizationCache, matchRulesForAction, type AuthorizationRequestCache, type AuthorizationSubject } from './kernel';
import { builtinClosedFields } from './kernel/builtinRuleResolvers';
import { resolveBundleNarrowingRulesForEvaluation } from './bundles/service';
import { resolveAuthorizationSubject } from './subject';
import { probeTenantAuthorizationScope } from './subject/tenantScope';
import type { SubjectUserInput } from './subject/assemble';
import { createRecordProjectionPolicy, TICKET_RECORD_SOURCE } from './recordProjectionDescriptors';

/** Search membership must not disclose an origin identifier hidden by field policy. */
export async function canSearchTicketOrigins(
  conn: Knex | Knex.Transaction,
  tenant: string,
  user: SubjectUserInput,
  requestCache?: AuthorizationRequestCache,
  resolvedSubject?: AuthorizationSubject,
): Promise<boolean> {
  return canUseTicketFields(conn, tenant, user, ['source_ticket_number'], requestCache, resolvedSubject);
}

/** Check the field policy before using ticket fields as query dimensions. */
export async function canUseTicketFields(
  conn: Knex | Knex.Transaction,
  tenant: string,
  user: SubjectUserInput,
  fields: readonly string[],
  requestCache: AuthorizationRequestCache = new RequestLocalAuthorizationCache(),
  resolvedSubject?: AuthorizationSubject,
): Promise<boolean> {
  const resource = { type: 'ticket', action: 'read' };

  // Fast path: reuses the request's cached tenant probe (free when a caller already
  // paid for one, e.g. search's client-access resolution; one statement otherwise,
  // the same the subject resolver and the bundle-rule resolver would each pay for
  // separately). No published bundle assignment means no rule can redact any field;
  // no built-in resolver subject in the tenant means none can close one either —
  // together they prove the full computation below would find nothing to redact.
  if (!resolvedSubject) {
    const scope = await probeTenantAuthorizationScope(conn, tenant, requestCache);
    if (!scope.publishedAssignments && !scope.resolverSubjects) return true;
  }

  const subject = resolvedSubject ?? await resolveAuthorizationSubject(conn, { tenant, user, requestCache });
  const rules = await resolveBundleNarrowingRulesForEvaluation(conn, { subject, resource, requestCache, knex: conn });
  const redactions = [
    ...builtinClosedFields({ subject, resource }),
    ...matchRulesForAction(rules, 'ticket', 'read').flatMap(rule => rule.redactedFields ?? []),
  ];
  const policy = createRecordProjectionPolicy(redactions, TICKET_RECORD_SOURCE);
  return fields.every((field) => policy.readable(field, TICKET_RECORD_SOURCE));
}
