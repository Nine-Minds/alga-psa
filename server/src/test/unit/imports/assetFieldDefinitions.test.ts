import { describe, expect, it } from 'vitest';
import { getAssetFieldDefinitions } from '@/lib/imports/assetFieldDefinitions';
import { FieldMapper } from '@/lib/imports/FieldMapper';

describe('asset holder field definitions', () => {
  const defs = getAssetFieldDefinitions();

  it('exposes optional holder fields with labels and examples', () => {
    for (const field of ['holder_email', 'holder_username', 'holder_location', 'expected_checkin_date']) {
      const def = defs.find((d) => d.field === field);
      expect(def).toBeDefined();
      expect(def!.required).toBeFalsy();
      expect(def!.label).toBeTruthy();
      expect(def!.example).toBeTruthy();
    }
  });

  it('parses expected_checkin_date to ISO and rejects invalid dates', async () => {
    const mapper = new FieldMapper(defs);
    const mapping = [
      { sourceField: 'Name', targetField: 'name', required: true },
      { sourceField: 'Type', targetField: 'asset_type', required: true },
      { sourceField: 'Due', targetField: 'expected_checkin_date', required: false },
    ];
    const ok = await mapper.mapRecord({ rowNumber: 1, raw: { Name: 'A', Type: 'server', Due: '2030-06-30' } } as any, mapping);
    expect(ok.errors).toHaveLength(0);
    expect(ok.mapped.expected_checkin_date).toBe('2030-06-30T00:00:00.000Z');
    const bad = await mapper.mapRecord({ rowNumber: 2, raw: { Name: 'A', Type: 'server', Due: 'soon' } } as any, mapping);
    expect(bad.errors.some((e) => e.field === 'expected_checkin_date')).toBe(true);
  });
});
