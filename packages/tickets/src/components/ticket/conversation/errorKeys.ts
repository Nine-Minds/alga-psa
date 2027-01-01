/** Readable text for the codes conversation actions return. Anything else gets the general message. */
const KEYS: Record<string, string> = {
  CONVERSATION_PARENT_NOT_FOUND: 'parentMissing',
  CONVERSATION_MENTION_NOT_ALLOWED: 'mentionRefused',
  CONVERSATION_FORBIDDEN: 'forbidden',
  CONVERSATION_NOT_FOUND: 'unavailable',
  CONVERSATION_UNAVAILABLE: 'unavailable',
  CONVERSATION_KIND_UNAVAILABLE: 'unavailable',
  INVALID_CONVERSATION_MESSAGE: 'invalidMessage',
  INVALID_CONVERSATION_DRAFT: 'invalidMessage',
  FILE_NOT_FOUND: 'fileGone',
  FILE_CONTENT_MISMATCH: 'fileDamaged',
  INVALID_FILE: 'fileRefused',
  FILE_LIMIT_EXCEEDED: 'tooManyFiles',
  fileTooLarge: 'fileTooLarge',
  uploadFailed: 'uploadFailed',
};

export function conversationErrorKey(code: string): string {
  return `navigator.errors.${KEYS[code] ?? 'general'}`;
}
