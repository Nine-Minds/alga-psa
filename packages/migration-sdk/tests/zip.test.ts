import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import AdmZip from 'adm-zip';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { extractZipEntry, readZipDirectory, ZipFileWriter, ZipFormatError } from '../src/zip';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'amp-zip-test-')); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('bounded ZIP I/O', () => {
  it('round-trips stored and deflated entries and is readable by a third-party reader', () => {
    writeFileSync(join(dir, 'plain.bin'), Buffer.from('a'.repeat(50_000)));
    writeFileSync(join(dir, 'random.bin'), Buffer.from(Array.from({ length: 2000 }, (_, i) => (i * 7919) % 251)));
    const out = join(dir, 'out.zip');
    const writer = new ZipFileWriter(out);
    const stored = writer.addFile('data.sqlite', join(dir, 'plain.bin'), 'store');
    const deflated = writer.addFile('attachments/aa/x', join(dir, 'plain.bin'), 'deflate');
    writer.addFile('empty', join(dir, 'empty.bin') && (writeFileSync(join(dir, 'empty.bin'), ''), join(dir, 'empty.bin')), 'deflate');
    writer.finish();
    expect(deflated.compressedSize).toBeLessThan(stored.size);
    const entries = readZipDirectory(out, 10);
    expect(entries.map(entry => entry.name)).toEqual(['data.sqlite', 'attachments/aa/x', 'empty']);
    const extracted = extractZipEntry(out, entries[1], join(dir, 'x.out'), { maxBytes: 1 << 20 });
    expect(extracted.sha256).toBe(stored.sha256);
    expect(readFileSync(join(dir, 'x.out')).length).toBe(50_000);
    expect(new AdmZip(out).getEntries().map(entry => entry.entryName)).toEqual(['data.sqlite', 'attachments/aa/x', 'empty']);
  });

  it('never inflates past the declared size and rejects CRC and entry-count tampering', () => {
    const zip = new AdmZip();
    zip.addFile('bomb', Buffer.alloc(5_000_000));
    const path = join(dir, 'bomb.zip');
    zip.writeZip(path);
    const [entry] = readZipDirectory(path, 10);
    expect(() => extractZipEntry(path, { ...entry, size: 1000 }, join(dir, 'b.out'), { maxBytes: 1 << 20 })).toThrow(ZipFormatError);
    expect(() => extractZipEntry(path, { ...entry, crc32: entry.crc32 ^ 1 }, join(dir, 'c.out'), { maxBytes: 1 << 30 })).toThrow(/CRC/);
    expect(() => extractZipEntry(path, entry, join(dir, 'd.out'), { maxBytes: 10 })).toThrow(/too large/);
    expect(() => readZipDirectory(path, 0)).toThrow(/limit/);
  });
});
