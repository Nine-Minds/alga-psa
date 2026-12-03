import type { Knex } from 'knex';
import { RequestLocalAuthorizationCache, matchRulesForAction, type AuthorizationSubject } from './kernel';
import { builtinClosedFields } from './kernel/builtinRuleResolvers';
import { resolveBundleNarrowingRulesForEvaluation } from './bundles/service';
import { resolveAuthorizationSubject } from './subject';
import type { SubjectUserInput } from './subject/assemble';
import { createRecordProjectionPolicy, TICKET_RECORD_SOURCE } from './recordProjectionDescriptors';

/** Search membership must not disclose an origin identifier hidden by field policy. */
export async function canSearchTicketOrigins(
  conn: Knex | Knex.Transaction,
  tenant: string,
  user: SubjectUserInput,
  requestCache = new RequestLocalAuthorizationCache(),
  resolvedSubject?: AuthorizationSubject,
): Promise<boolean> {
  const subject = resolvedSubject ?? await resolveAuthorizationSubject(conn, { tenant, user, requestCache });
  const resource = { type: 'ticket', action: 'read' };
  const rules = await resolveBundleNarrowingRulesForEvaluation(conn, { subject, resource, requestCache, knex: conn });
  const redactions = [
    ...builtinClosedFields({ subject, resource }),
    ...matchRulesForAction(rules, 'ticket', 'read').flatMap(rule => rule.redactedFields ?? []),
  ];
  return createRecordProjectionPolicy(redactions, TICKET_RECORD_SOURCE).readable('source_ticket_number', TICKET_RECORD_SOURCE);
}
