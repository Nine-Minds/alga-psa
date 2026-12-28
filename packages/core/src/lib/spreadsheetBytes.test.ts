import { describe, expect, it } from 'vitest';
import { decodeSpreadsheetBytes, type CsvEncoding } from './csvFile';
import { parseCSV } from './csvParser';
import { parseCSV as parseServerCSV } from '../../../../server/src/lib/utils/csvParser';

const text = 'Name;Ort\r\nMüller, Groß;Köln, Bär\r\n';
const utf16 = Buffer.from(text, 'utf16le');

describe('spreadsheet byte decoding', () => {
  it.each<[CsvEncoding, boolean, Uint8Array]>([
    ['utf-8', false, Buffer.from(text)],
    ['utf-8', false, Buffer.from('\uFEFF' + text)],
    ['utf-16le', false, Buffer.concat([Buffer.from([255, 254]), utf16])],
    ['utf-16be', false, Buffer.concat([Buffer.from([254, 255]), Buffer.from(utf16).swap16()])],
    ['windows-1252', true, Buffer.from(text, 'latin1')],
    ['utf-16le', true, utf16],
    ['utf-16be', true, Buffer.from(utf16).swap16()],
  ])('reads %s (assumed %s)', (encoding, assumed, bytes) => {
    expect(decodeSpreadsheetBytes(bytes)).toEqual({ text, encoding, assumed });
  });

  it('reads ASCII as UTF-8 without an assumption', () => {
    expect(decodeSpreadsheetBytes(Buffer.from('Name;City\nA;B'))).toEqual({
      text: 'Name;City\nA;B', encoding: 'utf-8', assumed: false,
    });
  });

  it('uses Windows-1252 mappings for the euro sign and smart quotes', () => {
    expect(decodeSpreadsheetBytes(Uint8Array.of(0x80, 0x93, 0x94))).toEqual({
      text: '€“”', encoding: 'windows-1252', assumed: true,
    });
  });

  it.each([
    ['marked UTF-8', Buffer.from([0xef, 0xbb, 0xbf, 0xc3])],
    ['marked UTF-16LE', Buffer.concat([Buffer.from([0xff, 0xfe]), utf16.subarray(0, -1)])],
    ['marked UTF-16BE', Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(utf16).swap16().subarray(0, -1)])],
    ['heuristic UTF-16LE', Buffer.from('Name;City\nA;B', 'utf16le').subarray(0, -1)],
  ])('rejects malformed %s as an encoding error', (_label, bytes) => {
    expect(() => decodeSpreadsheetBytes(bytes)).toThrow(expect.objectContaining({ code: 'encoding' }));
  });
});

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
