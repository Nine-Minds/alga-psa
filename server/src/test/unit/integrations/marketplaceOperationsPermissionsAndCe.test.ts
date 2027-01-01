import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as ceStubOperations from '../../../../../packages/ee/src/lib/integrations/marketplace/operationsService';

const getCurrentUserMock = vi.hoisted(() => vi.fn());
const hasPermissionMock = vi.hoisted(() => vi.fn());
const assertTierAccessMock = vi.hoisted(() => vi.fn());
const createTenantKnexMock = vi.hoisted(() => vi.fn());

const opsMocks = vi.hoisted(() => ({
  listMarketplaceSyncHealthOverview: vi.fn(),
  createMarketplaceConnectionAndSources: vi.fn(),
  updateMarketplaceConnectionConfig: vi.fn(),
  createMarketplaceSourceForConnection: vi.fn(),
  inspectMarketplaceSourceRun: vi.fn(),
  updateMarketplaceSourceStatus: vi.fn(),
  retryMarketplaceSourceIngestion: vi.fn(),
  listMarketplaceBillingIssueQueue: vi.fn(),
  getMarketplaceBillingIssueDetail: vi.fn(),
  acknowledgeMarketplaceBillingIssue: vi.fn(),
  resolveMarketplaceBillingIssue: vi.fn(),
  retryMarketplaceBillingIssue: vi.fn(),
  mapAndReEvaluateMarketplaceIssue: vi.fn(),
}));

vi.mock('@alga-psa/user-composition/actions', () => ({
  getCurrentUser: getCurrentUserMock,
}));

vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: hasPermissionMock,
}));

vi.mock('server/src/lib/tier-gating/assertTierAccess', async () => {
  const { TierAccessError } = await import('@alga-psa/licensing');
  return {
    TierAccessError,
    assertTierAccess: assertTierAccessMock,
  };
});

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: createTenantKnexMock,
}));

vi.mock('@enterprise/lib/integrations/marketplace', async () => {
  const actual = await import('@ee/lib/integrations/marketplace');
  return {
    ...actual,
    ...opsMocks,
  };
});

import { GET as getHealth } from '@ee/app/api/integrations/marketplace/health/route';
import { POST as createConnection } from '@ee/app/api/integrations/marketplace/connections/route';
import { PATCH as updateConnection } from '@ee/app/api/integrations/marketplace/connections/[connectionId]/route';
import { GET as inspectSource } from '@ee/app/api/integrations/marketplace/connections/[connectionId]/sources/[sourceId]/route';
import { POST as retrySource } from '@ee/app/api/integrations/marketplace/connections/[connectionId]/sources/[sourceId]/retry/route';
import { GET as listBillingIssues } from '@ee/app/api/billing/marketplace/issues/route';
import { GET as getBillingIssueDetail } from '@ee/app/api/billing/marketplace/issues/[issueId]/route';
import { POST as acknowledgeIssue } from '@ee/app/api/billing/marketplace/issues/[issueId]/acknowledge/route';
import { POST as resolveIssue } from '@ee/app/api/billing/marketplace/issues/[issueId]/resolve/route';
import { POST as retryIssue } from '@ee/app/api/billing/marketplace/issues/[issueId]/retry/route';
import { POST as mapIssue } from '@ee/app/api/billing/marketplace/issues/map/route';
import {
  MarketplaceOperationsError,
  findMatchingDraftInvoices,
  sanitizeCredentialSecretRefsInput,
} from '@ee/lib/integrations/marketplace';

const TENANT_ID = '00000000-0000-4000-8000-000000000101';
const CONN_ID = '00000000-0000-4000-8000-000000000202';
const SOURCE_ID = '00000000-0000-4000-8000-000000000303';
const ISSUE_ID = '00000000-0000-4000-8000-000000000404';

const MSP_ADMIN = {
  user_id: 'user-admin',
  tenant: TENANT_ID,
  user_type: 'msp',
  name: 'Alex Admin',
  email: 'alex@example.com',
};

const CLIENT_PORTAL_USER = {
  user_id: 'user-portal',
  tenant: TENANT_ID,
  user_type: 'client',
  name: 'Pat Portal',
  email: 'pat@client.example.com',
};

function jsonRequest(url: string, body: unknown, method = 'POST'): Request {
  return new Request(url, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('S16 Marketplace API Permissions, Secret Safety, and CE Inertness', () => {
  beforeEach(() => {
    vi.stubEnv('EDITION', 'enterprise');
    vi.stubEnv('NEXT_PUBLIC_EDITION', 'enterprise');
    getCurrentUserMock.mockReset();
    hasPermissionMock.mockReset();
    assertTierAccessMock.mockReset();
    createTenantKnexMock.mockReset();
    for (const fn of Object.values(opsMocks)) {
      fn.mockReset();
    }
    assertTierAccessMock.mockResolvedValue(undefined);
    createTenantKnexMock.mockResolvedValue({ knex: {} });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('rejects unauthenticated requests with 401 across Integration Settings and Billing Issue Queue routes', async () => {
    getCurrentUserMock.mockResolvedValue(null);

    const resHealth = await getHealth(new Request('http://localhost/api/integrations/marketplace/health'));
    expect(resHealth.status).toBe(401);

    const resRetry = await retrySource(
      jsonRequest('http://localhost/api/integrations/marketplace/connections/c/sources/s/retry', {}),
      { params: Promise.resolve({ connectionId: CONN_ID, sourceId: SOURCE_ID }) }
    );
    expect(resRetry.status).toBe(401);

    const resIssues = await listBillingIssues(new Request('http://localhost/api/billing/marketplace/issues'));
    expect(resIssues.status).toBe(401);

    const resMap = await mapIssue(
      jsonRequest('http://localhost/api/billing/marketplace/issues/map', { mode: 'mapping_review' })
    );
    expect(resMap.status).toBe(401);
  });

  it('rejects client-portal users with 403 across all read and write routes', async () => {
    getCurrentUserMock.mockResolvedValue(CLIENT_PORTAL_USER);
    hasPermissionMock.mockResolvedValue(true);

    expect((await getHealth(new Request('http://localhost/api/integrations/marketplace/health'))).status).toBe(403);
    expect(
      (
        await inspectSource(
          new Request('http://localhost/api/integrations/marketplace/connections/c/sources/s'),
          { params: Promise.resolve({ connectionId: CONN_ID, sourceId: SOURCE_ID }) }
        )
      ).status
    ).toBe(403);
    expect((await listBillingIssues(new Request('http://localhost/api/billing/marketplace/issues'))).status).toBe(403);
    expect(
      (
        await acknowledgeIssue(
          jsonRequest('http://localhost/api/billing/marketplace/issues/i/acknowledge', {
            reason: 'portal should not mutate',
          }),
          { params: Promise.resolve({ issueId: ISSUE_ID }) }
        )
      ).status
    ).toBe(403);
  });

  it('allows read-only Integration Settings users to view/inspect while rejecting mutations with 403', async () => {
    getCurrentUserMock.mockResolvedValue(MSP_ADMIN);
    hasPermissionMock.mockImplementation(async (_u, resource: string, action: string) => {
      return resource === 'system_settings' && action === 'read';
    });

    opsMocks.listMarketplaceSyncHealthOverview.mockResolvedValue({
      providers: [],
      connections: [],
      summary: {
        registeredProviders: 0,
        totalConnections: 0,
        activeConnections: 0,
        totalSources: 0,
        staleSources: 0,
        failingSources: 0,
        totalAffectedBindings: 0,
        openIssues: 0,
        openReviews: 0,
      },
    });
    opsMocks.inspectMarketplaceSourceRun.mockResolvedValue({
      connection: { connectionId: CONN_ID, displayName: 'Dist', providerKey: 'p', providerDisplayName: 'P', providerRegistered: true, status: 'active' },
      source: { sourceId: SOURCE_ID },
      runs: [],
      stagedPages: [],
      rowRejections: [],
      recentObservations: [],
      affectedBindings: [],
    });

    const healthRes = await getHealth(new Request('http://localhost/api/integrations/marketplace/health'));
    expect(healthRes.status).toBe(200);
    const healthJson = await healthRes.json();
    expect(healthJson.data.permissions).toEqual({ canRead: true, canUpdate: false });

    const inspectRes = await inspectSource(
      new Request('http://localhost/api/integrations/marketplace/connections/c/sources/s'),
      { params: Promise.resolve({ connectionId: CONN_ID, sourceId: SOURCE_ID }) }
    );
    expect(inspectRes.status).toBe(200);

    // Mutations must be refused with 403
    expect(
      (
        await createConnection(
          jsonRequest('http://localhost/api/integrations/marketplace/connections', {
            providerKey: 'p',
            displayName: 'New',
          })
        )
      ).status
    ).toBe(403);
    expect(
      (
        await updateConnection(
          jsonRequest('http://localhost/api/integrations/marketplace/connections/c', { status: 'disabled' }, 'PATCH'),
          { params: Promise.resolve({ connectionId: CONN_ID }) }
        )
      ).status
    ).toBe(403);
    expect(
      (
        await retrySource(
          jsonRequest('http://localhost/api/integrations/marketplace/connections/c/sources/s/retry', {}),
          { params: Promise.resolve({ connectionId: CONN_ID, sourceId: SOURCE_ID }) }
        )
      ).status
    ).toBe(403);
  });

  it('allows read-only Billing users to view issues/history while rejecting map/retry/acknowledge/resolve with 403', async () => {
    getCurrentUserMock.mockResolvedValue(MSP_ADMIN);
    hasPermissionMock.mockImplementation(async (_u, resource: string, action: string) => {
      return (resource === 'billing' || resource === 'invoice') && action === 'read';
    });

    opsMocks.listMarketplaceBillingIssueQueue.mockResolvedValue({
      issues: [],
      mappingReviews: [],
      expectedVariances: [],
      lookupOptions: { products: [], supplierOffers: [], clients: [] },
      summary: {
        openIssuesCount: 0,
        acknowledgedIssuesCount: 0,
        resolvedIssuesCount: 0,
        blockingHoldsCount: 0,
        openMappingReviewsCount: 0,
        expectedVariancesCount: 0,
      },
    });
    opsMocks.getMarketplaceBillingIssueDetail.mockResolvedValue({
      issue: { issueId: ISSUE_ID },
      history: [],
      expectedVariances: [],
    });

    const listRes = await listBillingIssues(new Request('http://localhost/api/billing/marketplace/issues'));
    expect(listRes.status).toBe(200);
    const listJson = await listRes.json();
    expect(listJson.data.permissions).toEqual({ canRead: true, canMutate: false });

    const detailRes = await getBillingIssueDetail(
      new Request(`http://localhost/api/billing/marketplace/issues/${ISSUE_ID}`),
      { params: Promise.resolve({ issueId: ISSUE_ID }) }
    );
    expect(detailRes.status).toBe(200);

    // Every mutating billing route must return 403 for read-only billing users
    expect(
      (
        await acknowledgeIssue(
          jsonRequest('http://localhost/api/billing/marketplace/issues/i/acknowledge', {
            reason: 'not allowed',
          }),
          { params: Promise.resolve({ issueId: ISSUE_ID }) }
        )
      ).status
    ).toBe(403);
    expect(
      (
        await resolveIssue(
          jsonRequest('http://localhost/api/billing/marketplace/issues/i/resolve', {
            reason: 'not allowed',
          }),
          { params: Promise.resolve({ issueId: ISSUE_ID }) }
        )
      ).status
    ).toBe(403);
    expect(
      (
        await retryIssue(
          jsonRequest('http://localhost/api/billing/marketplace/issues/i/retry', {}),
          { params: Promise.resolve({ issueId: ISSUE_ID }) }
        )
      ).status
    ).toBe(403);
    expect(
      (
        await mapIssue(
          jsonRequest('http://localhost/api/billing/marketplace/issues/map', {
            mode: 'mapping_review',
            reviewId: 'r1',
            targetKind: 'product',
            targetId: 'p1',
          })
        )
      ).status
    ).toBe(403);
  });

  it('permits authorized admin & billing operators and validates required reasons', async () => {
    getCurrentUserMock.mockResolvedValue(MSP_ADMIN);
    hasPermissionMock.mockResolvedValue(true);

    // Empty reason rejected with 400
    const badAck = await acknowledgeIssue(
      jsonRequest('http://localhost/api/billing/marketplace/issues/i/acknowledge', { reason: '   ' }),
      { params: Promise.resolve({ issueId: ISSUE_ID }) }
    );
    expect(badAck.status).toBe(400);

    opsMocks.acknowledgeMarketplaceBillingIssue.mockResolvedValue({
      issue: { issue_id: ISSUE_ID, status: 'acknowledged' },
      historyEntry: { event_type: 'acknowledged' },
    });
    const goodAck = await acknowledgeIssue(
      jsonRequest('http://localhost/api/billing/marketplace/issues/i/acknowledge', {
        reason: 'Waiting on distributor statement',
      }),
      { params: Promise.resolve({ issueId: ISSUE_ID }) }
    );
    expect(goodAck.status).toBe(200);
    expect(opsMocks.acknowledgeMarketplaceBillingIssue).toHaveBeenCalledWith(
      expect.anything(),
      TENANT_ID,
      expect.objectContaining({
        issueId: ISSUE_ID,
        reason: 'Waiting on distributor statement',
      })
    );
  });

  it('rejects raw credentials in credentialSecretRefs input', () => {
    expect(() =>
      sanitizeCredentialSecretRefsInput({ clientSecret: 'super-secret-value' })
    ).toThrow(MarketplaceOperationsError);
    expect(() =>
      sanitizeCredentialSecretRefsInput({ client_secret: 'raw secret with spaces!' })
    ).toThrow(MarketplaceOperationsError);
    expect(
      sanitizeCredentialSecretRefsInput(
        { client_secret: 'tenant/dist/oauth-secret-ref' },
        new Set(['client_secret'])
      )
    ).toEqual({ client_secret: 'tenant/dist/oauth-secret-ref' });
  });

  it('refuses EE API routes with edition_unavailable in Community Edition and keeps CE stubs inert', async () => {
    vi.stubEnv('EDITION', 'community');
    vi.stubEnv('NEXT_PUBLIC_EDITION', 'community');
    getCurrentUserMock.mockResolvedValue(MSP_ADMIN);
    hasPermissionMock.mockResolvedValue(true);

    const ceHealth = await getHealth(new Request('http://localhost/api/integrations/marketplace/health'));
    expect(ceHealth.status).toBe(403);
    expect((await ceHealth.json()).code).toBe('edition_unavailable');

    const ceIssues = await listBillingIssues(new Request('http://localhost/api/billing/marketplace/issues'));
    expect(ceIssues.status).toBe(403);
    expect((await ceIssues.json()).code).toBe('edition_unavailable');

    // Verify CE operations stubs are inert on reads and refuse writes with edition_unavailable
    const stubOverview = await ceStubOperations.listMarketplaceSyncHealthOverview();
    expect(stubOverview.providers).toEqual([]);
    expect(stubOverview.connections).toEqual([]);

    const stubQueue = await ceStubOperations.listMarketplaceBillingIssueQueue();
    expect(stubQueue.issues).toEqual([]);
    expect(stubQueue.mappingReviews).toEqual([]);

    await expect(ceStubOperations.createMarketplaceConnectionAndSources()).rejects.toMatchObject({
      code: 'edition_unavailable',
    });
    await expect(ceStubOperations.retryMarketplaceSourceIngestion()).rejects.toMatchObject({
      code: 'edition_unavailable',
    });
    await expect(ceStubOperations.acknowledgeMarketplaceBillingIssue()).rejects.toMatchObject({
      code: 'edition_unavailable',
    });
    await expect(ceStubOperations.mapAndReEvaluateMarketplaceIssue()).rejects.toMatchObject({
      code: 'edition_unavailable',
    });
  });

  it('rejects invalid status query parameter with 400 invalid_input on GET /api/billing/marketplace/issues', async () => {
    getCurrentUserMock.mockResolvedValue(MSP_ADMIN);
    hasPermissionMock.mockResolvedValue(true);

    const badRes = await listBillingIssues(
      new Request('http://localhost/api/billing/marketplace/issues?status=invalid_status')
    );
    expect(badRes.status).toBe(400);
    const badJson = await badRes.json();
    expect(badJson).toMatchObject({ success: false, code: 'invalid_input' });
    expect(opsMocks.listMarketplaceBillingIssueQueue).not.toHaveBeenCalled();

    opsMocks.listMarketplaceBillingIssueQueue.mockResolvedValue({
      issues: [],
      mappingReviews: [],
      expectedVariances: [],
      lookupOptions: { products: [], supplierOffers: [], clients: [] },
      summary: {
        openIssuesCount: 0,
        acknowledgedIssuesCount: 0,
        resolvedIssuesCount: 0,
        blockingHoldsCount: 0,
        openMappingReviewsCount: 0,
        expectedVariancesCount: 0,
      },
    });
    const okRes = await listBillingIssues(
      new Request('http://localhost/api/billing/marketplace/issues?status=acknowledged')
    );
    expect(okRes.status).toBe(200);
  });

  it('matches draft invoices strictly by contract without cross-contract or empty-draft misattribution', () => {
    const drafts = [
      {
        invoice_id: 'inv-c1',
        invoice_number: 'DRAFT-C1',
        status: 'draft',
        client_id: 'client-1',
        client_contract_id: 'contract-1',
        currency_code: 'EUR',
        total_amount: 1000,
        billing_period_start: '2026-10-27',
        billing_period_end: '2026-11-26',
        matched_contract_ids: new Set(['contract-1']),
        matched_service_ids: new Set(['svc-shared']),
      },
      {
        invoice_id: 'inv-c2',
        invoice_number: 'DRAFT-C2',
        status: 'draft',
        client_id: 'client-1',
        client_contract_id: 'contract-2',
        currency_code: 'EUR',
        total_amount: 2000,
        billing_period_start: '2026-10-27',
        billing_period_end: '2026-11-26',
        matched_contract_ids: new Set(['contract-2']),
        matched_service_ids: new Set(['svc-shared']),
      },
      {
        invoice_id: 'inv-empty',
        invoice_number: 'DRAFT-EMPTY',
        status: 'draft',
        client_id: 'client-1',
        client_contract_id: null,
        currency_code: 'EUR',
        total_amount: 0,
        billing_period_start: null,
        billing_period_end: null,
        matched_contract_ids: new Set<string>(),
        matched_service_ids: new Set<string>(),
      },
      {
        invoice_id: 'inv-unlinked-svc',
        invoice_number: 'DRAFT-UNLINKED-SVC',
        status: 'draft',
        client_id: 'client-1',
        client_contract_id: null,
        currency_code: 'EUR',
        total_amount: 500,
        billing_period_start: null,
        billing_period_end: null,
        matched_contract_ids: new Set<string>(),
        matched_service_ids: new Set(['svc-shared']),
      },
    ];

    const matchedC1 = findMatchingDraftInvoices(drafts, {
      clientId: 'client-1',
      clientContractId: 'contract-1',
      serviceId: 'svc-shared',
    });
    expect(matchedC1.map((d) => d.invoiceNumber)).toEqual(['DRAFT-C1', 'DRAFT-UNLINKED-SVC']);

    const matchedC2 = findMatchingDraftInvoices(drafts, {
      clientId: 'client-1',
      clientContractId: 'contract-2',
      serviceId: 'svc-shared',
    });
    expect(matchedC2.map((d) => d.invoiceNumber)).toEqual(['DRAFT-C2', 'DRAFT-UNLINKED-SVC']);
  });

  it('App Router shims return 403 edition_unavailable in CE and middleware allows session-auth marketplace routes', async () => {
    vi.stubEnv('EDITION', 'community');
    vi.stubEnv('NEXT_PUBLIC_EDITION', 'community');

    const { GET: shimHealthGet } = await import(
      'server/src/app/api/integrations/marketplace/health/route'
    );
    const { GET: shimIssuesGet } = await import(
      'server/src/app/api/billing/marketplace/issues/route'
    );

    const healthRes = await shimHealthGet(new Request('http://localhost/api/integrations/marketplace/health'));
    expect(healthRes.status).toBe(403);
    expect(await healthRes.json()).toMatchObject({ code: 'edition_unavailable' });

    const issuesRes = await shimIssuesGet(new Request('http://localhost/api/billing/marketplace/issues'));
    expect(issuesRes.status).toBe(403);
    expect(await issuesRes.json()).toMatchObject({ code: 'edition_unavailable' });

    const fs = await import('node:fs');
    const path = await import('node:path');
    const middlewareSrc = fs.readFileSync(
      path.resolve(__dirname, '../../../middleware.ts'),
      'utf8'
    );
    expect(middlewareSrc).toContain("'/api/integrations/marketplace/'");
    expect(middlewareSrc).toContain("'/api/billing/marketplace/'");
  });

  it('permits billing mutations with catalog invoice:update and never checks undeclared client_contracts:update', async () => {
    getCurrentUserMock.mockResolvedValue(MSP_ADMIN);
    hasPermissionMock.mockImplementation(async (_u, resource: string, action: string) => {
      return resource === 'invoice' && action === 'update';
    });

    opsMocks.acknowledgeMarketplaceBillingIssue.mockResolvedValue({
      issue: { issue_id: ISSUE_ID, status: 'acknowledged' },
      historyEntry: { event_type: 'acknowledged' },
    });

    const res = await acknowledgeIssue(
      jsonRequest('http://localhost/api/billing/marketplace/issues/i/acknowledge', {
        reason: 'Invoice update permission is catalog-declared',
      }),
      { params: Promise.resolve({ issueId: ISSUE_ID }) }
    );
    expect(res.status).toBe(200);
    expect(hasPermissionMock).not.toHaveBeenCalledWith(expect.anything(), 'client_contracts', expect.anything());
  });
});
