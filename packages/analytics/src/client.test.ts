import { afterEach, describe, expect, it, vi } from 'vitest';
import { analytics, attachPostHogClient } from './client';

describe('analytics client early queue', () => {
  afterEach(() => {
    attachPostHogClient(null);
    delete (globalThis as any).window;
  });

  it('queues capture and identify calls before PostHog loads and flushes them in order when attached', () => {
    (globalThis as any).window = {};

    analytics.capture('early_click', { section: 'header' });
    analytics.identify('user-1', { role: 'msp' });
    analytics.trackPerformance('client_load', 42, { route: '/msp/clients/1' });

    const capture = vi.fn();
    const identify = vi.fn();
    attachPostHogClient({ capture, identify });

    expect(capture).toHaveBeenCalledTimes(2);
    expect(capture).toHaveBeenNthCalledWith(1, 'early_click', { section: 'header' });
    expect(capture).toHaveBeenNthCalledWith(2, 'performance_metric', {
      metric_name: 'client_load',
      value: 42,
      route: '/msp/clients/1',
    });
    expect(identify).toHaveBeenCalledTimes(1);
    expect(identify).toHaveBeenCalledWith('user-1', { role: 'msp' });

    // Subsequent calls go straight through without duplicating earlier queued entries.
    analytics.capture('after_attach', { ok: true });
    expect(capture).toHaveBeenCalledTimes(3);
    expect(capture).toHaveBeenLastCalledWith('after_attach', { ok: true });
  });
});
