import { describe, expect, it } from 'vitest';
import {
  BUILT_IN_EXTERNAL_SYSTEMS,
  CUSTOM_EXTERNAL_SYSTEM_KEY_PATTERN,
  renderExternalLinkUrl as renderSharedExternalLinkUrl,
  resolveExternalSystem as resolveSharedExternalSystem,
  type ITenantExternalSystem,
} from '@alga-psa/types';
import {
  customExternalSystemToDefinition,
  externalRealmFromUrl,
  findBuiltInExternalSystem,
  isBuiltInExternalSystemKey,
  isCustomExternalSystemKey,
  listExternalSystems,
  renderExternalLinkUrl,
  resolveExternalSystem,
  resolveExternalSystemOrigin,
  safeExternalUrl,
} from '../externalSystems';

describe('externalSystems', () => {
  it('T100: every built-in key is lowercase [a-z0-9_]+ and unique', () => {
    const keys = BUILT_IN_EXTERNAL_SYSTEMS.map((system) => system.key);
    expect(new Set(keys).size).toBe(keys.length);
    for (const key of keys) {
      expect(key).toMatch(/^[a-z0-9_]+$/);
      expect(isBuiltInExternalSystemKey(key)).toBe(true);
    }
  });

  it('T101: built-in catalog contains the planned systems', () => {
    const keys = BUILT_IN_EXTERNAL_SYSTEMS.map((system) => system.key);
    expect(keys).toEqual(
      expect.arrayContaining(['discord', 'slack', 'github', 'jira', 'email', 'client_portal', 'api', 'generic']),
    );
  });

  it('T102: custom keys must be namespaced custom:<slug> and never collide with built-ins', () => {
    expect(isCustomExternalSystemKey('custom:vendor')).toBe(true);
    expect(CUSTOM_EXTERNAL_SYSTEM_KEY_PATTERN.test('custom:Vendor')).toBe(false);
    expect(isCustomExternalSystemKey('github')).toBe(false);
    expect(isCustomExternalSystemKey('custom:')).toBe(false);
    expect(customExternalSystemToDefinition({ key: 'github', label: 'GitHub', url_template: null })).toBeNull();
    expect(customExternalSystemToDefinition({ key: 'custom:vendor', label: 'Vendor', url_template: null })).toMatchObject({
      key: 'custom:vendor',
      label: 'Vendor',
      originCategory: 'other',
    });
  });

  it('T103: renderExternalLinkUrl prefers an explicit url over the template', () => {
    const github = findBuiltInExternalSystem('github');
    expect(
      renderExternalLinkUrl(github, {
        external_id: '42',
        realm: 'Nine-Minds/alga-psa',
        url: 'https://example.com/override',
      }),
    ).toBe('https://example.com/override');

    expect(
      renderExternalLinkUrl(github, { external_id: '42', realm: 'Nine-Minds/alga-psa', url: null }),
    ).toBe('https://github.com/Nine-Minds/alga-psa/issues/42');
  });

  it('T104: a realm-bearing template yields no URL without a realm', () => {
    const github = findBuiltInExternalSystem('github');
    expect(renderExternalLinkUrl(github, { external_id: '42', realm: null, url: null })).toBeNull();
  });

  it('T105: systems without a template require an explicit url', () => {
    const generic = findBuiltInExternalSystem('generic');
    expect(renderExternalLinkUrl(generic, { external_id: 'abc', realm: null, url: null })).toBeNull();
    expect(renderExternalLinkUrl(generic, { external_id: 'abc', realm: null, url: 'https://x.example/abc' })).toBe(
      'https://x.example/abc',
    );
  });

  it('T106: resolveExternalSystem resolves built-ins and tenant customs, null otherwise', () => {
    const tenantSystems: ITenantExternalSystem[] = [
      { key: 'custom:vendor', label: 'Vendor', url_template: 'https://vendor.example/{external_id}' },
    ];
    expect(resolveExternalSystem(tenantSystems, 'github')).toMatchObject({ key: 'github' });
    expect(resolveExternalSystem(tenantSystems, 'custom:vendor')).toMatchObject({ key: 'custom:vendor' });
    expect(resolveExternalSystem(tenantSystems, 'custom:missing')).toBeNull();
    expect(listExternalSystems(tenantSystems)).toHaveLength(BUILT_IN_EXTERNAL_SYSTEMS.length + 1);
  });

  it('T107: only http(s) urls are considered safe', () => {
    expect(safeExternalUrl('https://example.com')).toBe('https://example.com/');
    expect(safeExternalUrl('javascript:alert(1)')).toBeNull();
    expect(safeExternalUrl('data:text/html;base64,AAAA')).toBeNull();
    expect(safeExternalUrl('not a url')).toBeNull();
  });

  it('T108: resolveExternalSystemOrigin maps through originCategory and custom to other', () => {
    const tenantSystems: ITenantExternalSystem[] = [
      { key: 'custom:vendor', label: 'Vendor', url_template: null },
    ];
    expect(resolveExternalSystemOrigin(tenantSystems, 'email')).toBe('inbound_email');
    expect(resolveExternalSystemOrigin(tenantSystems, 'api')).toBe('api');
    expect(resolveExternalSystemOrigin(tenantSystems, 'custom:vendor')).toBe('other');
    expect(resolveExternalSystemOrigin(tenantSystems, null)).toBeNull();
  });

  it('T109: the horizontal package preserves custom-system portal link rendering', () => {
    const systems: ITenantExternalSystem[] = [
      { key: 'custom:vendor', label: 'Vendor', url_template: 'https://vendor.example/cases/{external_id}' },
    ];
    const definition = resolveSharedExternalSystem(systems, 'custom:vendor');

    expect(renderSharedExternalLinkUrl(definition, {
      external_id: 'CASE 42',
      realm: null,
      url: null,
    })).toBe('https://vendor.example/cases/CASE%2042');
  });
});

describe('externalRealmFromUrl', () => {
  const custom = (url_template: string) => customExternalSystemToDefinition({ key: 'custom:vendor', label: 'Vendor', url_template });
  const realmOf = (system: string, external_id: string, url: string | null) =>
    externalRealmFromUrl(findBuiltInExternalSystem(system), { external_id, url });

  it.each([
    ['jira', 'OPS-1', 'https://acme.atlassian.net/browse/OPS-1', 'acme.atlassian.net'],
    ['jira', 'OPS-1', 'https://jira.acme.example:8443/tracker/browse/OPS-1', 'jira.acme.example:8443/tracker'],
    ['github', '42', 'https://github.com/acme/one/issues/42', 'acme/one'],
    ['github', '42', 'https://github.com/acme/one/pull/42', 'acme/one'],
    ['github', ' 42 ', ' https://github.com/acme/one/issues/42/?tab=x#issuecomment-1 ', 'acme/one'],
    ['github', '42', 'https://github.com/acme%2Fone/issues/42', 'acme/one'],
    ['github', '42', 'https://GitHub.com/Acme/One/issues/42', 'Acme/One'],
    ['discord', '222', 'https://discord.com/channels/111/222', '111'],
    ['slack', 'C1', 'https://acme.slack.com/archives/C1', 'acme'],
  ])('%s %s at %s is on %s', (system, externalId, url, realm) => {
    expect(realmOf(system, externalId, url)).toBe(realm);
  });

  it.each([
    ['another id', 'github', '42', 'https://github.com/acme/one/issues/43'],
    ['an id that only ends alike', 'github', '2', 'https://github.com/acme/one/issues/42'],
    ['an id that differs by case', 'jira', 'ops-1', 'https://acme.atlassian.net/browse/OPS-1'],
    ['another host', 'github', '42', 'https://gitlab.com/acme/one/issues/42'],
    ['a host that only contains the known one', 'slack', 'C1', 'https://evil.example/x.slack.com/archives/C1'],
    ['another page of the record', 'github', '42', 'https://github.com/acme/one/pull/42/files'],
    ['too few realm segments', 'github', '42', 'https://github.com/acme/issues/42'],
    ['too many realm segments', 'discord', '333', 'https://discord.com/channels/111/222/333'],
    ['an empty realm segment', 'github', '42', 'https://github.com//one/issues/42'],
    ['malformed escapes', 'github', '42', 'https://github.com/acme/%E0%A4%A/issues/42'],
    ['an unsafe url', 'jira', '1', 'javascript:alert(1)'],
    ['no url', 'github', '42', null],
    ['a system without a template', 'hudu', '42', 'https://docs.example.com/a/42'],
  ])('answers null for %s', (_case, system, externalId, url) => {
    expect(realmOf(system, externalId, url)).toBeNull();
  });

  it('reads custom templates the same way, and only when they name both the site and the id', () => {
    const read = (template: string, external_id: string, url: string) => externalRealmFromUrl(custom(template), { external_id, url });
    expect(read('https://Vendor.example/{realm}/-/cases/{external_id}?view=full', '7', 'https://vendor.example/group/app/-/cases/7')).toBe('group/app');
    expect(read('https://{realm}.vendor.example/{realm}/{external_id}', '7', 'https://acme.vendor.example/acme/7')).toBe('acme');
    expect(read('https://{realm}.vendor.example/{realm}/{external_id}', '7', 'https://acme.vendor.example/other/7')).toBeNull();
    expect(read('https://vendor.example/{realm}/{external_id}', '$&.*', 'https://vendor.example/acme/$&.*')).toBe('acme');
    expect(read('https://vendor.example/{external_id}', '7', 'https://vendor.example/7')).toBeNull();
    expect(read('https://vendor.example/{realm}?case={external_id}', '7', 'https://vendor.example/acme?case=7')).toBeNull();
    expect(externalRealmFromUrl(null, { external_id: '7', url: 'https://vendor.example/7' })).toBeNull();
  });

  it('reverses renderExternalLinkUrl', () => {
    const github = findBuiltInExternalSystem('github');
    const url = renderExternalLinkUrl(github, { external_id: '42', realm: 'acme/my repo', url: null });
    expect(externalRealmFromUrl(github, { external_id: '42', url })).toBe('acme/my repo');
  });
});
