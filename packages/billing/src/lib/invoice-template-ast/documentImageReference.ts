const DOCUMENT_IMAGE_REFERENCE =
  /^(?:(?:https?:)?\/\/[^/?#\\\s]+)?\/api\/documents\/view\/([a-f0-9-]+)(?:\?[^\s#]*)?$/i;

/** Recognize document-view references. Application host and document access are checked on the server. */
export function documentImageReferenceId(source: string): string | null {
  return DOCUMENT_IMAGE_REFERENCE.exec(source)?.[1] ?? null;
}

const PUBLIC_IMAGE_URL = /^https?:\/\/[^\s]+$/i;
const BASE64_IMAGE = /^data:image\/(?:png|jpeg|gif|webp|avif|bmp);base64,([a-z0-9+/]+={0,2})$/i;

/** Accept template image sources before the renderer asks the asset resolver to read them. */
export function normalizeImageSrc(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const source = value.trim();
  if (documentImageReferenceId(source) !== null || PUBLIC_IMAGE_URL.test(source)) return source;
  const data = BASE64_IMAGE.exec(source)?.[1];
  return data && data.length % 4 === 0 ? source : null;
}
