'use server';

import { withAuth } from '@alga-psa/auth';
import { requireCapabilityForAction } from '@alga-psa/core/capability/server';
import { createTenantKnex } from '@alga-psa/db';
import { CoManagedLifecycleError } from '@alga-psa/licensing/lifecycle';
import { getCoManagedTicketEditor, searchCoManagedTicketEditOptions, editCoManagedTicket, checkCoManagedTicketClosure,
  CoManagedTicketEditError, CoManagedSharedWorkError, CoManagedSharingRestrictionError, type CoManagedSharedResource, type CoManagedTicketEditRequest,
  type CoManagedTicketEditReceipt } from '@alga-psa/co-managed';
import { updateTicketInTransaction } from '@alga-psa/tickets/actions/optimizedTicketActions';
import type { TicketClosureCheckResult } from '@alga-psa/tickets/actions/close-rules/closeRuleActions';
import { evaluateTicketCloseRules, pickCloseRulePendingFields, TicketCloseValidationError } from '@alga-psa/tickets/lib/validateTicketClosure';
import { coManagedBrowserActor } from '../co-managed/browserActor';

export const getSharedTicketEditorAction = withAuth(async (user, { tenant }, resource: CoManagedSharedResource) => {
  await requireCapabilityForAction('co-managed', tenant, 'serves');
  const actor = await coManagedBrowserActor(user, tenant), { knex } = await createTenantKnex(tenant);
  return getCoManagedTicketEditor(knex, actor, resource);
});

export const searchSharedTicketEditOptionsAction = withAuth(async (user, { tenant }, resource: CoManagedSharedResource,
  input: { field: 'status_id' | 'priority_id' | 'category_id'; search?: string; afterId?: string }) => {
  await requireCapabilityForAction('co-managed', tenant, 'serves');
  const actor = await coManagedBrowserActor(user, tenant), { knex } = await createTenantKnex(tenant);
  return searchCoManagedTicketEditOptions(knex, actor, resource, input);
});

export const checkSharedTicketClosureAction = withAuth(async (user, { tenant }, resource: CoManagedSharedResource,
  statusId: string, pendingChanges?: Record<string, unknown> | null): Promise<TicketClosureCheckResult | 'sharingRestricted' | null> => {
  await requireCapabilityForAction('co-managed', tenant, 'admits');
  try {
    const actor = await coManagedBrowserActor(user, tenant), { knex } = await createTenantKnex(tenant);
    const pending = pickCloseRulePendingFields(pendingChanges);
    if ('assigned_to' in pending || pending.subcategory_id != null) return null;
    const { subcategory_id: _subcategory, ...classification } = pending;
    return await checkCoManagedTicketClosure(knex, actor, resource, statusId, classification, async (context, closingTicket) => {
      if (!closingTicket) return { wouldClose: false, allowed: true, failures: [], canOverride: false };
      const failures = await evaluateTicketCloseRules(context.trx, context.resource.tenant, closingTicket);
      // Match the shared writer's opaque closeRules result. Gate details can reveal
      // redacted customer fields or activity. Shared edits do not carry override options.
      return {
        wouldClose: true,
        allowed: failures.length === 0,
        failures: failures.length ? [{ rule: 'required_fields', message: 'The ticket does not meet its board’s close rules.' }] : [],
        canOverride: false,
      };
    });
  } catch (error) {
    if (error instanceof CoManagedSharingRestrictionError) return 'sharingRestricted';
    if (error instanceof CoManagedSharedWorkError || error instanceof CoManagedLifecycleError || error instanceof CoManagedTicketEditError) return null;
    throw error;
  }
});

export type SharedTicketEditResult = { ok: true; receipt: CoManagedTicketEditReceipt } |
  { ok: false; code: 'invalid' | 'conflict' | 'operationConflict' | 'forbidden' | 'sharingRestricted' | 'readOnly' | 'closeRules' | 'unknownOutcome' };

export const saveSharedTicketEditAction = withAuth(async (user, { tenant }, resource: CoManagedSharedResource,
  request: CoManagedTicketEditRequest): Promise<SharedTicketEditResult> => {
  await requireCapabilityForAction('co-managed', tenant, 'admits');
  try {
    const actor = await coManagedBrowserActor(user, tenant), { knex } = await createTenantKnex(tenant);
    const receipt = await editCoManagedTicket(knex, actor, resource, request, async (context, patch) => {
      await updateTicketInTransaction(context.trx, user, context.resource.tenant, context.resource.id, patch, undefined, {
        actorReferenceId: context.actorReferenceId, assertWriteAuthority: context.assertWriteAuthority,
      });
    });
    return { ok: true, receipt };
  } catch (error) {
    if (error instanceof CoManagedSharingRestrictionError) return { ok: false, code: 'sharingRestricted' };
    if (error instanceof CoManagedSharedWorkError) return { ok: false, code: 'forbidden' };
    if (error instanceof CoManagedLifecycleError) return { ok: false, code: 'readOnly' };
    if (error instanceof TicketCloseValidationError) return { ok: false, code: 'closeRules' };
    if (error instanceof CoManagedTicketEditError) return { ok: false, code: {
      INVALID_TICKET_EDIT: 'invalid', TICKET_EDIT_CONFLICT: 'conflict', TICKET_EDIT_OPERATION_CONFLICT: 'operationConflict',
    }[error.code] as 'invalid' | 'conflict' | 'operationConflict' };
    // A connection loss around COMMIT has an unknown outcome. Preserve the
    // request ID and baseline for an exact retry; do not promise a rollback.
    return { ok: false, code: 'unknownOutcome' };
  }
});
