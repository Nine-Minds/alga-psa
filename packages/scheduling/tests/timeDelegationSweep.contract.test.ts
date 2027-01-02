import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const readSource = (relativePath: string) =>
  readFileSync(path.resolve(__dirname, relativePath), 'utf8');

describe('time/delegation narrowing sweep contracts', () => {
  const delegationSource = readSource('../src/lib/timeEntryDelegationCore.ts');
  const timeSheetSource = readSource('../src/actions/timeSheetActions.ts');

  it('T024: delegation guards keep time_entry kernel semantics and do not allow approve/read_all bypasses', () => {
    expect(delegationSource).toContain("type: 'time_entry'");
    expect(delegationSource).toContain("action: 'read'");
    expect(delegationSource).toContain("action: 'approve'");
    expect(delegationSource).toContain('async function resolveBundleRulesOrThrow(');
    expect(delegationSource).toContain('new BuiltinAuthorizationKernelProvider(');
    // Self-approval is blocked unless the engine proved, under the row locks, that the approver is the sole approver.
    expect(delegationSource).toContain('options.allowSelfApproval === true');
    expect(delegationSource).toContain('isSelfApprovalBlocked(input)');
    expect(delegationSource).not.toContain('function buildTimesheetNotSelfApproverGuard(');
    expect(delegationSource).not.toContain("code: 'timesheet_not_self_approver_denied'");
    expect(delegationSource).toContain('const managedUserIds = canReadAll ? [] : await resolveManagedSubjectUserIds(db, tenant, actor);');
    expect(delegationSource).toContain("resolveBundleRulesOrThrow(db, input, 'Permission denied: Cannot access other users time sheets')");
    expect(delegationSource).toContain("resolveBundleRulesOrThrow(db, input, 'Permission denied: Cannot approve time submissions')");
    expect(delegationSource).toContain("throw new Error('Permission denied: Cannot access other users time sheets')");
  });

  it('T024: time sheet approval/comment/change flows enforce delegation checks against target subject ownership', () => {
    expect(timeSheetSource).toContain('export const addCommentToTimeSheet = withAuth(async');
    expect(timeSheetSource).toContain('if (!isOwner) {');
    expect(timeSheetSource).toContain('await assertCanActOnBehalf(user, tenant, timeSheet.user_id, db);');
    expect(timeSheetSource).toContain('export const fetchTimeSheetComments = withAuth(async');
    expect(timeSheetSource).toContain("const timeSheet: { user_id: string; first_name: string; last_name: string; email: string } | undefined = await timeSheetQuery.first();");
    expect(timeSheetSource).toContain('await assertCanActOnBehalf(user, tenant, timeSheet.user_id, db);');
    expect(timeSheetSource).toContain('export const requestChangesForTimeSheet = withAuth(async');
    expect(timeSheetSource).toContain("if (approverId !== user.user_id) {");
    expect(timeSheetSource).toContain("throw new Error('Permission denied: Invalid approver');");
    expect(timeSheetSource).toContain('export const approveTimeSheet = withAuth(async');
    expect(timeSheetSource).toContain('export const reverseTimeSheetApproval = withAuth(async');
    // Lifecycle actions authorize the target subject inside the row-locked engine via the session actor.
    expect(timeSheetSource.match(/actor: sessionLifecycleActor\(user, tenant\)/g)?.length).toBeGreaterThanOrEqual(4);
    const actorSource = readSource('../src/lib/timeSheetLifecycleActor.ts');
    expect(actorSource).toContain('await assertCanApproveSubject(user, tenant, subjectUserId, trx, options);');
    expect(actorSource).toContain('await assertCanActOnBehalf(user, tenant, subjectUserId, trx);');
    const engineSource = readSource('../src/lib/timeSheetApprovalTransition.ts');
    expect(engineSource).toContain('await actor.assertSubject(rule.subject, sheet.user_id, trx, { allowSelfApproval });');
    expect(engineSource).toContain('isSoleTimeApprover(trx, tenant, sheet.user_id');
  });
});
