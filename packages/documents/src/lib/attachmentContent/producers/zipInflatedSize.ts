import { createInflateRaw } from 'node:zlib';
import { ProducerUnreadable } from '../types';

const EOCD_SIG = 0x06054b50;
const CEN_SIG = 0x02014b50;
const LOC_SIG = 0x04034b50;

/**
 * Inflates every entry of a ZIP into a byte counter (the output is discarded) and aborts as soon as the
 * running total passes `maxBytes`. The sizes declared in the central directory are only a fast pre-check:
 * the cap is enforced on the bytes actually produced, so a lying header cannot get past it.
 *
 * Throws ProducerUnreadable('too_large') over the cap, ProducerUnreadable('unreadable_docx') for a malformed zip.
 */
export async function assertZipInflatedWithin(zip: Buffer, maxBytes: number): Promise<void> {
  const bad = (why: string) => new ProducerUnreadable('unreadable_docx', `not a readable DOCX (${why})`);
  const tooLarge = () => new ProducerUnreadable('too_large', `uncompressed content exceeds ${Math.round(maxBytes / (1024 * 1024))} MiB`);

  let eocd = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 22 - 0xffff); i--) {
    if (zip.readUInt32LE(i) === EOCD_SIG) { eocd = i; break; }
  }
  if (eocd < 0) throw bad('no end-of-central-directory record');
  const count = zip.readUInt16LE(eocd + 10);
  let pos = zip.readUInt32LE(eocd + 16);
  if (count === 0xffff || pos === 0xffffffff) throw bad('zip64 is not supported');

  let declared = 0;
  let produced = 0;
  for (let n = 0; n < count; n++) {
    if (pos + 46 > zip.length || zip.readUInt32LE(pos) !== CEN_SIG) throw bad('corrupt central directory');
    const method = zip.readUInt16LE(pos + 10);
    const compSize = zip.readUInt32LE(pos + 20);
    const uncompSize = zip.readUInt32LE(pos + 24);
    const nameLen = zip.readUInt16LE(pos + 28);
    const extraLen = zip.readUInt16LE(pos + 30);
    const commentLen = zip.readUInt16LE(pos + 32);
    const local = zip.readUInt32LE(pos + 42);
    pos += 46 + nameLen + extraLen + commentLen;

    declared += uncompSize;
    if (declared > maxBytes) throw tooLarge();
    if (compSize === 0xffffffff || uncompSize === 0xffffffff || local === 0xffffffff) throw bad('zip64 is not supported');
    if (local + 30 > zip.length || zip.readUInt32LE(local) !== LOC_SIG) throw bad('corrupt local header');
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const data = zip.subarray(start, start + compSize);
    if (data.length !== compSize) throw bad('truncated entry');

    if (method === 0) {
      produced += compSize;
      if (produced > maxBytes) throw tooLarge();
    } else if (method === 8) {
      produced = await new Promise<number>((resolve, reject) => {
        const inflate = createInflateRaw();
        let total = produced;
        inflate.on('data', (chunk: Buffer) => {
          total += chunk.length;
          if (total > maxBytes) {
            inflate.destroy();
            reject(tooLarge());
          }
        });
        inflate.on('end', () => resolve(total));
        inflate.on('error', (e) => reject(bad(e.message)));
        inflate.end(data);
      });
    } else {
      throw bad(`unsupported compression method ${method}`);
    }
  }
}
