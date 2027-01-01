import { describe, expect, it } from 'vitest';
import {
  buildOpenerStatusMessage,
  isTrustedOpenerMessage,
  renderOpenerCallbackPage,
} from '@alga-psa/shared/lib/oauth/openerMessaging';

function embeddedPayload(html: string): Record<string, unknown> {
  const m = /atob\('([^']+)'\)/.exec(html);
  if (!m) throw new Error('no payload');
  return JSON.parse(Buffer.from(m[1], 'base64').toString('utf8'));
}

describe('opener messaging (mechanism B, T019)', () => {
  it('drops credential fields even if a caller smuggles them in', () => {
    const msg = buildOpenerStatusMessage({
      provider: 'google',
      success: true,
      providerId: 'p1',
      // @ts-expect-error credential fields are forbidden by the type
      accessToken: 'AT',
      refreshToken: 'RT',
      code: 'CODE',
      state: 'STATE',
      data: { accessToken: 'AT' },
    });
    expect(msg).toEqual({ type: 'oauth-callback', provider: 'google', success: true, providerId: 'p1' });
  });

  it('renders a page that posts only status to window.location.origin, never "*"', () => {
    const html = renderOpenerCallbackPage({
      title: 'Test',
      message: { provider: 'microsoft', success: true, providerId: 'p1', ...({ accessToken: 'SECRET-AT', code: 'SECRET-CODE' } as object) },
    });
    expect(html).not.toContain("'*'");
    expect(html).not.toContain('"*"');
    expect(html).toContain('postMessage(payload, window.location.origin)');
    expect(html).not.toContain('SECRET-AT');
    expect(embeddedPayload(html)).toEqual({ type: 'oauth-callback', provider: 'microsoft', success: true, providerId: 'p1' });
  });

  const failurePage = (errorDescription?: string) =>
    renderOpenerCallbackPage({ title: 'Test', message: { provider: 'google', success: false, errorDescription } });
  // The visible part of the page; the script only carries the base64 payload.
  const visible = (html: string) => html.split('<script>')[0];

  it('shows the failure reason on the page', () => {
    const page = visible(failurePage('Your session has expired. Please sign in and retry.'));
    expect(page).toContain('Authorization failed.');
    expect(page).toContain('Your session has expired. Please sign in and retry.');
  });

  it('escapes markup in the failure reason', () => {
    const page = visible(failurePage(`<img src=x onerror="a('b')">&`));
    expect(page).not.toContain('<img');
    expect(page).toContain('&#60;img src=x onerror=&#34;a(&#39;b&#39;)&#34;&#62;&#38;');
  });

  it('keeps the plain failure text when there is no reason, and adds none on success', () => {
    for (const description of [undefined, '']) {
      const page = visible(failurePage(description));
      expect(page).toContain('Authorization failed.');
      expect(page.match(/<p /g)).toHaveLength(1);
    }
    const success = visible(
      renderOpenerCallbackPage({ title: 'Test', message: { provider: 'google', success: true, errorDescription: 'unused' } })
    );
    expect(success).toContain('Authorized successfully.');
    expect(success).not.toContain('unused');
  });

  it('receiver requires exact origin AND the opened popup as source', () => {
    const popup = {};
    const data = { type: 'oauth-callback', provider: 'google', success: true };
    const expected = { origin: 'https://app.example', popup, provider: 'google' };
    expect(isTrustedOpenerMessage({ origin: 'https://app.example', source: popup, data }, expected)).toBe(true);
    expect(isTrustedOpenerMessage({ origin: 'https://evil.example', source: popup, data }, expected)).toBe(false);
    expect(isTrustedOpenerMessage({ origin: 'https://app.example', source: {}, data }, expected)).toBe(false);
    expect(isTrustedOpenerMessage({ origin: 'https://app.example', source: popup, data }, { ...expected, popup: null })).toBe(false);
    expect(isTrustedOpenerMessage({ origin: 'https://app.example', source: popup, data: { ...data, provider: 'microsoft' } }, expected)).toBe(false);
    expect(isTrustedOpenerMessage({ origin: 'https://app.example', source: popup, data }, { ...expected, resource: 'calendar' })).toBe(false);
  });
});
