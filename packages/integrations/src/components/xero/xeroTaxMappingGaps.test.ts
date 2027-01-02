import { describe, expect, it } from 'vitest';
import {
  findUnmappedActiveTaxRegions,
  formatTaxRegionDisplayLabel
} from './xeroTaxMappingGaps';

describe('xeroTaxMappingGaps', () => {
  it('returns unmapped active tax regions in deterministic order when DEFAULT is mapped', () => {
    const regions = [
      { id: 'US-NY', name: 'New York', active: true, baseName: 'New York' },
      { id: 'DEFAULT', name: 'Default', active: true, baseName: 'Default' },
      { id: 'US-CA', name: 'California', active: true, baseName: 'California' }
    ];
    const mappings = [
      { alga_entity_id: 'DEFAULT', external_entity_id: 'OUTPUT', deleted_at: null }
    ];

    expect(findUnmappedActiveTaxRegions(regions, mappings)).toEqual([
      { regionCode: 'US-CA', regionName: 'California' },
      { regionCode: 'US-NY', regionName: 'New York' }
    ]);
  });

  it('excludes inactive regions and ignores tombstoned or blank mappings', () => {
    const regions = [
      { id: 'DEFAULT', name: 'Default', active: true, baseName: 'Default' },
      { id: 'US-CA', name: 'California', active: true, baseName: 'California' },
      { id: 'US-TX', name: 'Texas', active: true, baseName: 'Texas' },
      { id: 'US-OLD', name: 'Legacy Region', active: false, baseName: 'Legacy Region' },
      { id: 'US-UNSET', name: 'Unset Active' }
    ];
    const mappings = [
      { alga_entity_id: 'DEFAULT', external_entity_id: 'OUTPUT', deleted_at: null },
      { alga_entity_id: 'US-CA', external_entity_id: 'OUTPUT2', deleted_at: '2026-01-01T00:00:00Z' },
      { alga_entity_id: 'US-TX', external_entity_id: '   ', deleted_at: null }
    ];

    expect(findUnmappedActiveTaxRegions(regions, mappings)).toEqual([
      { regionCode: 'US-CA', regionName: 'California' },
      { regionCode: 'US-TX', regionName: 'Texas' }
    ]);
  });

  it('returns an empty list once all active regions are mapped', () => {
    const regions = [
      { id: 'DEFAULT', name: 'Default', active: true, baseName: 'Default' },
      { id: 'US-NY', name: 'New York', active: true, baseName: 'New York' },
      { id: 'US-OLD', name: 'Legacy Region', active: false, baseName: 'Legacy Region' }
    ];
    const mappings = [
      { alga_entity_id: 'DEFAULT', external_entity_id: 'OUTPUT', deleted_at: null },
      { alga_entity_id: 'US-NY', external_entity_id: 'OUTPUT2', deleted_at: null }
    ];

    expect(findUnmappedActiveTaxRegions(regions, mappings)).toEqual([]);
  });

  it('formats tax region display labels consistently', () => {
    expect(formatTaxRegionDisplayLabel('US-NY', 'New York')).toBe('New York (US-NY)');
    expect(formatTaxRegionDisplayLabel('DEFAULT', 'DEFAULT')).toBe('DEFAULT');
    expect(formatTaxRegionDisplayLabel('US-CA', null)).toBe('US-CA');
    expect(formatTaxRegionDisplayLabel(' US-CA ', '  ')).toBe('US-CA');
  });
});
