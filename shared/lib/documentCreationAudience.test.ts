import { describe, expect, it } from 'vitest';
import { CONTENT_AUDIENCES, type ContentAudience } from './contentAudience';
import { folderAudienceForCreation, resolveDocumentCreationAudience, type DocumentAuthorKind } from './documentCreationAudience';

const AUTHORS: DocumentAuthorKind[] = ['staff', 'seat', 'requester'];
const ok = (audience: ContentAudience) => ({ ok: true, audience });
const refused = (refusal: string) => ({ ok: false, refusal });

describe('resolveDocumentCreationAudience', () => {
  it('defaults by author', () => {
    expect(resolveDocumentCreationAudience({ author: 'staff', canHoldSharedIt: true })).toEqual(ok('organization_private'));
    expect(resolveDocumentCreationAudience({ author: 'seat', canHoldSharedIt: true })).toEqual(ok('shared_it'));
    expect(resolveDocumentCreationAudience({ author: 'requester', canHoldSharedIt: true })).toEqual(ok('requester'));
  });

  const explicitTable: Record<DocumentAuthorKind, Record<ContentAudience, unknown>> = {
    staff: { organization_private: ok('organization_private'), shared_it: ok('shared_it'), requester: ok('requester') },
    seat: { organization_private: refused('audience_not_allowed'), shared_it: ok('shared_it'), requester: ok('requester') },
    requester: { organization_private: refused('audience_not_allowed'), shared_it: refused('audience_not_allowed'), requester: ok('requester') },
  };
  for (const author of AUTHORS) for (const explicit of CONTENT_AUDIENCES) {
    it(`explicit ${explicit} by ${author}`, () => {
      expect(resolveDocumentCreationAudience({ author, explicit, canHoldSharedIt: true })).toEqual(explicitTable[author][explicit]);
    });
  }

  const folderTable: Record<DocumentAuthorKind, Record<ContentAudience, ContentAudience>> = {
    staff: { organization_private: 'organization_private', shared_it: 'shared_it', requester: 'requester' },
    seat: { organization_private: 'shared_it', shared_it: 'shared_it', requester: 'requester' },
    requester: { organization_private: 'requester', shared_it: 'requester', requester: 'requester' },
  };
  for (const author of AUTHORS) for (const folderAudience of CONTENT_AUDIENCES) {
    it(`${author} into a ${folderAudience} folder`, () => {
      expect(resolveDocumentCreationAudience({ author, folderAudience, canHoldSharedIt: true })).toEqual(ok(folderTable[author][folderAudience]));
    });
  }

  it('an explicit choice wins over the folder, bounded by the author set', () => {
    expect(resolveDocumentCreationAudience({ author: 'staff', explicit: 'organization_private', folderAudience: 'requester', canHoldSharedIt: true })).toEqual(ok('organization_private'));
    expect(resolveDocumentCreationAudience({ author: 'seat', explicit: 'shared_it', folderAudience: 'requester', canHoldSharedIt: true })).toEqual(ok('shared_it'));
    expect(resolveDocumentCreationAudience({ author: 'seat', explicit: 'organization_private', folderAudience: 'requester', canHoldSharedIt: true })).toEqual(refused('audience_not_allowed'));
  });

  it('a seat never gets organization_private by any path', () => {
    for (const explicit of [undefined, ...CONTENT_AUDIENCES]) for (const folderAudience of [undefined, ...CONTENT_AUDIENCES]) for (const canHoldSharedIt of [true, false]) {
      const r = resolveDocumentCreationAudience({ author: 'seat', explicit, folderAudience, canHoldSharedIt });
      expect(r.ok && r.audience === 'organization_private').toBe(false);
    }
  });

  it('refuses shared_it in an unserved tenant, whatever its source', () => {
    const unserved = { canHoldSharedIt: false };
    expect(resolveDocumentCreationAudience({ author: 'staff', explicit: 'shared_it', ...unserved })).toEqual(refused('shared_it_unavailable'));
    expect(resolveDocumentCreationAudience({ author: 'staff', folderAudience: 'shared_it', ...unserved })).toEqual(refused('shared_it_unavailable'));
    expect(resolveDocumentCreationAudience({ author: 'seat', ...unserved })).toEqual(refused('shared_it_unavailable'));
    expect(resolveDocumentCreationAudience({ author: 'seat', folderAudience: 'organization_private', ...unserved })).toEqual(refused('shared_it_unavailable'));
  });

  it('unserved tenants still write the other two audiences', () => {
    expect(resolveDocumentCreationAudience({ author: 'staff', canHoldSharedIt: false })).toEqual(ok('organization_private'));
    expect(resolveDocumentCreationAudience({ author: 'staff', explicit: 'requester', canHoldSharedIt: false })).toEqual(ok('requester'));
    expect(resolveDocumentCreationAudience({ author: 'seat', explicit: 'requester', canHoldSharedIt: false })).toEqual(ok('requester'));
    expect(resolveDocumentCreationAudience({ author: 'requester', canHoldSharedIt: false })).toEqual(ok('requester'));
  });

  it('refuses an unknown audience', () => {
    expect(resolveDocumentCreationAudience({ author: 'staff', explicit: 'bogus' as never, canHoldSharedIt: true })).toEqual(refused('audience_invalid'));
  });
});

describe('folderAudienceForCreation', () => {
  it('is the folder audience when both columns agree', () => {
    expect(folderAudienceForCreation({ audience: 'requester', is_client_visible: true })).toBe('requester');
    expect(folderAudienceForCreation({ audience: 'shared_it', is_client_visible: false })).toBe('shared_it');
    expect(folderAudienceForCreation({ audience: 'organization_private', is_client_visible: false })).toBe('organization_private');
  });

  it('lets is_client_visible decide the requester case while the folder toggle writes only that column', () => {
    expect(folderAudienceForCreation({ audience: 'organization_private', is_client_visible: true })).toBe('requester');
    expect(folderAudienceForCreation({ audience: 'shared_it', is_client_visible: true })).toBe('requester');
    expect(folderAudienceForCreation({ audience: 'requester', is_client_visible: false })).toBe('organization_private');
  });

  it('is null without a folder or with an unknown audience on a hidden folder', () => {
    expect(folderAudienceForCreation(null)).toBeNull();
    expect(folderAudienceForCreation(undefined)).toBeNull();
    expect(folderAudienceForCreation({ audience: 'bogus', is_client_visible: false })).toBeNull();
  });
});
