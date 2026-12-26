import { describe, expect, it, vi } from 'vitest';

vi.mock('@alga-psa/core/logger', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('@alga-psa/db', () => ({ createTenantKnex: vi.fn(), tenantDb: vi.fn() }));
vi.mock('../meetings/meetingConfig', () => ({ resolveTeamsMeetingGraphConfig: vi.fn() }));

import { conditionalAccessPolicyIds, describeConditionalAccessBlock, extractAadstsCode } from '../microsoftTokenErrors';
import { teamsPhoneStatus } from '../telephony/teamsPhoneProvider';

// The body Microsoft returned to a Teams Phone tenant on 2026-10-06, trimmed.
const BLOCKED = 'Failed to acquire Teams Graph token (400): {"error":"invalid_grant","error_description":"AADSTS53003: '
  + 'Access has been blocked by Conditional Access policies. The access policy does not allow token issuance.",'
  + '"error_codes":[53003],"suberror":"message_only",'
  + '"claims":"{\\"access_token\\":{\\"capolids\\":{\\"essential\\":true,\\"values\\":[\\"3d79d567-88b8-4901-ae54-01418818a0e8\\"]}}}"}';

describe('Microsoft token errors', () => {
  it('reads the AADSTS code', () => {
    expect(extractAadstsCode(BLOCKED)).toBe('AADSTS53003');
    expect(extractAadstsCode('no code here')).toBeNull();
  });

  it('reads the policy ids from an escaped or a plain claims challenge', () => {
    expect(conditionalAccessPolicyIds(BLOCKED)).toEqual(['3d79d567-88b8-4901-ae54-01418818a0e8']);
    expect(conditionalAccessPolicyIds('{"access_token":{"capolids":{"values":["11111111-2222-3333-4444-555555555555","aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"]}}}'))
      .toEqual(['11111111-2222-3333-4444-555555555555', 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee']);
    expect(conditionalAccessPolicyIds('AADSTS53003 without claims')).toEqual([]);
  });

  it('says a Conditional Access block is fixed in the customer tenant, naming the policy', () => {
    const message = describeConditionalAccessBlock(BLOCKED);
    expect(message).toMatch(/Conditional Access policy in your Microsoft tenant/);
    expect(message).toContain('(AADSTS53003) (policy 3d79d567-88b8-4901-ae54-01418818a0e8)');
    expect(message).toMatch(/Entra administrator/);
    expect(describeConditionalAccessBlock('AADSTS53003: blocked')).not.toMatch(/policy [0-9a-f]/);
  });

  it('leaves other token errors to their own handling', () => {
    expect(describeConditionalAccessBlock('AADSTS7000215: Invalid client secret provided.')).toBeNull();
    expect(describeConditionalAccessBlock('Failed to acquire Teams Graph token (503): unavailable')).toBeNull();
  });
});

describe('Teams Phone status', () => {
  it('shows an error while an active provider has never held a subscription', () => {
    expect(teamsPhoneStatus({ status: 'active', subscription_id: null, last_error: 'blocked' })).toBe('error');
  });

  it('stays active while a subscription exists or nothing has failed yet', () => {
    expect(teamsPhoneStatus({ status: 'active', subscription_id: 'sub-1', last_error: 'renewal failed' })).toBe('active');
    expect(teamsPhoneStatus({ status: 'active', subscription_id: null, last_error: null })).toBe('active');
  });

  it('passes other states through', () => {
    expect(teamsPhoneStatus({ status: 'disabled', subscription_id: null, last_error: 'old' })).toBe('disabled');
    expect(teamsPhoneStatus(undefined)).toBe('not_configured');
  });
});
