import { describe, expect, it } from 'vitest';
import {
  classifyTask,
  computeRepairExitCode,
  parseRepairCliArgs,
  type RoleMetadata,
  type TenantRepairReport,
} from './repairExceptionAssignments';
import { SEALED_ROLE_ID } from './syncExceptionService';

const TARGET_ROLE = '11111111-1111-4111-8111-111111111111';
const PORTAL_ADMIN_ROLE = '22222222-2222-4222-8222-222222222222';
const UNUSED_DUP_ADMIN_ROLE = '33333333-3333-4333-8333-333333333333';
const IN_USE_DUP_ADMIN_ROLE = '44444444-4444-4444-8444-444444444444';
const CUSTOM_ROLE = '55555555-5555-4555-8555-555555555555';
const DELETED_ROLE = '66666666-6666-4666-8666-666666666666';
const PORTAL_MEMBER_ROLE = '77777777-7777-4777-8777-777777777777';

const ADMIN_USER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OTHER_USER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const TENANT_A = '10000000-0000-4000-8000-000000000001';
const TENANT_B = '10000000-0000-4000-8000-000000000002';

function makeRolesMap(): Map<string, RoleMetadata> {
  return new Map<string, RoleMetadata>([
    [
      TARGET_ROLE,
      {
        roleId: TARGET_ROLE,
        roleName: 'Admin',
        msp: true,
        client: false,
        systemRoleKey: 'msp_admin',
        activeInternalHolders: 1,
      },
    ],
    [
      PORTAL_ADMIN_ROLE,
      {
        roleId: PORTAL_ADMIN_ROLE,
        roleName: 'Admin',
        msp: false,
        client: true,
        systemRoleKey: null,
        activeInternalHolders: 0,
      },
    ],
    [
      PORTAL_MEMBER_ROLE,
      {
        roleId: PORTAL_MEMBER_ROLE,
        roleName: 'Portal Member',
        msp: false,
        client: true,
        systemRoleKey: null,
        activeInternalHolders: 0,
      },
    ],
    [
      UNUSED_DUP_ADMIN_ROLE,
      {
        roleId: UNUSED_DUP_ADMIN_ROLE,
        roleName: 'admin',
        msp: true,
        client: false,
        systemRoleKey: null,
        activeInternalHolders: 0,
      },
    ],
    [
      IN_USE_DUP_ADMIN_ROLE,
      {
        roleId: IN_USE_DUP_ADMIN_ROLE,
        roleName: 'ADMIN',
        msp: true,
        client: false,
        systemRoleKey: null,
        activeInternalHolders: 2,
      },
    ],
    [
      CUSTOM_ROLE,
      {
        roleId: CUSTOM_ROLE,
        roleName: 'Billing Manager',
        msp: true,
        client: false,
        systemRoleKey: null,
        activeInternalHolders: 1,
      },
    ],
  ]);
}

function classify(
  taskOverrides: Partial<{
    status: string;
    assignedUsers: unknown;
    assignedRoles: unknown;
    claimedBy: string | null | undefined;
  }> = {},
  options: {
    targetRoleId?: string | null;
    targetRoleHolderIds?: ReadonlySet<string>;
    rolesById?: ReadonlyMap<string, RoleMetadata>;
    acceptFromRoleIds?: ReadonlySet<string>;
  } = {}
) {
  return classifyTask({
    task: {
      status: 'pending',
      assignedUsers: null,
      assignedRoles: [PORTAL_ADMIN_ROLE],
      claimedBy: null,
      ...taskOverrides,
    },
    targetRoleId: 'targetRoleId' in options ? options.targetRoleId ?? null : TARGET_ROLE,
    targetRoleHolderIds: options.targetRoleHolderIds ?? new Set([ADMIN_USER]),
    rolesById: options.rolesById ?? makeRolesMap(),
    acceptFromRoleIds: options.acceptFromRoleIds,
  });
}

describe('classifyTask decision table', () => {
  it('Rule 1: returns review:no_target_role for every task when tenant has no target role', () => {
    expect(
      classify({ assignedUsers: [ADMIN_USER], assignedRoles: [TARGET_ROLE] }, { targetRoleId: null })
    ).toEqual({ action: 'review', reason: 'no_target_role' });
    expect(
      classify({ assignedRoles: [PORTAL_ADMIN_ROLE] }, { targetRoleId: null, acceptFromRoleIds: new Set([PORTAL_ADMIN_ROLE]) })
    ).toEqual({ action: 'review', reason: 'no_target_role' });
  });

  it('Rule 2: returns keep:direct_assignment when assigned_users is non-empty', () => {
    expect(classify({ assignedUsers: [OTHER_USER], assignedRoles: [PORTAL_ADMIN_ROLE] })).toEqual({
      action: 'keep',
      reason: 'direct_assignment',
    });
    expect(classify({ assignedUsers: [OTHER_USER], assignedRoles: [] })).toEqual({
      action: 'keep',
      reason: 'direct_assignment',
    });
  });

  it('Rule 3: returns keep:correct when assigned_roles includes targetRoleId', () => {
    expect(classify({ assignedRoles: [TARGET_ROLE] })).toEqual({
      action: 'keep',
      reason: 'correct',
    });
    expect(classify({ assignedRoles: [CUSTOM_ROLE, TARGET_ROLE] })).toEqual({
      action: 'keep',
      reason: 'correct',
    });
  });

  it('Rule 4: returns review:claimed_by_other when claimed by non-target holder, unless single role is accepted', () => {
    expect(
      classify({ status: 'claimed', claimedBy: OTHER_USER, assignedRoles: [PORTAL_ADMIN_ROLE] })
    ).toEqual({ action: 'review', reason: 'claimed_by_other' });

    // claimed_by set even if status is still pending/in_progress
    expect(
      classify({ status: 'in_progress', claimedBy: OTHER_USER, assignedRoles: [PORTAL_ADMIN_ROLE] })
    ).toEqual({ action: 'review', reason: 'claimed_by_other' });

    // status === 'claimed' with missing claimed_by
    expect(
      classify({ status: 'claimed', claimedBy: null, assignedRoles: [PORTAL_ADMIN_ROLE] })
    ).toEqual({ action: 'review', reason: 'claimed_by_other' });

    // Overridden only when single role is in acceptFromRoleIds
    expect(
      classify(
        { status: 'claimed', claimedBy: OTHER_USER, assignedRoles: [PORTAL_ADMIN_ROLE] },
        { acceptFromRoleIds: new Set([PORTAL_ADMIN_ROLE]) }
      )
    ).toEqual({ action: 'repair', reason: 'claimed_by_other' });

    // Multi-role or empty assigned_roles is NOT overridden by acceptFromRoleIds
    expect(
      classify(
        { status: 'claimed', claimedBy: OTHER_USER, assignedRoles: [PORTAL_ADMIN_ROLE, CUSTOM_ROLE] },
        { acceptFromRoleIds: new Set([PORTAL_ADMIN_ROLE]) }
      )
    ).toEqual({ action: 'review', reason: 'claimed_by_other' });
    expect(
      classify(
        { status: 'claimed', claimedBy: OTHER_USER, assignedRoles: [] },
        { acceptFromRoleIds: new Set([PORTAL_ADMIN_ROLE]) }
      )
    ).toEqual({ action: 'review', reason: 'claimed_by_other' });
  });

  it('Rule 4 fallthrough: allows repair when claimant holds targetRoleId', () => {
    expect(
      classify({ status: 'claimed', claimedBy: ADMIN_USER, assignedRoles: [PORTAL_ADMIN_ROLE] })
    ).toEqual({ action: 'repair', reason: 'portal_admin' });
  });

  it('Rule 5: returns repair:unassigned for null, undefined, or empty assigned_roles', () => {
    expect(classify({ assignedRoles: null })).toEqual({ action: 'repair', reason: 'unassigned' });
    expect(classify({ assignedRoles: undefined })).toEqual({ action: 'repair', reason: 'unassigned' });
    expect(classify({ assignedRoles: [] })).toEqual({ action: 'repair', reason: 'unassigned' });
  });

  it('Rule 6: returns repair:sealed for the nil-UUID sealed role', () => {
    expect(classify({ assignedRoles: [SEALED_ROLE_ID] })).toEqual({
      action: 'repair',
      reason: 'sealed',
    });
  });

  it('Rule 7: returns repair:role_deleted for a single role ID missing from roles', () => {
    expect(classify({ assignedRoles: [DELETED_ROLE] })).toEqual({
      action: 'repair',
      reason: 'role_deleted',
    });
  });

  it('Rule 8: returns repair:portal_admin for a client-only Admin role, not other client roles', () => {
    expect(classify({ assignedRoles: [PORTAL_ADMIN_ROLE] })).toEqual({
      action: 'repair',
      reason: 'portal_admin',
    });
    expect(classify({ assignedRoles: [PORTAL_MEMBER_ROLE] })).toEqual({
      action: 'review',
      reason: 'custom_assignment',
    });
  });

  it('Rule 9: returns repair:unused_duplicate for unkeyed MSP Admin role with 0 active internal holders', () => {
    expect(classify({ assignedRoles: [UNUSED_DUP_ADMIN_ROLE] })).toEqual({
      action: 'repair',
      reason: 'unused_duplicate',
    });
  });

  it('Rule 10: returns review:duplicate_in_use for unkeyed MSP Admin role with >= 1 active internal holder, unless accepted', () => {
    expect(classify({ assignedRoles: [IN_USE_DUP_ADMIN_ROLE] })).toEqual({
      action: 'review',
      reason: 'duplicate_in_use',
    });
    expect(
      classify(
        { assignedRoles: [IN_USE_DUP_ADMIN_ROLE] },
        { acceptFromRoleIds: new Set([IN_USE_DUP_ADMIN_ROLE]) }
      )
    ).toEqual({ action: 'repair', reason: 'duplicate_in_use' });
  });

  it('Rule 11: returns review:custom_assignment for other single roles, multiple roles, or malformed JSONB', () => {
    expect(classify({ assignedRoles: [CUSTOM_ROLE] })).toEqual({
      action: 'review',
      reason: 'custom_assignment',
    });
    expect(
      classify({ assignedRoles: [CUSTOM_ROLE] }, { acceptFromRoleIds: new Set([CUSTOM_ROLE]) })
    ).toEqual({ action: 'repair', reason: 'custom_assignment' });

    // Multiple roles are never auto-repaired even with acceptFromRoleIds
    expect(
      classify(
        { assignedRoles: [CUSTOM_ROLE, PORTAL_ADMIN_ROLE] },
        { acceptFromRoleIds: new Set([CUSTOM_ROLE, PORTAL_ADMIN_ROLE]) }
      )
    ).toEqual({ action: 'review', reason: 'custom_assignment' });

    // Malformed non-array value
    expect(classify({ assignedRoles: { bad: true } })).toEqual({
      action: 'review',
      reason: 'custom_assignment',
    });
  });
});

describe('parseRepairCliArgs', () => {
  it('defaults to preview mode and deduplicates repeatable --tenant flags', () => {
    expect(parseRepairCliArgs([`--tenant=${TENANT_A}`, `--tenant=${TENANT_B}`, `--tenant=${TENANT_A}`])).toEqual({
      tenants: [TENANT_A, TENANT_B],
      apply: false,
      operator: undefined,
      targetRoleId: undefined,
      acceptFromRoleIds: [],
    });
  });

  it('rejects missing --tenant (no all-tenants mode)', () => {
    expect(() => parseRepairCliArgs([])).toThrow(/At least one --tenant/);
    expect(() => parseRepairCliArgs(['--apply', '--operator=alice'])).toThrow(/At least one --tenant/);
  });

  it('rejects --apply without a non-empty --operator', () => {
    expect(() => parseRepairCliArgs([`--tenant=${TENANT_A}`, '--apply'])).toThrow(/--operator/);
    expect(() => parseRepairCliArgs([`--tenant=${TENANT_A}`, '--apply', '--operator=   '])).toThrow(/--operator/);
  });

  it('parses valid --apply with single-tenant --target-role and repeatable --accept-from-role', () => {
    expect(
      parseRepairCliArgs([
        `--tenant=${TENANT_A}`,
        '--apply',
        '--operator=oncall-runbook',
        `--target-role=${TARGET_ROLE}`,
        `--accept-from-role=${IN_USE_DUP_ADMIN_ROLE}`,
        `--accept-from-role=${CUSTOM_ROLE}`,
        `--accept-from-role=${IN_USE_DUP_ADMIN_ROLE}`,
      ])
    ).toEqual({
      tenants: [TENANT_A],
      apply: true,
      operator: 'oncall-runbook',
      targetRoleId: TARGET_ROLE,
      acceptFromRoleIds: [IN_USE_DUP_ADMIN_ROLE, CUSTOM_ROLE],
    });
  });

  it('rejects --target-role and --accept-from-role when multiple tenants are supplied', () => {
    expect(() =>
      parseRepairCliArgs([`--tenant=${TENANT_A}`, `--tenant=${TENANT_B}`, `--target-role=${TARGET_ROLE}`])
    ).toThrow(/exactly one --tenant/);
    expect(() =>
      parseRepairCliArgs([`--tenant=${TENANT_A}`, `--tenant=${TENANT_B}`, `--accept-from-role=${CUSTOM_ROLE}`])
    ).toThrow(/exactly one --tenant/);
  });

  it('rejects duplicate --target-role, invalid UUIDs, and unknown arguments', () => {
    expect(() =>
      parseRepairCliArgs([`--tenant=${TENANT_A}`, `--target-role=${TARGET_ROLE}`, `--target-role=${CUSTOM_ROLE}`])
    ).toThrow(/only be specified once/);
    expect(() => parseRepairCliArgs(['--tenant=not-a-uuid'])).toThrow(/valid UUID/);
    expect(() => parseRepairCliArgs([`--tenant=${TENANT_A}`, '--target-role=bad'])).toThrow(/valid UUID/);
    expect(() => parseRepairCliArgs([`--tenant=${TENANT_A}`, '--accept-from-role=bad'])).toThrow(/valid UUID/);
    expect(() => parseRepairCliArgs([`--tenant=${TENANT_A}`, '--dry-run'])).toThrow(/Unknown argument/);
  });
});

describe('computeRepairExitCode', () => {
  function reportWithReview(reviewTotal: number): TenantRepairReport {
    return {
      tenant: TENANT_A,
      mode: 'preview',
      run_id: 'run-1',
      target_role_id: TARGET_ROLE,
      target_role_active_holders: 1,
      scanned: reviewTotal,
      keep: { total: 0, direct_assignment: 0, correct: 0 },
      repair: {
        total: 0,
        unassigned: 0,
        sealed: 0,
        role_deleted: 0,
        portal_admin: 0,
        unused_duplicate: 0,
        claimed_by_other: 0,
        duplicate_in_use: 0,
        custom_assignment: 0,
      },
      review: {
        total: reviewTotal,
        no_target_role: 0,
        claimed_by_other: 0,
        duplicate_in_use: 0,
        custom_assignment: reviewTotal,
      },
      hidden: 0,
      duplicate_open_groups: 0,
      review_items: [],
    };
  }

  it('returns 0 when all tenants succeed with 0 review cases', () => {
    expect(computeRepairExitCode([{ ok: true, report: reportWithReview(0) }])).toBe(0);
  });

  it('returns 2 when all tenants succeed and at least one review case remains', () => {
    expect(
      computeRepairExitCode([
        { ok: true, report: reportWithReview(0) },
        { ok: true, report: reportWithReview(3) },
      ])
    ).toBe(2);
  });

  it('returns 1 when any tenant fails, even if other tenants have review cases', () => {
    expect(
      computeRepairExitCode([
        { ok: true, report: reportWithReview(2) },
        { ok: false },
      ])
    ).toBe(1);
  });
});
