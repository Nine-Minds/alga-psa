import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const source = readFileSync(
  new URL('../src/actions/renewalsQueueActions.ts', import.meta.url),
  'utf8'
);

describe('renewalsQueueActions permission wiring', () => {
  it('enforces billing update permission for queue mutation actions', () => {
    expect(source).toContain("const requireBillingUpdatePermission = async (user: unknown, tenant: string): Promise<ActionPermissionError | null> =>");
    // The renewals queue is contract work, so a billing-area bundle that grants contracts admits it.
    expect(source).toContain("if (!await hasPermission(user as any, 'billing', action, undefined, CONTRACTS_BILLING_AREA)) {");
    expect(source).toContain("requireMspBillingPermission(user, tenant, 'update', 'update renewals queue', 'msp/contracts:errors.renewals.permissions.update')");
    // The renewals queue is an MSP surface: billing:update alone (the client-portal Admin
    // role holds it) never reaches it, and never across tenants.
    expect(source).toContain("import { isMspPrincipalUserType, type IUserWithRoles, type RenewalWorkItemStatus } from '@alga-psa/types';");
    expect(source).toContain("if (!principal || principal.tenant !== tenant || !isMspPrincipalUserType(principal.user_type as any)) {");

    // Who may work the queue is not whose terms they may work: a draft action also passes
    // the bundle narrowing on the source assignment's client, as the contract header
    // update does, and refuses with its own translated key.
    expect(source).toContain("import { createClientScopeContext, type ClientScopeNarrowing } from '@alga-psa/authorization/clientScopeAuthorization';");
    expect(source).toContain("const clientScope = await createClientScopeContext(trx, tenant, params.subject as IUserWithRoles);");
    expect(source).toContain("if (!await clientScope.permits('client', sourceClientId)) {");
    expect(source).toContain("throw new Error(RENEWAL_DRAFT_CLIENT_SCOPE_DENIED);");
    expect(source).toContain("return permissionError(error.message, 'msp/contracts:errors.renewals.permissions.clientScope');");

    expect(source).toContain("export const markRenewalQueueItemRenewing = withAuth(async (");
    expect(source).toContain("export const markRenewalQueueItemNonRenewing = withAuth(async (");
    expect(source).toContain("export const createRenewalDraftForQueueItem = withAuth(async (");
    expect(source).toContain("export const replaceRenewalDraftForQueueItem = withAuth(async (");
    expect(source).toContain("export const snoozeRenewalQueueItem = withAuth(async (");
    expect(source).toContain("export const assignRenewalQueueItemOwner = withAuth(async (");
    expect(source).toContain("export const completeRenewalQueueItemForActivation = withAuth(async (");
    expect(source).toContain("export const completeRenewalQueueItemForNonRenewal = withAuth(async (");
    expect(source).toContain("export const retryRenewalQueueTicketCreation = withAuth(async (");

    const permissionCallCount = source.split('requireBillingUpdatePermission(user, tenant);').length - 1;
    expect(permissionCallCount).toBe(9);
  });
});
