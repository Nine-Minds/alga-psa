// @vitest-environment node

/**
 * The report CSVs carry text a customer typed — a CSAT comment, a write-off reason, a client name —
 * and Excel and Google Sheets run a cell that opens with =, +, -, @, tab or CR as a formula. These
 * pin the guard in the one escaper every report CSV goes through, and pin that it leaves a number
 * alone, because a negative margin has to stay summable.
 */

import { describe, expect, it } from 'vitest';
import { csvCell, csvLine, toCsv } from './csv';

describe('csvCell formula guard', () => {
  it.each([
    ['equals', '=1+1', "'=1+1"],
    ['plus', '+1+1', "'+1+1"],
    ['at', '@SUM(A1)', "'@SUM(A1)"],
    ['minus on text', '-- resolved overnight', "'-- resolved overnight"],
  ])('neutralises a leading %s', (_name, value, expected) => {
    expect(csvCell(value)).toBe(expected);
  });

  it('neutralises a leading tab or carriage return, which Excel also evaluates', () => {
    expect(csvCell('\t=1+1')).toBe("'\t=1+1");
    // The CR still forces quoting, so the row cannot break either.
    expect(csvCell('\r=1+1')).toBe('"\'\r=1+1"');
  });

  it('quotes and guards together, so a formula with a comma stays one text cell', () => {
    expect(csvCell('=HYPERLINK("http://evil","click")')).toBe(
      '"\'=HYPERLINK(""http://evil"",""click"")"',
    );
  });

  it('leaves a number alone — a negative margin must stay a number the reader can sum', () => {
    expect(csvCell(-5000)).toBe('-5000');
    expect(csvCell(-12.5)).toBe('-12.5');
    // Numeric-looking text is neutralized unless the report declares its column numeric.
    expect(csvCell('-4000')).toBe("'-4000");
    expect(csvCell('+0.5')).toBe("'+0.5");
    expect(csvCell('-1e3')).toBe("'-1e3");
  });

  it('leaves ordinary text and blanks as they were', () => {
    expect(csvCell('Took a while, but fixed')).toBe('"Took a while, but fixed"');
    expect(csvCell('dorothy@oz.example')).toBe('dorothy@oz.example');
    expect(csvCell(null)).toBe('');
    expect(csvCell(undefined)).toBe('');
  });

  it('guards every cell of a row and of a whole document', () => {
    expect(csvLine(['=cmd|calc', 'ok'])).toBe("'=cmd|calc,ok");
    expect(
      toCsv({
        filename: 'csat',
        sections: [{ title: 'Recent Responses', headers: ['Rating', 'Comment'], rows: [[2, '=1+1']] }],
      }),
    ).toBe("Recent Responses\nRating,Comment\n2,'=1+1");
  });
});
