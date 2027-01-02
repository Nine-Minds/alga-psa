import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { auditLog, resolveMspAdminRoleId, tenantDb } from '@alga-psa/db';
import { SYNC_EXCEPTION_TASK_TYPES } from './syncExceptions.types';
import { OPEN_EXCEPTION_STATUSES, SEALED_ROLE_ID } from './syncExceptionService';

/**
 * Tenant-scoped, repeatable, preview-by-default repair for historical accounting
 * sync exception tasks whose `assigned_roles` was written to the wrong role
 * (e.g., client-portal "Admin", nil-UUID sealed, deleted role, or unused duplicate
 * MSP "Admin") so MSP Admins can see and open them under the workflow task access rule.
 *
 * Citus safety: every query goes through `tenantDb`, every UPDATE targets a single
 * primary key `(task_id, tenant)` with literal parameterized SET values (no column
 * references, casts, or functions in SET).
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type KeepReason = 'direct_assignment' | 'correct';

export type RepairReason =
  | 'unassigned'
  | 'sealed'
  | 'role_deleted'
  | 'portal_admin'
  | 'unused_duplicate'
  | 'claimed_by_other'
  | 'duplicate_in_use'
  | 'custom_assignment';

export type ReviewReason =
  | 'no_target_role'
  | 'claimed_by_other'
  | 'duplicate_in_use'
  | 'custom_assignment';

export type TaskClassification =
  | { action: 'keep'; reason: KeepReason }
  | { action: 'repair'; reason: RepairReason }
  | { action: 'review'; reason: ReviewReason };

export interface RoleMetadata {
  roleId: string;
  roleName: string;
  msp: boolean;
  client: boolean;
  systemRoleKey: string | null;
  activeInternalHolders: number;
}

export interface ClassifiableTask {
  status: string;
  assignedUsers: unknown;
  assignedRoles: unknown;
  claimedBy: string | null | undefined;
}

export interface ClassifyTaskInput {
  task: ClassifiableTask;
  targetRoleId: string | null;
  targetRoleHolderIds: ReadonlySet<string>;
  rolesById: ReadonlyMap<string, RoleMetadata>;
  acceptFromRoleIds?: ReadonlySet<string>;
}

export interface RepairReviewItem {
  task_id: string;
  task_type: string;
  status: string;
  reason: ReviewReason;
  role_ids: string[];
  active_holder_counts: Record<string, number>;
}

export interface TenantRepairReport {
  tenant: string;
  mode: 'preview' | 'apply';
  run_id: string;
  target_role_id: string | null;
  target_role_active_holders: number;
  scanned: number;
  keep: {
    total: number;
    direct_assignment: number;
    correct: number;
  };
  repair: {
    total: number;
    unassigned: number;
    sealed: number;
    role_deleted: number;
    portal_admin: number;
    unused_duplicate: number;
    claimed_by_other: number;
    duplicate_in_use: number;
    custom_assignment: number;
  };
  review: {
    total: number;
    no_target_role: number;
    claimed_by_other: number;
    duplicate_in_use: number;
    custom_assignment: number;
  };
  hidden: number;
  duplicate_open_groups: number;
  review_items: RepairReviewItem[];
}

export interface RepairTenantOptions {
  tenant: string;
  apply?: boolean;
  operator?: string;
  targetRoleId?: string;
  acceptFromRoleIds?: readonly string[];
  runId?: string;
}

export interface ParsedRepairCliArgs {
  tenants: string[];
  apply: boolean;
  operator: string | undefined;
  targetRoleId: string | undefined;
  acceptFromRoleIds: string[];
}

export interface RepairCliTenantOutcome {
  ok: boolean;
  report?: TenantRepairReport;
}

function isValidUuid(value: string): boolean {
  return UUID_RE.test(value);
}

function hasAssignedUsers(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (Array.isArray(value)) return value.length > 0;
  return Boolean(value);
}

/**
 * Extracts a string array from `assigned_roles`:
 * - SQL NULL / JSON null / `[]` -> `[]` (unassigned)
 * - array of non-empty strings -> string[]
 * - anything else (malformed JSONB) -> `null`
 */
function normalizeAssignedRoles(value: unknown): string[] | null {
  if (value === null || value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    return null;
  }
  if (value.length === 0) {
    return [];
  }
  const roleIds: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.length === 0) {
      return null;
    }
    roleIds.push(entry);
  }
  return roleIds;
}

/**
 * Pure classification decision table (first match wins).
 *
 * Rules:
 *  1. No target role resolved -> review: no_target_role
 *  2. Non-empty assigned_users -> keep: direct_assignment
 *  3. assigned_roles includes targetRoleId -> keep: correct
 *  4. Claimed (status === 'claimed' or claimed_by set) where claimant does not hold targetRoleId
 *     -> review: claimed_by_other (repair if single role is in acceptFromRoleIds)
 *  5. assigned_roles is SQL NULL, JSON null, or [] -> repair: unassigned
 *  6. assigned_roles is [nil-UUID] -> repair: sealed
 *  7. Single role ID missing from tenant roles -> repair: role_deleted
 *  8. Single role ID is client-only (client=true, msp=false) named 'admin' (ci) -> repair: portal_admin
 *  9. Single role ID is unkeyed MSP role (msp=true, system_role_key=null) named 'admin' (ci)
 *     with 0 active internal holders -> repair: unused_duplicate
 * 10. Same as #9 with >= 1 active internal holder
 *     -> review: duplicate_in_use (repair if in acceptFromRoleIds)
 * 11. Any other single role or multiple roles (or malformed)
 *     -> review: custom_assignment (repair if single role is in acceptFromRoleIds)
 */
export function classifyTask(input: ClassifyTaskInput): TaskClassification {
  const { task, targetRoleId, targetRoleHolderIds, rolesById } = input;
  const acceptFromRoleIds = input.acceptFromRoleIds ?? new Set<string>();

  // Rule 1: no target role for the tenant
  if (!targetRoleId) {
    return { action: 'review', reason: 'no_target_role' };
  }

  // Rule 2: non-empty assigned_users
  if (hasAssignedUsers(task.assignedUsers)) {
    return { action: 'keep', reason: 'direct_assignment' };
  }

  const roleIds = normalizeAssignedRoles(task.assignedRoles);

  // Rule 3: assigned_roles includes targetRoleId
  if (roleIds !== null && roleIds.includes(targetRoleId)) {
    return { action: 'keep', reason: 'correct' };
  }

  const singleRoleId = roleIds !== null && roleIds.length === 1 ? roleIds[0] : null;

  // Rule 4: claimed by someone who does not hold targetRoleId
  const claimedBy = typeof task.claimedBy === 'string' && task.claimedBy.trim().length > 0
    ? task.claimedBy
    : null;
  const isClaimed = task.status === 'claimed' || claimedBy !== null;
  const claimantHoldsTarget = claimedBy !== null && targetRoleHolderIds.has(claimedBy);
  if (isClaimed && !claimantHoldsTarget) {
    if (singleRoleId !== null && acceptFromRoleIds.has(singleRoleId)) {
      return { action: 'repair', reason: 'claimed_by_other' };
    }
    return { action: 'review', reason: 'claimed_by_other' };
  }

  // Rule 5: unassigned (SQL NULL, JSON null, or [])
  if (roleIds !== null && roleIds.length === 0) {
    return { action: 'repair', reason: 'unassigned' };
  }

  // Rule 6: sealed nil-UUID
  if (singleRoleId === SEALED_ROLE_ID) {
    return { action: 'repair', reason: 'sealed' };
  }

  // Rule 7: single role ID that no longer exists in roles for this tenant
  if (singleRoleId !== null && !rolesById.has(singleRoleId)) {
    return { action: 'repair', reason: 'role_deleted' };
  }

  const role = singleRoleId !== null ? rolesById.get(singleRoleId) : undefined;

  // Rule 8: single client-only role named 'Admin' (case-insensitive)
  if (role && role.client === true && role.msp === false && role.roleName.toLowerCase() === 'admin') {
    return { action: 'repair', reason: 'portal_admin' };
  }

  // Rules 9 & 10: single unkeyed MSP role named 'Admin' (case-insensitive)
  if (role && role.msp === true && role.systemRoleKey == null && role.roleName.toLowerCase() === 'admin') {
    if (role.activeInternalHolders === 0) {
      return { action: 'repair', reason: 'unused_duplicate' };
    }
    if (singleRoleId !== null && acceptFromRoleIds.has(singleRoleId)) {
      return { action: 'repair', reason: 'duplicate_in_use' };
    }
    return { action: 'review', reason: 'duplicate_in_use' };
  }

  // Rule 11: any other single role, multiple roles, or malformed value
  if (singleRoleId !== null && acceptFromRoleIds.has(singleRoleId)) {
    return { action: 'repair', reason: 'custom_assignment' };
  }
  return { action: 'review', reason: 'custom_assignment' };
}

interface ScopedTaskRow {
  task_id: string;
  system_task_definition_task_type: string;
  status: string;
  assigned_users: unknown;
  assigned_roles: unknown;
  claimed_by: string | null;
  is_hidden: boolean;
  assigned_roles_is_sql_null: boolean;
  dedupe_key: string | null;
}

async function loadActiveInternalHoldersForRole(
  trx: Knex.Transaction,
  tenant: string,
  roleId: string
): Promise<Set<string>> {
  const db = tenantDb(trx, tenant);
  const query = db.table('user_roles')
    .where('user_roles.role_id', roleId)
    .where('users.user_type', 'internal')
    .where('users.is_inactive', false)
    .distinct('user_roles.user_id');
  db.tenantJoin(query, 'users', 'user_roles.user_id', 'users.user_id');
  const rows = (await query) as unknown as Array<{ user_id: string }>;
  return new Set(rows.map((row) => row.user_id));
}

async function loadRoleMetadataMap(
  trx: Knex.Transaction,
  tenant: string,
  roleIds: readonly string[]
): Promise<Map<string, RoleMetadata>> {
  const validRoleIds = Array.from(new Set(roleIds.filter((id) => isValidUuid(id))));
  const result = new Map<string, RoleMetadata>();
  if (validRoleIds.length === 0) {
    return result;
  }

  const db = tenantDb(trx, tenant);
  const roleRows = (await db.table('roles')
    .whereIn('role_id', validRoleIds)
    .select('role_id', 'role_name', 'msp', 'client', 'system_role_key')) as unknown as Array<{
    role_id: string;
    role_name: string;
    msp: boolean;
    client: boolean;
    system_role_key: string | null;
  }>;

  const holderCountQuery = db.table('user_roles')
    .whereIn('user_roles.role_id', validRoleIds)
    .where('users.user_type', 'internal')
    .where('users.is_inactive', false)
    .groupBy('user_roles.role_id')
    .select('user_roles.role_id')
    .countDistinct('user_roles.user_id as count');
  db.tenantJoin(holderCountQuery, 'users', 'user_roles.user_id', 'users.user_id');

  const holderCountRows = (await holderCountQuery) as unknown as Array<{
    role_id: string;
    count: string | number;
  }>;
  const countsByRole = new Map<string, number>();
  for (const row of holderCountRows) {
    countsByRole.set(row.role_id, parseInt(String(row.count ?? '0'), 10));
  }

  for (const row of roleRows) {
    result.set(row.role_id, {
      roleId: row.role_id,
      roleName: row.role_name,
      msp: Boolean(row.msp),
      client: Boolean(row.client),
      systemRoleKey: row.system_role_key ?? null,
      activeInternalHolders: countsByRole.get(row.role_id) ?? 0,
    });
  }

  return result;
}

/**
 * Preview or apply historical accounting sync exception assignment repairs for one tenant.
 * Must run inside a caller-owned transaction (`trx`).
 */
export async function repairTenant(
  trx: Knex.Transaction,
  options: RepairTenantOptions
): Promise<TenantRepairReport> {
  const tenant = options.tenant;
  const apply = options.apply === true;
  const trimmedOperator = typeof options.operator === 'string' ? options.operator.trim() : '';
  if (apply && trimmedOperator.length === 0) {
    throw new Error('A non-empty operator is required when apply=true.');
  }

  const runId = options.runId || uuidv4();
  const acceptFromRoleSet = new Set(options.acceptFromRoleIds ?? []);
  const db = tenantDb(trx, tenant);

  const keyedRoleId = await resolveMspAdminRoleId(trx, tenant);
  let effectiveTargetRoleId: string | null = keyedRoleId;
  let targetRoleHolderIds = new Set<string>();

  if (options.targetRoleId) {
    if (!isValidUuid(options.targetRoleId)) {
      throw new Error(`Invalid targetRoleId: ${options.targetRoleId}`);
    }
    if (keyedRoleId) {
      throw new Error(
        `Tenant ${tenant} already has a keyed MSP Admin role (${keyedRoleId}); --target-role is refused when a keyed role exists.`
      );
    }

    const candidateRole = (await db.table('roles')
      .where({ role_id: options.targetRoleId })
      .first('role_id', 'msp', 'client')) as
      | { role_id: string; msp: boolean; client: boolean }
      | undefined;

    if (!candidateRole) {
      throw new Error(`Target role ${options.targetRoleId} does not exist in tenant ${tenant}.`);
    }
    if (candidateRole.msp !== true || candidateRole.client !== false) {
      throw new Error(
        `Target role ${options.targetRoleId} must be an MSP-only role (msp=true, client=false).`
      );
    }

    targetRoleHolderIds = await loadActiveInternalHoldersForRole(trx, tenant, options.targetRoleId);
    if (targetRoleHolderIds.size === 0) {
      throw new Error(
        `Target role ${options.targetRoleId} has no active internal holders in tenant ${tenant}.`
      );
    }
    effectiveTargetRoleId = options.targetRoleId;
  } else if (effectiveTargetRoleId) {
    targetRoleHolderIds = await loadActiveInternalHoldersForRole(trx, tenant, effectiveTargetRoleId);
  }

  const tasks = (await db.table('workflow_tasks')
    .where({ task_definition_type: 'system' })
    .whereIn('system_task_definition_task_type', [...SYNC_EXCEPTION_TASK_TYPES])
    .whereIn('status', [...OPEN_EXCEPTION_STATUSES])
    .orderBy('task_id', 'asc')
    .forUpdate()
    .select(
      'task_id',
      'system_task_definition_task_type',
      'status',
      'assigned_users',
      'assigned_roles',
      'claimed_by',
      'is_hidden',
      trx.raw('assigned_roles IS NULL AS assigned_roles_is_sql_null'),
      trx.raw("context_data->>'dedupe_key' AS dedupe_key"),
    )) as unknown as ScopedTaskRow[];

  const referencedRoleIds: string[] = [];
  const groupCounts = new Map<string, number>();
  let hiddenCount = 0;

  for (const task of tasks) {
    if (task.is_hidden === true) {
      hiddenCount += 1;
    }
    if (typeof task.dedupe_key === 'string' && task.dedupe_key.length > 0) {
      const groupKey = `${task.system_task_definition_task_type}\u0000${task.dedupe_key}`;
      groupCounts.set(groupKey, (groupCounts.get(groupKey) ?? 0) + 1);
    }
    const roleIds = normalizeAssignedRoles(task.assigned_roles);
    if (roleIds) {
      for (const roleId of roleIds) {
        referencedRoleIds.push(roleId);
      }
    }
  }

  let duplicateOpenGroups = 0;
  for (const count of groupCounts.values()) {
    if (count > 1) {
      duplicateOpenGroups += 1;
    }
  }

  const rolesById = await loadRoleMetadataMap(trx, tenant, referencedRoleIds);

  const report: TenantRepairReport = {
    tenant,
    mode: apply ? 'apply' : 'preview',
    run_id: runId,
    target_role_id: effectiveTargetRoleId,
    target_role_active_holders: targetRoleHolderIds.size,
    scanned: tasks.length,
    keep: {
      total: 0,
      direct_assignment: 0,
      correct: 0,
    },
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
      total: 0,
      no_target_role: 0,
      claimed_by_other: 0,
      duplicate_in_use: 0,
      custom_assignment: 0,
    },
    hidden: hiddenCount,
    duplicate_open_groups: duplicateOpenGroups,
    review_items: [],
  };

  const toRepair: Array<{ task: ScopedTaskRow; reason: RepairReason }> = [];

  for (const task of tasks) {
    const classification = classifyTask({
      task: {
        status: task.status,
        assignedUsers: task.assigned_users,
        assignedRoles: task.assigned_roles,
        claimedBy: task.claimed_by,
      },
      targetRoleId: effectiveTargetRoleId,
      targetRoleHolderIds,
      rolesById,
      acceptFromRoleIds: acceptFromRoleSet,
    });

    if (classification.action === 'keep') {
      report.keep.total += 1;
      report.keep[classification.reason] += 1;
    } else if (classification.action === 'repair') {
      report.repair.total += 1;
      report.repair[classification.reason] += 1;
      toRepair.push({ task, reason: classification.reason });
    } else {
      report.review.total += 1;
      report.review[classification.reason] += 1;
      const roleIds = normalizeAssignedRoles(task.assigned_roles) ?? [];
      const activeHolderCounts: Record<string, number> = {};
      for (const roleId of roleIds) {
        const meta = rolesById.get(roleId);
        activeHolderCounts[roleId] = meta ? meta.activeInternalHolders : 0;
      }
      report.review_items.push({
        task_id: task.task_id,
        task_type: task.system_task_definition_task_type,
        status: task.status,
        reason: classification.reason,
        role_ids: roleIds,
        active_holder_counts: activeHolderCounts,
      });
    }
  }

  if (apply && toRepair.length > 0 && effectiveTargetRoleId) {
    const nowIso = new Date().toISOString();
    const targetRolesJson = JSON.stringify([effectiveTargetRoleId]);

    for (const { task, reason } of toRepair) {
      const updateQuery = db.table('workflow_tasks')
        .where({
          task_id: task.task_id,
          status: task.status,
        });

      if (task.assigned_roles_is_sql_null) {
        updateQuery.whereNull('assigned_roles');
      } else if (task.assigned_roles === null) {
        updateQuery.whereRaw("assigned_roles = 'null'::jsonb");
      } else {
        updateQuery.whereRaw('assigned_roles = ?::jsonb', [JSON.stringify(task.assigned_roles)]);
      }

      const updatedCount = await updateQuery.update({
        assigned_roles: targetRolesJson,
        updated_at: nowIso,
      });

      if (updatedCount !== 1) {
        throw new Error(
          `Expected to update 1 workflow_tasks row for task ${task.task_id} in tenant ${tenant}, updated ${updatedCount}.`
        );
      }

      await db.table('workflow_task_history').insert({
        history_id: uuidv4(),
        task_id: task.task_id,
        tenant,
        action: 'assignment_repaired',
        from_status: task.status,
        to_status: task.status,
        user_id: null,
        details: JSON.stringify({
          run_id: runId,
          operator: trimmedOperator,
          reason,
          from_roles: task.assigned_roles ?? null,
          to_roles: [effectiveTargetRoleId],
        }),
      });
    }

    await auditLog(trx, {
      tenant,
      operation: 'accounting_exception_assignment_repair',
      tableName: 'workflow_tasks',
      recordId: runId,
      changedData: {
        repaired_count: report.repair.total,
        target_role_id: effectiveTargetRoleId,
        repair: report.repair,
      },
      details: {
        run_id: runId,
        operator: trimmedOperator,
        target_role_id: effectiveTargetRoleId,
        scanned: report.scanned,
        keep: report.keep,
        repair: report.repair,
        review: report.review,
        hidden: report.hidden,
        duplicate_open_groups: report.duplicate_open_groups,
      },
    });
  }

  return report;
}

/**
 * Parse and validate CLI arguments for `repair-accounting-exception-assignments.ts`.
 */
export function parseRepairCliArgs(argv: readonly string[]): ParsedRepairCliArgs {
  const tenants: string[] = [];
  const acceptFromRoleIds: string[] = [];
  let apply = false;
  let operator: string | undefined;
  let targetRoleId: string | undefined;

  for (const arg of argv) {
    if (arg === '--apply') {
      apply = true;
    } else if (arg.startsWith('--tenant=')) {
      const value = arg.slice('--tenant='.length).trim();
      if (!value || !isValidUuid(value)) {
        throw new Error(`--tenant requires a valid UUID (got "${value}")`);
      }
      tenants.push(value);
    } else if (arg.startsWith('--operator=')) {
      const value = arg.slice('--operator='.length).trim();
      if (!value) {
        throw new Error('--operator requires a non-empty value');
      }
      operator = value;
    } else if (arg.startsWith('--target-role=')) {
      const value = arg.slice('--target-role='.length).trim();
      if (!value || !isValidUuid(value)) {
        throw new Error(`--target-role requires a valid UUID (got "${value}")`);
      }
      if (targetRoleId !== undefined) {
        throw new Error('--target-role may only be specified once');
      }
      targetRoleId = value;
    } else if (arg.startsWith('--accept-from-role=')) {
      const value = arg.slice('--accept-from-role='.length).trim();
      if (!value || !isValidUuid(value)) {
        throw new Error(`--accept-from-role requires a valid UUID (got "${value}")`);
      }
      acceptFromRoleIds.push(value);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  const uniqueTenants = Array.from(new Set(tenants));
  if (uniqueTenants.length === 0) {
    throw new Error('At least one --tenant=<uuid> argument is required (no all-tenants mode).');
  }

  if (apply && (!operator || operator.trim().length === 0)) {
    throw new Error('--operator=<text> is required and must be non-empty when --apply is set.');
  }

  if (targetRoleId !== undefined && uniqueTenants.length > 1) {
    throw new Error('--target-role is permitted only when exactly one --tenant is specified.');
  }

  const uniqueAcceptFromRoles = Array.from(new Set(acceptFromRoleIds));
  if (uniqueAcceptFromRoles.length > 0 && uniqueTenants.length > 1) {
    throw new Error('--accept-from-role is permitted only when exactly one --tenant is specified.');
  }

  return {
    tenants: uniqueTenants,
    apply,
    operator,
    targetRoleId,
    acceptFromRoleIds: uniqueAcceptFromRoles,
  };
}

/**
 * Map per-tenant outcomes to the operator CLI exit code:
 *  - 1: one or more tenants failed
 *  - 2: all tenants succeeded and >= 1 review case remains
 *  - 0: all tenants succeeded and 0 review cases remain
 */
export function computeRepairExitCode(outcomes: readonly RepairCliTenantOutcome[]): 0 | 1 | 2 {
  if (outcomes.some((outcome) => !outcome.ok)) {
    return 1;
  }
  const hasReview = outcomes.some((outcome) => (outcome.report?.review.total ?? 0) > 0);
  return hasReview ? 2 : 0;
}
