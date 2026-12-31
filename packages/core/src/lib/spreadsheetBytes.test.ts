import { describe, expect, it } from 'vitest';
import { decodeSpreadsheetBytes, type CsvEncoding } from './csvFile';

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
