import { describe, expect, it } from 'vitest';
import { readCsvDecimal, readDayFirstDate } from './csvValues';

describe('readCsvDecimal', () => {
  it.each([
    ['12,50', '12.50'], ['1.234,56', '1234.56'], ['1.234.567,8', '1234567.8'], ['1.234.567', '1234567'], [',5', '0.5'], ['-1,5', '-1.5'],
    ['1234', '1234'], ['3.10', '3.10'], ['0.5', '0.5'], ['0.125', '0.125'], ['1234.567', '1234.567'], [' 7 ', '7'], ['1234,567', '1234.567'],
  ])('reads %s with a decimal comma as %s', (text, canonical) => {
    expect(readCsvDecimal(text, 'comma')).toEqual({ ok: true, canonical });
  });

  it.each(['1.234', '999.000', '-1.234'])('does not guess whether %s means thousands', (text) => {
    expect(readCsvDecimal(text, 'comma')).toEqual({ ok: false, reason: 'ambiguous' });
  });

  it.each(['1,234.56', '1.23,4', '0.123,45', '12,', 'abc', '', '1 234,5', '12,50 €'])('refuses %j', (text) => {
    expect(readCsvDecimal(text, 'comma')).toEqual({ ok: false, reason: 'invalid' });
  });

  it('leaves files with a decimal point to the import', () => {
    for (const text of ['1,234.56', '1,500', 'abc', '1.234']) expect(readCsvDecimal(` ${text} `, 'point')).toEqual({ ok: true, canonical: text });
  });
});

describe('readDayFirstDate', () => {
  it.each([
    ['24.12.2026', '2026-12-24'], ['3.4.2026', '2026-04-03'], ['03.04.26', '2026-04-03'], ['3. 4. 2026', '2026-04-03'], ['01.02.98', '1998-02-01'],
    ['24.12.2026 9:30', '2026-12-24T09:30:00'], ['24.12.2026, 23:59:58', '2026-12-24T23:59:58'],
  ])('reads %s as %s', (text, date) => {
    expect(readDayFirstDate(text)).toBe(date);
  });

  it('says when the day does not exist, and when it is no such date', () => {
    for (const text of ['31.02.2026', '04.25.2026', '0.1.2026', '24.12.2026 25:00']) expect(readDayFirstDate(text), text).toBeNull();
    for (const text of ['2026-12-24', '12/24/2026', '24.12', '1.234', '2026.12.24', '']) expect(readDayFirstDate(text), text).toBeUndefined();
  });
});
