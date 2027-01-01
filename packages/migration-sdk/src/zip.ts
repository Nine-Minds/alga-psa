import { createHash } from 'node:crypto';
import { closeSync, fstatSync, openSync, readSync, writeSync } from 'node:fs';
import { deflateRawSync, inflateRawSync } from 'node:zlib';

/**
 * Minimal, dependency-free ZIP I/O for AMP 2 packages.
 *
 * Reading never inflates more than an entry's declared size (a zip-bomb guard
 * on expanded bytes, not compressed bytes), holds at most one entry in memory,
 * and checks CRC-32 and sizes. Writing copies `data.sqlite` in fixed chunks and
 * compresses one attachment at a time, so a workspace is never resident whole.
 * ZIP64, encryption and multi-disk archives are unsupported on read (sizes
 * always come from the central directory, so data descriptors are tolerated): AMP caps (1 GiB, 50 000 entries) fit in classic ZIP.
 */

const CHUNK = 1024 * 1024;
const MAX_CENTRAL_DIRECTORY_BYTES = 32 * 1024 * 1024;
const FIXED_DOS_TIME = 0;
const FIXED_DOS_DATE = (1 << 5) | 1; // 1980-01-01, deterministic output

export class ZipFormatError extends Error {
  readonly kind: 'structure' | 'limit' | 'hash';

  constructor(message: string, kind: 'structure' | 'limit' | 'hash' = 'structure') {
    super(message);
    this.kind = kind;
    this.name = 'ZipFormatError';
  }
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32Update(crc: number, bytes: Uint8Array): number {
  let c = ~crc >>> 0;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return ~c >>> 0;
}

export interface ZipEntry {
  name: string;
  rawName: Buffer;
  method: number;
  flags: number;
  crc32: number;
  compressedSize: number;
  size: number;
  localOffset: number;
  isDirectory: boolean;
  isSymlink: boolean;
}

function readExact(fd: number, length: number, position: number): Buffer {
  const out = Buffer.alloc(length);
  let done = 0;
  while (done < length) {
    const n = readSync(fd, out, done, length - done, position + done);
    if (n <= 0) throw new ZipFormatError('ZIP file is truncated');
    done += n;
  }
  return out;
}

/** Parse the central directory. Caller applies AMP naming/limit policy. */
export function readZipDirectory(path: string, maxEntries: number): ZipEntry[] {
  const fd = openSync(path, 'r');
  try {
    const total = fstatSync(fd).size;
    if (total < 22) throw new ZipFormatError('ZIP file is too small');
    const tailLength = Math.min(total, 22 + 0xffff);
    const tail = readExact(fd, tailLength, total - tailLength);
    let eocd = -1;
    for (let i = tail.length - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === 0x06054b50 && i + 22 + tail.readUInt16LE(i + 20) === tail.length) { eocd = i; break; }
    }
    if (eocd < 0) throw new ZipFormatError('ZIP end of central directory not found');
    const disk = tail.readUInt16LE(eocd + 4), cdDisk = tail.readUInt16LE(eocd + 6);
    const onDisk = tail.readUInt16LE(eocd + 8), count = tail.readUInt16LE(eocd + 10);
    const cdSize = tail.readUInt32LE(eocd + 12), cdOffset = tail.readUInt32LE(eocd + 16);
    if (disk !== 0 || cdDisk !== 0 || onDisk !== count) throw new ZipFormatError('Multi-disk ZIP archives are not allowed');
    if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) throw new ZipFormatError('ZIP64 archives are not allowed');
    if (count === 0 || count > maxEntries) throw new ZipFormatError('AMP ZIP entry limit exceeded', 'limit');
    if (cdSize > MAX_CENTRAL_DIRECTORY_BYTES || cdOffset + cdSize > total) throw new ZipFormatError('ZIP central directory is invalid');
    const directory = readExact(fd, cdSize, cdOffset);
    const entries: ZipEntry[] = [];
    let offset = 0;
    for (let index = 0; index < count; index++) {
      if (offset + 46 > directory.length || directory.readUInt32LE(offset) !== 0x02014b50) throw new ZipFormatError('ZIP central directory entry is invalid');
      const madeBy = directory.readUInt16LE(offset + 4);
      const flags = directory.readUInt16LE(offset + 8);
      const method = directory.readUInt16LE(offset + 10);
      const crc = directory.readUInt32LE(offset + 16);
      const compressedSize = directory.readUInt32LE(offset + 20);
      const size = directory.readUInt32LE(offset + 24);
      const nameLength = directory.readUInt16LE(offset + 28);
      const extraLength = directory.readUInt16LE(offset + 30);
      const commentLength = directory.readUInt16LE(offset + 32);
      const diskStart = directory.readUInt16LE(offset + 34);
      const externalAttributes = directory.readUInt32LE(offset + 38);
      const localOffset = directory.readUInt32LE(offset + 42);
      const end = offset + 46 + nameLength + extraLength + commentLength;
      if (end > directory.length) throw new ZipFormatError('ZIP central directory entry overruns the directory');
      const rawName = Buffer.from(directory.subarray(offset + 46, offset + 46 + nameLength));
      let name: string;
      try { name = new TextDecoder('utf-8', { fatal: true }).decode(rawName); }
      catch { throw new ZipFormatError('ZIP entry name is not valid UTF-8'); }
      if (diskStart !== 0) throw new ZipFormatError('Multi-disk ZIP archives are not allowed');
      if (compressedSize === 0xffffffff || size === 0xffffffff || localOffset === 0xffffffff) throw new ZipFormatError('ZIP64 entries are not allowed');
      const unixType = madeBy >> 8 === 3 ? (externalAttributes >>> 16) & 0o170000 : 0;
      entries.push({
        name, rawName, method, flags, crc32: crc, compressedSize, size, localOffset,
        isDirectory: name.endsWith('/') || unixType === 0o040000,
        isSymlink: unixType === 0o120000,
      });
      offset = end;
    }
    if (offset !== directory.length) throw new ZipFormatError('ZIP central directory has trailing bytes');
    return entries;
  } finally { closeSync(fd); }
}

export interface ExtractedEntry { size: number; sha256: string }

/**
 * Extract one entry to `destination` (created exclusively, mode 0600) after
 * verifying method, declared size, CRC-32 and SHA-256 of the actual bytes.
 * Inflation is capped at the declared size, so a bomb cannot expand further.
 */
export function extractZipEntry(
  path: string,
  entry: ZipEntry,
  destination: string,
  limits: { maxBytes: number },
): ExtractedEntry {
  if (entry.flags & 0x1 || entry.flags & 0x40) throw new ZipFormatError(`ZIP entry is encrypted: ${entry.name}`);
  if (entry.method !== 0 && entry.method !== 8) throw new ZipFormatError(`Unsupported ZIP compression: ${entry.name}`);
  if (entry.size > limits.maxBytes) throw new ZipFormatError(`AMP ZIP entry is too large: ${entry.name}`, 'limit');
  if (entry.method === 0 && entry.compressedSize !== entry.size) throw new ZipFormatError(`ZIP stored entry size mismatch: ${entry.name}`);
  const source = openSync(path, 'r');
  let target: number | undefined;
  try {
    const total = fstatSync(source).size;
    const local = readExact(source, 30, entry.localOffset);
    if (local.readUInt32LE(0) !== 0x04034b50) throw new ZipFormatError(`ZIP local header is invalid: ${entry.name}`);
    const nameLength = local.readUInt16LE(26), extraLength = local.readUInt16LE(28);
    const localName = readExact(source, nameLength, entry.localOffset + 30);
    if (!localName.equals(entry.rawName)) throw new ZipFormatError(`ZIP local and central names differ: ${entry.name}`);
    const dataStart = entry.localOffset + 30 + nameLength + extraLength;
    if (dataStart + entry.compressedSize > total) throw new ZipFormatError(`ZIP entry data is truncated: ${entry.name}`);
    const hash = createHash('sha256');
    let crc = 0;
    let written = 0;
    target = openSync(destination, 'wx', 0o600);
    const emit = (bytes: Buffer) => {
      written += bytes.length;
      if (written > entry.size) throw new ZipFormatError(`ZIP entry expands beyond its declared size: ${entry.name}`, 'limit');
      hash.update(bytes);
      crc = crc32Update(crc, bytes);
      let done = 0;
      while (done < bytes.length) done += writeSync(target!, bytes, done, bytes.length - done);
    };
    if (entry.method === 0) {
      for (let read = 0; read < entry.compressedSize; read += CHUNK) {
        emit(readExact(source, Math.min(CHUNK, entry.compressedSize - read), dataStart + read));
      }
    } else {
      const compressed = readExact(source, entry.compressedSize, dataStart);
      let inflated: Buffer;
      try { inflated = inflateRawSync(compressed, { maxOutputLength: Math.max(1, entry.size) }); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') throw new ZipFormatError(`ZIP entry expands beyond its declared size: ${entry.name}`, 'limit');
        throw new ZipFormatError(`ZIP entry is corrupt: ${entry.name}`);
      }
      for (let at = 0; at < inflated.length; at += CHUNK) emit(inflated.subarray(at, at + CHUNK));
    }
    if (written !== entry.size) throw new ZipFormatError(`ZIP declared size mismatch: ${entry.name}`, 'limit');
    if (crc !== entry.crc32) throw new ZipFormatError(`ZIP CRC mismatch: ${entry.name}`, 'hash');
    return { size: written, sha256: hash.digest('hex') };
  } finally {
    closeSync(source);
    if (target !== undefined) closeSync(target);
  }
}

interface WrittenEntry { rawName: Buffer; method: number; crc: number; compressed: number; size: number; offset: number }

/** Sequential, bounded-memory ZIP writer. Always call `finish()`. */
export class ZipFileWriter {
  private readonly fd: number;
  private position = 0;
  private readonly entries: WrittenEntry[] = [];
  private finished = false;

  constructor(path: string) { this.fd = openSync(path, 'wx', 0o600); }

  get entryCount(): number { return this.entries.length; }
  get bytesWritten(): number { return this.position; }

  private put(bytes: Buffer): void {
    let done = 0;
    while (done < bytes.length) done += writeSync(this.fd, bytes, done, bytes.length - done);
    this.position += bytes.length;
  }

  private header(rawName: Buffer, method: number, crc: number, compressed: number, size: number): Buffer {
    const header = Buffer.alloc(30 + rawName.length);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0x0800, 6); // UTF-8 names, no data descriptor
    header.writeUInt16LE(method, 8);
    header.writeUInt16LE(FIXED_DOS_TIME, 10);
    header.writeUInt16LE(FIXED_DOS_DATE, 12);
    header.writeUInt32LE(crc, 14);
    header.writeUInt32LE(compressed, 18);
    header.writeUInt32LE(size, 22);
    header.writeUInt16LE(rawName.length, 26);
    rawName.copy(header, 30);
    return header;
  }

  /** Add a file from disk. Stored files are copied in chunks; compressed ones are read once, one entry at a time. */
  addFile(name: string, sourcePath: string, mode: 'store' | 'deflate'): { size: number; sha256: string; compressedSize: number } {
    if (this.finished) throw new Error('ZIP writer is closed');
    const rawName = Buffer.from(name, 'utf8');
    const source = openSync(sourcePath, 'r');
    try {
      const size = fstatSync(source).size;
      if (size > 0xfffffffe || this.position > 0xfffffffe) throw new ZipFormatError('ZIP64 is not supported', 'limit');
      // Pass 1: CRC-32 and SHA-256 in chunks (the header carries the CRC).
      const hash = createHash('sha256');
      let crc = 0;
      for (let read = 0; read < size; read += CHUNK) {
        const bytes = readExact(source, Math.min(CHUNK, size - read), read);
        hash.update(bytes);
        crc = crc32Update(crc, bytes);
      }
      const offset = this.position;
      if (mode === 'deflate' && size > 0) {
        const deflated = deflateRawSync(readExact(source, size, 0));
        if (deflated.length < size) {
          this.put(this.header(rawName, 8, crc, deflated.length, size));
          this.put(deflated);
          this.entries.push({ rawName, method: 8, crc, compressed: deflated.length, size, offset });
          return { size, sha256: hash.digest('hex'), compressedSize: deflated.length };
        }
      }
      this.put(this.header(rawName, 0, crc, size, size));
      for (let read = 0; read < size; read += CHUNK) this.put(readExact(source, Math.min(CHUNK, size - read), read));
      this.entries.push({ rawName, method: 0, crc, compressed: size, size, offset });
      return { size, sha256: hash.digest('hex'), compressedSize: size };
    } finally { closeSync(source); }
  }

  finish(): void {
    if (this.finished) return;
    this.finished = true;
    try {
      const cdOffset = this.position;
      for (const entry of this.entries) {
        const record = Buffer.alloc(46 + entry.rawName.length);
        record.writeUInt32LE(0x02014b50, 0);
        record.writeUInt16LE((3 << 8) | 20, 4); // Unix host, so the mode below is honoured
        record.writeUInt16LE(20, 6);
        record.writeUInt16LE(0x0800, 8);
        record.writeUInt16LE(entry.method, 10);
        record.writeUInt16LE(FIXED_DOS_TIME, 12);
        record.writeUInt16LE(FIXED_DOS_DATE, 14);
        record.writeUInt32LE(entry.crc, 16);
        record.writeUInt32LE(entry.compressed, 20);
        record.writeUInt32LE(entry.size, 24);
        record.writeUInt16LE(entry.rawName.length, 28);
        record.writeUInt32LE(0o100600 << 16 >>> 0, 38); // regular file, owner read/write
        record.writeUInt32LE(entry.offset, 42);
        entry.rawName.copy(record, 46);
        this.put(record);
      }
      const cdSize = this.position - cdOffset;
      const end = Buffer.alloc(22);
      end.writeUInt32LE(0x06054b50, 0);
      end.writeUInt16LE(this.entries.length, 8);
      end.writeUInt16LE(this.entries.length, 10);
      end.writeUInt32LE(cdSize, 12);
      end.writeUInt32LE(cdOffset, 16);
      this.put(end);
    } finally { closeSync(this.fd); }
  }

  abort(): void { if (!this.finished) { this.finished = true; try { closeSync(this.fd); } catch { /* already closed */ } } }
}
