'use server';

import { withAuth } from '@alga-psa/auth';
import { hasPermission } from '@alga-psa/auth/rbac';
import { tenantDb } from '@alga-psa/db';
import { TIER_FEATURES } from '@alga-psa/types';
import { createTenantKnex } from '@/lib/db';
import { assertTierAccess } from 'server/src/lib/tier-gating/assertTierAccess';
import type { Knex } from 'knex';
import {
  type AuthorizationRecord,
  type AuthorizationReason,
  type BundleNarrowingRule,
  type RelationshipTemplateKey,
  BuiltinAuthorizationKernelProvider,
  BundleAuthorizationKernelProvider,
  isSelfApprovalBlocked,
} from '@alga-psa/authorization/kernel';
import { resolveAllowSelfApprovalFlag } from '@alga-psa/authorization/quoteSelfApproval';
import { createAuthorizationKernelWithDefaultRbac, defaultRbacEvaluator } from '@alga-psa/authorization/adapters/rbac';
import {
  archiveBundle,
  cloneAuthorizationBundle,
  createBundleAssignment,
  deleteBundleRule,
  createAuthorizationBundle,
  ensureDraftBundleRevision,
  ensurePublishedBundleRule,
  listBundleRulesForRevision,
  listAuthorizationBundles,
  publishBundleRevision,
  readPublishedBundleBaselines,
  resolveBundleNarrowingRulesForEvaluation,
  setBundleAssignmentStatus,
  setBundleRevisionBaseline,
  normalizeBundleBaseline,
  type BundleBaseline,
  upsertBundleRule,
} from '@alga-psa/authorization/bundles/service';
import { STARTER_AUTHORIZATION_BUNDLES } from '@alga-psa/authorization/bundles/starterBundles';
import {
  AUTHORIZATION_TEMPLATE_CATALOG,
  AUTHORIZATION_CONSTRAINT_CATALOG,
  BILLING_AREAS,
  BUNDLE_RULE_RESOURCE_TYPES,
  CONSTRAINT_RESOURCE_TYPES,
  billingAreasFromConfig,
  isBundleRuleAction,
} from '@alga-psa/authorization/bundles/catalog';
import {
  computeClosedBundleDenialPreview,
  type ClosedBundleDenialPreview,
} from '@alga-psa/authorization/bundles/closedBundlePreview';
import { explainDenialReasons, type DenialExplanation } from '@alga-psa/authorization/bundles/denialExplanations';
import { readUserClientPortfolio } from '@alga-psa/authorization/portfolios/service';
import { listSimulationTicketOptions } from '@alga-psa/authorization/bundles/simulationTickets';
import { loadSubjectResolverFacts } from '@alga-psa/authorization/subject/resolver';
import { portfolioForUser } from '@alga-psa/authorization/subject/assemble';

export interface AuthorizationBundleLibraryEntry {
  bundleId: string;
  bundleKey: string | null;
  name: string;
  description: string | null;
  isSystem: boolean;
  status: 'active' | 'archived';
  publishedRevisionId: string | null;
  /** The published revision's baseline: 'closed' bundles deny what they do not name. 'open' when unpublished. */
  baseline: BundleBaseline;
  assignmentCount: number;
  updatedAt: string;
}

export interface AuthorizationBundleDraftEditorPayload {
  bundle: {
    bundleId: string;
    name: string;
    description: string | null;
    publishedRevisionId: string | null;
  };
  draftRevisionId: string;
  /** The draft's baseline, and what publishing it as closed would deny. */
  draftBaseline: BundleBaseline;
  closedDenialPreview: ClosedBundleDenialPreview;
  rules: Array<{
    ruleId: string;
    resourceType: string;
    action: string;
    templateKey: string;
    constraintKey: string | null;
    config: Record<string, unknown>;
    selectedClientIds: string[];
    selectedBoardIds: string[];
    redactedFields: string[];
    billingAreas: string[];
    position: number;
  }>;
  availableTemplates: string[];
  availableConstraints: string[];
  /** Constraints limited to particular resource types; a constraint absent here applies to every resource type. */
  constraintResourceTypes: Record<string, string[]>;
  availableBillingAreas: string[];
  availableBoards: Array<{
    board_id: string;
    board_name: string;
    is_inactive: boolean;
  }>;
  revisionChangeSummary: string;
}

export interface AuthorizationBundleAssignmentViewerPayload {
  bundleId: string;
  assignments: Array<{
    assignmentId: string;
    targetType: 'role' | 'team' | 'user' | 'api_key';
    targetId: string;
    targetLabel: string;
    status: 'active' | 'disabled';
  }>;
  availableTargets: Record<'role' | 'team' | 'user' | 'api_key', AuthorizationSimulationOption[]>;
}

export interface AuthorizationSimulationOption {
  id: string;
  label: string;
  /** Optional descriptive sub-label (e.g. portal context for roles, email for users) */
  subLabel?: string;
}

export interface AuthorizationSimulationDecision {
  allowed: boolean;
  reasonCodes: string[];
  /** Plain-language explanations (i18n keys) for the denial reasons the kernel emitted. Empty when allowed. */
  explanations: DenialExplanation[];
}

export interface AuthorizationBundleSimulationPayload {
  draft: AuthorizationSimulationDecision;
  published: AuthorizationSimulationDecision;
}

export interface AuthorizationBundleSimulationValidationError {
  code: string;
  message: string;
}

export type AuthorizationBundleSimulationActionResult =
  | { ok: true; data: AuthorizationBundleSimulationPayload }
  | {
      ok: false;
      error: AuthorizationBundleSimulationValidationError;
    };

/**
 * Every catalog type is accepted here; getSimulationModeValidationError refuses the ones the simulator cannot
 * answer, and only some can load a stored record (see SIMULATION_RECORD_LOADER_TYPES).
 */
const SUPPORTED_SIMULATION_RESOURCE_TYPES: ReadonlySet<string> = new Set(BUNDLE_RULE_RESOURCE_TYPES);
const MUTATION_SIMULATION_ACTIONS = new Set(['create', 'create_task', 'update', 'delete']);
const SIMULATION_RECORD_LOADER_TYPES: ReadonlySet<string> = new Set([
  'ticket',
  'document',
  'time_entry',
  'project',
  'asset',
  'billing',
]);

function tenantScopedTable(knexOrTrx: Knex | Knex.Transaction, tenant: string, table: string): Knex.QueryBuilder {
  return tenantDb(knexOrTrx, tenant).table(table);
}

async function readRevisionBaseline(
  knex: Knex | Knex.Transaction,
  tenant: string,
  revisionId: string
): Promise<BundleBaseline> {
  const row = await tenantScopedTable(knex, tenant, 'authorization_bundle_revisions')
    .where({ revision_id: revisionId })
    .first<{ baseline: string | null }>('baseline');
  return normalizeBundleBaseline(row?.baseline);
}

function normalizeRuleIdList(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }

  return [
    ...new Set(
      value
        .map((item) => (typeof item === 'string' ? item.trim() : ''))
        .filter((item) => item.length > 0)
    ),
  ];
}

export interface AuthorizationBundleAuditEvent {
  eventType:
    | 'bundle_created'
    | 'bundle_archived'
    | 'revision_drafted'
    | 'revision_published'
    | 'assignment_created'
    | 'assignment_updated';
  occurredAt: string;
  actorUserId: string | null;
  metadata: Record<string, unknown>;
}

export const createAuthorizationBundleAction = withAuth(
  async (
    user,
    { tenant },
    input: { name: string; description?: string | null }
  ): Promise<{ bundleId: string }> => {
    await assertTierAccess(TIER_FEATURES.ADVANCED_AUTHORIZATION_BUNDLES);
    await assertSecuritySettingsPermission(user, 'write');

    const { knex } = await createTenantKnex();
    const created = await createAuthorizationBundle(knex, {
      tenant,
      name: input.name,
      description: input.description ?? null,
      actorUserId: user.user_id,
    });

    return { bundleId: created.bundleId };
  }
);

async function assertSecuritySettingsPermission(user: unknown, action: 'read' | 'write'): Promise<void> {
  const permissionAction = action === 'write' ? 'update' : 'read';
  const allowed = await hasPermission(user as any, 'system_settings', permissionAction);
  if (!allowed) {
    throw new Error('You do not have permission to manage authorization bundles.');
  }
}

export const listAuthorizationBundlesAction = withAuth(
  async (
    user,
    { tenant },
    input?: {
      search?: string;
      includeArchived?: boolean;
    }
  ): Promise<AuthorizationBundleLibraryEntry[]> => {
    await assertTierAccess(TIER_FEATURES.ADVANCED_AUTHORIZATION_BUNDLES);
    await assertSecuritySettingsPermission(user, 'read');

    const { knex } = await createTenantKnex();
    const bundles = await listAuthorizationBundles(knex, {
      tenant,
      search: input?.search,
      includeArchived: input?.includeArchived,
    });
    const baselines = await readPublishedBundleBaselines(knex, {
      tenant,
      revisionIds: bundles.map((bundle) => bundle.publishedRevisionId).filter((id): id is string => Boolean(id)),
    });
    return bundles.map((bundle) => ({
      ...bundle,
      baseline: bundle.publishedRevisionId ? (baselines.get(bundle.publishedRevisionId) ?? 'open') : 'open',
    }));
  }
);

/**
 * Every resource type in the kernel catalog, in display order. The policy screen renders these and no others;
 * a type registered with the kernel appears there without a UI change.
 */
export const listAuthorizationResourceTypesAction = withAuth(
  async (user): Promise<string[]> => {
    await assertTierAccess(TIER_FEATURES.ADVANCED_AUTHORIZATION_BUNDLES);
    await assertSecuritySettingsPermission(user, 'read');
    return [...BUNDLE_RULE_RESOURCE_TYPES];
  }
);

export const seedStarterAuthorizationBundlesAction = withAuth(
  async (user, { tenant }): Promise<void> => {
    await assertTierAccess(TIER_FEATURES.ADVANCED_AUTHORIZATION_BUNDLES);
    await assertSecuritySettingsPermission(user, 'write');

    const { knex } = await createTenantKnex();

    await knex.transaction(async (trx) => {
      for (const starter of STARTER_AUTHORIZATION_BUNDLES) {
        const existing = await tenantScopedTable(trx, tenant, 'authorization_bundles')
          .where('bundle_key', starter.key)
          .first<{ bundle_id: string; status: 'active' | 'archived' }>('bundle_id', 'status');

        if (existing) {
          if (starter.key === 'restricted-asset-operator' && existing.status === 'active') {
            const deleteRule = starter.rules.find((rule) => rule.resourceType === 'asset' && rule.action === 'delete');
            if (deleteRule) {
              await ensurePublishedBundleRule(trx, {
                tenant,
                bundleId: existing.bundle_id,
                ...deleteRule,
                constraintKey: deleteRule.constraintKey ?? null,
                config: deleteRule.config ?? {},
                actorUserId: user.user_id,
              });
            }
          }
          continue;
        }

        const created = await createAuthorizationBundle(trx, {
          tenant,
          name: starter.name,
          description: starter.description,
          bundleKey: starter.key,
          isSystem: true,
          actorUserId: user.user_id,
        });

        const starterRules = starter.rules;
        for (const [index, rule] of starterRules.entries()) {
          await upsertBundleRule(trx, {
            tenant,
            bundleId: created.bundleId,
            revisionId: created.revisionId,
            resourceType: rule.resourceType,
            action: rule.action,
            templateKey: rule.templateKey,
            constraintKey: rule.constraintKey ?? null,
            config: rule.config ?? {},
            position: index,
            actorUserId: user.user_id,
          });
        }

        await publishBundleRevision(trx, {
          tenant,
          bundleId: created.bundleId,
          revisionId: created.revisionId,
          actorUserId: user.user_id,
          baseline: starter.baseline ?? 'open',
        });
      }
    });
  }
);

export const cloneAuthorizationBundleAction = withAuth(
  async (
    user,
    { tenant },
    input: {
      sourceBundleId: string;
      name: string;
    }
  ): Promise<void> => {
    await assertTierAccess(TIER_FEATURES.ADVANCED_AUTHORIZATION_BUNDLES);
    await assertSecuritySettingsPermission(user, 'write');

    const { knex } = await createTenantKnex();
    await cloneAuthorizationBundle(knex, {
      tenant,
      sourceBundleId: input.sourceBundleId,
      name: input.name,
      actorUserId: user.user_id,
    });
  }
);

export const archiveAuthorizationBundleAction = withAuth(
  async (user, { tenant }, bundleId: string): Promise<void> => {
    await assertTierAccess(TIER_FEATURES.ADVANCED_AUTHORIZATION_BUNDLES);
    await assertSecuritySettingsPermission(user, 'write');

    const { knex } = await createTenantKnex();
    await archiveBundle(knex, {
      tenant,
      bundleId,
      actorUserId: user.user_id,
    });
  }
);

export const getAuthorizationBundleDraftEditorAction = withAuth(
  async (
    user,
    { tenant },
    input: { bundleId: string; createDraftIfMissing?: boolean }
  ): Promise<AuthorizationBundleDraftEditorPayload> => {
    await assertTierAccess(TIER_FEATURES.ADVANCED_AUTHORIZATION_BUNDLES);
    await assertSecuritySettingsPermission(user, 'read');

    const { bundleId, createDraftIfMissing = true } = input;

    const { knex } = await createTenantKnex();
    const bundle = await tenantScopedTable(knex, tenant, 'authorization_bundles')
      .where('bundle_id', bundleId)
      .first<{
        bundle_id: string;
        name: string;
        description: string | null;
        published_revision_id: string | null;
      }>('bundle_id', 'name', 'description', 'published_revision_id');

    if (!bundle) {
      throw new Error('Bundle not found in tenant scope.');
    }

    const canWrite = await hasPermission(user as any, 'system_settings', 'update');
    const shouldCreateDraft = canWrite && createDraftIfMissing;

    const draftRevisionId = shouldCreateDraft
      ? (
          await ensureDraftBundleRevision(knex, {
            tenant,
            bundleId,
            actorUserId: user.user_id,
          })
        ).revisionId
      : (
          await tenantScopedTable(knex, tenant, 'authorization_bundle_revisions')
            .where({
              bundle_id: bundleId,
              lifecycle_state: 'draft',
            })
            .orderBy('revision_number', 'desc')
            .first<{ revision_id: string }>('revision_id')
        )?.revision_id ?? bundle.published_revision_id;

    if (!draftRevisionId) {
      throw new Error('Draft or published revision not found for bundle in tenant scope.');
    }

    // Clients are not listed here: the editor picks them by server search and names the selected ones by id.
    const [rules, publishedRules, availableBoards] = await Promise.all([
      listBundleRulesForRevision(knex, {
        tenant,
        revisionId: draftRevisionId,
      }),
      bundle.published_revision_id
        ? listBundleRulesForRevision(knex, {
            tenant,
            revisionId: bundle.published_revision_id,
          })
        : Promise.resolve([]),
      tenantScopedTable(knex, tenant, 'boards')
        .orderBy('board_name', 'asc')
        .select<Array<{ board_id: string; board_name: string; is_inactive: boolean | null }>>(
          'board_id',
          'board_name',
          'is_inactive'
        ),
    ]);

    const draftBaseline = await readRevisionBaseline(knex, tenant, draftRevisionId);

    const fingerprint = (rule: {
      resourceType: string;
      action: string;
      templateKey: string;
      constraintKey: string | null;
      config: Record<string, unknown>;
    }) =>
      JSON.stringify([
        rule.resourceType,
        rule.action,
        rule.templateKey,
        rule.constraintKey ?? '',
        JSON.stringify(rule.config ?? {}),
      ]);

    const draftRuleSet = new Set(rules.map(fingerprint));
    const publishedRuleSet = new Set(publishedRules.map(fingerprint));

    let addedCount = 0;
    for (const item of draftRuleSet) {
      if (!publishedRuleSet.has(item)) {
        addedCount += 1;
      }
    }

    let removedCount = 0;
    for (const item of publishedRuleSet) {
      if (!draftRuleSet.has(item)) {
        removedCount += 1;
      }
    }

    const revisionChangeSummary = bundle.published_revision_id
      ? draftRevisionId === bundle.published_revision_id
        ? `Published has ${rules.length} rule(s). No active draft revision in tenant scope.`
        : `Draft has ${rules.length} rule(s): ${addedCount} added, ${removedCount} removed versus published.`
      : `Draft has ${rules.length} rule(s). No published revision yet.`;

    return {
      bundle: {
        bundleId: bundle.bundle_id,
        name: bundle.name,
        description: bundle.description,
        publishedRevisionId: bundle.published_revision_id,
      },
      draftRevisionId,
      draftBaseline,
      closedDenialPreview: computeClosedBundleDenialPreview(rules),
      rules: rules.map((rule) => ({
        ...rule,
        selectedClientIds: [
          ...new Set([
            ...normalizeRuleIdList(rule.config?.selectedClientIds),
            ...normalizeRuleIdList(rule.config?.selected_client_ids),
          ]),
        ],
        selectedBoardIds: [
          ...new Set([
            ...normalizeRuleIdList(rule.config?.selectedBoardIds),
            ...normalizeRuleIdList(rule.config?.selected_board_ids),
          ]),
        ],
        redactedFields: normalizeRuleIdList(rule.config?.redactedFields),
        billingAreas: billingAreasFromConfig(rule.config),
      })),
      availableTemplates: [...AUTHORIZATION_TEMPLATE_CATALOG],
      availableConstraints: [...AUTHORIZATION_CONSTRAINT_CATALOG],
      constraintResourceTypes: Object.fromEntries(
        Object.entries(CONSTRAINT_RESOURCE_TYPES).map(([constraint, resourceTypes]) => [
          constraint,
          [...(resourceTypes ?? [])],
        ])
      ),
      availableBillingAreas: [...BILLING_AREAS],
      availableBoards: availableBoards.map((board) => ({
        ...board,
        is_inactive: board.is_inactive === true,
      })),
      revisionChangeSummary,
    };
  }
);

export const upsertAuthorizationBundleDraftRuleAction = withAuth(
  async (
    user,
    { tenant },
    input: {
      bundleId: string;
      ruleId?: string;
      resourceType: string;
      action: string;
      templateKey: string;
      constraintKey?: string | null;
      config?: Record<string, unknown>;
    }
  ): Promise<void> => {
    await assertTierAccess(TIER_FEATURES.ADVANCED_AUTHORIZATION_BUNDLES);
    await assertSecuritySettingsPermission(user, 'write');

    if (!isBundleRuleAction(input.resourceType, input.action)) {
      throw new Error('This action is unavailable for the selected policy resource.');
    }

    const { knex } = await createTenantKnex();
    await knex.transaction(async (trx) => {
      const draft = await ensureDraftBundleRevision(trx, {
        tenant,
        bundleId: input.bundleId,
        actorUserId: user.user_id,
      });

      const existingRules = await listBundleRulesForRevision(trx, {
        tenant,
        revisionId: draft.revisionId,
      });
      const existingRule = input.ruleId
        ? existingRules.find((rule) => rule.ruleId === input.ruleId)
        : undefined;

      await upsertBundleRule(trx, {
        tenant,
        bundleId: input.bundleId,
        revisionId: draft.revisionId,
        ruleId: input.ruleId,
        resourceType: input.resourceType,
        action: input.action,
        templateKey: input.templateKey,
        constraintKey: input.constraintKey ?? null,
        config: input.config ?? {},
        position: input.ruleId ? existingRule?.position : existingRules.length,
        actorUserId: user.user_id,
      });
    });
  }
);

export const deleteAuthorizationBundleDraftRuleAction = withAuth(
  async (user, { tenant }, input: { bundleId: string; ruleId: string }): Promise<void> => {
    await assertTierAccess(TIER_FEATURES.ADVANCED_AUTHORIZATION_BUNDLES);
    await assertSecuritySettingsPermission(user, 'write');

    const { knex } = await createTenantKnex();
    await knex.transaction(async (trx) => {
      const draft = await ensureDraftBundleRevision(trx, {
        tenant,
        bundleId: input.bundleId,
        actorUserId: user.user_id,
      });

      await deleteBundleRule(trx, {
        tenant,
        bundleId: input.bundleId,
        revisionId: draft.revisionId,
        ruleId: input.ruleId,
      });
    });
  }
);

export const listAuthorizationBundleAssignmentsAction = withAuth(
  async (user, { tenant }, bundleId: string): Promise<AuthorizationBundleAssignmentViewerPayload> => {
    await assertTierAccess(TIER_FEATURES.ADVANCED_AUTHORIZATION_BUNDLES);
    await assertSecuritySettingsPermission(user, 'read');

    const { knex } = await createTenantKnex();
    const assignments = await tenantScopedTable(knex, tenant, 'authorization_bundle_assignments')
      .where('bundle_id', bundleId)
      .orderBy('created_at', 'asc')
      .select<
        Array<{
          assignment_id: string;
          target_type: 'role' | 'team' | 'user' | 'api_key';
          target_id: string;
          status: 'active' | 'disabled';
        }>
      >('assignment_id', 'target_type', 'target_id', 'status');

    const roleIds = assignments
      .filter((assignment) => assignment.target_type === 'role')
      .map((assignment) => assignment.target_id);
    const teamIds = assignments
      .filter((assignment) => assignment.target_type === 'team')
      .map((assignment) => assignment.target_id);
    const userIds = assignments
      .filter((assignment) => assignment.target_type === 'user')
      .map((assignment) => assignment.target_id);
    const apiKeyIds = assignments
      .filter((assignment) => assignment.target_type === 'api_key')
      .map((assignment) => assignment.target_id);

    const [roles, teams, users, apiKeys, availableRoles, availableTeams, availableUsers, availableApiKeys] = await Promise.all([
      roleIds.length > 0
        ? tenantScopedTable(knex, tenant, 'roles').whereIn('role_id', roleIds).select<{ role_id: string; role_name: string }[]>('role_id', 'role_name')
        : Promise.resolve([]),
      teamIds.length > 0
        ? tenantScopedTable(knex, tenant, 'teams').whereIn('team_id', teamIds).select<{ team_id: string; team_name: string }[]>('team_id', 'team_name')
        : Promise.resolve([]),
      userIds.length > 0
        ? tenantScopedTable(knex, tenant, 'users').whereIn('user_id', userIds).select<{ user_id: string; first_name: string | null; last_name: string | null; username: string | null; email: string | null }[]>('user_id', 'first_name', 'last_name', 'username', 'email')
        : Promise.resolve([]),
      apiKeyIds.length > 0
        ? tenantScopedTable(knex, tenant, 'api_keys').whereIn('api_key_id', apiKeyIds).select<{ api_key_id: string; description: string | null }[]>('api_key_id', 'description')
        : Promise.resolve([]),
      // A capability-owned role is never a manual choice: its access is not assigned through bundles.
      tenantScopedTable(knex, tenant, 'roles').whereNull('managed_by').orderBy('role_name', 'asc').select<{ role_id: string; role_name: string; msp: boolean; client: boolean }[]>('role_id', 'role_name', 'msp', 'client'),
      tenantScopedTable(knex, tenant, 'teams').orderBy('team_name', 'asc').select<{ team_id: string; team_name: string }[]>('team_id', 'team_name'),
      tenantScopedTable(knex, tenant, 'users').orderBy('username', 'asc').select<{ user_id: string; first_name: string | null; last_name: string | null; username: string | null; email: string | null }[]>('user_id', 'first_name', 'last_name', 'username', 'email'),
      tenantScopedTable(knex, tenant, 'api_keys as ak')
        .modify((query) => tenantDb(knex, tenant).tenantJoin(query, 'users as u', 'u.user_id', 'ak.user_id', { type: 'left' }))
        .where('ak.active', true)
        .andWhere(function () {
          this.whereNull('ak.expires_at').orWhere('ak.expires_at', '>', knex.fn.now());
        })
        .orderBy('ak.created_at', 'desc')
        .select<
          Array<{
            api_key_id: string;
            description: string | null;
            owner_first_name: string | null;
            owner_last_name: string | null;
            owner_username: string | null;
            owner_email: string | null;
          }>
        >(
          'ak.api_key_id',
          'ak.description',
          'u.first_name as owner_first_name',
          'u.last_name as owner_last_name',
          'u.username as owner_username',
          'u.email as owner_email',
        ),
    ]);

    const roleNameById = new Map(roles.map((row) => [row.role_id, row.role_name]));
    const teamNameById = new Map(teams.map((row) => [row.team_id, row.team_name]));
    const userNameById = new Map(
      users.map((row) => [
        row.user_id,
        [row.first_name, row.last_name].filter(Boolean).join(' ').trim() || row.username || row.email || 'Unknown user',
      ])
    );
    const apiKeyNameById = new Map(
      apiKeys.map((row) => [row.api_key_id, row.description || 'Unnamed API key'])
    );

    return {
      bundleId,
      assignments: assignments.map((assignment) => {
        const targetLabel =
          assignment.target_type === 'role'
            ? roleNameById.get(assignment.target_id) ?? 'Unknown role'
            : assignment.target_type === 'team'
              ? teamNameById.get(assignment.target_id) ?? 'Unknown team'
              : assignment.target_type === 'user'
                ? userNameById.get(assignment.target_id) ?? 'Unknown user'
                : apiKeyNameById.get(assignment.target_id) ?? 'Unknown API key';

        return {
          assignmentId: assignment.assignment_id,
          targetType: assignment.target_type,
          targetId: assignment.target_id,
          targetLabel,
          status: assignment.status,
        };
      }),
      availableTargets: {
        role: availableRoles.map((row) => {
          const portalLabel = row.msp && row.client
            ? 'MSP & Client portal'
            : row.msp
              ? 'MSP'
              : row.client
                ? 'Client portal'
                : undefined;
          return {
            id: row.role_id,
            label: row.role_name,
            subLabel: portalLabel,
          };
        }),
        team: availableTeams.map((row) => ({ id: row.team_id, label: row.team_name })),
        user: availableUsers.map((row) => ({
          id: row.user_id,
          label: [row.first_name, row.last_name].filter(Boolean).join(' ').trim() || row.username || row.email || row.user_id,
        })),
        api_key: availableApiKeys.map((row) => {
          const ownerName = [row.owner_first_name, row.owner_last_name]
            .filter(Boolean)
            .join(' ')
            .trim()
            || row.owner_username
            || row.owner_email
            || null;
          return {
            id: row.api_key_id,
            label: row.description || row.api_key_id,
            subLabel: ownerName ?? undefined,
          };
        }),
      },
    };
  }
);

export const listAuthorizationSimulationPrincipalsAction = withAuth(
  async (user, { tenant }): Promise<AuthorizationSimulationOption[]> => {
    await assertTierAccess(TIER_FEATURES.ADVANCED_AUTHORIZATION_BUNDLES);
    await assertSecuritySettingsPermission(user, 'read');

    const { knex } = await createTenantKnex();
    const users = await tenantScopedTable(knex, tenant, 'users')
      .orderBy('username', 'asc')
      .limit(50)
      .select<
        Array<{
          user_id: string;
          first_name: string | null;
          last_name: string | null;
          username: string | null;
          email: string | null;
        }>
      >('user_id', 'first_name', 'last_name', 'username', 'email');

    return users.map((item) => ({
      id: item.user_id,
      label:
        [item.first_name, item.last_name].filter(Boolean).join(' ').trim() ||
        item.username ||
        item.email ||
        item.user_id,
    }));
  }
);

export const listAuthorizationSimulationRecordsAction = withAuth(
  async (
    user,
    { tenant },
    input: { resourceType: string; /** Tickets only: matches the ticket number or title. */ search?: string }
  ): Promise<AuthorizationSimulationOption[]> => {
    await assertTierAccess(TIER_FEATURES.ADVANCED_AUTHORIZATION_BUNDLES);
    await assertSecuritySettingsPermission(user, 'read');

    const { knex } = await createTenantKnex();

    if (input.resourceType === 'ticket') {
      return listSimulationTicketOptions(knex, tenant, input.search, user);
    }

    if (input.resourceType === 'document') {
      const rows = await tenantScopedTable(knex, tenant, 'documents')
        .orderBy('created_at', 'desc')
        .limit(50)
        .select<{ document_id: string; document_name: string | null }[]>('document_id', 'document_name');
      return rows.map((row) => ({ id: row.document_id, label: row.document_name || row.document_id }));
    }

    if (input.resourceType === 'time_entry') {
      const rows = await tenantScopedTable(knex, tenant, 'time_entries')
        .orderBy('start_time', 'desc')
        .limit(50)
        .select<{ entry_id: string; notes: string | null }[]>('entry_id', 'notes');
      return rows.map((row) => ({ id: row.entry_id, label: row.notes || row.entry_id }));
    }

    if (input.resourceType === 'project') {
      const rows = await tenantScopedTable(knex, tenant, 'projects')
        .orderBy('updated_at', 'desc')
        .limit(50)
        .select<{ project_id: string; project_name: string | null }[]>('project_id', 'project_name');
      return rows.map((row) => ({ id: row.project_id, label: row.project_name || row.project_id }));
    }

    if (input.resourceType === 'asset') {
      const rows = await tenantScopedTable(knex, tenant, 'assets')
        .orderBy('updated_at', 'desc')
        .limit(50)
        .select<{ asset_id: string; name: string | null }[]>('asset_id', 'name');
      return rows.map((row) => ({ id: row.asset_id, label: row.name || row.asset_id }));
    }

    if (input.resourceType === 'billing') {
      const rows = await tenantScopedTable(knex, tenant, 'quotes')
        .orderBy('updated_at', 'desc')
        .limit(50)
        .select<{ quote_id: string; quote_number: string | null }[]>('quote_id', 'quote_number');
      return rows.map((row) => ({ id: row.quote_id, label: row.quote_number || row.quote_id }));
    }

    // Catalog types with no stored-record loader are simulated with a synthetic record.
    if (SUPPORTED_SIMULATION_RESOURCE_TYPES.has(input.resourceType)) {
      return [];
    }

    throw new Error(`Unsupported simulation resource type: ${input.resourceType}`);
  }
);

/**
 * The kernel's view of one revision's rules. Each rule carries its bundle, revision and the revision's baseline:
 * the closed baseline is derived from the rules (closedBundlesNotNaming), so a rule without them makes a closed
 * revision evaluate as open.
 */
function normalizeBundleRules(
  rules: Awaited<ReturnType<typeof listBundleRulesForRevision>>,
  source: { bundleId: string; revisionId: string; baseline: BundleBaseline }
): BundleNarrowingRule[] {
  return rules.map((rule) => ({
    id: rule.ruleId,
    bundleId: source.bundleId,
    revisionId: source.revisionId,
    baseline: source.baseline,
    resource: rule.resourceType,
    action: rule.action,
    templateKey: rule.templateKey as RelationshipTemplateKey,
    constraintKey: rule.constraintKey ?? null,
    constraints: Array.isArray(rule.config?.constraints)
      ? (rule.config.constraints as BundleNarrowingRule['constraints'])
      : [],
    redactedFields: Array.isArray(rule.config?.redactedFields)
      ? (rule.config.redactedFields as string[])
      : [],
    selectedClientIds: [
      ...new Set([
        ...normalizeRuleIdList(rule.config?.selectedClientIds),
        ...normalizeRuleIdList(rule.config?.selected_client_ids),
      ]),
    ],
    selectedBoardIds: [
      ...new Set([
        ...normalizeRuleIdList(rule.config?.selectedBoardIds),
        ...normalizeRuleIdList(rule.config?.selected_board_ids),
      ]),
    ],
  }));
}

function toAuthorizationRecord(row: Record<string, unknown>): AuthorizationRecord {
  const ownerUserId =
    (typeof row.user_id === 'string' ? row.user_id : null) ??
    (typeof row.created_by === 'string' ? row.created_by : null) ??
    (typeof row.entered_by === 'string' ? row.entered_by : null);

  return {
    id:
      (typeof row.ticket_id === 'string' ? row.ticket_id : null) ??
      (typeof row.document_id === 'string' ? row.document_id : null) ??
      (typeof row.entry_id === 'string' ? row.entry_id : null) ??
      (typeof row.project_id === 'string' ? row.project_id : null) ??
      (typeof row.asset_id === 'string' ? row.asset_id : null) ??
      (typeof row.quote_id === 'string' ? row.quote_id : null) ??
      (typeof row.invoice_id === 'string' ? row.invoice_id : null),
    ownerUserId,
    clientId: typeof row.client_id === 'string' ? row.client_id : null,
    boardId: typeof row.board_id === 'string' ? row.board_id : null,
    is_client_visible: row.is_client_visible,
  };
}

async function loadSimulationRecord(
  knex: Awaited<ReturnType<typeof createTenantKnex>>['knex'],
  tenant: string,
  resourceType: string,
  resourceId: string
): Promise<AuthorizationRecord> {
  if (resourceType === 'ticket') {
    const row = await tenantScopedTable(knex, tenant, 'tickets').where('ticket_id', resourceId).first();
    if (!row) throw new Error('Ticket not found.');
    return toAuthorizationRecord(row);
  }
  if (resourceType === 'document') {
    const row = await tenantScopedTable(knex, tenant, 'documents').where('document_id', resourceId).first();
    if (!row) throw new Error('Document not found.');
    return toAuthorizationRecord(row);
  }
  if (resourceType === 'time_entry') {
    const row = await tenantScopedTable(knex, tenant, 'time_entries').where('entry_id', resourceId).first();
    if (!row) throw new Error('Time entry not found.');
    return toAuthorizationRecord(row);
  }
  if (resourceType === 'project') {
    const row = await tenantScopedTable(knex, tenant, 'projects').where('project_id', resourceId).first();
    if (!row) throw new Error('Project not found.');
    return {
      ...toAuthorizationRecord(row),
      ownerUserId: row.assigned_to ?? null,
      assignedUserIds: row.assigned_to ? [row.assigned_to] : [],
      clientId: row.client_id ?? row.company_id ?? null,
    };
  }
  if (resourceType === 'asset') {
    const row = await tenantScopedTable(knex, tenant, 'assets').where('asset_id', resourceId).first();
    if (!row) throw new Error('Asset not found.');
    return toAuthorizationRecord(row);
  }

  if (resourceType === 'billing') {
    const row = await tenantScopedTable(knex, tenant, 'quotes').where('quote_id', resourceId).first();
    if (!row) throw new Error('Quote not found.');
    return toAuthorizationRecord(row);
  }

  throw new Error(`Unsupported simulation resource type: ${resourceType}`);
}

function getSimulationModeValidationError(input: {
  resourceType: string;
  hasRecord: boolean;
  action: string;
  principalUserType: 'internal' | 'client';
}): AuthorizationBundleSimulationValidationError | null {
  if (!isBundleRuleAction(input.resourceType, input.action)) {
    return {
      code: 'unsupported_simulation_action',
      message: 'This action is unavailable for the selected simulator resource.',
    };
  }

  if (!SUPPORTED_SIMULATION_RESOURCE_TYPES.has(input.resourceType)) {
    return {
      code: 'unsupported_simulation_resource_type',
      message: 'This record type is not available in the simulator yet. Choose a supported record type and try again.',
    };
  }

  // Portal reads of service requests have no role permission and start from the viewer's contact groups.
  // Neither is simulated, so every answer would be a wrong "Denied", for internal users too.
  if (input.resourceType === 'service_request_submission') {
    return {
      code: 'unsupported_service_request_simulation',
      message:
        'Service request checks are not available in the simulator yet because contact groups and reporting lines are not included. Verify access in the client portal.',
    };
  }

  if (!input.hasRecord && !SIMULATION_RECORD_LOADER_TYPES.has(input.resourceType)) {
    return {
      code: 'synthetic_record_required',
      message: 'This record type has no stored records to pick in the simulator. Use a synthetic record scenario and try again.',
    };
  }

  if (input.resourceType === 'ticket' && input.principalUserType === 'client') {
    return {
      code: 'unsupported_ticket_client_principal_simulation',
      message:
        'Ticket checks for client users are not available in the simulator yet because ticket board visibility is not included. Try an internal user, or verify client ticket access in the app.',
    };
  }

  return null;
}

function applySimulationInvariantNarrowing(input: {
  resourceType: string;
  action: string;
  principalUserId: string;
  principalUserType: 'internal' | 'client';
  record: AuthorizationRecord;
  decision: { allowed: boolean; reasons: AuthorizationReason[] };
}): { allowed: boolean; reasons: AuthorizationReason[] } {
  if (!input.decision.allowed) {
    return input.decision;
  }

  if (input.resourceType === 'document' && input.action === 'read' && input.principalUserType === 'client') {
    const isOwner = input.record.ownerUserId === input.principalUserId;
    const isClientVisible = input.record.is_client_visible === true;
    if (!isOwner && !isClientVisible) {
      return {
        allowed: false,
        reasons: [
          ...input.decision.reasons,
          {
            stage: 'builtin',
            sourceType: 'builtin',
            code: 'document_client_visibility_denied',
            message: 'Client principals can only access own documents unless the record is client-visible.',
          },
        ],
      };
    }
  }

  return input.decision;
}

export const runAuthorizationBundleSimulationAction = withAuth(
  async (
    user,
    { tenant },
    input: {
      /**
       * The bundle to compare draft against published. Omitted, the decision is the product's own for the
       * principal (roles, built-in resolvers and the principal's assigned published bundles) and `draft` equals `published`.
       */
      bundleId?: string;
      principalUserId: string;
      resourceType: string;
      action: string;
      resourceId?: string;
      syntheticRecord?: {
        ownerUserId?: string | null;
        clientId?: string | null;
        boardId?: string | null;
        isClientVisible?: boolean;
      };
    }
  ): Promise<AuthorizationBundleSimulationActionResult> => {
    if (input.bundleId) await assertTierAccess(TIER_FEATURES.ADVANCED_AUTHORIZATION_BUNDLES);
    await assertSecuritySettingsPermission(user, 'read');

    const { knex } = await createTenantKnex();
    const principalQuery = tenantScopedTable(knex, tenant, 'users as u');
    tenantDb(knex, tenant).tenantJoin(principalQuery, 'contacts as c', 'c.contact_name_id', 'u.contact_id', { type: 'left' });

    const principal = await principalQuery
      .where('u.user_id', input.principalUserId)
      .first<{
        user_id: string;
        user_type: 'internal' | 'client';
        client_id?: string | null;
        contact_client_id: string | null;
      }>('u.*', 'c.client_id as contact_client_id');

    if (!principal) {
      throw new Error('Principal user not found in tenant scope.');
    }

    const validationError = getSimulationModeValidationError({
      resourceType: input.resourceType,
      hasRecord: Boolean(input.syntheticRecord || input.resourceId),
      action: input.action,
      principalUserType: principal.user_type,
    });
    if (validationError) {
      return { ok: false, error: validationError };
    }

    const canWrite = await hasPermission(user as any, 'system_settings', 'update');
    const principalClientId = principal.client_id ?? principal.contact_client_id;

    const [portfolioClientIds, roleRows, teamRows, managedRows, resolverFacts, bundle] = await Promise.all([
      readUserClientPortfolio(knex, { tenant, userId: principal.user_id }),
      tenantScopedTable(knex, tenant, 'user_roles').where('user_id', principal.user_id).select<{ role_id: string }[]>('role_id'),
      tenantScopedTable(knex, tenant, 'team_members').where('user_id', principal.user_id).select<{ team_id: string }[]>('team_id'),
      tenantScopedTable(knex, tenant, 'users').where('reports_to', principal.user_id).select<{ user_id: string }[]>('user_id'),
      // Built-in resolver principals (a co-managed seat technician) are decided from their facts, as in the product.
      loadSubjectResolverFacts(knex, { tenant, userId: principal.user_id }),
      input.bundleId
        ? tenantScopedTable(knex, tenant, 'authorization_bundles')
            .where('bundle_id', input.bundleId)
            .first<{ published_revision_id: string | null }>('published_revision_id')
        : Promise.resolve(null),
    ]);

    if (input.bundleId && !bundle) {
      throw new Error('Bundle not found in tenant scope.');
    }

    const draftRevisionId = !input.bundleId || !bundle ? null : canWrite
      ? (
          await ensureDraftBundleRevision(knex, {
            tenant,
            bundleId: input.bundleId!,
            actorUserId: user.user_id,
          })
        ).revisionId
      : (
          await tenantScopedTable(knex, tenant, 'authorization_bundle_revisions')
            .where({
              bundle_id: input.bundleId!,
              lifecycle_state: 'draft',
            })
            .orderBy('revision_number', 'desc')
            .first<{ revision_id: string }>('revision_id')
        )?.revision_id ?? bundle!.published_revision_id;

    if (input.bundleId && !draftRevisionId) {
      throw new Error('Draft or published revision not found for bundle in tenant scope.');
    }

    const record = input.syntheticRecord
      ? {
          id: null,
          ownerUserId: input.syntheticRecord.ownerUserId ?? null,
          clientId: input.syntheticRecord.clientId ?? null,
          boardId: input.syntheticRecord.boardId ?? null,
          is_client_visible: input.syntheticRecord.isClientVisible ?? false,
        }
      : await loadSimulationRecord(knex, tenant, input.resourceType, input.resourceId || '');

    // Each revision is simulated with its own baseline, so a closed draft denies what it does not name before
    // it is published, and the published side shows what users get today.
    const loadRevisionRules = async (revisionId: string) =>
      normalizeBundleRules(await listBundleRulesForRevision(knex, { tenant, revisionId }), {
        bundleId: input.bundleId!,
        revisionId,
        baseline: await readRevisionBaseline(knex, tenant, revisionId),
      });
    const draftRules = draftRevisionId ? await loadRevisionRules(draftRevisionId) : [];
    const publishedRules = bundle?.published_revision_id ? await loadRevisionRules(bundle.published_revision_id) : [];

    const createKernelWithRules = (rules: BundleNarrowingRule[]) =>
      createAuthorizationKernelWithDefaultRbac({
        rbacEvaluator: (evaluation) => defaultRbacEvaluator(
          evaluation.resource.type === 'project' && evaluation.resource.action === 'create_task'
            ? { ...evaluation, resource: { ...evaluation.resource, type: 'project_task', action: 'create' } }
            : evaluation
        ),
        builtinProvider: new BuiltinAuthorizationKernelProvider({
          relationshipRules:
            input.resourceType === 'document' && principal.user_type === 'client' && input.action === 'read'
              ? [{ template: 'own' }, { template: 'same_client' }]
              : input.resourceType === 'project' ? undefined : [],
          mutationGuards:
            input.action === 'approve' && input.resourceType === 'billing'
              ? [
                  (evaluationInput) => {
                    // Shared decision (packages/authorization selfApproval.ts): same answer as
                    // the quoteActions guard and the bundle not_self_approver rule.
                    if (isSelfApprovalBlocked(evaluationInput)) {
                      return {
                        allowed: false,
                        reasons: [
                          {
                            stage: 'mutation' as const,
                            sourceType: 'builtin' as const,
                            code: 'billing_not_self_approver_denied',
                            message: 'Approvers cannot approve their own quotes.',
                          },
                        ],
                      };
                    }

                    return {
                      allowed: true,
                      reasons: [
                        {
                          stage: 'mutation' as const,
                          sourceType: 'builtin' as const,
                          code: 'billing_not_self_approver_passed',
                          message: 'Not-self-approver guard passed for billing approvals.',
                        },
                      ],
                    };
                  },
                ]
              : [],
        }),
        bundleProvider: new BundleAuthorizationKernelProvider({
          resolveRules: async () => rules,
        }),
      });

    const evaluationInput = {
      // LEVERAGE: pattern authorization-subject-resolution — the bundle simulator still hand-builds the subject (roles, teams, managed users) and reads the portfolio itself; the shared resolver (packages/authorization/src/subject) builds this subject, but it resolves the real caller's bundles, which the simulator must override.
      subject: {
        tenant,
        userId: principal.user_id,
        userType: principal.user_type,
        roleIds: roleRows.map((row) => row.role_id),
        teamIds: teamRows.map((row) => row.team_id),
        clientId: principalClientId,
        managedUserIds: managedRows.map((row) => row.user_id),
        // The stored portfolio, so a client_portfolio rule decides here as it does in the product.
        portfolioClientIds: portfolioForUser(portfolioClientIds, principalClientId),
        ...(resolverFacts ? { resolverFacts } : {}),
      },
      resource: {
        type: input.resourceType,
        action: input.action,
        id: input.resourceId ?? null,
      },
      record,
      knex,
    };

    // Sole-approver self-approval (alga-2026-0002597): decided here, at the call site,
    // because the kernel/providers must not query the database.
    const allowSelfApproval =
      input.action === 'approve' && input.resourceType === 'billing'
        ? await resolveAllowSelfApprovalFlag(knex, tenant, principal.user_id, record.ownerUserId)
        : false;

    const evaluateDecision = async (rules: BundleNarrowingRule[]) => {
      const kernel = createKernelWithRules(rules);
      // create, update and delete are mutations: the kernel adds the create-candidate check and the
      // read-required check on those paths, which is what the denial explanations describe.
      const decision =
        input.action === 'approve'
          ? await kernel.authorizeMutation({
              ...evaluationInput,
              mutation: {
                kind: 'approve',
                record,
                allowSelfApproval,
              },
            })
          : MUTATION_SIMULATION_ACTIONS.has(input.action)
            ? await kernel.authorizeMutation(evaluationInput)
            : await kernel.authorizeResource(evaluationInput);

      return applySimulationInvariantNarrowing({
        resourceType: input.resourceType,
        action: input.action,
        principalUserId: principal.user_id,
        principalUserType: principal.user_type,
        record,
        decision,
      });
    };

    // No bundle named: the decision is the product's, so the rules are the principal's own published
    // assignments (direct, role, team), resolved by the same function the product's evaluations use.
    const assignedRules = input.bundleId
      ? null
      : await resolveBundleNarrowingRulesForEvaluation(knex, evaluationInput as never);

    const [draftDecision, publishedDecision] = await Promise.all([
      evaluateDecision(assignedRules ?? draftRules),
      evaluateDecision(assignedRules ?? publishedRules),
    ]);

    return {
      ok: true,
      data: {
        draft: {
          allowed: draftDecision.allowed,
          reasonCodes: draftDecision.reasons.map((reason) => `${reason.stage}:${reason.code}`),
          explanations: draftDecision.allowed ? [] : explainDenialReasons(draftDecision.reasons),
        },
        published: {
          allowed: publishedDecision.allowed,
          reasonCodes: publishedDecision.reasons.map((reason) => `${reason.stage}:${reason.code}`),
          explanations: publishedDecision.allowed ? [] : explainDenialReasons(publishedDecision.reasons),
        },
      },
    };
  }
);

export const setAuthorizationBundleDraftBaselineAction = withAuth(
  async (user, { tenant }, input: { bundleId: string; baseline: BundleBaseline }): Promise<void> => {
    await assertTierAccess(TIER_FEATURES.ADVANCED_AUTHORIZATION_BUNDLES);
    await assertSecuritySettingsPermission(user, 'write');

    const { knex } = await createTenantKnex();
    await knex.transaction(async (trx) => {
      const draft = await ensureDraftBundleRevision(trx, {
        tenant,
        bundleId: input.bundleId,
        actorUserId: user.user_id,
      });
      await setBundleRevisionBaseline(trx, {
        tenant,
        bundleId: input.bundleId,
        revisionId: draft.revisionId,
        baseline: input.baseline,
        actorUserId: user.user_id,
      });
    });
  }
);

export const publishAuthorizationBundleDraftAction = withAuth(
  async (user, { tenant }, bundleId: string): Promise<void> => {
    await assertTierAccess(TIER_FEATURES.ADVANCED_AUTHORIZATION_BUNDLES);
    await assertSecuritySettingsPermission(user, 'write');

    const { knex } = await createTenantKnex();
    await knex.transaction(async (trx) => {
      const draft = await ensureDraftBundleRevision(trx, {
        tenant,
        bundleId,
        actorUserId: user.user_id,
      });

      await publishBundleRevision(trx, {
        tenant,
        bundleId,
        revisionId: draft.revisionId,
        actorUserId: user.user_id,
      });
    });
  }
);

export const createAuthorizationBundleAssignmentAction = withAuth(
  async (
    user,
    { tenant },
    input: {
      bundleId: string;
      targetType: 'role' | 'team' | 'user' | 'api_key';
      targetId: string;
    }
  ): Promise<void> => {
    await assertTierAccess(TIER_FEATURES.ADVANCED_AUTHORIZATION_BUNDLES);
    await assertSecuritySettingsPermission(user, 'write');

    const { knex } = await createTenantKnex();
    await createBundleAssignment(knex, {
      tenant,
      bundleId: input.bundleId,
      targetType: input.targetType,
      targetId: input.targetId,
      actorUserId: user.user_id,
    });
  }
);

export const setAuthorizationBundleAssignmentStatusAction = withAuth(
  async (
    user,
    { tenant },
    input: {
      assignmentId: string;
      status: 'active' | 'disabled';
    }
  ): Promise<void> => {
    await assertTierAccess(TIER_FEATURES.ADVANCED_AUTHORIZATION_BUNDLES);
    await assertSecuritySettingsPermission(user, 'write');

    const { knex } = await createTenantKnex();
    await setBundleAssignmentStatus(knex, {
      tenant,
      assignmentId: input.assignmentId,
      status: input.status,
      actorUserId: user.user_id,
    });
  }
);

export const getAuthorizationBundleAuditTrailAction = withAuth(
  async (user, { tenant }, bundleId: string): Promise<AuthorizationBundleAuditEvent[]> => {
    await assertTierAccess(TIER_FEATURES.ADVANCED_AUTHORIZATION_BUNDLES);
    await assertSecuritySettingsPermission(user, 'read');

    const { knex } = await createTenantKnex();

    const [bundle, revisions, assignments] = await Promise.all([
      tenantScopedTable(knex, tenant, 'authorization_bundles')
        .where('bundle_id', bundleId)
        .first<{
          created_at: string;
          created_by: string | null;
          updated_at: string;
          updated_by: string | null;
          status: 'active' | 'archived';
        }>('created_at', 'created_by', 'updated_at', 'updated_by', 'status'),
      tenantScopedTable(knex, tenant, 'authorization_bundle_revisions')
        .where('bundle_id', bundleId)
        .select<
          Array<{
            revision_id: string;
            lifecycle_state: 'draft' | 'published' | 'archived';
            created_at: string;
            created_by: string | null;
            published_at: string | null;
            published_by: string | null;
            summary: string | null;
          }>
        >('revision_id', 'lifecycle_state', 'created_at', 'created_by', 'published_at', 'published_by', 'summary'),
      tenantScopedTable(knex, tenant, 'authorization_bundle_assignments')
        .where('bundle_id', bundleId)
        .select<
          Array<{
            assignment_id: string;
            target_type: string;
            target_id: string;
            status: 'active' | 'disabled';
            created_at: string;
            created_by: string | null;
            updated_at: string;
            updated_by: string | null;
          }>
        >('assignment_id', 'target_type', 'target_id', 'status', 'created_at', 'created_by', 'updated_at', 'updated_by'),
    ]);

    if (!bundle) {
      throw new Error('Bundle not found in tenant scope.');
    }

    const events: AuthorizationBundleAuditEvent[] = [
      {
        eventType: 'bundle_created',
        occurredAt: bundle.created_at,
        actorUserId: bundle.created_by,
        metadata: { status: bundle.status },
      },
    ];

    if (bundle.status === 'archived') {
      events.push({
        eventType: 'bundle_archived',
        occurredAt: bundle.updated_at,
        actorUserId: bundle.updated_by,
        metadata: {},
      });
    }

    for (const revision of revisions) {
      events.push({
        eventType: 'revision_drafted',
        occurredAt: revision.created_at,
        actorUserId: revision.created_by,
        metadata: {
          revisionId: revision.revision_id,
          summary: revision.summary,
          lifecycleState: revision.lifecycle_state,
        },
      });

      if (revision.published_at) {
        events.push({
          eventType: 'revision_published',
          occurredAt: revision.published_at,
          actorUserId: revision.published_by,
          metadata: {
            revisionId: revision.revision_id,
          },
        });
      }
    }

    for (const assignment of assignments) {
      events.push({
        eventType: 'assignment_created',
        occurredAt: assignment.created_at,
        actorUserId: assignment.created_by,
        metadata: {
          assignmentId: assignment.assignment_id,
          targetType: assignment.target_type,
          targetId: assignment.target_id,
          status: assignment.status,
        },
      });

      if (assignment.updated_at !== assignment.created_at) {
        events.push({
          eventType: 'assignment_updated',
          occurredAt: assignment.updated_at,
          actorUserId: assignment.updated_by,
          metadata: {
            assignmentId: assignment.assignment_id,
            status: assignment.status,
          },
        });
      }
    }

    events.sort((left, right) => new Date(right.occurredAt).getTime() - new Date(left.occurredAt).getTime());
    return events;
  }
);
