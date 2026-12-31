import { describe, expect, it } from 'vitest';
import { AMP_DOCUMENT_AUDIENCES, packageFormatVersion } from '@alga-psa/migration-spec';
import { narrowestAudience, packagedAudience, restoredAudience } from '@alga-psa/jobs/lib/migrations/apply/documentAudience';

describe('the audience of a document or folder in a package', () => {
  it.each([
    ['requester', true, null],
    ['organization_private', false, null],
    ['shared_it', false, 'shared_it'],
    // The flag moved after the audience was stored.
    ['organization_private', true, null],
    ['requester', false, null],
    ['shared_it', true, null],
  ])('%s with the client flag %s is written as %s', (audience, is_client_visible, written) => {
    expect(packagedAudience({ audience, is_client_visible })).toBe(written);
  });

  it.each([
    // A package made before 2.15, or a record that needs no audience.
    [undefined, 1, 'requester'],
    [undefined, 0, 'organization_private'],
    [null, 1, 'requester'],
    [null, 0, 'organization_private'],
    [undefined, undefined, 'organization_private'],
    ['requester', 1, 'requester'],
    ['shared_it', 0, 'shared_it'],
    ['organization_private', 0, 'organization_private'],
    // The narrower of two that contradict each other.
    ['requester', 0, 'organization_private'],
    ['requester', undefined, 'organization_private'],
    ['shared_it', 1, 'shared_it'],
    ['organization_private', 1, 'organization_private'],
    // Unknown.
    ['everyone', 1, 'organization_private'],
    ['', 1, 'organization_private'],
    ['REQUESTER', 1, 'organization_private'],
    [1, 1, 'organization_private'],
  ])('%j with the client flag %j is restored as %s', (audience, client_visible, restored) => {
    expect(restoredAudience({ audience, client_visible })).toEqual({ audience: restored, is_client_visible: restored === 'requester' });
  });

  it('gives a combined folder the narrowest audience of its parts', () => {
    for (const audience of AMP_DOCUMENT_AUDIENCES) {
      expect(narrowestAudience(audience, 'organization_private')).toBe('organization_private');
      expect(narrowestAudience('requester', audience)).toBe(audience);
      expect(narrowestAudience(audience, audience)).toBe(audience);
    }
  });

  it('asks for the newer minor only when a record names its audience', () => {
    const file = { protected_files: [{}] };
    expect(packageFormatVersion({ documents: [{ audience: null }], document_folders: [{}] })).toBe('2.13.0');
    expect(packageFormatVersion({ ...file, documents: [{ audience: null }] })).toBe('2.14.0');
    expect(packageFormatVersion({ ...file, documents: [{}, { audience: 'shared_it' }] })).toBe('2.15.0');
    expect(packageFormatVersion({ document_folders: [{ audience: 'shared_it' }] })).toBe('2.15.0');
  });
});
