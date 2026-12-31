import { createHash } from 'crypto';
import type { TeamsBrandingIconProblem } from './teamsContracts';

/**
 * The two icons of a branded Teams package, drawn from the MSP's own image.
 * Only the package download and the branding actions import this: it needs
 * sharp, which must stay out of the bot and notification paths.
 */

const COLOR_ICON_SIZE = 192;
const OUTLINE_ICON_SIZE = 32;

export const TEAMS_BRANDING_ICON_MAX_BYTES = 5 * 1024 * 1024;
const MAX_INPUT_PIXELS = 8192 * 8192;

/** The long edge the file storage keeps of a logo. */
const STORED_IMAGE_SIZE = 1024;

const SVG_BASE_DENSITY = 72;
const SVG_MAX_DENSITY = 2400;

const TRANSPARENT = { r: 0, g: 0, b: 0, alpha: 0 };

/** A pixel counts as part of the shape from this alpha on. */
const SOLID_ALPHA = 128;
/** Less of the icon than this is a speck or a hairline at 32x32. */
const MIN_ICON_COVERAGE = 0.05;
/** More of its own bounding box than this is a filled block, not a shape. */
const MAX_BOX_COVERAGE = 0.9;

// Drawn as paths: a deployment without fonts must produce the same icon.
const NEUTRAL_OUTLINE_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32">
  <path d="M7 5h18a3 3 0 0 1 3 3v12a3 3 0 0 1-3 3H15l-6 5v-5H7a3 3 0 0 1-3-3V8a3 3 0 0 1 3-3z" fill="none" stroke="#FFFFFF" stroke-width="2.5" stroke-linejoin="round"/>
</svg>`;

export type TeamsBrandingImageMime = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp' | 'image/svg+xml';

export interface TeamsBrandingIcons {
  color: Buffer;
  outline: Buffer;
  /** True when the image gives no usable outline and the neutral one was drawn. */
  outlineFallback: boolean;
}

/** The image cannot be used as an icon. The reason decides what the admin is told. */
export class TeamsBrandingIconError extends Error {
  constructor(public readonly reason: TeamsBrandingIconProblem) {
    super(`Teams branding icon rejected: ${reason}`);
    this.name = 'TeamsBrandingIconError';
  }
}

async function loadSharp() {
  const { default: sharp } = await import('sharp');
  return sharp;
}

/** The real format from the bytes; neither the file name nor the stored type is trusted. */
export function sniffTeamsBrandingImage(bytes: Buffer): TeamsBrandingImageMime | null {
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return 'image/jpeg';
  if (/^GIF8[79]a/.test(bytes.subarray(0, 6).toString('latin1'))) return 'image/gif';
  if (
    bytes.subarray(0, 4).toString('latin1') === 'RIFF' &&
    bytes.subarray(8, 12).toString('latin1') === 'WEBP'
  ) {
    return 'image/webp';
  }

  const text = bytes.toString('utf8').replace(/^\uFEFF/, '').trimStart();
  if (!text.startsWith('<') || !/<svg[\s>]/i.test(text.slice(0, 4096))) return null;
  // Nothing active or external belongs in a logo, wherever it is shown later.
  return /<script|<foreignObject|<!ENTITY|\son\w+\s*=|javascript:/i.test(text) ? null : 'image/svg+xml';
}

export function hashTeamsBrandingImage(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * The image as it is meant to be seen. A photo can rely on an EXIF tag to be
 * turned the right way up, and the file storage drops that tag.
 */
export async function uprightTeamsBrandingImage(source: Buffer): Promise<Buffer> {
  if (sniffTeamsBrandingImage(source) === 'image/svg+xml') return source;

  const sharp = await loadSharp();
  const { orientation = 1 } = await sharp(source, { limitInputPixels: MAX_INPUT_PIXELS }).metadata();
  if (orientation === 1) return source;
  return sharp(source, { limitInputPixels: MAX_INPUT_PIXELS })
    .rotate()
    .resize(STORED_IMAGE_SIZE, STORED_IMAGE_SIZE, { fit: 'inside', withoutEnlargement: true })
    .png()
    .toBuffer();
}

/** Whether a 32x32 RGBA image has a shape that still reads once it is all white. */
function hasUsableSilhouette(rgba: Buffer): boolean {
  let solid = 0;
  let minX = OUTLINE_ICON_SIZE;
  let minY = OUTLINE_ICON_SIZE;
  let maxX = -1;
  let maxY = -1;

  for (let index = 0; index < OUTLINE_ICON_SIZE * OUTLINE_ICON_SIZE; index += 1) {
    if (rgba[index * 4 + 3] < SOLID_ALPHA) continue;
    const x = index % OUTLINE_ICON_SIZE;
    const y = Math.floor(index / OUTLINE_ICON_SIZE);
    solid += 1;
    minX = Math.min(minX, x);
    maxX = Math.max(maxX, x);
    minY = Math.min(minY, y);
    maxY = Math.max(maxY, y);
  }

  if (solid < OUTLINE_ICON_SIZE * OUTLINE_ICON_SIZE * MIN_ICON_COVERAGE) return false;
  return solid / ((maxX - minX + 1) * (maxY - minY + 1)) <= MAX_BOX_COVERAGE;
}

/** Throws TeamsBrandingIconError when the bytes are not an image we can draw. */
export async function buildTeamsBrandingIcons(source: Buffer): Promise<TeamsBrandingIcons> {
  if (source.length > TEAMS_BRANDING_ICON_MAX_BYTES) throw new TeamsBrandingIconError('too_large');
  const mime = sniffTeamsBrandingImage(source);
  if (!mime) throw new TeamsBrandingIconError('unsupported');

  const sharp = await loadSharp();
  const fit = (input: Buffer, size: number, density?: number) =>
    sharp(input, { limitInputPixels: MAX_INPUT_PIXELS, ...(density ? { density } : {}) })
      .rotate()
      .resize(size, size, { fit: 'contain', background: TRANSPARENT })
      .ensureAlpha();

  try {
    let density: number | undefined;
    if (mime === 'image/svg+xml') {
      const { width = 0, height = 0 } = await sharp(source, { limitInputPixels: MAX_INPUT_PIXELS }).metadata();
      const longEdge = Math.max(width, height, 1);
      density = Math.min(
        SVG_MAX_DENSITY,
        Math.max(SVG_BASE_DENSITY, Math.ceil((SVG_BASE_DENSITY * COLOR_ICON_SIZE) / longEdge))
      );
    }

    const color = await fit(source, COLOR_ICON_SIZE, density).png().toBuffer();
    const pixels = await fit(source, OUTLINE_ICON_SIZE, density)
      .toColourspace('srgb')
      .raw()
      .toBuffer();

    if (!hasUsableSilhouette(pixels)) {
      const outline = await sharp(Buffer.from(NEUTRAL_OUTLINE_SVG)).png().toBuffer();
      return { color, outline, outlineFallback: true };
    }

    for (let offset = 0; offset < pixels.length; offset += 4) {
      pixels.fill(0xff, offset, offset + 3);
    }
    const outline = await sharp(pixels, {
      raw: { width: OUTLINE_ICON_SIZE, height: OUTLINE_ICON_SIZE, channels: 4 },
    })
      .png()
      .toBuffer();
    return { color, outline, outlineFallback: false };
  } catch (error) {
    throw error instanceof TeamsBrandingIconError ? error : new TeamsBrandingIconError('unsupported');
  }
}
