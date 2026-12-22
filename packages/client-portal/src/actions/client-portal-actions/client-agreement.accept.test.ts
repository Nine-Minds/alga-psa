import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CURRENT_MASTER_TERMS } from '@alga-psa/licensing/lib/agreement-terms';

const mocks = vi.hoisted(() => ({
  flagEnabled: true,
  currentUser: null as any,
  contacts: [] as Array<Record<string, unknown>>,
  recordAcceptance: vi.fn(),
  createTenantKnex: vi.fn(),
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (action: any) => async (...args: any[]) =>
    action(mocks.currentUser, { tenant: mocks.currentUser.tenant }, ...args),
}));

vi.mock('@alga-psa/core', () => ({
  isFeatureFlagEnabled: async () => mocks.flagEnabled,
}));

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: (...args: unknown[]) => mocks.createTenantKnex(...args),
  tenantDb: (_knex: unknown, _tenant: string) => ({
    table: (name: string) => {
      if (name !== 'contacts') {
        throw new Error(`Unexpected table queried: ${name}`);
      }
      let rows = mocks.contacts;
      const query = {
        where: (criteria: Record<string, unknown>) => {
          rows = rows.filter((row) =>
            Object.entries(criteria).every(([key, value]) => row[key] === value)
          );
          return query;
        },
        first: async () => rows[0] ?? null,
      };
      return query;
    },
  }),
  withTransaction: async (_knex: unknown, fn: (trx: unknown) => Promise<unknown>) => fn(_knex),
}));

vi.mock('@alga-psa/licensing/lib/agreement-acceptance', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/licensing/lib/agreement-acceptance')>()),
  recordAgreementAcceptance: (...args: unknown[]) => mocks.recordAcceptance(...args),
}));

import { acceptMasterTerms, getAgreementAcceptanceState } from './client-agreement';

function recordedAcceptance(overrides: Record<string, unknown> = {}) {
  return {
    record: {
      acceptanceId: 'acc-1',
      agreementId: CURRENT_MASTER_TERMS.agreementId,
      version: CURRENT_MASTER_TERMS.version,
      contentHash: CURRENT_MASTER_TERMS.contentHash,
      typedConfirmation: 'yes',
      acceptedAt: new Date('2026-09-04T12:00:00.000Z'),
      isCurrent: true,
      ...overrides,
    },
  };
}

function validInput() {
  return {
    typedConfirmation: 'yes',
    scrollEvidence: {
      agreementId: CURRENT_MASTER_TERMS.agreementId,
      version: CURRENT_MASTER_TERMS.version,
      contentHash: CURRENT_MASTER_TERMS.contentHash,
      method: 'scrolled' as const,
      reachedEnd: true,
      viewportHeight: 300,
      scrollHeight: 5000,
      scrollTop: 4700,
      recordedAt: '2026-09-04T12:00:00.000Z',
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env.MASTER_BILLING_TENANT_ID = 'tenant-1';
  process.env.ALGA_LICENSE_DISTRIBUTION_ENABLED = 'true';
  mocks.flagEnabled = true;
  mocks.contacts = [{ contact_name_id: 'contact-1', client_id: 'client-1' }];
  mocks.createTenantKnex.mockResolvedValue({ knex: {}, tenant: 'tenant-1' });
  mocks.recordAcceptance.mockResolvedValue(recordedAcceptance());
});

describe('distribution-tenant restriction (flag on)', () => {
  it('acceptMasterTerms returns not-enabled and writes nothing for a non-distribution tenant', async () => {
    process.env.MASTER_BILLING_TENANT_ID = 'other-tenant';
    mocks.currentUser = { user_id: 'user-1', user_type: 'client', contact_id: 'contact-1', tenant: 'tenant-1' };
    await expect(acceptMasterTerms(validInput())).resolves.toEqual({
      success: false, code: 'not-enabled', message: 'Not enabled.',
    });
    expect(mocks.createTenantKnex).not.toHaveBeenCalled();
    expect(mocks.recordAcceptance).not.toHaveBeenCalled();
  });
  it('getAgreementAcceptanceState is disabled with no DB access for a non-distribution tenant', async () => {
    process.env.MASTER_BILLING_TENANT_ID = 'other-tenant';
    mocks.currentUser = { user_id: 'user-1', user_type: 'client', contact_id: 'contact-1', tenant: 'tenant-1' };
    const state = await getAgreementAcceptanceState();
    expect(state.enabled).toBe(false);
    expect(mocks.createTenantKnex).not.toHaveBeenCalled();
  });
});

describe('acceptMasterTerms caller scope', () => {
  it('returns not-enabled and touches no DB when the release flag is off', async () => {
    mocks.flagEnabled = false;
    mocks.currentUser = {
      user_id: 'user-1', user_type: 'client', contact_id: 'contact-1', tenant: 'tenant-1',
    };
    await expect(acceptMasterTerms(validInput())).resolves.toEqual({
      success: false, code: 'not-enabled', message: 'Not enabled.',
    });
    expect(mocks.createTenantKnex).not.toHaveBeenCalled();
    expect(mocks.recordAcceptance).not.toHaveBeenCalled();
  });

  it.each([
    { user_type: 'internal', contact_id: 'contact-1' },
    { user_type: 'client', contact_id: undefined },
  ])('rejects a non-client-portal caller %j without recording', async (overrides) => {
    mocks.currentUser = {
      user_id: 'user-1', user_type: 'client', contact_id: 'contact-1', tenant: 'tenant-1',
      ...overrides,
    };
    const result = await acceptMasterTerms(validInput());
    expect(result.success).toBe(false);
    expect(result.code).toBe('error');
    expect(mocks.createTenantKnex).not.toHaveBeenCalled();
    expect(mocks.recordAcceptance).not.toHaveBeenCalled();
  });

  it('refuses to record when the portal user’s client cannot be resolved', async () => {
    mocks.contacts = [{ contact_name_id: 'contact-1', client_id: null }];
    mocks.currentUser = {
      user_id: 'user-1', user_type: 'client', contact_id: 'contact-1', tenant: 'tenant-1',
    };
    const result = await acceptMasterTerms(validInput());
    expect(result.success).toBe(false);
    expect(result.code).toBe('error');
    expect(mocks.recordAcceptance).not.toHaveBeenCalled();
  });

  it('records the acceptance for the server-derived client when the caller is a portal user', async () => {
    mocks.currentUser = {
      user_id: 'user-1', user_type: 'client', contact_id: 'contact-1', tenant: 'tenant-1',
    };
    await expect(acceptMasterTerms(validInput())).resolves.toEqual({
      success: true,
      acceptance: expect.objectContaining({ acceptanceId: 'acc-1', isCurrent: true }),
    });
    expect(mocks.recordAcceptance).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        tenant: 'tenant-1',
        userId: 'user-1',
        clientId: 'client-1',
        typedConfirmation: 'yes',
      })
    );
  });

  it('surfaces a server-side scroll-evidence validation failure without recording', async () => {
    mocks.currentUser = {
      user_id: 'user-1', user_type: 'client', contact_id: 'contact-1', tenant: 'tenant-1',
    };
    const { AgreementAcceptanceValidationError } = await import(
      '@alga-psa/licensing/lib/agreement-acceptance'
    );
    mocks.recordAcceptance.mockRejectedValue(
      new AgreementAcceptanceValidationError(
        'scroll-evidence-invalid',
        'The agreement must be read to the end before it can be accepted.'
      )
    );
    await expect(acceptMasterTerms(validInput())).resolves.toEqual({
      success: false,
      code: 'scroll-evidence-invalid',
      message: 'The agreement must be read to the end before it can be accepted.',
    });
  });
});
