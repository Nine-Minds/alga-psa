import type { Knex } from 'knex';
import { createBundleNarrowingProvider, BUNDLE_RULES_UNAVAILABLE_CODE } from './bundles/narrowingProvider';
import { BuiltinAuthorizationKernelProvider, createAuthorizationKernel, isSelfApprovalAttempt, isSelfApprovalBlocked, RequestLocalAuthorizationCache } from './kernel';
import type { AuthorizationSubject, AuthorizationRequestCache } from './kernel';
import { resolveAllowSelfApprovalFlag } from './quoteSelfApproval';

export type QuoteAction = 'read' | 'create' | 'update' | 'delete' | 'approve' | 'requestChanges' | 'convert' | 'link';
export type QuoteActionDecision = {
  allowed: boolean;
  redactedFields: string[];
  subject: AuthorizationSubject;
  selfApproved: boolean;
  selfApprovalBlocked?: boolean;
};

export class QuoteAuthorizationRulesUnavailableError extends Error {
  constructor() {
    super('Quote authorization rules are unavailable');
    this.name = 'QuoteAuthorizationRulesUnavailableError';
  }
}

function assertRulesAvailable<T extends { reasons: { code: string }[] }>(decision: T): T {
  if (decision.reasons.some(({ code }) => code === BUNDLE_RULES_UNAVAILABLE_CODE)) {
    throw new QuoteAuthorizationRulesUnavailableError();
  }
  return decision;
}

export async function authorizeQuoteOpportunityChange(
  trx: Knex.Transaction,
  subject: AuthorizationSubject,
  opportunities: { opportunity_id: string; client_id: string; owner_id?: string | null }[],
): Promise<boolean> {
  const kernel = createAuthorizationKernel({
    builtinProvider: new BuiltinAuthorizationKernelProvider({ mutationGuards: [] }),
    bundleProvider: createBundleNarrowingProvider(trx),
    rbacEvaluator: async () => true,
  });
  const requestCache = new RequestLocalAuthorizationCache();
  for (const opportunity of opportunities) {
    const record = { id: opportunity.opportunity_id, clientId: opportunity.client_id, ownerUserId: opportunity.owner_id };
    const input = { knex: trx, subject, requestCache, record };
    const read = assertRulesAvailable(await kernel.authorizeResource({
      ...input, resource: { type: 'opportunity', action: 'read', id: record.id },
    }));
    if (!read.allowed) return false;
    const update = assertRulesAvailable(await kernel.authorizeMutation({
      ...input, resource: { type: 'opportunity', action: 'update', id: record.id }, mutation: { kind: 'update', record },
    }));
    if (!update.allowed) return false;
  }
  return true;
}

export function createQuoteActionAuthorizer(
  trx: Knex | Knex.Transaction,
  principal: AuthorizationSubject,
  hasPermission: (resource: string, action: string) => Promise<boolean>,
  requestCache: AuthorizationRequestCache = new RequestLocalAuthorizationCache(),
) {
  const kernel = createAuthorizationKernel({
    builtinProvider: new BuiltinAuthorizationKernelProvider({ mutationGuards: [] }),
    bundleProvider: createBundleNarrowingProvider(trx),
    rbacEvaluator: async () => true,
  });

  const permissionChecks = new Map<string, Promise<boolean>>();
  const permitted = (resource: string, action: string) => {
    const key = `${resource}:${action}`;
    const pending = permissionChecks.get(key);
    if (pending) return pending;
    const decision = hasPermission(resource, action);
    permissionChecks.set(key, decision);
    return decision;
  };

  return async function authorizeQuoteAction(action: QuoteAction, quote: {
    quote_id?: string | null;
    client_id?: string | null;
    created_by?: string | null;
    status?: string | null;
  }): Promise<QuoteActionDecision> {
    const denied = { allowed: false, redactedFields: [] as string[], subject: principal, selfApproved: false };
    if (principal.userType !== 'internal' && principal.userType !== 'service') return denied;

    const bundleAction = action === 'convert' || action === 'link' ? 'update'
      : action === 'requestChanges' ? 'approve' : action;
    const permissionResource = bundleAction === 'approve' ? 'quotes' : 'billing';
    if (!await permitted(permissionResource, bundleAction)) return denied;
    if (action === 'convert' && (!await permitted('billing', 'create') || !await permitted('billing', 'read'))) return denied;
    if (action === 'link' && !await permitted('opportunities', 'update')) return denied;

    const record = {
      id: quote.quote_id ?? null,
      ownerUserId: quote.created_by ?? null,
      clientId: quote.client_id ?? null,
      status: quote.status ?? null,
      assignedUserIds: [],
    };
    const evaluation = {
      knex: trx, subject: principal, requestCache, record,
      resource: { type: 'billing', action: 'read', id: record.id },
    };
    const read = action === 'create' ? null : assertRulesAvailable(await kernel.authorizeResource(evaluation));
    if (read && !read.allowed) return denied;
    if (action === 'read') return { ...denied, allowed: true, redactedFields: read?.redactedFields ?? [] };

    const allowSelfApproval = action === 'approve'
      && await resolveAllowSelfApprovalFlag(trx, principal.tenant, principal.userId, record.ownerUserId);
    const mutation = {
      ...evaluation,
      resource: { ...evaluation.resource, action: bundleAction },
      mutation: { kind: action === 'requestChanges' ? 'request_changes' : bundleAction, record, allowSelfApproval },
    };
    if (action === 'approve' && isSelfApprovalBlocked(mutation)) return { ...denied, selfApprovalBlocked: true };
    const decision = assertRulesAvailable(await kernel.authorizeMutation(mutation));
    return {
      ...denied,
      allowed: decision.allowed,
      redactedFields: read?.redactedFields ?? [],
      selfApproved: action === 'approve' && isSelfApprovalAttempt(mutation),
    };
  };
}
