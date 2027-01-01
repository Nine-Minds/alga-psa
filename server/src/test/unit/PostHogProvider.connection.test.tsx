// @vitest-environment jsdom

import { render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const init = vi.hoisted(() => vi.fn());

vi.mock('posthog-js', () => ({ default: { init } }));
vi.mock('next/navigation', () => ({ usePathname: () => '/msp', useSearchParams: () => new URLSearchParams() }));
vi.mock('@alga-psa/analytics/client', async (original) => ({
  ...(await original<typeof import('@alga-psa/analytics/client')>()),
  isPostHogEnabled: () => true,
}));

import { PostHogProvider } from '@/components/providers/PostHogProvider';

describe('PostHogProvider connection', () => {
  beforeEach(() => {
    init.mockClear();
    // Load PostHog immediately instead of when the browser is idle.
    vi.stubGlobal('requestIdleCallback', (callback: () => void) => {
      callback();
      return 1;
    });
    vi.stubGlobal('cancelIdleCallback', () => undefined);
  });
  afterEach(() => vi.unstubAllGlobals());

  it('starts the browser client on the project the server passed in', async () => {
    render(
      <PostHogProvider connection={{ key: 'phc_eu', host: 'https://eu.i.posthog.com', uiHost: 'https://eu.posthog.com' }}>
        <span />
      </PostHogProvider>,
    );
    await waitFor(() => expect(init).toHaveBeenCalledOnce());
    const [key, options] = init.mock.calls[0];
    expect(key).toBe('phc_eu');
    expect(options).toMatchObject({ api_host: 'https://eu.i.posthog.com', ui_host: 'https://eu.posthog.com' });
    expect(options.before_send).toBeTypeOf('function');
  });

  it('never contacts PostHog without a project', async () => {
    render(<PostHogProvider connection={null}><span /></PostHogProvider>);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(init).not.toHaveBeenCalled();
  });
});
