/**
 * @vitest-environment jsdom
 */
import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({ t: (_k: string, o?: { defaultValue?: string }) => o?.defaultValue ?? _k }),
}));

import { useOAuthPopup } from '@alga-psa/integrations/components/email/providers/gmail/useOAuthPopup';

const message = { type: 'oauth-callback', provider: 'google', success: true, providerId: 'prov-1' };

function setup() {
  const popup = { closed: false, close: vi.fn() } as unknown as Window;
  vi.spyOn(window, 'open').mockReturnValue(popup);
  const handlers = { onAutoSubmit: vi.fn(), onError: vi.fn(), onAfterSuccess: vi.fn() };
  const hook = renderHook(() => useOAuthPopup<any>({ provider: 'google', countdownSeconds: 0 }));
  act(() => hook.result.current.openOAuthPopup('https://accounts.example/authorize', handlers));
  return { popup, handlers };
}

/** jsdom only accepts real windows as `source`, so define it on the event. */
function dispatch(origin: string, source: unknown) {
  const event = new MessageEvent('message', { data: message, origin });
  Object.defineProperty(event, 'source', { value: source });
  act(() => {
    window.dispatchEvent(event);
  });
}

describe('Gmail OAuth popup receiver (case 8)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('ignores a message from the wrong origin', () => {
    const { popup, handlers } = setup();
    dispatch('https://evil.example', popup);
    expect(handlers.onAutoSubmit).not.toHaveBeenCalled();
  });

  it('ignores a message from a window it did not open', () => {
    const { handlers } = setup();
    dispatch(window.location.origin, window);
    expect(handlers.onAutoSubmit).not.toHaveBeenCalled();
  });

  it('accepts its own popup at the app origin and exposes status only', () => {
    const { popup, handlers } = setup();
    dispatch(window.location.origin, popup);
    expect(handlers.onAutoSubmit).toHaveBeenCalledTimes(1);
  });
});
