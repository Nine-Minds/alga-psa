import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { toJpegCopy } from '../src/smallImage';

describe('toJpegCopy', () => {
  it.each([['small', 320], ['preview', 800]] as const)('%s: a re-encoded JPEG without metadata, turned the right way up', async (size, longest) => {
    const photo = await sharp({ create: { width: 1200, height: 600, channels: 3, background: '#3366cc' } })
      .withExif({ IFD0: { Copyright: 'secret' } }).withMetadata({ orientation: 6 }).jpeg().toBuffer();
    expect((await sharp(photo).metadata()).exif).toBeDefined();

    const copy = await sharp(await toJpegCopy(photo, size)).metadata();
    expect(copy).toMatchObject({ format: 'jpeg', height: size === 'preview' ? 600 : longest });
    expect(copy.width).toBe(copy.height! / 2);
    expect(copy.exif).toBeUndefined();
  });

  it('gives transparent and SVG sources a white background, and never enlarges', async () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20"></svg>');
    const { data, info } = await sharp(await toJpegCopy(svg, 'preview')).raw().toBuffer({ resolveWithObject: true });
    expect(info).toMatchObject({ width: 40, height: 20 });
    expect([...data.subarray(0, 3)]).toEqual([255, 255, 255]);
  });
});
