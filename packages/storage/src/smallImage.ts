const SMALL_IMAGE_WIDTH = 320;

/** A small JPEG copy for a web page, made in memory. Never larger than the source. */
export async function toSmallJpeg(source: Buffer): Promise<Buffer> {
  const { default: sharp } = await import('sharp');
  return sharp(source)
    .resize(SMALL_IMAGE_WIDTH, SMALL_IMAGE_WIDTH, { fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 80 })
    .toBuffer();
}
