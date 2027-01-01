/**
 * The Equipment field type (S41 / F065): a reference to one requestable item, validated as data.
 */
import { describe, expect, it } from 'vitest';
import { getFieldType } from './registry';
import { describeFieldValidationIssue, validateFieldValue } from './validation';
import { formatEquipmentRef, parseEquipmentRef } from './equipmentRef';

const ASSET_ID = '5d7f4d3e-3c1b-4a8e-9a53-2f6a7d9b1c01';

describe('equipment reference', () => {
  it('round-trips an asset and a product', () => {
    expect(parseEquipmentRef(`asset:${ASSET_ID}`)).toEqual({ kind: 'asset', id: ASSET_ID });
    expect(parseEquipmentRef(formatEquipmentRef({ kind: 'product', id: ASSET_ID }))).toEqual({
      kind: 'product',
      id: ASSET_ID,
    });
  });

  it('refuses anything that is not a well-formed reference', () => {
    for (const bad of ['', 'asset:', `license:${ASSET_ID}`, ASSET_ID, 'asset:not-a-uuid', null, 7]) {
      expect(parseEquipmentRef(bad)).toBeNull();
    }
  });
});

describe('equipment field type', () => {
  it('is an input that stores one string and has no author options or default', () => {
    const definition = getFieldType('equipment');
    expect(definition).toMatchObject({
      kind: 'input',
      valueShape: 'string',
      control: 'equipment',
      supportsOptions: false,
      supportsDefaultValue: false,
    });
  });

  it('treats a blank answer as no answer and demands one only when required', () => {
    expect(getFieldType('equipment')!.isEmpty('  ')).toBe(true);
    expect(validateFieldValue({ type: 'equipment', value: '', required: true })).toEqual({
      rule: 'required',
    });
    expect(validateFieldValue({ type: 'equipment', value: '' })).toBeNull();
  });

  it('accepts a reference and rejects a made-up answer', () => {
    expect(validateFieldValue({ type: 'equipment', value: `asset:${ASSET_ID}` })).toBeNull();
    const issue = validateFieldValue({ type: 'equipment', value: 'laptop' });
    expect(issue).toMatchObject({ rule: 'type' });
  });

  it('reads an answer back as the item name, never the reference', () => {
    const ref = `asset:${ASSET_ID}`;
    expect(getFieldType('equipment')!.format(ref, [{ value: ref, label: 'Latitude 5440' }])).toBe(
      'Latitude 5440'
    );
  });

  it('words an unavailable item for the server', () => {
    expect(describeFieldValidationIssue({ rule: 'equipment' }, 'Laptop')).toBe(
      '"Laptop" is not available to request'
    );
  });
});
