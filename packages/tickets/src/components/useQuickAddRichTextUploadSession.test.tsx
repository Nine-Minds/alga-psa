/* @vitest-environment jsdom */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_MAX_CLIPBOARD_IMAGE_BYTES } from '../lib/clipboardImageUtils';
import { useQuickAddRichTextUploadSession } from './useQuickAddRichTextUploadSession';

// Read, not imported: a static JSON import from server/ closes a project dependency cycle.
const de = JSON.parse(readFileSync(path.resolve(__dirname, '../../../../server/public/locales/de/features/tickets.json'), 'utf8'));

vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const t = (key: string, options: Record<string, unknown>) =>
    key
      .split('.')
      .reduce<any>((node, part) => node[part], de)
      .replace(/{{(\w+)}}/g, (_match: string, name: string) => String(options[name]));
  return { useTranslation: () => ({ t }) };
});

function imageOfSize(size: number) {
  const file = new File(['img'], 'image.png', { type: 'image/png' });
  Object.defineProperty(file, 'size', { value: size });
  return file;
}

describe('useQuickAddRichTextUploadSession rejected files', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    [
      'an image over the limit',
      imageOfSize(DEFAULT_MAX_CLIPBOARD_IMAGE_BYTES + 1),
      'Das Bild aus der Zwischenablage überschreitet das Upload-Limit von 10 MB.',
    ],
    [
      'a file that is not an image',
      new File(['txt'], 'notes.txt', { type: 'text/plain' }),
      'Aus der Zwischenablage können nur Bilder an Ticket-Kommentare angehängt werden.',
    ],
  ])('shows the reason for %s in the language of the user', async (_case, file, message) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const toastApi = { error: vi.fn() };
    const { result } = renderHook(() =>
      useQuickAddRichTextUploadSession({ componentLabel: 'Test', onDiscard: vi.fn(), toastApi })
    );

    await expect(result.current.uploadFile(file)).rejects.toThrow(message);
    expect(toastApi.error).toHaveBeenCalledWith(message);
  });
});
