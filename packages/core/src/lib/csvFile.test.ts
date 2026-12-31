import { describe, expect, it } from 'vitest';
import {
  CsvDecoder, CsvEncodingSniffer, CsvReadError, csvReadErrorCopy, decodeCsvBytes, detectCsvDelimiter, readCsvFile, type CsvEncoding,
} from './csvFile';
import { parseCSV } from './csvParser';

/** Real bytes, written the way each program writes them. */
const windows1252 = (text: string): Uint8Array => Uint8Array.from([...text].map((char) => (char === '€' ? 0x80 : char.charCodeAt(0))));
const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);
const withMark = (mark: number[], bytes: Uint8Array): Uint8Array => Uint8Array.from([...mark, ...bytes]);
const utf16 = (text: string, littleEndian: boolean): Uint8Array => {
  const bytes = new Uint8Array(text.length * 2);
  const view = new DataView(bytes.buffer);
  [...text].forEach((char, index) => view.setUint16(index * 2, char.charCodeAt(0), littleEndian));
  return withMark(littleEndian ? [0xff, 0xfe] : [0xfe, 0xff], bytes);
};
const sniff = (bytes: Uint8Array, chunkSize: number): CsvEncoding => {
  const sniffer = new CsvEncodingSniffer();
  for (let at = 0; at < bytes.length; at += chunkSize) sniffer.push(bytes.subarray(at, at + chunkSize));
  return sniffer.finish();
};
const failure = (read: () => unknown): Pick<CsvReadError, 'code' | 'detail'> => {
  try {
    read();
  } catch (error) {
    if (error instanceof CsvReadError) return { code: error.code, detail: error.detail };
    throw error;
  }
  throw new Error('The file was read');
};

const GERMAN = 'Name;Straße;Umsatz\r\nMüller GmbH;Königstraße 5;1.234,56 €\r\nGroß & Söhne;Ährenweg 1;12,50 €\r\n';
const GERMAN_ROWS = [['Müller GmbH', 'Königstraße 5', '1.234,56 €'], ['Groß & Söhne', 'Ährenweg 1', '12,50 €']];

describe('readCsvFile', () => {
  it('reads what Excel in Germany saves: Windows-1252 with semicolons', () => {
    expect(readCsvFile(windows1252(GERMAN))).toEqual({
      headers: ['Name', 'Straße', 'Umsatz'],
      rows: GERMAN_ROWS,
      rowNumbers: [2, 3],
      unevenRows: [],
      format: { encoding: 'windows-1252', delimiter: ';', decimalMark: 'comma' },
      detected: { encoding: 'windows-1252', delimiter: ';' },
    });
  });

  it.each([
    ['UTF-8', utf8(GERMAN), 'utf-8'],
    ['UTF-8 with a byte order mark', withMark([0xef, 0xbb, 0xbf], utf8(GERMAN)), 'utf-8'],
    ['UTF-16 little endian', utf16(GERMAN, true), 'utf-16le'],
    ['UTF-16 big endian', utf16(GERMAN, false), 'utf-16be'],
  ])('reads %s and drops the mark', (_name, bytes, encoding) => {
    const file = readCsvFile(bytes);
    expect(file.format.encoding).toBe(encoding);
    expect(file.headers).toEqual(['Name', 'Straße', 'Umsatz']);
    expect(file.rows).toEqual(GERMAN_ROWS);
  });

  it('accepts an ArrayBuffer, as a browser file gives it', () => {
    const bytes = windows1252(GERMAN);
    expect(readCsvFile(bytes.buffer as ArrayBuffer).rows).toEqual(GERMAN_ROWS);
  });

  it('reads tabs, and keeps separators and line breaks inside quotes', () => {
    const file = readCsvFile(utf8('name\tnote\n"a\tb"\t"one\ntwo"\n"c, d; e"\tx\n'));
    expect(file.format).toEqual({ encoding: 'utf-8', delimiter: '\t', decimalMark: 'point' });
    expect(file.rows).toEqual([['a\tb', 'one\ntwo'], ['c, d; e', 'x']]);
    expect(file.rowNumbers).toEqual([2, 3]);
  });

  it('gives existing comma and UTF-8 files the result they had', () => {
    const files = [
      'name,email\nAlice,alice@acme.test\n',
      'name, email\r\n Alice , alice@acme.test\r\n\r\nBob,"b,ob@acme.test"',
      'name,tags,notes\nAcme,"a, b","He said ""hello"""\nZoë,,"  kept  "\n,,\n',
      'name,locations\nAda,Warehouse; Head office\nBen,Lab;Desk;Van\n',
      'only\none\ntwo\n',
    ];
    for (const text of files) {
      const file = readCsvFile(utf8(text));
      expect([file.headers, ...file.rows], text).toEqual(parseCSV(text));
      expect(file.unevenRows).toEqual([]);
      expect(file.format, text).toEqual({ encoding: 'utf-8', delimiter: ',', decimalMark: 'point' });
    }
  });

  it('lists rows with the wrong number of columns, leaves them out, and numbers the others as the file does', () => {
    const file = readCsvFile(utf8('a;b;c\n1;2;3\n\n4;5\n6;7;8;9\n;;\n"x\ny";2;3\n'));
    expect(file.rows).toEqual([['1', '2', '3'], ['x\ny', '2', '3']]);
    expect(file.rowNumbers).toEqual([2, 7]);
    expect(file.unevenRows).toEqual([{ row: 4, found: 2, expected: 3 }, { row: 5, found: 4, expected: 3 }]);
  });

  it('uses what the user chose, and still says what it detected', () => {
    const file = readCsvFile(windows1252('a;b,c;d\nä;1,2;3\n'), { format: { delimiter: ',', encoding: 'windows-1252' } });
    expect(file.headers).toEqual(['a;b', 'c;d']);
    expect(file.format).toEqual({ encoding: 'windows-1252', delimiter: ',', decimalMark: 'point' });
    expect(file.detected).toEqual({ encoding: 'windows-1252', delimiter: ';' });
    expect(readCsvFile(utf8('a,b\n1,2'), { format: { decimalMark: 'comma' } }).format.decimalMark).toBe('comma');
  });

  it('reads rows that end with a lone carriage return', () => {
    expect(readCsvFile(utf8('a;b\r1;2\r3;4')).rows).toEqual([['1', '2'], ['3', '4']]);
  });

  it('can keep a quote inside a cell as text', () => {
    const text = 'product,quantity\nCable 6",5\n"Say ""hi""",1\n';
    expect(failure(() => readCsvFile(utf8(text)))).toEqual({ code: 'unclosed_quote', detail: { row: 2 } });
    expect(readCsvFile(utf8(text), { literalInnerQuotes: true }).rows).toEqual([['Cable 6"', '5'], ['Say "hi"', '1']]);
  });

  describe('says what is wrong', () => {
    it.each([
      ['nothing in it', '', { code: 'empty', detail: {} }],
      ['only blank lines', ' \r\n\r\n', { code: 'empty', detail: {} }],
      ['only a header row', 'a;b\n', { code: 'empty', detail: {} }],
      ['no column names', ';;\n;;\n', { code: 'no_header', detail: {} }],
      ['an unclosed quote', 'a,b\n1,2\n\n3,"four\n5,6\n', { code: 'unclosed_quote', detail: { row: 4 } }],
    ])('%s', (_name, text, expected) => {
      expect(failure(() => readCsvFile(utf8(text)))).toEqual(expected);
    });

    it('an encoding it does not know', () => {
      const encoding = { code: 'encoding', detail: {} };
      expect(failure(() => readCsvFile(utf16('a;b\n1;2\n', true).subarray(2)))).toEqual(encoding); // UTF-16 without its mark
      expect(failure(() => readCsvFile(Uint8Array.from([0x61, 0x3b, 0x81, 0x0a, 0x62, 0x3b, 0x63])))).toEqual(encoding);
      expect(failure(() => readCsvFile(withMark([0xef, 0xbb, 0xbf], windows1252('a;ü\n1;2'))))).toEqual(encoding);
      expect(failure(() => readCsvFile(windows1252('a;ü\n1;2'), { format: { encoding: 'utf-8' } }))).toEqual(encoding);
      expect(failure(() => readCsvFile(Uint8Array.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x06, 0x00, 0xe4])))).toEqual(encoding);
    });

    it('in words, with a key for translation', () => {
      const error = new CsvReadError('column_count', { row: 7, found: 5, expected: 4 });
      expect(error.message).toBe('Row 7 has the wrong number of columns: 5 instead of 4.');
      expect(csvReadErrorCopy(error.code, error.detail)).toEqual({
        key: 'csvFile.errors.columnCount', defaultValue: 'Row {{row}} has the wrong number of columns: {{found}} instead of {{expected}}.', params: error.detail,
      });
    });
  });

  it('tolerates a stray zero byte in UTF-8, which the imports drop', () => {
    expect(readCsvFile(utf8('name,note\nAcme,a\u0000b and some more text\n')).rows).toEqual([['Acme', 'a\u0000b and some more text']]);
  });
});

describe('CsvEncodingSniffer', () => {
  const late = `name;city\n${'Acme;Berlin\n'.repeat(7000)}Müller;Köln\n`;

  it.each([1, 7, 64 * 1024])('checks the whole file in pieces of %i bytes', (size) => {
    expect(late.indexOf('ü')).toBeGreaterThan(64 * 1024);
    expect(sniff(windows1252(late), size)).toBe('windows-1252');
    expect(sniff(utf8(late), size)).toBe('utf-8');
    expect(sniff(utf16(GERMAN, true), size)).toBe('utf-16le');
    expect(sniff(utf16(GERMAN, false), size)).toBe('utf-16be');
  });

  it('reads the late umlaut correctly', () => {
    const { rows } = readCsvFile(windows1252(late));
    expect(rows.at(-1)).toEqual(['Müller', 'Köln']);
  });

  it('refuses UTF-8 that stops in the middle of a character after its mark, and very short files are fine', () => {
    expect(() => sniff(Uint8Array.from([0xef, 0xbb, 0xbf, 0xc3]), 2)).toThrow(CsvReadError);
    expect(sniff(utf8('a'), 1)).toBe('utf-8');
    expect(sniff(windows1252('ü'), 1)).toBe('windows-1252');
    expect(sniff(new Uint8Array(), 1)).toBe('utf-8');
  });
});

describe('CsvDecoder', () => {
  it('decodes characters that are split between pieces', () => {
    const bytes = utf8('\uFEFFMüller €');
    const decoder = new CsvDecoder('utf-8');
    let text = '';
    for (const byte of bytes) text += decoder.decode(Uint8Array.of(byte));
    expect(text + decoder.decode()).toBe('Müller €');
    expect(decodeCsvBytes(bytes)).toEqual({ text: 'Müller €', encoding: 'utf-8' });
  });
});

describe('detectCsvDelimiter', () => {
  it.each([
    ['a,b\n1,2\n', ','],
    ['a;b\n1,5;2,5\n', ';'],
    ['a\tb\n1\t2\n', '\t'],
    ['a\n1\n', ','],
    ['', ','],
    ['name,tags\nAcme,x;y;z\nBeta,x;y;z\n', ','],
    ['Name;Ort, Land;Tel\nA;B;1\nC;D, E;2\n', ';'],
    ['"a;b;c;d",x\n"1;2;3;4",y\n', ','],
    ['name;size\nCable 6";1\nTV 50";2\n', ';'],
    ['a;b', ';'],
    ['a|b\n1|2\n', ','],
    ['a;b\r1,5;2,5\r', ';'],
    [',,\na;b;c\n1;2;3\n', ';'],
    [',,\r\n'.repeat(60) + 'a;b;c\r\n1;2;3\r\n', ';'],
    [';;\n;;\n', ';'],
    [';;', ';'],
  ])('%j', (text, expected) => {
    expect(detectCsvDelimiter(text)).toBe(expected);
  });

  it('recognizes a pipe only when asked to', () => {
    expect(detectCsvDelimiter('a|b\n1|2\n', [',', ';', '\t', '|'])).toBe('|');
  });
});
