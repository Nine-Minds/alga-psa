/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import deCommon from '../../../../public/locales/de/common.json';

vi.mock('next/navigation', () => ({ useParams: () => ({ token: 'token-1' }) }));
vi.mock('@alga-psa/tenancy/components', () => ({
  I18nWrapper: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const t = (key: string) => key.split('.').reduce<any>((node, part) => node?.[part], deCommon) ?? key;
  return {
    useTranslation: () => ({ t }),
    useFormatters: () => ({ formatDate: (value: Date) => value.toISOString() }),
  };
});

import ShareLandingPage from './page';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('share page failure reasons in German', () => {
  it.each([
    ['revoked', 'Share link has been revoked', 'Dieser Freigabelink wurde widerrufen.'],
    ['expired', 'Share link has expired', 'Dieser Freigabelink ist abgelaufen.'],
    ['download_limit_reached', 'Download limit exceeded', 'Die Download-Grenze wurde erreicht.'],
    ['invalid', 'Invalid share link', 'Ungültiger Freigabelink'],
    ['file_not_found', 'File not found', 'Datei nicht gefunden'],
    ['something_new', 'Some new English reason', 'Freigabelink konnte nicht geladen werden'],
    [undefined, 'Internal Server Error', 'Freigabelink konnte nicht geladen werden'],
  ])('words code %s itself instead of showing the API text', async (code, error, expected) => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, json: async () => ({ error, code }) })));

    render(<ShareLandingPage />);

    expect(await screen.findByText(expected)).toBeTruthy();
    expect(screen.getByText('Link nicht verfügbar')).toBeTruthy();
    expect(screen.queryByText(error)).toBeNull();
  });
});
