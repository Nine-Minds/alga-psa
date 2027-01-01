import { describe, expect, it, vi, beforeEach } from 'vitest';
import type { EntraSyncUser } from '@ee/lib/integrations/entra/sync/types';

const publishWorkflowEventMock = vi.fn();

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishUnregisteredEventType: publishWorkflowEventMock,
  publishEvent: vi.fn(async () => undefined),
  publishWorkflowEvent: vi.fn(async () => undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
}));

function buildUser(overrides: Partial<EntraSyncUser> = {}): EntraSyncUser {
  return {
    entraTenantId: 'entra-tenant-301',
    entraObjectId: 'entra-object-301',
    userPrincipalName: 'user301@example.com',
    email: 'user301@example.com',
    displayName: 'User 301',
    givenName: 'User',
    surname: 'ThreeZeroOne',
    accountEnabled: true,
    jobTitle: null,
    mobilePhone: null,
    businessPhones: [],
    raw: {},
    clientPortalEntitlement: {
      groupId: 'group-301',
      membershipMode: 'transitive',
      isMember: true,
    },
    ...overrides,
  };
}

describe('workflow-managed Entra portal provisioning events', () => {
  beforeEach(() => {
    vi.resetModules();
    publishWorkflowEventMock.mockReset();
    publishWorkflowEventMock.mockResolvedValue(undefined);
  });

  it('publishes idempotent eligible event payload with required provisioning context', async () => {
    const { publishWorkflowManagedPortalProvisioningEvent } = await import('@ee/lib/integrations/entra/sync/workflowManagedProvisioning');
    const eventType = await publishWorkflowManagedPortalProvisioningEvent(
      {
        tenantId: 'tenant-301',
        clientId: 'client-301',
        managedTenantId: 'managed-301',
        contactNameId: 'contact-301',
        defaultRoleName: 'User',
        syncRunId: 'run-301',
        workflowTarget: 'workflow-301',
        workflowConfig: { mode: 'managed' },
      },
      buildUser()
    );

    expect(eventType).toBe('ENTRA_PORTAL_ACCESS_ELIGIBLE');
    expect(publishWorkflowEventMock).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'ENTRA_PORTAL_ACCESS_ELIGIBLE',
        payload: expect.objectContaining({
          idempotencyKey: 'entra_portal_access:tenant-301:managed-301:client-301:entra-tenant-301:entra-object-301:group-301:eligible',
          tenantId: 'tenant-301',
          clientId: 'client-301',
          mappingId: null,
          contactNameId: 'contact-301',
          syncRunId: 'run-301',
          recommendedDefaultRole: 'User',
          workflowTarget: 'workflow-301',
          entitlement: expect.objectContaining({
            groupId: 'group-301',
            isMember: true,
          }),
        }),
      })
    );
  });

  it('F032: scopes idempotencyKey and payload to owning clientId and mappingId so sibling mappings never collide', async () => {
    const { publishWorkflowManagedPortalProvisioningEvent } = await import('@ee/lib/integrations/entra/sync/workflowManagedProvisioning');

    await publishWorkflowManagedPortalProvisioningEvent(
      {
        tenantId: 'tenant-shared',
        clientId: 'client-alpha',
        managedTenantId: 'managed-shared',
        mappingId: 'mapping-alpha',
        contactNameId: 'contact-alpha',
        defaultRoleName: 'Alpha Admin',
        syncRunId: 'run-shared',
        workflowTarget: 'wf-alpha',
        workflowConfig: { env: 'alpha' },
      },
      buildUser({
        clientPortalEntitlement: {
          groupId: 'shared-group',
          membershipMode: 'transitive',
          isMember: true,
        },
      })
    );

    await publishWorkflowManagedPortalProvisioningEvent(
      {
        tenantId: 'tenant-shared',
        clientId: 'client-beta',
        managedTenantId: 'managed-shared',
        mappingId: 'mapping-beta',
        contactNameId: 'contact-beta',
        defaultRoleName: 'Beta User',
        syncRunId: 'run-shared',
        workflowTarget: 'wf-beta',
        workflowConfig: { env: 'beta' },
      },
      buildUser({
        clientPortalEntitlement: {
          groupId: 'shared-group',
          membershipMode: 'transitive',
          isMember: true,
        },
      })
    );

    expect(publishWorkflowEventMock).toHaveBeenCalledTimes(2);
    const firstPayload = publishWorkflowEventMock.mock.calls[0][0].payload;
    const secondPayload = publishWorkflowEventMock.mock.calls[1][0].payload;

    expect(firstPayload.idempotencyKey).toBe(
      'entra_portal_access:tenant-shared:managed-shared:client-alpha:mapping-alpha:entra-tenant-301:entra-object-301:shared-group:eligible'
    );
    expect(secondPayload.idempotencyKey).toBe(
      'entra_portal_access:tenant-shared:managed-shared:client-beta:mapping-beta:entra-tenant-301:entra-object-301:shared-group:eligible'
    );
    expect(firstPayload.idempotencyKey).not.toBe(secondPayload.idempotencyKey);
    expect(firstPayload).toMatchObject({
      clientId: 'client-alpha',
      mappingId: 'mapping-alpha',
      recommendedDefaultRole: 'Alpha Admin',
      workflowTarget: 'wf-alpha',
      workflowConfig: { env: 'alpha' },
    });
    expect(secondPayload).toMatchObject({
      clientId: 'client-beta',
      mappingId: 'mapping-beta',
      recommendedDefaultRole: 'Beta User',
      workflowTarget: 'wf-beta',
      workflowConfig: { env: 'beta' },
    });
  });

  it('publishes removed event for ineligible workflow-managed identities', async () => {
    const { publishWorkflowManagedPortalProvisioningEvent } = await import('@ee/lib/integrations/entra/sync/workflowManagedProvisioning');
    const eventType = await publishWorkflowManagedPortalProvisioningEvent(
      {
        tenantId: 'tenant-302',
        clientId: 'client-302',
        managedTenantId: 'managed-302',
        contactNameId: 'contact-302',
        defaultRoleName: 'User',
        syncRunId: 'run-302',
      },
      buildUser({
        accountEnabled: false,
        clientPortalEntitlement: {
          groupId: 'group-302',
          membershipMode: 'transitive',
          isMember: false,
        },
      })
    );

    expect(eventType).toBe('ENTRA_PORTAL_ACCESS_REMOVED');
    expect(publishWorkflowEventMock).toHaveBeenCalledWith(
      expect.objectContaining({ eventType: 'ENTRA_PORTAL_ACCESS_REMOVED' })
    );
  });
});
