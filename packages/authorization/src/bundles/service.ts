import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { ManagedRoleOwnershipError } from '@alga-psa/types';
import type { AuthorizationEvaluationInput, AuthorizationSubject, RelationshipTemplateKey } from '../kernel';
import type { BundleNarrowingRule } from '../kernel/providers/bundleProvider';
import { assertBundleRuleCatalogInput, BILLING_AREAS_CONSTRAINT_KEY, billingAreasFromConfig } from './catalog';
import { publishedAssignmentsQuery } from './publishedAssignments';
import { peekTenantAuthorizationScope } from '../subject/tenantScope';

export type AuthorizationBundleTargetType = 'role' | 'team' | 'user' | 'api_key';

export interface BundleAssignmentTarget {
  tenant: string;
  targetType: AuthorizationBundleTargetType;
  targetId: string;
}

export interface CreateBundleAssignmentInput extends BundleAssignmentTarget {
  bundleId: string;
  actorUserId?: string | null;
}

/**
 * open: a deny-list of narrowing rules (a resource/action with no rule is unrestricted).
 * closed: an allow-list (a resource/action the revision has no rule for is denied).
 */
export type BundleBaseline = 'open' | 'closed';

export function normalizeBundleBaseline(value: unknown): BundleBaseline {
  return value === 'closed' ? 'closed' : 'open';
}

export interface PublishBundleRevisionInput {
  tenant: string;
  bundleId: string;
  revisionId: string;
  actorUserId?: string | null;
  /** When given, the revision is published with this baseline; otherwise it keeps the draft's own. */
  baseline?: BundleBaseline;
}

export interface UpsertBundleRuleInput {
  tenant: string;
  bundleId: string;
  revisionId: string;
  ruleId?: string;
  resourceType: string;
  action: string;
  templateKey: string;
  constraintKey?: string | null;
  config?: Record<string, unknown>;
  position?: number;
  actorUserId?: string | null;
}

export interface EnsurePublishedBundleRuleInput extends Omit<UpsertBundleRuleInput, 'revisionId' | 'ruleId' | 'position'> {
  bundleId: string;
}

export interface CreateAuthorizationBundleInput {
  tenant: string;
  name: string;
  description?: string | null;
  bundleKey?: string | null;
  isSystem?: boolean;
  actorUserId?: string | null;
}

export interface AuthorizationBundleLibraryItem {
  bundleId: string;
  bundleKey: string | null;
  name: string;
  description: string | null;
  isSystem: boolean;
  status: 'active' | 'archived';
  publishedRevisionId: string | null;
  assignmentCount: number;
  updatedAt: string;
}

export interface BundleRuleRecord {
  ruleId: string;
  resourceType: string;
  action: string;
  templateKey: string;
  constraintKey: string | null;
  config: Record<string, unknown>;
  position: number;
}

function isDraftRevisionUniquenessViolation(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }

  const candidate = error as { code?: string; message?: string };
  return (
    candidate.code === '23505' &&
    typeof candidate.message === 'string' &&
    candidate.message.includes('authorization_bundle_revisions_single_draft_idx')
  );
}

function isRevisionNumberUniquenessViolation(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }

  const candidate = error as { code?: string; message?: string };
  return (
    candidate.code === '23505' &&
    typeof candidate.message === 'string' &&
    candidate.message.includes('authorization_bundle_revisions_tenant_bundle_id_revision_number_unique')
  );
}

export async function ensureDraftBundleRevision(
  knex: Knex | Knex.Transaction,
  input: {
    tenant: string;
    bundleId: string;
    actorUserId?: string | null;
  }
): Promise<{ revisionId: string; created: boolean }> {
  return knex.transaction(async (trx) => {
    const scopedDb = tenantDb(trx, input.tenant);

    const bundle = await scopedDb.table('authorization_bundles')
      .where({
        bundle_id: input.bundleId,
      })
      .forUpdate()
      .first<{ published_revision_id: string | null; status: 'active' | 'archived' }>('published_revision_id', 'status');

    if (!bundle) {
      throw new Error('Bundle not found in tenant scope.');
    }

    if (bundle.status === 'archived') {
      throw new Error('Cannot create or retrieve drafts for an archived bundle.');
    }

    const existingDraft = await scopedDb.table('authorization_bundle_revisions')
      .where({
        bundle_id: input.bundleId,
        lifecycle_state: 'draft',
      })
      .orderBy('revision_number', 'desc')
      .first<{ revision_id: string }>('revision_id');

    if (existingDraft) {
      return { revisionId: existingDraft.revision_id, created: false };
    }

    const maxRevisionRow = await scopedDb.table('authorization_bundle_revisions')
      .where({
        bundle_id: input.bundleId,
      })
      .max<{ max_revision_number: string | null }>('revision_number as max_revision_number')
      .first();

    const nextRevisionNumber = Number(maxRevisionRow?.max_revision_number || 0) + 1;

    let draftRevision: { revision_id: string };
    try {
      [draftRevision] = await scopedDb.table('authorization_bundle_revisions')
        .insert({
          tenant: input.tenant,
          bundle_id: input.bundleId,
          revision_number: nextRevisionNumber,
          lifecycle_state: 'draft',
          created_by: input.actorUserId ?? null,
          updated_by: input.actorUserId ?? null,
        })
        .returning<{ revision_id: string }[]>('revision_id');
    } catch (error) {
      if (!isDraftRevisionUniquenessViolation(error) && !isRevisionNumberUniquenessViolation(error)) {
        throw error;
      }

      const concurrentDraft = await scopedDb.table('authorization_bundle_revisions')
        .where({
          bundle_id: input.bundleId,
          lifecycle_state: 'draft',
        })
        .orderBy('revision_number', 'desc')
        .first<{ revision_id: string }>('revision_id');

      if (!concurrentDraft) {
        throw error;
      }

      return { revisionId: concurrentDraft.revision_id, created: false };
    }

    if (!bundle.published_revision_id) {
      return { revisionId: draftRevision.revision_id, created: true };
    }

    // A draft seeded from the published revision keeps its baseline.
    const publishedRevision = await scopedDb.table('authorization_bundle_revisions')
      .where({ revision_id: bundle.published_revision_id })
      .first<{ baseline: string | null }>('baseline');
    const seededBaseline = normalizeBundleBaseline(publishedRevision?.baseline);
    if (seededBaseline !== 'open') {
      await scopedDb.table('authorization_bundle_revisions')
        .where({ revision_id: draftRevision.revision_id })
        .update({ baseline: seededBaseline });
    }

    const publishedRules = await scopedDb.table('authorization_bundle_rules')
      .where({
        revision_id: bundle.published_revision_id,
      })
      .orderBy('position', 'asc')
      .select<
        Array<{
          resource_type: string;
          action: string;
          template_key: string;
          constraint_key: string | null;
          config: Record<string, unknown>;
          position: number;
        }>
      >('resource_type', 'action', 'template_key', 'constraint_key', 'config', 'position');

    if (publishedRules.length > 0) {
      await scopedDb.table('authorization_bundle_rules').insert(
        publishedRules.map((rule) => ({
          tenant: input.tenant,
          bundle_id: input.bundleId,
          revision_id: draftRevision.revision_id,
          resource_type: rule.resource_type,
          action: rule.action,
          template_key: rule.template_key,
          effect: 'narrow',
          constraint_key: rule.constraint_key ?? null,
          config: rule.config ?? {},
          position: rule.position ?? 0,
          created_by: input.actorUserId ?? null,
        }))
      );
    }

    return { revisionId: draftRevision.revision_id, created: true };
  });
}

export async function listBundleRulesForRevision(
  knex: Knex | Knex.Transaction,
  input: {
    tenant: string;
    revisionId: string;
  }
): Promise<BundleRuleRecord[]> {
  const rows = await tenantDb(knex, input.tenant).table('authorization_bundle_rules')
    .where({
      revision_id: input.revisionId,
    })
    .orderBy('position', 'asc')
    .select<
      Array<{
        rule_id: string;
        resource_type: string;
        action: string;
        template_key: string;
        constraint_key: string | null;
        config: Record<string, unknown>;
        position: number;
      }>
    >('rule_id', 'resource_type', 'action', 'template_key', 'constraint_key', 'config', 'position');

  return rows.map((row) => ({
    ruleId: row.rule_id,
    resourceType: row.resource_type,
    action: row.action,
    templateKey: row.template_key,
    constraintKey: row.constraint_key ?? null,
    config: row.config ?? {},
    position: row.position ?? 0,
  }));
}

export async function deleteBundleRule(
  knex: Knex | Knex.Transaction,
  input: {
    tenant: string;
    bundleId: string;
    revisionId: string;
    ruleId: string;
  }
): Promise<void> {
  await knex.transaction(async (trx) => {
    const scopedDb = tenantDb(trx, input.tenant);

    const draftRevision = await scopedDb.table('authorization_bundle_revisions')
      .where({
        bundle_id: input.bundleId,
        revision_id: input.revisionId,
        lifecycle_state: 'draft',
      })
      .forUpdate()
      .first<{ revision_id: string }>('revision_id');

    if (!draftRevision) {
      throw new Error('Draft revision not found for bundle in tenant scope.');
    }

    const deleted = await scopedDb.table('authorization_bundle_rules')
      .where({
        bundle_id: input.bundleId,
        revision_id: input.revisionId,
        rule_id: input.ruleId,
      })
      .del();

    if (deleted === 0) {
      throw new Error('Rule not found in draft revision for bundle in tenant scope.');
    }
  });
}

export async function createAuthorizationBundle(
  knex: Knex | Knex.Transaction,
  input: CreateAuthorizationBundleInput
): Promise<{ bundleId: string; revisionId: string }> {
  ensureUuidLike(input.tenant, 'tenant');
  if (!input.name?.trim()) {
    throw new Error('Bundle name is required.');
  }

  const scopedDb = tenantDb(knex, input.tenant);

  const [bundle] = await scopedDb.table('authorization_bundles')
    .insert({
      tenant: input.tenant,
      bundle_key: input.bundleKey ?? null,
      name: input.name.trim(),
      description: input.description ?? null,
      is_system: input.isSystem ?? false,
      status: 'active',
      created_by: input.actorUserId ?? null,
      updated_by: input.actorUserId ?? null,
    })
    .returning<{ bundle_id: string }[]>('bundle_id');

  const [revision] = await scopedDb.table('authorization_bundle_revisions')
    .insert({
      tenant: input.tenant,
      bundle_id: bundle.bundle_id,
      revision_number: 1,
      lifecycle_state: 'draft',
      created_by: input.actorUserId ?? null,
      updated_by: input.actorUserId ?? null,
    })
    .returning<{ revision_id: string }[]>('revision_id');

  return { bundleId: bundle.bundle_id, revisionId: revision.revision_id };
}

export async function listAuthorizationBundles(
  knex: Knex | Knex.Transaction,
  input: {
    tenant: string;
    search?: string;
    includeArchived?: boolean;
  }
): Promise<AuthorizationBundleLibraryItem[]> {
  const scopedDb = tenantDb(knex, input.tenant);
  const query = scopedDb.table('authorization_bundles as b');
  scopedDb.tenantJoin(query, 'authorization_bundle_assignments as a', 'a.bundle_id', 'b.bundle_id', {
    type: 'left',
    on(join) {
      join
        .andOn(knex.raw("a.status = 'active'"));
    },
  })
    .groupBy([
      'b.bundle_id',
      'b.bundle_key',
      'b.name',
      'b.description',
      'b.is_system',
      'b.status',
      'b.published_revision_id',
      'b.updated_at',
    ])
    .orderBy('b.updated_at', 'desc')
    .select<
      Array<{
        bundle_id: string;
        bundle_key: string | null;
        name: string;
        description: string | null;
        is_system: boolean;
        status: 'active' | 'archived';
        published_revision_id: string | null;
        assignment_count: string;
        updated_at: string;
      }>
    >([
      'b.bundle_id',
      'b.bundle_key',
      'b.name',
      'b.description',
      'b.is_system',
      'b.status',
      'b.published_revision_id',
      'b.updated_at',
      knex.raw('count(a.assignment_id)::text as assignment_count'),
    ]);

  if (!input.includeArchived) {
    query.andWhere('b.status', 'active');
  }

  if (input.search?.trim()) {
    query.andWhere((builder) => {
      builder
        .whereILike('b.name', `%${input.search?.trim()}%`)
        .orWhereILike('b.description', `%${input.search?.trim()}%`);
    });
  }

  const rows = await query;
  return rows.map((row) => ({
    bundleId: row.bundle_id,
    bundleKey: row.bundle_key,
    name: row.name,
    description: row.description,
    isSystem: row.is_system,
    status: row.status,
    publishedRevisionId: row.published_revision_id,
    assignmentCount: Number(row.assignment_count || 0),
    updatedAt: row.updated_at,
  }));
}

export async function cloneAuthorizationBundle(
  knex: Knex,
  input: {
    tenant: string;
    sourceBundleId: string;
    name: string;
    actorUserId?: string | null;
  }
): Promise<{ bundleId: string; revisionId: string }> {
  ensureUuidLike(input.tenant, 'tenant');
  ensureUuidLike(input.sourceBundleId, 'sourceBundleId');
  if (!input.name?.trim()) {
    throw new Error('Clone name is required.');
  }

  return knex.transaction(async (trx) => {
    const scopedDb = tenantDb(trx, input.tenant);

    const sourceBundle = await scopedDb.table('authorization_bundles')
      .where({
        bundle_id: input.sourceBundleId,
      })
      .first<{
        bundle_id: string;
        description: string | null;
        published_revision_id: string | null;
      }>('bundle_id', 'description', 'published_revision_id');

    if (!sourceBundle) {
      throw new Error('Source bundle was not found in tenant scope.');
    }

    if (!sourceBundle.published_revision_id) {
      throw new Error('Cannot clone a bundle with no published revision. Publish the bundle first.');
    }

    const sourceRevision = await scopedDb.table('authorization_bundle_revisions')
      .where({
        revision_id: sourceBundle.published_revision_id,
      })
      .first<{ revision_id: string; baseline: string | null }>('revision_id', 'baseline');

    const created = await createAuthorizationBundle(trx, {
      tenant: input.tenant,
      name: input.name.trim(),
      description: sourceBundle.description,
      actorUserId: input.actorUserId ?? null,
    });

    if (!sourceRevision) {
      return created;
    }

    const clonedBaseline = normalizeBundleBaseline(sourceRevision.baseline);
    if (clonedBaseline !== 'open') {
      await scopedDb.table('authorization_bundle_revisions')
        .where({ revision_id: created.revisionId })
        .update({ baseline: clonedBaseline });
    }

    const sourceRules = await scopedDb.table('authorization_bundle_rules')
      .where({
        revision_id: sourceRevision.revision_id,
      })
      .orderBy('position', 'asc')
      .select<
        Array<{
          resource_type: string;
          action: string;
          template_key: string;
          constraint_key: string | null;
          config: Record<string, unknown>;
          position: number;
        }>
      >('resource_type', 'action', 'template_key', 'constraint_key', 'config', 'position');

    if (sourceRules.length === 0) {
      return created;
    }

    await scopedDb.table('authorization_bundle_rules').insert(
      sourceRules.map((rule) => ({
        tenant: input.tenant,
        bundle_id: created.bundleId,
        revision_id: created.revisionId,
        resource_type: rule.resource_type,
        action: rule.action,
        template_key: rule.template_key,
        effect: 'narrow',
        constraint_key: rule.constraint_key ?? null,
        config: rule.config ?? {},
        position: rule.position ?? 0,
        created_by: input.actorUserId ?? null,
      }))
    );

    return created;
  });
}

function ensureUuidLike(value: string, field: string): void {
  if (!value || typeof value !== 'string') {
    throw new Error(`${field} is required`);
  }
}

async function assertTargetExists(trx: Knex | Knex.Transaction, target: BundleAssignmentTarget): Promise<void> {
  const scopedDb = tenantDb(trx, target.tenant);

  switch (target.targetType) {
    case 'role': {
      const row = await scopedDb.table('roles')
        .where({ role_id: target.targetId })
        .first('role_id', 'managed_by');
      if (!row) {
        throw new Error('Bundle assignment target role was not found in tenant scope.');
      }
      // A capability-owned role has one authoritative grant set; a bundle would widen it.
      if (row.managed_by) throw new ManagedRoleOwnershipError('MANAGED_ROLE_GRANTS', row.managed_by, [row.role_id]);
      return;
    }
    case 'team': {
      const row = await scopedDb.table('teams')
        .where({ team_id: target.targetId })
        .first('team_id');
      if (!row) {
        throw new Error('Bundle assignment target team was not found in tenant scope.');
      }
      return;
    }
    case 'user': {
      const row = await scopedDb.table('users')
        .where({ user_id: target.targetId })
        .first('user_id');
      if (!row) {
        throw new Error('Bundle assignment target user was not found in tenant scope.');
      }
      return;
    }
    case 'api_key': {
      const row = await scopedDb.table('api_keys')
        .where({ api_key_id: target.targetId })
        .first('api_key_id');
      if (!row) {
        throw new Error('Bundle assignment target api key was not found in tenant scope.');
      }
      return;
    }
    default:
      throw new Error(`Unsupported assignment target type: ${(target as { targetType: string }).targetType}`);
  }
}

export async function createBundleAssignment(
  knex: Knex | Knex.Transaction,
  input: CreateBundleAssignmentInput
): Promise<void> {
  ensureUuidLike(input.tenant, 'tenant');
  ensureUuidLike(input.bundleId, 'bundleId');
  ensureUuidLike(input.targetId, 'targetId');

  await knex.transaction(async (trx) => {
    const scopedDb = tenantDb(trx, input.tenant);

    await assertTargetExists(trx, {
      tenant: input.tenant,
      targetType: input.targetType,
      targetId: input.targetId,
    });

    const bundle = await scopedDb.table('authorization_bundles')
      .where({
        bundle_id: input.bundleId,
      })
      .forUpdate()
      .first<{ bundle_id: string; status: 'active' | 'archived' }>('bundle_id', 'status');

    if (!bundle) {
      throw new Error('Bundle not found in tenant scope.');
    }

    if (bundle.status !== 'active') {
      throw new Error('Cannot create an active assignment for an archived bundle.');
    }

    await scopedDb.table('authorization_bundle_assignments')
      .insert({
        tenant: input.tenant,
        bundle_id: input.bundleId,
        target_type: input.targetType,
        target_id: input.targetId,
        status: 'active',
        created_by: input.actorUserId ?? null,
        updated_by: input.actorUserId ?? null,
      })
      .onConflict(['tenant', 'bundle_id', 'target_type', 'target_id'])
      .merge({
        status: 'active',
        updated_by: input.actorUserId ?? null,
        updated_at: new Date().toISOString(),
      });
  });
}

export async function setBundleAssignmentStatus(
  knex: Knex | Knex.Transaction,
  input: {
    tenant: string;
    assignmentId: string;
    status: 'active' | 'disabled';
    actorUserId?: string | null;
  }
): Promise<void> {
  await knex.transaction(async (trx) => {
    const scopedDb = tenantDb(trx, input.tenant);
    const assignmentQuery = scopedDb.table('authorization_bundle_assignments as a');
    const assignment = await scopedDb.tenantJoin(
      assignmentQuery,
      'authorization_bundles as b',
      'b.bundle_id',
      'a.bundle_id'
    )
      .andWhere('a.assignment_id', input.assignmentId)
      .forUpdate()
      .first<{
        assignment_id: string;
        bundle_status: 'active' | 'archived';
      }>('a.assignment_id', 'b.status as bundle_status');

    if (!assignment) {
      throw new Error('Bundle assignment not found in tenant scope.');
    }

    if (input.status === 'active' && assignment.bundle_status !== 'active') {
      throw new Error('Cannot activate an assignment for an archived bundle.');
    }

    await scopedDb.table('authorization_bundle_assignments')
      .where({
        assignment_id: input.assignmentId,
      })
      .update({
        status: input.status,
        updated_by: input.actorUserId ?? null,
        updated_at: trx.fn.now(),
      });
  });
}

export async function archiveBundle(
  knex: Knex | Knex.Transaction,
  input: {
    tenant: string;
    bundleId: string;
    actorUserId?: string | null;
  }
): Promise<void> {
  await knex.transaction(async (trx) => {
    const scopedDb = tenantDb(trx, input.tenant);

    const bundle = await scopedDb.table('authorization_bundles')
      .where({
        bundle_id: input.bundleId,
      })
      .forUpdate()
      .first<{ bundle_id: string }>('bundle_id');

    if (!bundle) {
      throw new Error('Bundle not found in tenant scope.');
    }

    await scopedDb.table('authorization_bundles')
      .where({
        bundle_id: input.bundleId,
      })
      .update({
        status: 'archived',
        updated_by: input.actorUserId ?? null,
        updated_at: trx.fn.now(),
      });

    await scopedDb.table('authorization_bundle_assignments')
      .where({
        bundle_id: input.bundleId,
        status: 'active',
      })
      .update({
        status: 'disabled',
        updated_by: input.actorUserId ?? null,
        updated_at: trx.fn.now(),
      });
  });
}

/**
 * Set the baseline of a draft revision. Published and archived revisions are immutable.
 * A closed revision must still carry at least one rule to publish (publishBundleRevision refuses an
 * empty draft); the closed-baseline evaluation in the bundle provider relies on that.
 */
export async function setBundleRevisionBaseline(
  knex: Knex | Knex.Transaction,
  input: {
    tenant: string;
    bundleId: string;
    revisionId: string;
    baseline: BundleBaseline;
    actorUserId?: string | null;
  }
): Promise<void> {
  if (input.baseline !== 'open' && input.baseline !== 'closed') {
    throw new Error("Bundle baseline must be 'open' or 'closed'.");
  }
  const updated = await tenantDb(knex, input.tenant).table('authorization_bundle_revisions')
    .where({
      bundle_id: input.bundleId,
      revision_id: input.revisionId,
      lifecycle_state: 'draft',
    })
    .update({
      baseline: input.baseline,
      updated_by: input.actorUserId ?? null,
      updated_at: knex.fn.now(),
    });
  if (updated === 0) {
    throw new Error('Only a draft revision of this bundle can have its baseline changed.');
  }
}

/**
 * The baseline of each given revision, by revision id. Revisions not found are absent from the map.
 */
export async function readPublishedBundleBaselines(
  knex: Knex | Knex.Transaction,
  input: { tenant: string; revisionIds: readonly string[] }
): Promise<Map<string, BundleBaseline>> {
  if (input.revisionIds.length === 0) return new Map();
  const rows = await tenantDb(knex, input.tenant).table('authorization_bundle_revisions')
    .whereIn('revision_id', [...input.revisionIds])
    .select<Array<{ revision_id: string; baseline: string | null }>>('revision_id', 'baseline');
  return new Map(rows.map((row) => [row.revision_id, normalizeBundleBaseline(row.baseline)]));
}

export async function publishBundleRevision(
  knex: Knex | Knex.Transaction,
  input: PublishBundleRevisionInput
): Promise<void> {
  await knex.transaction(async (trx) => {
    const scopedDb = tenantDb(trx, input.tenant);

    const bundle = await scopedDb.table('authorization_bundles')
      .where({
        bundle_id: input.bundleId,
      })
      .forUpdate()
      .first<{ bundle_id: string; published_revision_id: string | null; status: 'active' | 'archived' }>('bundle_id', 'published_revision_id', 'status');

    if (!bundle) {
      throw new Error('Bundle not found in tenant scope.');
    }

    if (bundle.status === 'archived') {
      throw new Error('Cannot publish revisions for an archived bundle.');
    }

    const revision = await scopedDb.table('authorization_bundle_revisions')
      .where({
        bundle_id: input.bundleId,
        revision_id: input.revisionId,
      })
      .forUpdate()
      .first<{ revision_id: string; lifecycle_state: string }>('revision_id', 'lifecycle_state');

    if (!revision) {
      throw new Error('Revision not found for bundle in tenant scope.');
    }

    if (input.baseline !== undefined && input.baseline !== 'open' && input.baseline !== 'closed') {
      throw new Error("Bundle baseline must be 'open' or 'closed'.");
    }

    if (revision.lifecycle_state !== 'draft') {
      throw new Error('Only draft revisions can be published. Refresh bundle state and try again.');
    }

    const draftRuleCountRow = await scopedDb.table('authorization_bundle_rules')
      .where({
        bundle_id: input.bundleId,
        revision_id: input.revisionId,
      })
      .count<{ count: string }>('rule_id as count')
      .first();

    if (Number(draftRuleCountRow?.count || 0) === 0) {
      throw new Error(
        'Cannot publish an empty draft revision. Add at least one narrowing rule before publishing.'
      );
    }

    if (bundle.published_revision_id) {
      await scopedDb.table('authorization_bundle_revisions')
        .where({
          bundle_id: input.bundleId,
          revision_id: bundle.published_revision_id,
          lifecycle_state: 'published',
        })
        .update({
          lifecycle_state: 'archived',
          updated_by: input.actorUserId ?? null,
          updated_at: trx.fn.now(),
        });
    }

    const published = await scopedDb.table('authorization_bundle_revisions')
      .where({
        bundle_id: input.bundleId,
        revision_id: input.revisionId,
        lifecycle_state: 'draft',
      })
      .update({
        ...(input.baseline !== undefined ? { baseline: input.baseline } : {}),
        lifecycle_state: 'published',
        published_at: trx.fn.now(),
        published_by: input.actorUserId ?? null,
        updated_by: input.actorUserId ?? null,
        updated_at: trx.fn.now(),
      });

    if (published === 0) {
      throw new Error('Draft revision changed before publish could complete. Refresh bundle state and try again.');
    }

    await scopedDb.table('authorization_bundles')
      .where({
        bundle_id: input.bundleId,
      })
      .update({
        published_revision_id: input.revisionId,
        status: 'active',
        updated_by: input.actorUserId ?? null,
        updated_at: trx.fn.now(),
      });
  });
}

/**
 * Ensure a tenant-owned bundle has a required narrowing rule in its published revision.
 * Repair revisions are based only on published rules; an editor's draft stays unpublished.
 */
export async function ensurePublishedBundleRule(
  knex: Knex | Knex.Transaction,
  input: EnsurePublishedBundleRuleInput
): Promise<void> {
  await knex.transaction(async (trx) => {
    const scopedDb = tenantDb(trx, input.tenant);
    const bundle = await scopedDb.table('authorization_bundles')
      .where({ bundle_id: input.bundleId })
      .forUpdate()
      .first<{ published_revision_id: string | null; status: 'active' | 'archived' }>(
        'published_revision_id', 'status'
      );

    if (!bundle) {
      throw new Error('Bundle not found in tenant scope.');
    }
    if (bundle.status === 'archived') {
      return;
    }

    const matchesRequiredRule = (rule: BundleRuleRecord) =>
      rule.resourceType === input.resourceType &&
      rule.action === input.action &&
      rule.templateKey === input.templateKey &&
      rule.constraintKey === (input.constraintKey ?? null);

    const publishedRevisionRow = bundle.published_revision_id
      ? await scopedDb.table('authorization_bundle_revisions')
        .where({ revision_id: bundle.published_revision_id })
        .first<{ baseline: string | null }>('baseline')
      : undefined;

    const publishedRules = bundle.published_revision_id
      ? await listBundleRulesForRevision(trx, { tenant: input.tenant, revisionId: bundle.published_revision_id })
      : [];
    if (publishedRules.some(matchesRequiredRule)) {
      return;
    }

    const maxRevision = await scopedDb.table('authorization_bundle_revisions')
      .where({ bundle_id: input.bundleId })
      .max<{ max_revision_number: string | null }>('revision_number as max_revision_number')
      .first();
    const nextRevisionNumber = Number(maxRevision?.max_revision_number || 0) + 1;
    const now = trx.fn.now();
    if (bundle.published_revision_id) {
      await scopedDb.table('authorization_bundle_revisions')
        .where({ bundle_id: input.bundleId, revision_id: bundle.published_revision_id, lifecycle_state: 'published' })
        .update({ lifecycle_state: 'archived', updated_at: now });
    }
    const [repairRevision] = await scopedDb.table('authorization_bundle_revisions').insert({
      tenant: input.tenant,
      bundle_id: input.bundleId,
      revision_number: nextRevisionNumber,
      lifecycle_state: 'published',
      baseline: normalizeBundleBaseline(publishedRevisionRow?.baseline),
      summary: 'Security repair: add asset delete narrowing rule',
      published_at: now,
      published_by: input.actorUserId ?? null,
      created_by: input.actorUserId ?? null,
      updated_by: input.actorUserId ?? null,
    }).returning<{ revision_id: string }[]>('revision_id');

    if (publishedRules.length) {
      await scopedDb.table('authorization_bundle_rules').insert(publishedRules.map(rule => ({
        tenant: input.tenant,
        bundle_id: input.bundleId,
        revision_id: repairRevision.revision_id,
        resource_type: rule.resourceType,
        action: rule.action,
        template_key: rule.templateKey,
        effect: 'narrow',
        constraint_key: rule.constraintKey,
        config: rule.config,
        position: rule.position,
        created_by: input.actorUserId ?? null,
      })));
    }
    await scopedDb.table('authorization_bundle_rules').insert({
      tenant: input.tenant,
      bundle_id: input.bundleId,
      revision_id: repairRevision.revision_id,
      resource_type: input.resourceType,
      action: input.action,
      template_key: input.templateKey,
      effect: 'narrow',
      constraint_key: input.constraintKey ?? null,
      config: input.config ?? {},
      position: publishedRules.reduce((max, rule) => Math.max(max, rule.position), -1) + 1,
      created_by: input.actorUserId ?? null,
    });

    await scopedDb.table('authorization_bundles').where({ bundle_id: input.bundleId }).update({
      published_revision_id: repairRevision.revision_id,
      status: 'active',
      updated_by: input.actorUserId ?? null,
      updated_at: now,
    });
  });
}

export async function upsertBundleRule(
  knex: Knex | Knex.Transaction,
  input: UpsertBundleRuleInput
): Promise<void> {
  assertBundleRuleCatalogInput({
    templateKey: input.templateKey,
    constraintKey: input.constraintKey ?? null,
    resourceType: input.resourceType,
    config: input.config ?? null,
  });

  await knex.transaction(async (trx) => {
    const scopedDb = tenantDb(trx, input.tenant);

    const draftRevision = await scopedDb.table('authorization_bundle_revisions')
      .where({
        bundle_id: input.bundleId,
        revision_id: input.revisionId,
        lifecycle_state: 'draft',
      })
      .forUpdate()
      .first<{ revision_id: string }>('revision_id');

    if (!draftRevision) {
      throw new Error('Draft revision not found for bundle in tenant scope.');
    }

    const basePayload = {
      tenant: input.tenant,
      bundle_id: input.bundleId,
      revision_id: input.revisionId,
      resource_type: input.resourceType,
      action: input.action,
      template_key: input.templateKey,
      effect: 'narrow',
      constraint_key: input.constraintKey ?? null,
      config: input.config ?? {},
      updated_at: trx.fn.now(),
    };

    if (input.ruleId) {
      const updatePayload: Record<string, unknown> = { ...basePayload };
      if (typeof input.position === 'number') {
        updatePayload.position = input.position;
      }

      const updated = await scopedDb.table('authorization_bundle_rules')
        .where({
          bundle_id: input.bundleId,
          revision_id: input.revisionId,
          rule_id: input.ruleId,
        })
        .update(updatePayload);

      if (updated === 0) {
        throw new Error('Rule not found in draft revision for bundle in tenant scope.');
      }
      return;
    }

    await scopedDb.table('authorization_bundle_rules').insert({
      ...basePayload,
      position: input.position ?? 0,
      created_by: input.actorUserId ?? null,
    });
  });
}

async function resolveRoleIdsForUser(
  knex: Knex | Knex.Transaction,
  tenant: string,
  userId: string,
  lock = false
): Promise<string[]> {
  const query = tenantDb(knex, tenant).table('user_roles')
    .where({ user_id: userId })
    .select<{ role_id: string }[]>('role_id');
  if (lock) query.forShare();
  const rows = await query;
  return rows.map((row) => row.role_id);
}

async function resolveTeamIdsForUser(
  knex: Knex | Knex.Transaction,
  tenant: string,
  userId: string,
  lock = false
): Promise<string[]> {
  const query = tenantDb(knex, tenant).table('team_members')
    .where({ user_id: userId })
    .select<{ team_id: string }[]>('team_id');
  if (lock) query.forShare();
  const rows = await query;
  return rows.map((row) => row.team_id);
}

function emptyRuleSet(): BundleNarrowingRule[] {
  return [];
}

function normalizeRuleIdList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }

  const normalized = [
    ...new Set(
      value
        .map((item) => (typeof item === 'string' ? item.trim() : ''))
        .filter((item) => item.length > 0)
    ),
  ];

  return normalized.length > 0 ? normalized : [];
}

/** Shared assignment targeting for both retained-lock commands and composable snapshots. */
function assignedBundlesForSubjectQuery(
  knex: Knex | Knex.Transaction,
  subject: Pick<AuthorizationSubject, 'tenant' | 'userId' | 'apiKeyId'>,
  memberships: { roleIds: string[] | Knex.QueryBuilder; teamIds: string[] | Knex.QueryBuilder },
): Knex.QueryBuilder {
  return publishedAssignmentsQuery(knex, subject.tenant)
    .where(function () {
      this.where({ 'a.target_type': 'user', 'a.target_id': subject.userId })
        .orWhere(function () {
          this.where('a.target_type', 'role').whereIn('a.target_id', memberships.roleIds);
        })
        .orWhere(function () {
          this.where('a.target_type', 'team').whereIn('a.target_id', memberships.teamIds);
        });
      if (subject.apiKeyId) this.orWhere({ 'a.target_type': 'api_key', 'a.target_id': subject.apiKeyId });
    });
}

/** lock retains existing memberships, assignments, bundles and rules through a command transaction. */
export async function resolveBundleNarrowingRulesForEvaluation(
  knex: Knex | Knex.Transaction,
  input: AuthorizationEvaluationInput,
  options: { lock?: boolean } = {}
): Promise<BundleNarrowingRule[]> {
  if (options.lock && !knex.isTransaction) throw new Error('Retaining authorization bundle locks requires a transaction');
  const tenant = input.subject.tenant;
  const userId = input.subject.userId;

  if (!tenant || !userId) {
    return emptyRuleSet();
  }

  // This request-local probe proves the tenant has no published assignments.
  // Locking evaluations bypass it so membership and bundle rows are reloaded under lock.
  if (!options.lock && peekTenantAuthorizationScope(input.requestCache, tenant)?.publishedAssignments === false) {
    return emptyRuleSet();
  }

  // One request can ask several resource readers (search scopes, origin fields,
  // ticket records) for the same assignment snapshot. The result contains ALL
  // resource rules, so share it by subject, never by action. Locking reads must
  // acquire their own database locks and deliberately bypass this cache.
  if (!options.lock && input.requestCache) {
    return input.requestCache.getOrLoad(
      `bundle-evaluation-rules:${tenant}:${userId}:${input.subject.apiKeyId ?? ''}`,
      () => resolveBundleNarrowingRulesForEvaluation(knex, { ...input, requestCache: undefined }, options),
    );
  }

  const snapshot = input.trustedMembershipSnapshot;
  const canReuseSnapshot =
    !options.lock &&
    snapshot?.complete === true &&
    snapshot.tenant === tenant &&
    snapshot.userId === userId &&
    Array.isArray(snapshot.roleIds) &&
    Array.isArray(snapshot.teamIds);
  const [roleIds, teamIds] = canReuseSnapshot
    ? [[...snapshot.roleIds], [...snapshot.teamIds]]
    : await Promise.all([
        resolveRoleIdsForUser(knex, tenant, userId, options.lock),
        resolveTeamIdsForUser(knex, tenant, userId, options.lock),
      ]);

  const scopedDb = tenantDb(knex, tenant);
  const assignedBundlesQuery = assignedBundlesForSubjectQuery(knex, input.subject, { roleIds, teamIds })
    .select<Array<{ bundle_id: string; revision_id: string }>>('a.bundle_id', 'b.published_revision_id as revision_id');
  if (options.lock) assignedBundlesQuery.forShare();
  const assignments = await assignedBundlesQuery;

  const revisionIds = [
    ...new Set(
      assignments
        .map((assignment) => assignment.revision_id)
        .filter((value): value is string => typeof value === 'string' && value.length > 0)
    ),
  ];
  if (revisionIds.length === 0) {
    return emptyRuleSet();
  }

  // The baseline lives on the revision row; each rule carries it with its owning bundle and revision.
  const rulesQuery = scopedDb.table('authorization_bundle_rules as r');
  scopedDb.tenantJoin(rulesQuery, 'authorization_bundle_revisions as v', 'v.revision_id', 'r.revision_id');
  rulesQuery
    .whereIn('r.revision_id', revisionIds)
    .select<BundleRuleRow[]>(
      'r.rule_id', 'r.resource_type', 'r.action', 'r.template_key', 'r.constraint_key', 'r.config',
      'r.bundle_id', 'r.revision_id', 'v.baseline'
    );
  if (options.lock) rulesQuery.forShare();
  const rules = await rulesQuery;

  return rules.map(bundleNarrowingRuleFromRow);
}

interface BundleRuleRow {
  rule_id: string;
  resource_type: string;
  action: string;
  template_key: string;
  constraint_key: string | null;
  config: Record<string, unknown>;
  bundle_id?: string | null;
  revision_id?: string | null;
  baseline?: string | null;
}

export function bundleNarrowingRuleFromRow(rule: BundleRuleRow): BundleNarrowingRule {
  return {
    id: rule.rule_id,
    bundleId: rule.bundle_id ?? undefined,
    revisionId: rule.revision_id ?? undefined,
    baseline: normalizeBundleBaseline(rule.baseline),
    resource: rule.resource_type,
    action: rule.action,
    templateKey: rule.template_key as RelationshipTemplateKey,
    constraintKey: rule.constraint_key ?? null,
    constraints: Array.isArray(rule.config?.constraints)
      ? (rule.config.constraints as BundleNarrowingRule['constraints'])
      : [],
    redactedFields: Array.isArray(rule.config?.redactedFields)
      ? (rule.config.redactedFields as string[])
      : [],
    selectedClientIds:
      normalizeRuleIdList(rule.config?.selectedClientIds) ??
      normalizeRuleIdList(rule.config?.selected_client_ids),
    selectedBoardIds:
      normalizeRuleIdList(rule.config?.selectedBoardIds) ??
      normalizeRuleIdList(rule.config?.selected_board_ids),
    ...(rule.constraint_key === BILLING_AREAS_CONSTRAINT_KEY
      ? { billingAreas: billingAreasFromConfig(rule.config) }
      : {}),
  };
}

/**
 * Published `billing_areas` rules on the `billing` resource that reach a user through the same user/role/team
 * assignment targeting as every other bundle rule, in one round trip. Query failures propagate: a failure to
 * load the fence must never read as "no fence".
 */
export async function loadBillingAreaRulesForUser(
  knex: Knex | Knex.Transaction,
  subject: { tenant: string; userId: string },
): Promise<BundleNarrowingRule[]> {
  const { tenant, userId } = subject;
  if (!tenant || !userId) throw new Error('Billing area evaluation requires tenant and user identity');
  const db = tenantDb(knex, tenant);
  const assignments = assignedBundlesForSubjectQuery(knex, { tenant, userId }, {
    roleIds: db.table('user_roles').where({ user_id: userId }).select('role_id'),
    teamIds: db.table('team_members').where({ user_id: userId }).select('team_id'),
  }).select('b.published_revision_id');

  const rulesQuery = db.table('authorization_bundle_rules as r');
  db.tenantJoin(rulesQuery, 'authorization_bundle_revisions as v', 'v.revision_id', 'r.revision_id');
  const rows = await rulesQuery
    .whereIn('r.revision_id', assignments)
    .where('r.resource_type', 'billing')
    .where('r.constraint_key', BILLING_AREAS_CONSTRAINT_KEY)
    .select<BundleRuleRow[]>(
      'r.rule_id', 'r.resource_type', 'r.action', 'r.template_key', 'r.constraint_key', 'r.config',
      'r.bundle_id', 'r.revision_id', 'v.baseline'
    );

  return rows.map(bundleNarrowingRuleFromRow);
}

/** Database facts for one evaluation; never cached across requests or transactions. */
export interface AuthorizationEvaluationSnapshot {
  roleIds: string[];
  teamIds: string[];
  managedUserIds: string[];
  portfolioClientIds: string[];
  rules: BundleRuleRow[];
}

/**
 * One composable SELECT for memberships, reports and published bundle rules.
 * Scalar aggregates avoid multiplying membership/rule rows. The same membership
 * CTEs feed both the subject and bundle targeting, so they cannot disagree.
 * It can be selected alongside a resource row without another database round trip.
 * Query failures propagate: failure to load narrowing must never mean no rules.
 */
export function authorizationEvaluationSnapshotQuery(
  knex: Knex | Knex.Transaction,
  subject: Pick<AuthorizationSubject, 'tenant' | 'userId' | 'apiKeyId'>,
): Knex.QueryBuilder {
  const { tenant, userId } = subject;
  if (!tenant || !userId) throw new Error('Authorization requires tenant and user identity');
  const db = tenantDb(knex, tenant);
  const roles = db.table('user_roles').where({ user_id: userId }).select('role_id');
  const teams = db.table('team_members').where({ user_id: userId }).select('team_id');
  const managed = db.table('users').where({ reports_to: userId }).select('user_id');
  const portfolio = db.table('user_client_portfolios').where({ user_id: userId }).orderBy('client_id', 'asc').select('client_id');

  const assignments = assignedBundlesForSubjectQuery(knex, subject, {
    roleIds: knex.select('role_id').from('evaluation_roles'),
    teamIds: knex.select('team_id').from('evaluation_teams'),
  }).select('b.published_revision_id');

  const rules = db.table('authorization_bundle_rules as r');
  db.tenantJoin(rules, 'authorization_bundle_revisions as v', 'v.revision_id', 'r.revision_id');
  rules
    .whereIn('r.revision_id', assignments)
    .select(
      'r.rule_id', 'r.resource_type', 'r.action', 'r.template_key', 'r.constraint_key', 'r.config',
      'r.bundle_id', 'r.revision_id', 'v.baseline'
    );
  const aggregate = (query: Knex.QueryBuilder, value: string) =>
    knex.select(knex.raw("coalesce(jsonb_agg(??), '[]'::jsonb)", [value])).from(query.as('facts'));

  return knex.queryBuilder()
    .with('evaluation_roles', roles)
    .with('evaluation_teams', teams)
    .select(knex.raw(`jsonb_build_object(
      'roleIds', (?), 'teamIds', (?), 'managedUserIds', (?), 'portfolioClientIds', (?), 'rules', (?)
    )`, [
      aggregate(knex.select('role_id').from('evaluation_roles'), 'role_id'),
      aggregate(knex.select('team_id').from('evaluation_teams'), 'team_id'),
      aggregate(managed, 'user_id'),
      aggregate(portfolio, 'client_id'),
      aggregate(rules, 'facts'),
    ]));
}

export async function loadAuthorizationEvaluationSnapshot(
  knex: Knex | Knex.Transaction,
  subject: Pick<AuthorizationSubject, 'tenant' | 'userId' | 'apiKeyId'>,
): Promise<AuthorizationEvaluationSnapshot> {
  const row = await knex.queryBuilder().select(authorizationEvaluationSnapshotQuery(knex, subject).as('snapshot')).first();
  if (!row?.snapshot) throw new Error('Authorization context unavailable');
  return row.snapshot as AuthorizationEvaluationSnapshot;
}
