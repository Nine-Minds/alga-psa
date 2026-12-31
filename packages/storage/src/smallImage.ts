const SIZES = {
  /** For a web page. */
  small: { width: 320, height: 320, quality: 80 },
  /** Like a stored document preview. */
  preview: { width: 800, height: 600, quality: 85 },
};

/** A JPEG copy without the source's metadata, made in memory. Never larger than the source. */
export async function toJpegCopy(source: Buffer, size: keyof typeof SIZES): Promise<Buffer> {
  const { default: sharp } = await import('sharp');
  const { width, height, quality } = SIZES[size];
  return sharp(source)
    .rotate()
    .resize(width, height, { fit: 'inside', withoutEnlargement: true })
    .flatten({ background: '#ffffff' })
    .jpeg({ quality })
    .toBuffer();
}
