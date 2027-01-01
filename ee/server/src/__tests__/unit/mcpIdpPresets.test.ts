import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as idpNetwork from '@ee/lib/mcp/idpNetwork';
import { discoverOidc, _clearOidcCache } from '@ee/lib/mcp/oidcDiscovery';
import { resolveIdpFromPreset, microsoftDiscoveryUrl } from '@ee/lib/mcp/idpPresets';

const googleDiscovery = 'https://accounts.google.com/.well-known/openid-configuration';
const microsoftDiscovery = 'https://login.microsoftonline.com/common/v2.0/.well-known/openid-configuration';
const documents = new Map([
  [googleDiscovery, {
    issuer: 'https://accounts.google.com',
    jwks_uri: 'https://www.googleapis.com/oauth2/v3/certs',
  }],
  [microsoftDiscovery, {
    issuer: 'https://login.microsoftonline.com/{tenantid}/v2.0',
    jwks_uri: 'https://login.microsoftonline.com/common/discovery/v2.0/keys',
  }],
]);

beforeEach(() => {
  _clearOidcCache();
  vi.spyOn(idpNetwork, 'fetchIdpDocument').mockImplementation(async (url) => {
    const document = documents.get(String(url));
    if (!document) throw new Error('Discovery endpoint unavailable');
    return Response.json(document);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  _clearOidcCache();
});

describe('OIDC discovery', () => {
  // T001
  it('resolves the Google well-known to issuer + jwks_uri', async () => {
    const cfg = await discoverOidc(googleDiscovery);
    expect(cfg.issuer).toBe('https://accounts.google.com');
    expect(cfg.jwksUri).toMatch(/^https:\/\//);
    expect(cfg.jwksUri).toContain('googleapis.com');
  });

  // T002
  it('resolves the Microsoft v2.0 well-known (common) to a v2.0 issuer + jwks_uri', async () => {
    expect(microsoftDiscoveryUrl('common')).toBe(microsoftDiscovery);
    const cfg = await discoverOidc(microsoftDiscovery);
    // The `common` authority returns a templated issuer; concrete-tenant tokens
    // carry the resolved {tenantid}. Either way it is a login.microsoftonline.com
    // v2.0 issuer.
    expect(cfg.issuer).toMatch(/^https:\/\/login\.microsoftonline\.com\/.+\/v2\.0$/);
    expect(cfg.jwksUri).toMatch(/^https:\/\//);
    expect(cfg.jwksUri).toContain('microsoftonline.com');
  });

  it('caches by discovery URL (second call returns the same object)', async () => {
    const a = await discoverOidc(googleDiscovery);
    const b = await discoverOidc(googleDiscovery);
    expect(b).toBe(a);
    expect(idpNetwork.fetchIdpDocument).toHaveBeenCalledTimes(1);
  });

  it('throws a clear error when the discovery doc is unreachable', async () => {
    await expect(
      discoverOidc('https://accounts.google.com/.well-known/does-not-exist'),
    ).rejects.toThrow(/OIDC discovery.*Discovery endpoint unavailable/);
  });
});

describe('provider preset resolution', () => {
  // T003 (google)
  it('google preset -> fixed issuer + discovered JWKS + default subject_claim sub', async () => {
    const r = await resolveIdpFromPreset('google');
    expect(r.issuer).toBe('https://accounts.google.com');
    expect(r.jwksUri).toBe(documents.get(googleDiscovery)?.jwks_uri);
    expect(r.subjectClaim).toBe('sub');
  });

  // T003 (microsoft)
  it('microsoft preset + tenant id -> v2.0 issuer + discovered JWKS + default subject_claim azp', async () => {
    const r = await resolveIdpFromPreset('microsoft', { entraTenantId: 'common' });
    expect(r.issuer).toMatch(/^https:\/\/login\.microsoftonline\.com\/.+\/v2\.0$/);
    expect(r.jwksUri).toBe(documents.get(microsoftDiscovery)?.jwks_uri);
    expect(r.subjectClaim).toBe('azp');
  });

  it('microsoft preset allows overriding the default subject claim', async () => {
    const r = await resolveIdpFromPreset('microsoft', { entraTenantId: 'common', subjectClaim: 'oid' });
    expect(r.subjectClaim).toBe('oid');
  });

  it('microsoft preset without a tenant id is rejected', async () => {
    await expect(resolveIdpFromPreset('microsoft', {})).rejects.toThrow(/Entra tenant id/);
  });
});

describe('custom IdP (regression — Phase-2 parity)', () => {
  // T009
  it('custom kind passes raw issuer/jwks/claim through verbatim, no discovery', async () => {
    const r = await resolveIdpFromPreset('custom', {
      issuer: 'https://login.example.com/tenant',
      jwksUri: 'https://login.example.com/tenant/jwks',
      subjectClaim: 'client_id',
    });
    expect(idpNetwork.fetchIdpDocument).not.toHaveBeenCalled();
    expect(r).toEqual({
      issuer: 'https://login.example.com/tenant',
      jwksUri: 'https://login.example.com/tenant/jwks',
      subjectClaim: 'client_id',
    });
  });

  it('custom defaults the subject claim to sub when omitted', async () => {
    const r = await resolveIdpFromPreset('custom', {
      issuer: 'https://login.example.com/tenant',
      jwksUri: 'https://login.example.com/tenant/jwks',
    });
    expect(r.subjectClaim).toBe('sub');
  });

  it('custom kind requires both issuer and jwksUri', async () => {
    await expect(resolveIdpFromPreset('custom', { issuer: 'https://x/y' })).rejects.toThrow(/issuer and jwksUri/);
  });
});
