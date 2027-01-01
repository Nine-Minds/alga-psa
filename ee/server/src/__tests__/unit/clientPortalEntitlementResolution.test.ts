import { describe, expect, it } from 'vitest';
import {
  normalizeEntitlementMembershipMode,
  resolveEffectiveDefaultRoleName,
  resolveEffectiveProvisioningMode,
  resolveMappingClientPortalPolicy,
} from '@ee/lib/integrations/entra/sync/clientPortalEntitlementResolution';

describe('client portal entitlement resolution', () => {
  it('T029: resolves effective provisioning mode from mapping override first, workspace default second', () => {
    expect(resolveEffectiveProvisioningMode('workflow_managed', 'disabled')).toBe('workflow_managed');
    expect(resolveEffectiveProvisioningMode('disabled', 'built_in')).toBe('disabled');
    expect(resolveEffectiveProvisioningMode('inherit', 'built_in')).toBe('built_in');
    expect(resolveEffectiveProvisioningMode(undefined, 'disabled')).toBe('disabled');
  });

  it('T031: resolves default role from mapping override, then workspace default, then User', () => {
    expect(resolveEffectiveDefaultRoleName('Approver', 'Workspace User')).toBe('Approver');
    expect(resolveEffectiveDefaultRoleName(null, 'Workspace User')).toBe('Workspace User');
    expect(resolveEffectiveDefaultRoleName('', '')).toBe('User');
  });

  it('F032: resolves all five portal policy dimensions independently per sibling mapping row', () => {
    const workspaceDefaults = {
      defaultProvisioningMode: 'built_in',
      defaultRoleName: 'Workspace Default Role',
    };

    const siblingInherit = resolveMappingClientPortalPolicy(
      {
        provisioningModeOverride: 'inherit',
        entitlementGroupId: '  group-alpha  ',
        entitlementMembershipMode: 'transitive',
        defaultRoleNameOverride: null,
        workflowTarget: null,
        workflowConfig: null,
      },
      workspaceDefaults
    );

    const siblingWorkflow = resolveMappingClientPortalPolicy(
      {
        provisioningModeOverride: 'workflow_managed',
        entitlementGroupId: 'group-beta',
        entitlementMembershipMode: 'direct',
        defaultRoleNameOverride: 'Client Admin',
        workflowTarget: '  wf-portal-beta  ',
        workflowConfig: { approvalRequired: true, queue: 'beta' },
      },
      workspaceDefaults
    );

    const siblingDisabled = resolveMappingClientPortalPolicy(
      {
        provisioningModeOverride: 'disabled',
        entitlementGroupId: 'group-gamma',
        entitlementMembershipMode: null,
        defaultRoleNameOverride: 'Ignored Role',
        workflowTarget: '',
        workflowConfig: '{"ignored":true}',
      },
      workspaceDefaults
    );

    expect(siblingInherit).toEqual({
      provisioningMode: 'built_in',
      provisioningModeOverride: 'inherit',
      entitlementGroupId: 'group-alpha',
      entitlementMembershipMode: 'transitive',
      defaultRoleName: 'Workspace Default Role',
      defaultRoleNameOverride: null,
      workflowTarget: null,
      workflowConfig: null,
    });

    expect(siblingWorkflow).toEqual({
      provisioningMode: 'workflow_managed',
      provisioningModeOverride: 'workflow_managed',
      entitlementGroupId: 'group-beta',
      entitlementMembershipMode: 'direct',
      defaultRoleName: 'Client Admin',
      defaultRoleNameOverride: 'Client Admin',
      workflowTarget: 'wf-portal-beta',
      workflowConfig: { approvalRequired: true, queue: 'beta' },
    });

    expect(siblingDisabled).toEqual({
      provisioningMode: 'disabled',
      provisioningModeOverride: 'disabled',
      entitlementGroupId: 'group-gamma',
      entitlementMembershipMode: 'transitive',
      defaultRoleName: 'Ignored Role',
      defaultRoleNameOverride: 'Ignored Role',
      workflowTarget: null,
      workflowConfig: { ignored: true },
    });

    expect(normalizeEntitlementMembershipMode('direct')).toBe('direct');
    expect(normalizeEntitlementMembershipMode('  DIRECT  ')).toBe('direct');
    expect(normalizeEntitlementMembershipMode('transitive')).toBe('transitive');
    expect(normalizeEntitlementMembershipMode('anything')).toBe('transitive');
    expect(normalizeEntitlementMembershipMode(null)).toBe('transitive');
  });

  it('F032: clones workflowConfig objects so sibling mutations never bleed across mappings', () => {
    const sharedSourceConfig = { targetQueue: 'alpha' };
    const resolved = resolveMappingClientPortalPolicy({
      provisioningModeOverride: 'workflow_managed',
      workflowConfig: sharedSourceConfig,
    });
    sharedSourceConfig.targetQueue = 'mutated';
    expect(resolved.workflowConfig).toEqual({ targetQueue: 'alpha' });
  });
});
