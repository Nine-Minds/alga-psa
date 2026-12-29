// @vitest-environment node
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import {
  TEAMS_BRANDING_ICON_MAX_BYTES,
  buildTeamsBrandingIcons,
  uprightTeamsBrandingImage,
} from '@alga-psa/ee-microsoft-teams/lib/teams/teamsBrandingIcons';

const svg = (width: number, height: number, body: string) =>
  Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${body}</svg>`);
const png = (source: Buffer) => sharp(source).png().toBuffer();

async function pixels(icon: Buffer) {
  const { data, info } = await sharp(icon).raw().toBuffer({ resolveWithObject: true });
  expect(info.channels).toBe(4);
  const all = Array.from({ length: info.width * info.height }, (_, index) => [...data.subarray(index * 4, index * 4 + 4)]);
  return { width: info.width, height: info.height, all };
}

async function expectValidIcons(icons: { color: Buffer; outline: Buffer }) {
  const color = await pixels(icons.color);
  const outline = await pixels(icons.outline);
  expect([color.width, color.height]).toEqual([192, 192]);
  expect([outline.width, outline.height]).toEqual([32, 32]);
  // Only white where anything is drawn, and both drawn and transparent parts.
  expect(outline.all.filter((p) => p[3] > 0).every((p) => p[0] === 255 && p[1] === 255 && p[2] === 255)).toBe(true);
  expect(outline.all.some((p) => p[3] > 200)).toBe(true);
  expect(outline.all.some((p) => p[3] === 0)).toBe(true);
  return { color, outline };
}

const TRIANGLE = '<path d="M200 20 L380 380 L20 380 Z" fill="#cc2233"/>';

describe('Teams branding icons', () => {
  it('draws the shape of a transparent logo in white', async () => {
    const icons = await buildTeamsBrandingIcons(await png(svg(400, 400, TRIANGLE)));
    const { color } = await expectValidIcons(icons);
    expect(icons.outlineFallback).toBe(false);
    expect(color.all[96 * 192 + 96].slice(0, 3)).toEqual([0xcc, 0x22, 0x33]);
  });

  it('accepts a small SVG and keeps it sharp', async () => {
    const icons = await buildTeamsBrandingIcons(
      svg(20, 20, '<path d="M10 1 L19 19 L1 19 Z" fill="#cc2233"/>')
    );
    await expectValidIcons(icons);
    expect(icons.outlineFallback).toBe(false);
  });

  it.each([
    ['an opaque square', () => png(svg(300, 300, '<rect width="300" height="300" fill="#123456"/>'))],
    ['an opaque JPEG', () => sharp(svg(300, 300, '<rect width="300" height="300" fill="#123456"/>')).jpeg().toBuffer()],
    ['an opaque wide banner', () => png(svg(600, 200, '<rect width="600" height="200" fill="#123456"/>'))],
    ['a block with a transparent margin', () => png(svg(300, 300, '<rect x="60" y="60" width="180" height="180" fill="#123456"/>'))],
    ['a hairline', () => png(svg(400, 400, '<rect y="199" width="400" height="2" fill="#123456"/>'))],
    ['an empty image', () => png(svg(100, 100, ''))],
  ])('falls back to the neutral outline for %s', async (_label, source) => {
    const icons = await buildTeamsBrandingIcons(await source());
    await expectValidIcons(icons);
    expect(icons.outlineFallback).toBe(true);
  });

  it('fits a wide logo without cutting it', async () => {
    const icons = await buildTeamsBrandingIcons(
      await png(svg(800, 200, '<circle cx="100" cy="100" r="95" fill="#ff0000"/><circle cx="700" cy="100" r="95" fill="#0000ff"/>'))
    );
    const { color } = await expectValidIcons(icons);
    expect(color.all[96 * 192 + 24].slice(0, 3)).toEqual([255, 0, 0]);
    expect(color.all[96 * 192 + 168].slice(0, 3)).toEqual([0, 0, 255]);
    expect(color.all[0][3]).toBe(0);
  });

  it('enlarges a tiny logo to the size Teams asks for', async () => {
    await expectValidIcons(await buildTeamsBrandingIcons(await png(svg(8, 8, '<path d="M4 0 L8 8 L0 8 Z" fill="#cc2233"/>'))));
  });

  it('turns a photo upright from its EXIF tag, so that dropping the tag changes nothing', async () => {
    // Stored lying on its side: red ends up on top once the tag is applied.
    const photo = await sharp(
      svg(400, 200, '<rect width="200" height="200" fill="#ff0000"/><rect x="200" width="200" height="200" fill="#0000ff"/>')
    )
      .withMetadata({ orientation: 6 })
      .jpeg()
      .toBuffer();
    const upright = await uprightTeamsBrandingImage(photo);
    const { width, height, orientation } = await sharp(upright).metadata();
    expect({ width, height, orientation }).toEqual({ width: 200, height: 400, orientation: undefined });

    for (const source of [photo, upright]) {
      const { color } = await expectValidIcons(await buildTeamsBrandingIcons(source));
      const [top, bottom] = [color.all[40 * 192 + 96], color.all[150 * 192 + 96]];
      expect(top[0] > 200 && top[2] < 50).toBe(true);
      expect(bottom[2] > 200 && bottom[0] < 50).toBe(true);
    }
  });

  it('leaves an image that is already upright as it is', async () => {
    const plain = await png(svg(40, 20, '<rect width="20" height="20" fill="#ff0000"/>'));
    const vector = svg(40, 20, '');
    expect(await uprightTeamsBrandingImage(plain)).toBe(plain);
    expect(await uprightTeamsBrandingImage(vector)).toBe(vector);
  });

  it.each([
    ['a truncated PNG', async () => (await png(svg(400, 400, TRIANGLE))).subarray(0, 60)],
    ['a text file', async () => Buffer.from('not an image')],
    ['an empty file', async () => Buffer.alloc(0)],
    ['an SVG with a script', async () => svg(10, 10, '<script>alert(1)</script>')],
    ['an SVG with an event handler', async () => svg(10, 10, '<rect onload="alert(1)" width="5" height="5"/>')],
    ['an SVG with entities', async () => Buffer.from('<!DOCTYPE svg [<!ENTITY x SYSTEM "file:///etc/passwd">]><svg xmlns="http://www.w3.org/2000/svg"><text>&x;</text></svg>')],
  ])('refuses %s', async (_label, source) => {
    await expect(buildTeamsBrandingIcons(await source())).rejects.toMatchObject({ reason: 'unsupported' });
  });

  it('refuses a file over the size limit', async () => {
    await expect(buildTeamsBrandingIcons(Buffer.alloc(TEAMS_BRANDING_ICON_MAX_BYTES + 1))).rejects.toMatchObject({
      reason: 'too_large',
    });
  });
});
