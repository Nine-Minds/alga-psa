/**
 * Hudu contact mapping — the People-asset ↔ contact suggestion matcher and the
 * sync fingerprint primitives (Phase 3).
 *
 * Both are pure: no DB, no network. The persistence half of contactMapping.ts
 * is the same shared-table shape assetMapping.ts already covers; what is new
 * (and worth pinning) is the match priority and the two decisions the two-way
 * sync hangs on — echo suppression and newest-wins.
 */

import { describe, expect, it } from 'vitest';
import {
  HUDU_CONTACT_FUZZY_THRESHOLD,
  suggestHuduContactMappings,
  type AlgaMatcherContact,
  type HuduMatcherPerson,
} from '@ee/lib/integrations/hudu/contactMapping';
import {
  huduPayloadHash,
  recordedSyncTimestamps,
  resolveSyncWinner,
} from '@ee/lib/integrations/hudu/syncFingerprint';

const contacts: AlgaMatcherContact[] = [
  { contact_name_id: 'c-sarah', full_name: 'Sarah Chen', email: 'Sarah.Chen@example.com' },
  { contact_name_id: 'c-james', full_name: 'James Rivera', email: 'james.rivera@example.com' },
  { contact_name_id: 'c-noemail', full_name: 'Priya Raman', email: null },
];

describe('suggestHuduContactMappings', () => {
  it('matches on email case-insensitively, at full confidence', () => {
    const people: HuduMatcherPerson[] = [{ id: 23, name: 'S. Chen', email: 'sarah.chen@EXAMPLE.com' }];
    const suggestions = suggestHuduContactMappings(people, contacts);
    expect(suggestions.get(23)).toEqual({
      contact_id: 'c-sarah',
      contact_name: 'Sarah Chen',
      source: 'email',
      confidence: 1,
    });
  });

  it('falls back to a fuzzy full-name match above the threshold', () => {
    const people: HuduMatcherPerson[] = [{ id: 31, name: 'Priya Ramen', email: null }];
    const suggestion = suggestHuduContactMappings(people, contacts).get(31);
    expect(suggestion?.contact_id).toBe('c-noemail');
    expect(suggestion?.source).toBe('fuzzy_name');
    expect(suggestion?.confidence).toBeGreaterThanOrEqual(HUDU_CONTACT_FUZZY_THRESHOLD);
  });

  it('suggests nothing for a person who matches nobody', () => {
    const people: HuduMatcherPerson[] = [{ id: 99, name: 'Totally Different', email: 'nope@example.com' }];
    expect(suggestHuduContactMappings(people, contacts).has(99)).toBe(false);
  });

  it('reports an existing mapping as source=mapping and never re-claims that contact', () => {
    const people: HuduMatcherPerson[] = [
      { id: 23, name: 'Sarah Chen', email: 'sarah.chen@example.com' },
      // Same email as the already-mapped contact: a duplicate person in Hudu
      // must not be suggested onto a contact that is already taken.
      { id: 24, name: 'Sarah Chen', email: 'sarah.chen@example.com' },
    ];
    const suggestions = suggestHuduContactMappings(people, contacts, [
      { contact_id: 'c-sarah', hudu_asset_id: '23' },
    ]);
    expect(suggestions.get(23)?.source).toBe('mapping');
    expect(suggestions.has(24)).toBe(false);
  });

  it('gives each contact to at most one person (best score first)', () => {
    const people: HuduMatcherPerson[] = [
      { id: 41, name: 'James Rivera', email: null },
      { id: 42, name: 'James Rivara', email: null },
    ];
    const suggestions = suggestHuduContactMappings(people, contacts);
    const claimed = [...suggestions.values()].map((s) => s.contact_id);
    expect(claimed).toEqual(['c-james']);
    expect(new Set(claimed).size).toBe(claimed.length);
  });

  it('ignores a blank email rather than matching the contact with no email', () => {
    const people: HuduMatcherPerson[] = [{ id: 51, name: 'Nobody At All', email: '   ' }];
    expect(suggestHuduContactMappings(people, contacts).has(51)).toBe(false);
  });
});

describe('huduPayloadHash (echo suppression)', () => {
  it('is stable and key-order independent', () => {
    const a = huduPayloadHash({ name: 'Sarah Chen', custom_fields: { Title: 'Finance Manager' } });
    const b = huduPayloadHash({ custom_fields: { Title: 'Finance Manager' }, name: 'Sarah Chen' });
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{8}$/);
  });

  it('changes when any value changes', () => {
    const before = huduPayloadHash({ name: 'Sarah Chen', email: 'sarah.chen@example.com' });
    const after = huduPayloadHash({ name: 'Sarah Chen', email: 'sarah.chen@example.net' });
    expect(after).not.toBe(before);
  });

  it('treats null and undefined alike, so an absent field is not a change', () => {
    expect(huduPayloadHash({ role: null })).toBe(huduPayloadHash({ role: undefined }));
  });
});

describe('resolveSyncWinner (newest-wins)', () => {
  const T1 = '2026-12-01T10:00:00.000Z';
  const T2 = '2026-12-02T10:00:00.000Z';
  const T3 = '2026-12-03T10:00:00.000Z';

  it('reports the only side that moved since the last sync', () => {
    expect(
      resolveSyncWinner({
        algaUpdatedAt: T3,
        huduUpdatedAt: T1,
        lastAlgaUpdatedAt: T1,
        lastHuduUpdatedAt: T1,
      })
    ).toBe('alga');

    expect(
      resolveSyncWinner({
        algaUpdatedAt: T1,
        huduUpdatedAt: T3,
        lastAlgaUpdatedAt: T1,
        lastHuduUpdatedAt: T1,
      })
    ).toBe('hudu');
  });

  it('reports a conflict when both moved', () => {
    expect(
      resolveSyncWinner({
        algaUpdatedAt: T2,
        huduUpdatedAt: T3,
        lastAlgaUpdatedAt: T1,
        lastHuduUpdatedAt: T1,
      })
    ).toBe('conflict');
  });

  it('reports none when neither moved', () => {
    expect(
      resolveSyncWinner({
        algaUpdatedAt: T1,
        huduUpdatedAt: T1,
        lastAlgaUpdatedAt: T1,
        lastHuduUpdatedAt: T1,
      })
    ).toBe('none');
  });

  it('on a never-synced pair decides by the newer updated_at, never by conflict', () => {
    expect(resolveSyncWinner({ algaUpdatedAt: T3, huduUpdatedAt: T1 })).toBe('alga');
    expect(resolveSyncWinner({ algaUpdatedAt: T1, huduUpdatedAt: T3 })).toBe('hudu');
    expect(resolveSyncWinner({ algaUpdatedAt: T1, huduUpdatedAt: T1 })).toBe('none');
    expect(resolveSyncWinner({})).toBe('none');
    expect(resolveSyncWinner({ huduUpdatedAt: T1 })).toBe('hudu');
  });

  it('accepts Date objects and ignores unparseable timestamps', () => {
    expect(
      resolveSyncWinner({
        algaUpdatedAt: new Date(T3),
        huduUpdatedAt: 'not a date',
        lastAlgaUpdatedAt: T1,
        lastHuduUpdatedAt: T1,
      })
    ).toBe('alga');
  });

  it('treats a first-ever sighting on one side as that side changing', () => {
    expect(
      resolveSyncWinner({ algaUpdatedAt: T1, huduUpdatedAt: T1, lastAlgaUpdatedAt: T1 })
    ).toBe('hudu');
  });
});

describe('recordedSyncTimestamps (what counts as history)', () => {
  const T1 = '2026-12-01T10:00:00.000Z';
  const T3 = '2026-12-03T10:00:00.000Z';

  it('ignores the timestamps of a link that has never synced', () => {
    // A link row the pull creates carries Hudu's updated_at and no AlgaPSA one.
    // Read as history, that pair makes `algaChanged` true and `huduChanged`
    // false whatever the live values are — which is how the first two_way run
    // pushed AlgaPSA's older values over the Hudu person it had just linked.
    const asHistory = recordedSyncTimestamps({ hudu_updated_at: T3 });
    expect(asHistory).toEqual({ lastAlgaUpdatedAt: null, lastHuduUpdatedAt: null });
    expect(resolveSyncWinner({ algaUpdatedAt: T1, huduUpdatedAt: T3, ...asHistory })).toBe('hudu');
  });

  it('uses them once a fingerprint says a sync really happened', () => {
    expect(
      recordedSyncTimestamps({ last_pull_hash: 'abc', alga_updated_at: T1, hudu_updated_at: T1 })
    ).toEqual({ lastAlgaUpdatedAt: T1, lastHuduUpdatedAt: T1 });
    expect(
      recordedSyncTimestamps({ last_push_hash: 'abc', alga_updated_at: T1, hudu_updated_at: T1 })
    ).toEqual({ lastAlgaUpdatedAt: T1, lastHuduUpdatedAt: T1 });
  });

  it('treats a missing metadata blob as no history', () => {
    expect(recordedSyncTimestamps(null)).toEqual({
      lastAlgaUpdatedAt: null,
      lastHuduUpdatedAt: null,
    });
  });
});
