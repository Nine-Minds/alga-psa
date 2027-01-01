import { describe, expect, it } from 'vitest';
import { assertLinkDestination, ExternalLinkValidationError, validateLinkTarget } from '../externalLinkPersistence';

describe('validateLinkTarget', () => {
  it('accepts the built-in hudu system with an explicit http(s) url', () => {
    const result = validateLinkTarget([], { system: 'hudu', external_id: ' 42 ', url: 'https://docs.example.com/a/42' });
    expect(result).toMatchObject({ system: 'hudu', external_id: '42', realm: null, url: 'https://docs.example.com/a/42' });
  });

  it('requires a url for hudu (no urlTemplate), so a link is always clickable', () => {
    expect(() => validateLinkTarget([], { system: 'hudu', external_id: '42' })).toThrow(ExternalLinkValidationError);
  });

  it('rejects a blank external id, an unknown system and an unsafe url', () => {
    expect(() => validateLinkTarget([], { system: 'hudu', external_id: '  ', url: 'https://a.example.com' })).toThrowError(/External ID/);
    expect(() => validateLinkTarget([], { system: 'custom:nope', external_id: '1', url: 'https://a.example.com' })).toThrowError(/Unknown external system/);
    expect(() => validateLinkTarget([], { system: 'hudu', external_id: '1', url: 'javascript:alert(1)' })).toThrowError(/URL/);
  });

  it('reads a blank realm from the url and keeps the url as entered', () => {
    const url = 'https://github.com/acme/one/issues/42?tab=x';
    for (const realm of [undefined, null, '', '  ']) {
      expect(validateLinkTarget([], { system: 'github', external_id: ' 42 ', realm, url })).toMatchObject({ realm: 'acme/one', url });
    }
    expect(validateLinkTarget([], { system: 'github', external_id: '43', url }).realm).toBeNull();
  });

  it('keeps a supplied realm that differs from the one in the url', () => {
    expect(validateLinkTarget([], {
      system: 'github', external_id: '42', realm: 'Acme/Two', url: 'https://github.com/acme/one/issues/42',
    }).realm).toBe('Acme/Two');
  });
});

 it('accepts retained source identities for create and edit, but rejects an unsafe explicit URL', () => {
  const result = validateLinkTarget([], { system: 'psa_import', external_id: '10421', realm: 'mspmanager' });
  expect(result).toMatchObject({ system: 'psa_import', external_id: '10421', url: null });
  expect(() => assertLinkDestination(result.definition, { external_id: '10421', realm: 'mspmanager', url: null })).not.toThrow();
  expect(() => validateLinkTarget([], { system: 'psa_import', external_id: '10421', url: 'javascript:alert(1)' })).toThrow(ExternalLinkValidationError);
  expect(() => assertLinkDestination(result.definition, { external_id: '10421', url: 'javascript:alert(1)' })).toThrow(ExternalLinkValidationError);
});
