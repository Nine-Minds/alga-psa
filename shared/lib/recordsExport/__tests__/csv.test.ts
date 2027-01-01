import { describe, expect, it } from 'vitest';
import { csvField, csvLine } from '../csv';

describe('csvField', () => {
  it('keeps a formula from running and leaves numbers and phone numbers alone', () => {
    for (const formula of ['=1+1', '+cmd|calc', '-2+SUM(A1)', '@SUM(A1)', '\tx']) expect(csvField(formula)).toBe(`'${formula}`);
    for (const plain of ['-12.50', '+1 (555) 010-9999', '-3', 'a=b']) expect(csvField(plain)).toBe(plain);
  });

  it('quotes what would break a row', () => {
    expect(csvLine(['a,b', 'say "hi"', 'two\nlines', null, undefined, 0, false])).toBe('"a,b","say ""hi""","two\nlines",,,0,false');
  });
});
