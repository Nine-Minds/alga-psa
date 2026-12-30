const DOCUMENT_IMAGE_REFERENCE =
  /^(?:(?:https?:)?\/\/[^/?#\\\s]+)?\/api\/documents\/view\/([a-f0-9-]+)(?:\?[^\s#]*)?$/i;

/** Recognize document-view references. Origin and document access are checked on the server. */
export function documentImageReferenceId(source: string): string | null {
  return DOCUMENT_IMAGE_REFERENCE.exec(source)?.[1] ?? null;
}
