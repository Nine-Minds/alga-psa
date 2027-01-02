import { createInflateRaw } from 'node:zlib';
import { ProducerUnreadable } from '../types';

const EOCD_SIG = 0x06054b50;
const CEN_SIG = 0x02014b50;
const LOC_SIG = 0x04034b50;

const MIB = 1024 * 1024;
const isXmlPart = (name: string) => /\.(xml|rels)$/i.test(name);

/**
 * Inflates every entry of a ZIP into a byte counter (the output is discarded) and aborts as soon as a running
 * total passes a cap: `maxBytes` for all entries, `maxXmlBytes` for the XML parts alone (word/*.xml and every other
 * .xml / .rels entry; the parser's memory grows with those, not with media). The sizes declared in the central
 * directory are only a fast pre-check: both caps are enforced on the bytes actually produced, so a lying header
 * cannot get past them.
 *
 * The central directory is walked the way jszip reads it: from the offset in the end record, entry after entry, for as
 * long as the 4-byte signature is a central-directory header. The entry count in the end record is never trusted
 * to bound the walk; it must equal the number of entries found, and the walk must end inside the buffer at or before
 * the end record, otherwise the file is refused (a parser that reads more entries than the count says would see
 * entries this check never inflated).
 *
 * Throws ProducerUnreadable('too_large') over either cap, ProducerUnreadable('unreadable_docx') for a malformed zip.
 */
export async function assertZipInflatedWithin(zip: Buffer, maxBytes: number, maxXmlBytes: number = maxBytes): Promise<void> {
  const bad = (why: string) => new ProducerUnreadable('unreadable_docx', `not a readable DOCX (${why})`);
  const tooLarge = (cap: number, what: string) => new ProducerUnreadable('too_large', `uncompressed ${what} exceeds ${Math.round(cap / MIB)} MiB`);

  let eocd = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 22 - 0xffff); i--) {
    if (zip.readUInt32LE(i) === EOCD_SIG) { eocd = i; break; }
  }
  if (eocd < 0) throw bad('no end-of-central-directory record');
  const count = zip.readUInt16LE(eocd + 10);
  let pos = zip.readUInt32LE(eocd + 16);
  if (count === 0xffff || pos === 0xffffffff) throw bad('zip64 is not supported');

  // Pass 1: headers only. Nothing is inflated until the whole directory has been read and the count has been checked.
  interface Entry { method: number; compSize: number; uncompSize: number; local: number; xml: boolean }
  const entries: Entry[] = [];
  while (pos + 4 <= eocd && zip.readUInt32LE(pos) === CEN_SIG) {
    if (pos + 46 > eocd) throw bad('corrupt central directory');
    const nameLen = zip.readUInt16LE(pos + 28);
    const extraLen = zip.readUInt16LE(pos + 30);
    const commentLen = zip.readUInt16LE(pos + 32);
    const next = pos + 46 + nameLen + extraLen + commentLen;
    if (next > eocd) throw bad('corrupt central directory');
    entries.push({
      method: zip.readUInt16LE(pos + 10),
      compSize: zip.readUInt32LE(pos + 20),
      uncompSize: zip.readUInt32LE(pos + 24),
      local: zip.readUInt32LE(pos + 42),
      xml: isXmlPart(zip.toString('latin1', pos + 46, pos + 46 + nameLen)),
    });
    pos = next;
  }
  if (entries.length !== count) throw bad('corrupt central directory');

  // Pass 2: declared sizes as a fast pre-check, then the bytes actually produced.
  let declared = 0;
  let declaredXml = 0;
  let produced = 0;
  let producedXml = 0;
  for (const { method, compSize, uncompSize, local, xml } of entries) {
    declared += uncompSize;
    if (declared > maxBytes) throw tooLarge(maxBytes, 'content');
    if (xml) {
      declaredXml += uncompSize;
      if (declaredXml > maxXmlBytes) throw tooLarge(maxXmlBytes, 'XML content');
    }
    if (compSize === 0xffffffff || uncompSize === 0xffffffff || local === 0xffffffff) throw bad('zip64 is not supported');
    if (local + 30 > zip.length || zip.readUInt32LE(local) !== LOC_SIG) throw bad('corrupt local header');
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const data = zip.subarray(start, start + compSize);
    if (data.length !== compSize) throw bad('truncated entry');

    let entryBytes: number;
    if (method === 0) {
      entryBytes = compSize;
      if (produced + entryBytes > maxBytes) throw tooLarge(maxBytes, 'content');
      if (xml && producedXml + entryBytes > maxXmlBytes) throw tooLarge(maxXmlBytes, 'XML content');
    } else if (method === 8) {
      entryBytes = await new Promise<number>((resolve, reject) => {
        const inflate = createInflateRaw();
        let total = 0;
        inflate.on('data', (chunk: Buffer) => {
          total += chunk.length;
          if (produced + total > maxBytes) {
            inflate.destroy();
            reject(tooLarge(maxBytes, 'content'));
          } else if (xml && producedXml + total > maxXmlBytes) {
            inflate.destroy();
            reject(tooLarge(maxXmlBytes, 'XML content'));
          }
        });
        inflate.on('end', () => resolve(total));
        inflate.on('error', (e) => reject(bad(e.message)));
        inflate.end(data);
      });
    } else {
      throw bad(`unsupported compression method ${method}`);
    }
    produced += entryBytes;
    if (xml) producedXml += entryBytes;
  }
}
