import { describe, expect, it } from 'vitest';
import { detectDelimitedColumns, parseCSV } from '../../../../../packages/core/src/lib/csvParser';
import { detectDelimitedColumns as detectServerColumns, parseCSV as parseServerCSV } from '@/lib/utils/csvParser';

describe.each([['core', parseCSV], ['server', parseServerCSV]] as const)('%s CSV parser', (_name, parse) => {
  it.each([',', ';', '\t'])('detects %j around quoted values', (separator) => {
    const csv = ['Name', 'Note'].join(separator) + '\r\n'
      + ['Acme', '"A; B, C\t and ""quotes""\r\nnext line"'].join(separator);
    expect(parse(csv)).toEqual([['Name', 'Note'], ['Acme', 'A; B, C\t and "quotes"\r\nnext line']]);
  });

  it('preserves the comma format on a tie and honors an override', () => {
    const csv = 'name,note;tag\nAcme,text;one';
    expect(parse(csv, { header: true })).toEqual([{ name: 'Acme', 'note;tag': 'text;one' }]);
    expect(parse(csv, { delimiter: ';' })).toEqual([['name,note', 'tag'], ['Acme,text', 'one']]);
  });

  it('keeps existing trimming and empty-row behavior', () => {
    expect(parse(' names, note\n\n ACME , " padded; text "\n  ,  \n')).toEqual([
      ['names', 'note'], ['ACME', '  padded; text '],
    ]);
  });

  it('recognizes semicolons in records made entirely of separators', () => {
    expect(parse(';;\n;;\n')).toEqual([]);
    expect(parse('";;"\nAcme\n')).toEqual([[';;'], ['Acme']]);
  });
});

describe.each([['core', detectDelimitedColumns], ['server', detectServerColumns]] as const)('%s delimiter detection', (_name, detect) => {
  it.each([',,\na;b;c\n1;2;3\n', ';;\n;;\n'])('lets records with content decide over separator-only ones in %j', (text) => {
    expect(detect(text, [',', ';', '\t'])).toBe(';');
  });
});
