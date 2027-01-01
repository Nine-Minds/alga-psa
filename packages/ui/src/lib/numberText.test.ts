import { describe, expect, it } from 'vitest';
import { numberToText, textToNumber } from './numberText';

describe('numberToText and textToNumber', () => {
  it('reads every number back exactly', () => {
    for (const value of [0, -5, 0.1, 8.875, 0.0000001, 123456.789012, 1500]) {
      expect(textToNumber(numberToText(value))).toBe(value);
    }
    expect(numberToText(0.0000001)).toBe('0.0000001');
    expect(numberToText(1500)).toBe('1500');
  });

  it('keeps "no value" apart from 0', () => {
    for (const value of [undefined, null, NaN]) expect(numberToText(value)).toBe('');
    for (const text of ['', '  ', null, undefined, 'abc']) expect(textToNumber(text)).toBeUndefined();
    expect(textToNumber('0')).toBe(0);
    expect(textToNumber('8.8750')).toBe(8.875);
  });
});
