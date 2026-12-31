import { createHash } from 'node:crypto';
import { inflateRawSync, inflateSync } from 'node:zlib';

/** The parts of an uploaded Teams app package that Teams shows or checks. */
export interface TeamsAppPackageInfo {
  id: string;
  version: string;
  nameShort: string;
  nameFull: string;
  accentColor: string;
  botId: string | null;
  color: TeamsAppIconInfo;
  outline: TeamsAppIconInfo & {
    /**
     * Reported, not enforced: Microsoft asks for it, but the upload itself
     * accepts other outlines.
     */
    whiteOnTransparent: boolean;
  };
}

export interface TeamsAppIconInfo {
  width: number;
  height: number;
  sha256: string;
}

export interface InstalledTeamsApp extends TeamsAppPackageInfo {
  /** Microsoft tenant the app was uploaded to. */
  tenantId: string;
  uploads: number;
  updatedAt: string;
}

/** Why Teams would refuse the upload; every problem at once. */
export class TeamsAppPackageError extends Error {
  constructor(readonly problems: string[]) {
    super(`Teams rejects this app package: ${problems.join('; ')}`);
    this.name = 'TeamsAppPackageError';
  }
}

const MAX_ENTRY_BYTES = 5 * 1024 * 1024;
const END_OF_CENTRAL_DIRECTORY = 0x06054b50;
const CENTRAL_DIRECTORY_ENTRY = 0x02014b50;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Reads a small zip from its central directory, so streamed archives work too. */
export function readZip(zip: Buffer): Map<string, Buffer> {
  let end = zip.length - 22;
  while (end >= 0 && zip.readUInt32LE(end) !== END_OF_CENTRAL_DIRECTORY) end -= 1;
  if (end < 0) throw new TeamsAppPackageError(['the file is not a zip archive']);

  const files = new Map<string, Buffer>();
  let offset = zip.readUInt32LE(end + 16);
  for (let index = zip.readUInt16LE(end + 10); index > 0; index -= 1) {
    if (zip.readUInt32LE(offset) !== CENTRAL_DIRECTORY_ENTRY) {
      throw new TeamsAppPackageError(['the zip archive is damaged']);
    }
    const method = zip.readUInt16LE(offset + 10);
    const size = zip.readUInt32LE(offset + 20);
    const nameLength = zip.readUInt16LE(offset + 28);
    const name = zip.toString('utf8', offset + 46, offset + 46 + nameLength);
    const local = zip.readUInt32LE(offset + 42);
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const data = zip.subarray(start, start + size);
    files.set(name, method === 0 ? Buffer.from(data) : inflateRawSync(data, { maxOutputLength: MAX_ENTRY_BYTES }));
    offset += 46 + nameLength + zip.readUInt16LE(offset + 30) + zip.readUInt16LE(offset + 32);
  }
  return files;
}

interface DecodedPng {
  width: number;
  height: number;
  /** RGBA rows; null for a PNG that has no 8-bit alpha channel. */
  rgba: Buffer | null;
}

export function readPng(png: Buffer): DecodedPng {
  if (!png.subarray(0, 8).equals(PNG_SIGNATURE)) throw new Error('not a PNG');
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  const [bitDepth, colorType, , , interlace] = png.subarray(24, 29);
  if (bitDepth !== 8 || colorType !== 6 || interlace !== 0) return { width, height, rgba: null };

  const idat: Buffer[] = [];
  for (let offset = 8; offset + 8 <= png.length; ) {
    const length = png.readUInt32BE(offset);
    if (png.toString('latin1', offset + 4, offset + 8) === 'IDAT') idat.push(png.subarray(offset + 8, offset + 8 + length));
    offset += length + 12;
  }

  const stride = width * 4;
  const raw = inflateSync(Buffer.concat(idat), { maxOutputLength: (stride + 1) * height });
  const rgba = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)];
    for (let x = 0; x < stride; x += 1) {
      const left = x >= 4 ? rgba[y * stride + x - 4] : 0;
      const up = y > 0 ? rgba[(y - 1) * stride + x] : 0;
      const upLeft = x >= 4 && y > 0 ? rgba[(y - 1) * stride + x - 4] : 0;
      let predicted = 0;
      if (filter === 1) predicted = left;
      else if (filter === 2) predicted = up;
      else if (filter === 3) predicted = (left + up) >> 1;
      else if (filter === 4) {
        const estimate = left + up - upLeft;
        const [a, b, c] = [left, up, upLeft].map((value) => Math.abs(estimate - value));
        predicted = a <= b && a <= c ? left : b <= c ? up : upLeft;
      }
      rgba[y * stride + x] = raw[y * (stride + 1) + 1 + x] + predicted;
    }
  }
  return { width, height, rgba };
}

function isWhiteOnTransparent(rgba: Buffer | null): boolean {
  if (!rgba) return false;
  let drawn = false;
  let transparent = false;
  for (let offset = 0; offset < rgba.length; offset += 4) {
    if (rgba[offset + 3] === 0) {
      transparent = true;
      continue;
    }
    drawn = true;
    if (rgba[offset] !== 255 || rgba[offset + 1] !== 255 || rgba[offset + 2] !== 255) return false;
  }
  return drawn && transparent;
}

const VERSION_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

/** Reads a package the way the Teams upload does. Throws with everything that is wrong. */
export function inspectTeamsAppPackage(zip: Buffer): TeamsAppPackageInfo {
  const files = readZip(zip);
  const problems: string[] = [];

  let manifest: any = null;
  const manifestFile = files.get('manifest.json');
  if (!manifestFile) {
    problems.push('manifest.json is missing');
  } else {
    try {
      manifest = JSON.parse(manifestFile.toString('utf8'));
    } catch {
      problems.push('manifest.json is not valid JSON');
    }
  }

  const text = (value: unknown, path: string, max: number) => {
    if (typeof value !== 'string' || !value) problems.push(`${path} is missing`);
    else if (value.length > max) problems.push(`${path} is longer than ${max} characters (${value.length})`);
  };
  if (manifest) {
    text(manifest.id, 'id', 100);
    text(manifest.name?.short, 'name.short', 30);
    text(manifest.name?.full, 'name.full', 100);
    text(manifest.description?.short, 'description.short', 80);
    text(manifest.description?.full, 'description.full', 4000);
    if (!/^#[0-9a-f]{6}$/i.test(manifest.accentColor ?? '')) problems.push('accentColor is not #RRGGBB');
    if (!VERSION_PATTERN.test(manifest.version ?? '')) problems.push('version is not major.minor.patch');
  }

  const icon = (path: unknown, name: string, size: number): (DecodedPng & { sha256: string }) | null => {
    const file = typeof path === 'string' ? files.get(path) : undefined;
    if (!file) {
      problems.push(`the ${name} icon is missing`);
      return null;
    }
    try {
      const png = readPng(file);
      if (png.width !== size || png.height !== size) {
        problems.push(`the ${name} icon is ${png.width}x${png.height}, not ${size}x${size}`);
      }
      return { ...png, sha256: createHash('sha256').update(file).digest('hex') };
    } catch {
      problems.push(`the ${name} icon is not a readable PNG`);
      return null;
    }
  };
  const color = icon(manifest?.icons?.color, 'color', 192);
  const outline = icon(manifest?.icons?.outline, 'outline', 32);

  if (problems.length > 0 || !color || !outline) throw new TeamsAppPackageError(problems);

  return {
    id: manifest.id,
    version: manifest.version,
    nameShort: manifest.name.short,
    nameFull: manifest.name.full,
    accentColor: manifest.accentColor,
    botId: manifest.bots?.[0]?.botId ?? null,
    color: { width: color.width, height: color.height, sha256: color.sha256 },
    outline: {
      width: outline.width,
      height: outline.height,
      sha256: outline.sha256,
      whiteOnTransparent: isWhiteOnTransparent(outline.rgba),
    },
  };
}

export function isHigherVersion(next: string, current: string): boolean {
  const [a, b] = [next, current].map((version) => version.split('.').map(Number));
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return a[index] > b[index];
  }
  return false;
}
