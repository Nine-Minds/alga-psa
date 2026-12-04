import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const source = readFileSync(
  new URL('../src/actions/renewalsQueueActions.ts', import.meta.url),
  'utf8'
);

describe('renewalsQueueActions wiring', () => {
  it('exports a list action that maps normalized contract assignments into queue rows', () => {
    expect(source).toContain("import { isMspPrincipalUserType, type IUserWithRoles, type RenewalWorkItemStatus } from '@alga-psa/types';");
    expect(source).toContain("import { hasPermission } from '@alga-psa/auth/rbac';");
    expect(source).toContain("const requireBillingReadPermission = async (user: unknown, tenant: string): Promise<ActionPermissionError | null> =>");
    expect(source).toContain("requireMspBillingPermission(user, tenant, 'read', 'read renewals queue', 'msp/contracts:errors.renewals.permissions.read')");
    expect(source).toContain('const DEFAULT_RENEWALS_HORIZON_DAYS = 90;');
    expect(source).toContain("export type RenewalQueueAction =");
    expect(source).toContain('const getAvailableActionsForStatus = (');
    expect(source).toContain('const RENEWAL_WORK_ITEM_STATUSES: RenewalWorkItemStatus[] = [');
    expect(source).toContain("const isRenewalWorkItemStatus = (value: unknown): value is RenewalWorkItemStatus =>");
    expect(source).toContain("const toRenewalWorkItemStatus = (value: unknown): RenewalWorkItemStatus =>");
    expect(source).toContain("export const listRenewalQueueRows = withAuth(async (");
    expect(source).toContain('requireBillingReadPermission(user, tenant);');
    expect(source).toContain('horizonDays: number = DEFAULT_RENEWALS_HORIZON_DAYS');
    expect(source).toContain('const today = await getTenantLocalToday(knex, tenant);');
    expect(source).toContain('.map((row) => normalizeClientContract(row, { today }))');
    expect(source).toContain('.filter(');
    expect(source).toContain('if (!row.decision_due_date || typeof row.days_until_due !== \'number\') return false;');
    expect(source).toContain('if (row.days_until_due >= 0) return true;');
    expect(source).toContain('if (row.days_until_due > resolvedHorizonDays) return false;');
    expect(source).toContain('assigned_to: (row as any).assigned_to ?? null');
    expect(source).toContain('effective_renewal_mode: row.effective_renewal_mode');
    expect(source).toContain('const status = toRenewalWorkItemStatus((row as any).status);');
    expect(source).toContain('created_draft_contract_id: linkedDraftContractId,');
    expect(source).toContain('created_ticket_id: (row as any).created_ticket_id ?? null,');
    expect(source).toContain('evergreen_cycle_anchor_date:');
    expect(source).toContain('(row as any).evergreen_review_anchor_date ?? row.renewal_cycle_end ?? undefined');
    expect(source).toContain('available_actions: getAvailableActionsForStatus(status, { hasLiveDraft: Boolean(linkedDraft) }),');
    expect(source).toContain("contract_type: row.end_date ? ('fixed-term' as const) : ('evergreen' as const)");
    expect(source).toContain(".sort((a, b) => (a.decision_due_date ?? '').localeCompare(b.decision_due_date ?? ''));");
  });
});
