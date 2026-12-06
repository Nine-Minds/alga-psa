/**
 * @vitest-environment jsdom
 */
import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({ t: (_k: string, o?: { defaultValue?: string }) => o?.defaultValue ?? _k }),
}));

import { useOAuthPopup } from '@alga-psa/integrations/components/email/providers/gmail/useOAuthPopup';

describe('Gmail OAuth popup receiver (F002/F024/F029, T012)', () => {
  afterEach(() => vi.restoreAllMocks());

  function setup() {
    const popup = { closed: false, close: vi.fn() } as unknown as Window;
    vi.spyOn(window, 'open').mockReturnValue(popup);
    const handlers = { onAutoSubmit: vi.fn(), onError: vi.fn(), onAfterSuccess: vi.fn() };
    const hook = renderHook(() => useOAuthPopup<any>({ provider: 'google', countdownSeconds: 0 }));
    act(() => hook.result.current.openOAuthPopup('https://accounts.example/authorize', handlers));
    return { popup, handlers, hook };
  }

  const message = { type: 'oauth-callback', provider: 'google', success: true, providerId: 'prov-1' };

  it('ignores messages from another window or origin', () => {
    const { handlers } = setup();
    act(() => {
      window.dispatchEvent(new MessageEvent('message', { data: message, origin: window.location.origin, source: window as any }));
      window.dispatchEvent(new MessageEvent('message', { data: message, origin: 'https://evil.example' }));
    });
    expect(handlers.onAutoSubmit).not.toHaveBeenCalled();
  });

  it('accepts the popup it opened at the app origin and exposes status only', () => {
    const { popup, handlers } = setup();
    act(() => {
      window.dispatchEvent(new MessageEvent('message', { data: message, origin: window.location.origin, source: popup as any }));
    });
    expect(handlers.onAutoSubmit).toHaveBeenCalledTimes(1);
    const submitted = handlers.onAutoSubmit.mock.calls[0][0];
    expect(submitted).toEqual({ providerId: 'prov-1' });
    expect(submitted).not.toHaveProperty('accessToken');
  });
});
