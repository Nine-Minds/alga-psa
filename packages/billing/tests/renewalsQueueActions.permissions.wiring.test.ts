import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const source = readFileSync(
  new URL('../src/actions/renewalsQueueActions.ts', import.meta.url),
  'utf8'
);

describe('renewalsQueueActions permission wiring', () => {
  it('enforces billing update permission for queue mutation actions', () => {
    expect(source).toContain("const requireBillingUpdatePermission = async (user: unknown, tenant: string): Promise<ActionPermissionError | null> =>");
    expect(source).toContain("if (!await hasPermission(user as any, 'billing', action)) {");
    expect(source).toContain("requireMspBillingPermission(user, tenant, 'update', 'update renewals queue', 'msp/contracts:errors.renewals.permissions.update')");
    // The renewals queue is an MSP surface: billing:update alone (the client-portal Admin
    // role holds it) never reaches it, and never across tenants.
    expect(source).toContain("import { isMspPrincipalUserType, type RenewalWorkItemStatus } from '@alga-psa/types';");
    expect(source).toContain("if (!principal || principal.tenant !== tenant || !isMspPrincipalUserType(principal.user_type as any)) {");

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
