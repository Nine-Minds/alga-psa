import type { RelationshipTemplateKey } from '../kernel';

export const AUTHORIZATION_TEMPLATE_CATALOG: ReadonlySet<RelationshipTemplateKey> = new Set([
  'own',
  'assigned',
  'managed',
  'own_or_assigned',
  'own_or_managed',
  'same_client',
  'client_portfolio',
  'selected_clients',
  'same_team',
  'selected_boards',
  'contact_visibility',
  'same_visibility_group',
]);

/**
 * Resource types whose reads are narrowed by bundle rules in SQL through a
 * `RelationshipSqlAdapter`. Each coverage slice appends its own resource type.
 */
export type AuthorizationResourceType = 'client' | 'contact';

export const AUTHORIZATION_RESOURCE_TYPE_CATALOG: ReadonlySet<AuthorizationResourceType> = new Set([
  'client',
  'contact',
]);

export type AuthorizationConstraintKey =
  | 'not_self_approver'
  | 'client_visible_only'
  | 'hide_sensitive_fields'
  | 'billing_areas';

export const AUTHORIZATION_CONSTRAINT_CATALOG: ReadonlySet<AuthorizationConstraintKey> = new Set([
  'not_self_approver',
  'client_visible_only',
  'hide_sensitive_fields',
  'billing_areas',
]);

/**
 * `billing_areas` narrows the RBAC `billing` permission to named sections of billing. A billing permission check
 * names the area it guards; while a published rule with this constraint matches the subject and action, only
 * checks for one of the rule's areas pass and every other billing check is denied. See `billingAreaFence.ts`.
 */
export const BILLING_AREAS_CONSTRAINT_KEY = 'billing_areas' as const;

/**
 * Sections of billing a `billing_areas` rule can name. Further sections append here once their checks name them.
 * - `contracts`: contract templates, client contracts and contract lines.
 * - `pricing`: the billing dashboard's pricing group (service types, service categories, services and products),
 *   tax excluded.
 */
export const BILLING_AREAS = ['contracts', 'pricing'] as const;

export type BillingArea = (typeof BILLING_AREAS)[number];

export const BILLING_AREA_CATALOG: ReadonlySet<string> = new Set<string>(BILLING_AREAS);

/** Constraints that only apply to one resource type. Constraints absent here apply to any resource. */
export const CONSTRAINT_RESOURCE_TYPES: Readonly<Partial<Record<AuthorizationConstraintKey, readonly string[]>>> = {
  billing_areas: ['billing'],
};

export function isConstraintAllowedForResource(constraintKey: string, resourceType: string): boolean {
  const allowed = CONSTRAINT_RESOURCE_TYPES[constraintKey as AuthorizationConstraintKey];
  return !allowed || allowed.includes(resourceType);
}

/** The configured areas of a `billing_areas` rule, trimmed and de-duplicated; unknown areas are kept for validation. */
export function billingAreasFromConfig(config: Record<string, unknown> | null | undefined): string[] {
  const value = config?.billingAreas;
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

export interface BundleRuleCatalogInput {
  templateKey: string;
  constraintKey?: string | null;
  /** When given, constraints restricted to other resource types are rejected. */
  resourceType?: string;
  config?: Record<string, unknown> | null;
}

export function assertBundleRuleCatalogInput(input: BundleRuleCatalogInput): void {
  if (!AUTHORIZATION_TEMPLATE_CATALOG.has(input.templateKey as RelationshipTemplateKey)) {
    throw new Error(`Unsupported authorization template key: ${input.templateKey}`);
  }

  if (
    input.constraintKey &&
    !AUTHORIZATION_CONSTRAINT_CATALOG.has(input.constraintKey as AuthorizationConstraintKey)
  ) {
    throw new Error(`Unsupported authorization constraint key: ${input.constraintKey}`);
  }

  if (
    input.constraintKey &&
    input.resourceType !== undefined &&
    !isConstraintAllowedForResource(input.constraintKey, input.resourceType)
  ) {
    throw new Error(
      `Authorization constraint ${input.constraintKey} does not apply to resource type ${input.resourceType}`
    );
  }

  if (input.constraintKey === BILLING_AREAS_CONSTRAINT_KEY) {
    const areas = billingAreasFromConfig(input.config);
    if (areas.length === 0) {
      throw new Error('A billing_areas rule must name at least one billing area.');
    }
    const unknown = areas.filter((area) => !BILLING_AREA_CATALOG.has(area));
    if (unknown.length > 0) {
      throw new Error(`Unsupported billing area: ${unknown.join(', ')}`);
    }
  }
}

/**
 * The kernel's resource catalog: every resource type a bundle rule can name, in display order. This is the one
 * list. The policy screen, the closed-bundle denial preview and the starter bundles derive from it; none keeps a
 * second copy. A coverage slice that registers a resource type with the kernel appends it here.
 *
 * `tag` covers tag lists and tag suggestions: a tag is visible to a narrowed subject when a record it is
 * attached to belongs to a client in scope (see `parentVisibleViaChildClients`).
 * `AUTHORIZATION_RESOURCE_TYPE_CATALOG` above is the narrower list of types that have a SQL read adapter.
 */
export const BUNDLE_RULE_RESOURCE_TYPES = [
  'ticket',
  'document',
  'time_entry',
  'project',
  'asset',
  'billing',
  'tag',
  'client',
  'contact',
  'interaction',
  'schedule_entry',
  'service_request_submission',
] as const;

export type BundleRuleResourceType = (typeof BUNDLE_RULE_RESOURCE_TYPES)[number];

export const BUNDLE_RULE_RESOURCE_TYPE_CATALOG: ReadonlySet<string> = new Set<string>(BUNDLE_RULE_RESOURCE_TYPES);

/** Actions a bundle rule can name. `approve` applies to approvable resources only. */
export const BUNDLE_RULE_ACTIONS = ['read', 'create', 'update', 'delete', 'approve'] as const;

export type BundleRuleAction = (typeof BUNDLE_RULE_ACTIONS)[number] | 'create_task';

export function bundleRuleActionsForResource(resourceType: string): readonly BundleRuleAction[] {
  return resourceType === 'project' ? [...BUNDLE_RULE_ACTIONS, 'create_task'] : BUNDLE_RULE_ACTIONS;
}

export function isBundleRuleAction(resourceType: string, action: string): action is BundleRuleAction {
  return bundleRuleActionsForResource(resourceType).some((candidate) => candidate === action);
}
