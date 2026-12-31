import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  interpretRegisterResponse,
  licenseKeyStateUpdate,
  licenseTenantMismatch,
  readRegisterBody,
  registerFailureCode,
  registerFailureMessage,
  registrationStateUpdate,
  resolveApplianceId,
  type RegisterFailure,
} from './license-registration';
import { signTestLicense } from './__test-fixtures__/sign-license';

const OWN = randomUUID();
const OTHER = randomUUID();

function activation(claims: Record<string, unknown> = {}, body: Record<string, unknown> = {}) {
  return {
    first_jwt: signTestLicense(claims),
    appliance_credential: 'credential',
    check_in_url: 'https://license.example/check-in',
    ...body,
  };
}

describe('interpretRegisterResponse', () => {
  it('activates a license bound to this tenant', () => {
    const body = activation({ aud: OWN }, { edition: 'pro', tenant_id: OWN });
    expect(interpretRegisterResponse(200, body, OWN)).toMatchObject({
      kind: 'activated', licenseToken: body.first_jwt, applianceCredential: 'credential',
      checkInUrl: body.check_in_url, claims: { aud: OWN, tier: 'pro' }, edition: 'pro', tenantId: OWN,
    });
  });

  it('activates an unbound license on any tenant', () => {
    expect(interpretRegisterResponse(200, activation(), OWN)).toMatchObject({ kind: 'activated', edition: null, tenantId: null });
  });

  it.each([
    ['the license is bound to another tenant', activation({ aud: OTHER })],
    ['the code belongs to another tenant', activation({ aud: OWN }, { tenant_id: OTHER })],
  ])('refuses when %s', (_name, body) => {
    expect(interpretRegisterResponse(200, body, OWN)).toEqual({ kind: 'tenant_mismatch' });
    // Nothing to compare against: the caller could not determine its tenant.
    expect(interpretRegisterResponse(200, body, null).kind).toBe('activated');
  });

  it('maps the service-side tenant refusal', () => {
    expect(interpretRegisterResponse(409, { code: 'tenant_mismatch' }, OWN)).toEqual({ kind: 'tenant_mismatch' });
  });

  it.each([{ tenant_id: OWN, edition: 'essentials' }, { tenant_id: OTHER, edition: 'essentials' }, {}])(
    'recognizes an install code: %j', (body) => {
      expect(interpretRegisterResponse(200, body, OWN)).toEqual({ kind: 'install_code' });
    });

  it.each([
    ['an unreadable body', undefined],
    ['a missing credential', activation({ aud: OWN }, { appliance_credential: undefined })],
    ['a missing check-in URL', activation({ aud: OWN }, { check_in_url: '' })],
    ['a missing license', activation({}, { first_jwt: undefined })],
    ['an unverifiable license', activation({}, { first_jwt: 'not.a.license' })],
    ['an expired license', activation({ exp: 1 })],
    ['a license expired within the clock-skew tolerance', activation({ exp: Math.floor(Date.now() / 1000) - 10 })],
  ])('rejects %s', (_name, body) => {
    expect(interpretRegisterResponse(200, body, OWN)).toEqual({ kind: 'invalid_response' });
  });

  it('reports the refusal code from `code`, then `error`, then a generic one', () => {
    expect(interpretRegisterResponse(400, { code: 'superseded_claim_code', error: 'x' }, OWN)).toEqual({ kind: 'rejected', code: 'superseded_claim_code' });
    expect(interpretRegisterResponse(400, { error: 'invalid_claim_code' }, OWN)).toEqual({ kind: 'rejected', code: 'invalid_claim_code' });
    expect(interpretRegisterResponse(404, undefined, OWN)).toEqual({ kind: 'rejected', code: 'registration_rejected' });
  });

  it('separates transient service errors from refusals', () => {
    expect(interpretRegisterResponse(503, { code: 'tenant_mismatch' }, OWN)).toEqual({ kind: 'server_error', httpStatus: 503 });
  });
});

describe('registration helpers', () => {
  it('keeps a stored appliance id and derives a stable one otherwise', () => {
    expect(resolveApplianceId({ id: 1, appliance_id: 'appliance-kept' })).toBe('appliance-kept');
    expect(resolveApplianceId({ id: 1, appliance_id: null })).toBe('appliance-1-6b86b273');
  });

  it('only mismatches when both sides name a tenant', () => {
    expect(licenseTenantMismatch({ aud: OTHER }, OWN)).toBe(true);
    expect(licenseTenantMismatch({ aud: OWN }, OWN)).toBe(false);
    expect(licenseTenantMismatch({}, OWN)).toBe(false);
    expect(licenseTenantMismatch({ aud: OTHER }, null)).toBe(false);
  });

  const NO_SUBSCRIPTION = {
    subscription_state: null, subscription_cancels_at: null, subscription_resubscribe_url: null, subscription_context_updated_at: null,
    subscription_next_retry_at: null, subscription_update_payment_url: null, subscription_end_reason: null,
  };

  it('maps an activation to the license_state columns, dropping the previous subscription', () => {
    const result = interpretRegisterResponse(200, activation({ aud: OWN }), OWN);
    if (result.kind !== 'activated') throw new Error(result.kind);
    const now = new Date();
    expect(registrationStateUpdate(result, 'appliance-1', now)).toEqual({
      license_token: result.licenseToken, appliance_id: 'appliance-1', appliance_credential: 'credential',
      check_in_url: 'https://license.example/check-in', last_checkin_at: now, ...NO_SUBSCRIPTION,
    });
  });

  it.each([
    ['a valid license of another tenant', () => signTestLicense({ aud: OTHER }), true],
    ['an expired license of another tenant', () => signTestLicense({ aud: OTHER, exp: 1 }), true],
    ['a license of this tenant', () => signTestLicense({ aud: OWN }), false],
    ['an unbound license', () => signTestLicense(), false],
    ['no license', () => null, false],
  ])('a pasted key replacing %s drops the subscription only when it was foreign', (_name, stored, drops) => {
    expect(licenseKeyStateUpdate('new-key', stored(), OWN)).toEqual({ license_token: 'new-key', ...(drops ? NO_SUBSCRIPTION : {}) });
  });

  it('separates a body that is not JSON from a dropped connection', async () => {
    await expect(readRegisterBody(new Response('{"code":"x"}'))).resolves.toEqual({ code: 'x' });
    await expect(readRegisterBody(new Response('<html>'))).resolves.toBeUndefined();
    await expect(readRegisterBody(new Response(''))).resolves.toBeUndefined();
    const dropped = new ReadableStream({ start: (controller) => controller.error(new TypeError('terminated')) });
    await expect(readRegisterBody(new Response(dropped))).rejects.toThrow('terminated');
  });

  it.each<[RegisterFailure, string, RegExp]>([
    [{ kind: 'tenant_mismatch' }, 'tenant_mismatch', /different registration.*issue an activation code/],
    [{ kind: 'install_code' }, 'install_code_not_activation', /install code, not an activation code.*licensing portal/],
    [{ kind: 'invalid_response' }, 'invalid_license_response', /cannot be used/],
    [{ kind: 'server_error', httpStatus: 503 }, 'server_error', /HTTP 503/],
    [{ kind: 'rejected', code: 'superseded_claim_code' }, 'superseded_claim_code', /newest code/],
    [{ kind: 'rejected', code: 'something_new' }, 'something_new', /Registration failed/],
  ])('gives %j a stable code and readable text', (failure, code, message) => {
    expect(registerFailureCode(failure)).toBe(code);
    expect(registerFailureMessage(failure)).toMatch(message);
  });
});
