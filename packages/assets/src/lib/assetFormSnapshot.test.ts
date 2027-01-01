import { describe, expect, it } from 'vitest';
import { assetFormSnapshot, type AssetFormEditableState } from './assetFormSnapshot';

const base: AssetFormEditableState = {
  formData: { name: 'Reception PC', serial_number: '', vendor_id: null },
  customAttributes: {},
  purchaseCostInput: undefined,
  holder: { kind: 'contact', id: '' },
};

const snapshot = (change: Partial<AssetFormEditableState> = {}, loadedRequestable?: boolean) =>
  assetFormSnapshot({ ...base, ...change }, loadedRequestable);

describe('assetFormSnapshot', () => {
  it("treats '', null, undefined and a missing key as the same, at any depth", () => {
    expect(snapshot({ formData: { name: 'Reception PC', serial_number: null, vendor_id: '' } })).toBe(snapshot());
    expect(snapshot({ formData: { name: 'Reception PC' } })).toBe(snapshot());
    expect(snapshot({ customAttributes: { rack: '' } })).toBe(snapshot());
  });

  it('ignores key order', () => {
    expect(snapshot({ customAttributes: { a: 1, b: { c: 2, d: 3 } } }))
      .toBe(snapshot({ customAttributes: { b: { d: 3, c: 2 }, a: 1 } }));
  });

  it('keeps zero, false and array order significant', () => {
    expect(snapshot({ customAttributes: { n: 0 } })).not.toBe(snapshot());
    expect(snapshot({ customAttributes: { flag: false } })).not.toBe(snapshot());
    expect(snapshot({ customAttributes: { list: ['a', 'b'] } }))
      .not.toBe(snapshot({ customAttributes: { list: ['b', 'a'] } }));
  });

  it('compares purchase cost in minor units', () => {
    expect(snapshot({ purchaseCostInput: 12.5 })).toBe(snapshot({ purchaseCostInput: 12.501 }));
    expect(snapshot({ purchaseCostInput: 12.5 })).not.toBe(snapshot({ purchaseCostInput: 12.51 }));
    expect(snapshot({ purchaseCostInput: 0 })).not.toBe(snapshot());
  });

  it('reads an untouched requestable as the loaded value', () => {
    const touched = (requestable: boolean) => ({ formData: { ...base.formData, requestable } });
    expect(snapshot(touched(true), true)).toBe(snapshot({}, true));
    expect(snapshot(touched(false), true)).not.toBe(snapshot({}, true));
    expect(snapshot(touched(false))).toBe(snapshot());
  });

  it('treats a holder without an id as no holder, whatever its kind', () => {
    expect(snapshot({ holder: { kind: 'location', id: '' } })).toBe(snapshot());
    expect(snapshot({ holder: { kind: 'contact', id: 'x' } })).not.toBe(snapshot());
    expect(snapshot({ holder: { kind: 'contact', id: 'x' } }))
      .not.toBe(snapshot({ holder: { kind: 'user', id: 'x' } }));
  });
});
