export type ClientPortalProvisioningMode = 'disabled' | 'built_in' | 'workflow_managed';
export type ClientPortalProvisioningModeOverride =
  | 'inherit'
  | 'disabled'
  | 'built_in'
  | 'workflow_managed';
export type ClientPortalEntitlementMembershipMode = 'direct' | 'transitive';

export interface MappingClientPortalPolicyInput {
  provisioningModeOverride?: unknown;
  entitlementGroupId?: unknown;
  entitlementMembershipMode?: unknown;
  defaultRoleNameOverride?: unknown;
  workflowTarget?: unknown;
  workflowConfig?: unknown;
}

export interface WorkspaceClientPortalPolicyDefaults {
  defaultProvisioningMode?: unknown;
  defaultRoleName?: unknown;
}

export interface ResolvedMappingClientPortalPolicy {
  provisioningMode: ClientPortalProvisioningMode;
  provisioningModeOverride: ClientPortalProvisioningModeOverride;
  entitlementGroupId: string | null;
  entitlementMembershipMode: ClientPortalEntitlementMembershipMode;
  defaultRoleName: string;
  defaultRoleNameOverride: string | null;
  workflowTarget: string | null;
  workflowConfig: Record<string, unknown> | null;
}

export function normalizeWorkspaceProvisioningMode(
  mode: unknown
): ClientPortalProvisioningMode {
  return mode === 'built_in' || mode === 'workflow_managed' ? mode : 'disabled';
}

export function normalizeProvisioningModeOverride(
  mode: unknown
): ClientPortalProvisioningModeOverride {
  if (mode === 'disabled' || mode === 'built_in' || mode === 'workflow_managed') {
    return mode;
  }
  return 'inherit';
}

export function normalizeEntitlementMembershipMode(
  mode: unknown
): ClientPortalEntitlementMembershipMode {
  if (typeof mode === 'string' && mode.trim().toLowerCase() === 'direct') {
    return 'direct';
  }
  return 'transitive';
}

export function resolveEffectiveProvisioningMode(
  overrideMode: unknown,
  workspaceDefaultMode: unknown
): ClientPortalProvisioningMode {
  const normalizedOverride = normalizeProvisioningModeOverride(overrideMode);
  if (normalizedOverride !== 'inherit') {
    return normalizedOverride;
  }
  return normalizeWorkspaceProvisioningMode(workspaceDefaultMode);
}

export function resolveEffectiveDefaultRoleName(
  roleOverride: unknown,
  workspaceDefaultRoleName: unknown
): string {
  if (typeof roleOverride === 'string' && roleOverride.trim().length > 0) {
    return roleOverride.trim();
  }
  if (typeof workspaceDefaultRoleName === 'string' && workspaceDefaultRoleName.trim().length > 0) {
    return workspaceDefaultRoleName.trim();
  }
  return 'User';
}

function normalizeOptionalString(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeWorkflowConfig(raw: unknown): Record<string, unknown> | null {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return { ...(raw as Record<string, unknown>) };
  }
  if (typeof raw === 'string' && raw.trim().length > 0) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return { ...(parsed as Record<string, unknown>) };
      }
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Resolves all five client-portal policy dimensions for a single owning mapping row:
 * provisioning mode, entitlement group, membership mode, default role, and workflow
 * target/config. Applies workspace SSO defaults only when a row omits or inherits a
 * field so sibling mappings sharing one directory never inherit or overwrite each other.
 */
export function resolveMappingClientPortalPolicy(
  mapping: MappingClientPortalPolicyInput,
  workspaceDefaults?: WorkspaceClientPortalPolicyDefaults
): ResolvedMappingClientPortalPolicy {
  const provisioningModeOverride = normalizeProvisioningModeOverride(
    mapping.provisioningModeOverride
  );
  const provisioningMode = resolveEffectiveProvisioningMode(
    provisioningModeOverride,
    workspaceDefaults?.defaultProvisioningMode
  );
  const entitlementGroupId = normalizeOptionalString(mapping.entitlementGroupId);
  const entitlementMembershipMode = normalizeEntitlementMembershipMode(
    mapping.entitlementMembershipMode
  );
  const defaultRoleNameOverride = normalizeOptionalString(mapping.defaultRoleNameOverride);
  const defaultRoleName = resolveEffectiveDefaultRoleName(
    defaultRoleNameOverride,
    workspaceDefaults?.defaultRoleName
  );
  const workflowTarget = normalizeOptionalString(mapping.workflowTarget);
  const workflowConfig = normalizeWorkflowConfig(mapping.workflowConfig);

  return {
    provisioningMode,
    provisioningModeOverride,
    entitlementGroupId,
    entitlementMembershipMode,
    defaultRoleName,
    defaultRoleNameOverride,
    workflowTarget,
    workflowConfig,
  };
}
