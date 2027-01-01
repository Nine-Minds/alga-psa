/**
 * Builds `.tar.zst` test bundles from raw tar headers and hand-written zstd
 * frames. Large filler is stored as RLE blocks, so a fixture that expands to
 * hundreds of MiB is a few KiB and never exists expanded in the test process.
 */

export type Segment = Buffer | { fill: number; length: number };

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
const MAX_BLOCK = 128 * 1024;

/** A frame with no content size and no checksum, like `tar | zstd` output. */
export function zstdFrame(segments: Segment[], windowLog = 17): Buffer {
  const out: Buffer[] = [ZSTD_MAGIC, Buffer.from([0x00, (windowLog - 10) << 3])];
  const block = (type: 0 | 1, size: number, body: Buffer, last = false) => {
    const header = Buffer.alloc(3);
    header.writeUIntLE((size << 3) | (type << 1) | (last ? 1 : 0), 0, 3);
    out.push(header, body);
  };
  for (const segment of segments) {
    const length = segment.length;
    for (let offset = 0; offset < length; offset += MAX_BLOCK) {
      const size = Math.min(MAX_BLOCK, length - offset);
      if (Buffer.isBuffer(segment)) block(0, size, segment.subarray(offset, offset + size));
      else block(1, size, Buffer.from([segment.fill]));
    }
  }
  block(0, 0, Buffer.alloc(0), true);
  return Buffer.concat(out);
}

export function tarHeader(name: string, size: number, type = '0'): Buffer {
  const header = Buffer.alloc(512);
  header.write(name, 0, 100);
  header.write('0000644\0', 100);
  header.write('0000000\0', 108);
  header.write('0000000\0', 116);
  header.write(`${size.toString(8).padStart(11, '0')} `, 124);
  header.write('00000000000 ', 136);
  header.write(type, 156);
  header.write('ustar\u000000', 257);
  header.fill(0x20, 148, 156);
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148);
  return header;
}

const padding = (size: number) => Buffer.alloc((512 - (size % 512)) % 512);

export function tarEntry(name: string, content: string | Buffer = '', type = '0'): Buffer {
  const body = Buffer.from(content);
  return Buffer.concat([tarHeader(name, body.length, type), body, padding(body.length)]);
}

/** An entry of `size` filler bytes. */
export function tarFiller(name: string, size: number, fill = 0): Segment[] {
  return [tarHeader(name, size), { fill, length: size }, padding(size)];
}

export const TAR_END = Buffer.alloc(1024);

export function bundle(...parts: Array<Segment | Segment[]>): Buffer {
  return zstdFrame([...parts.flat(), TAR_END]);
}

export const MANIFEST = JSON.stringify({ name: 'fixture-ext', publisher: 'acme', version: '1.0.0', runtime: 'wasm-js@1' });
