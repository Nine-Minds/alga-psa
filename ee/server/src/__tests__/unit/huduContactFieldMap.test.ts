/**
 * Hudu contact-sync settings contract + field-map suggestion heuristic (Phase 3).
 *
 * Pure module — no DB, no network. Covers the jsonb normalizer (which is the
 * only thing standing between a hand-edited settings blob and the sync core),
 * the direction predicates, and the label/type suggestion rules against the
 * real local Hudu "People" layout field list.
 */

import { describe, expect, it } from 'vitest';
import {
  DEFAULT_HUDU_CONTACT_SYNC,
  directionPulls,
  directionPushes,
  HUDU_CONTACT_FIELDS,
  isHuduContactField,
  isHuduSyncDirection,
  normalizeHuduContactFieldMap,
  normalizeHuduContactSync,
  parseHuduContactSync,
  suggestHuduContactFieldMap,
} from '@ee/lib/integrations/hudu/contactFieldMap';
import {
  contactDesignatedLayoutIds,
  HUDU_LAYOUT_CONTACTS,
  isHuduLayoutAssignment,
  isLayoutContactDesignated,
  isLayoutExcluded,
  resolveAssetTypeForLayout,
} from '@ee/lib/integrations/hudu/assetLayoutMapShared';

/** The live local Hudu People layout (id 21), trimmed to the labels that matter. */
const PEOPLE_LAYOUT_FIELDS = [
  { label: 'Status', field_type: 'ListSelect', position: 1 },
  { label: 'Email Address', field_type: 'Text', position: 2 },
  { label: 'Office Phone number (DID)', field_type: 'Phone', position: 4 },
  { label: 'Cell Phone Number', field_type: 'Phone', position: 5 },
  { label: 'Preferred Communications', field_type: 'ListSelect', position: 6 },
  { label: 'Title', field_type: 'Text', position: 8 },
  { label: 'Department', field_type: 'Text', position: 9 },
  { label: 'Notes', field_type: 'RichText', position: 12 },
];

describe('contact_sync jsonb contract', () => {
  it('defaults to disabled push with no layouts and an empty field map', () => {
    expect(DEFAULT_HUDU_CONTACT_SYNC).toEqual({
      enabled: false,
      direction: 'push',
      layout_ids: [],
      field_map: {},
      deactivation: 'mirror',
      conflict_winner: 'alga',
    });
  });

  it('normalizes junk into a complete, valid settings object', () => {
    expect(normalizeHuduContactSync(null)).toEqual(DEFAULT_HUDU_CONTACT_SYNC);
    expect(normalizeHuduContactSync('nonsense')).toEqual(DEFAULT_HUDU_CONTACT_SYNC);
    expect(normalizeHuduContactSync([1, 2])).toEqual(DEFAULT_HUDU_CONTACT_SYNC);

    expect(
      normalizeHuduContactSync({
        enabled: 'yes', // only a real boolean enables the sync
        direction: 'sideways',
        layout_ids: ['21', 21, 0, -3, 'x', 5],
        field_map: { email: '  Email Address  ', bogus: 'X', role: '' },
        deactivation: 'nope',
        conflict_winner: 'referee',
      })
    ).toEqual({
      enabled: false,
      direction: 'push',
      layout_ids: [5, 21], // deduped, sorted, non-positive and non-numeric dropped
      field_map: { email: 'Email Address' }, // unknown field + blank label dropped
      deactivation: 'mirror',
      conflict_winner: 'alga',
    });
  });

  it('keeps every valid value verbatim', () => {
    const input = {
      enabled: true,
      direction: 'two_way',
      layout_ids: [21],
      field_map: { email: 'Email Address', phone: 'Cell Phone Number', role: 'Title', notes: 'Notes' },
      deactivation: 'ignore',
      conflict_winner: 'hudu',
    };
    expect(normalizeHuduContactSync(input)).toEqual(input);
  });

  it('parses the block out of a settings blob without touching siblings', () => {
    const settings = {
      companies_cache: { companies: [], fetched_at: 'x' },
      contact_sync: { enabled: true, direction: 'pull' },
    };
    const parsed = parseHuduContactSync(settings);
    expect(parsed.enabled).toBe(true);
    expect(parsed.direction).toBe('pull');
    // A settings blob with no contact_sync still yields usable defaults.
    expect(parseHuduContactSync({}).enabled).toBe(false);
    expect(parseHuduContactSync(undefined)).toEqual(DEFAULT_HUDU_CONTACT_SYNC);
  });

  it('guards the direction and field enums', () => {
    expect(isHuduSyncDirection('two_way')).toBe(true);
    expect(isHuduSyncDirection('TWO_WAY')).toBe(false);
    expect(isHuduContactField('email')).toBe(true);
    expect(isHuduContactField('full_name')).toBe(false);
    expect([...HUDU_CONTACT_FIELDS]).toEqual(['email', 'phone', 'role', 'notes']);
  });

  it('maps each direction to the phases it runs', () => {
    expect([directionPulls('pull'), directionPushes('pull')]).toEqual([true, false]);
    expect([directionPulls('push'), directionPushes('push')]).toEqual([false, true]);
    expect([directionPulls('two_way'), directionPushes('two_way')]).toEqual([true, true]);
  });

  it('normalizeHuduContactFieldMap trims labels and drops unknown keys', () => {
    expect(normalizeHuduContactFieldMap({ phone: ' Cell Phone Number ', nope: 'x', notes: 7 })).toEqual({
      phone: 'Cell Phone Number',
    });
    expect(normalizeHuduContactFieldMap(null)).toEqual({});
  });
});

describe('suggestHuduContactFieldMap', () => {
  it('prefers the mobile label over the office DID for the single phone field', () => {
    expect(suggestHuduContactFieldMap(PEOPLE_LAYOUT_FIELDS)).toEqual({
      email: 'Email Address',
      phone: 'Cell Phone Number',
      role: 'Title',
      notes: 'Notes',
    });
  });

  it('falls back to a generic phone label when no mobile label exists', () => {
    const suggestion = suggestHuduContactFieldMap([
      { label: 'Work Phone', field_type: 'Phone', position: 1 },
      { label: 'E-Mail', field_type: 'Text', position: 2 },
      { label: 'Job Function', field_type: 'Text', position: 3 },
    ]);
    expect(suggestion).toEqual({ email: 'E-Mail', phone: 'Work Phone', role: 'Job Function' });
  });

  it('falls back to the field TYPE when no label keyword matches', () => {
    const suggestion = suggestHuduContactFieldMap([
      { label: 'Primary Contact Point', field_type: 'Email', position: 1 },
      { label: 'Reachable On', field_type: 'Phone', position: 2 },
    ]);
    expect(suggestion).toEqual({ email: 'Primary Contact Point', phone: 'Reachable On' });
  });

  it('never claims one Hudu label for two contact fields', () => {
    // "Email Phone" hits BOTH the email and phone keyword rules.
    const suggestion = suggestHuduContactFieldMap([
      { label: 'Email Phone', field_type: 'Text', position: 1 },
    ]);
    expect(Object.values(suggestion)).toEqual(['Email Phone']);
  });

  it('ignores blank labels and tolerates a missing field list', () => {
    expect(suggestHuduContactFieldMap([{ label: '   ', field_type: 'Email', position: 1 }])).toEqual({});
    expect(suggestHuduContactFieldMap(null)).toEqual({});
    expect(suggestHuduContactFieldMap(undefined)).toEqual({});
  });
});

describe("the 'contacts' layout designation", () => {
  const map = { '7': 'workstation', '21': HUDU_LAYOUT_CONTACTS, '18': 'excluded' };

  it('is a valid assignment distinguishable from exclusion', () => {
    expect(isHuduLayoutAssignment(HUDU_LAYOUT_CONTACTS)).toBe(true);
    expect(isLayoutContactDesignated(map, 21)).toBe(true);
    expect(isLayoutContactDesignated(map, '21')).toBe(true);
    expect(isLayoutExcluded(map, 21)).toBe(false);
    expect(isLayoutContactDesignated(map, 18)).toBe(false);
  });

  it('never resolves to an asset type, even against a same-named custom slug', () => {
    // The regression this guards: 'contacts' is slug-shaped, so a tenant with a
    // registered custom type called "Contacts" would otherwise start importing
    // People assets as devices.
    expect(resolveAssetTypeForLayout(map, 21, new Set(['contacts']))).toBe('unknown');
    expect(resolveAssetTypeForLayout(map, 7)).toBe('workstation');
  });

  it('enumerates the designated layout ids as numbers', () => {
    expect(contactDesignatedLayoutIds(map)).toEqual([21]);
    expect(contactDesignatedLayoutIds({ abc: HUDU_LAYOUT_CONTACTS })).toEqual([]);
    expect(contactDesignatedLayoutIds(null)).toEqual([]);
  });
});
