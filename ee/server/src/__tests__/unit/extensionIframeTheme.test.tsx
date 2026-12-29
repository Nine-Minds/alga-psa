/** @vitest-environment jsdom */

import React from 'react';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { darkTokens, lightTokens } from '../../../../../packages/ui-kit/src/theme/tokens';

vi.mock('@ee/lib/extensions/ui/iframeBridge', () => ({ bootstrapIframe: () => () => {} }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

import ExtensionIframe from '../../../../../packages/product-extensions/ee/ExtensionIframe';

const DOMAIN = 'demo.ext.example.com';
const TINTS = ['--alga-selected-tint', '--alga-selected-tint-hover'] as const;
const tintsOf = (vars: Record<string, string>) => TINTS.map((name) => vars[name]);

afterEach(() => {
  cleanup();
  document.documentElement.className = '';
});

describe('ExtensionIframe theme', () => {
  it('sends the view switcher tint of the running theme, and again when the theme changes', async () => {
    document.documentElement.className = 'dark';
    render(<ExtensionIframe domain={DOMAIN} domainRoot="ext.example.com" extensionId="demo" />);

    const iframe = screen.getByTitle('iframe.title') as HTMLIFrameElement;
    const postMessage = vi.spyOn(iframe.contentWindow!, 'postMessage').mockImplementation(() => {});
    const lastTheme = () => (postMessage.mock.lastCall?.[0] as { payload: Record<string, string> }).payload;

    window.dispatchEvent(
      new MessageEvent('message', {
        // The sandboxed frame has an opaque origin, and only the frame itself is heard.
        origin: 'null',
        source: iframe.contentWindow,
        data: { alga: true, version: '1', type: 'ready' },
      }),
    );
    expect(tintsOf(lastTheme())).toEqual(tintsOf(darkTokens));

    document.documentElement.className = 'light';
    await waitFor(() => expect(tintsOf(lastTheme())).toEqual(tintsOf(lightTokens)));
  });
});
