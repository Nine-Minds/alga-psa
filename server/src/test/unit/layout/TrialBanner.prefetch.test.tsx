/** @vitest-environment jsdom */
import React from 'react';
import { cleanup, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ pathname: '/msp/clients', props: [] as Array<Record<string, unknown>> }));
vi.mock('next/link', () => ({ default: (props: Record<string, unknown> & { children: React.ReactNode }) => { state.props.push(props); return <a href={String(props.href)}>{props.children}</a>; } }));
vi.mock('next/navigation', () => ({ usePathname: () => state.pathname }));
vi.mock('@/context/TierContext', () => ({ useTier: () => ({ isTrialing: true, trialDaysLeft: 5, tier: 'pro', isPaymentFailed: false }) }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({ useTranslation: () => ({ t: (_k: string, o?: { defaultValue?: string }) => o?.defaultValue ?? _k }) }));
import { TrialBanner } from '@/components/layout/TrialBanner';

afterEach(() => { cleanup(); state.props.length = 0; });

it('does not prefetch the account route on the directory lists, and leaves the default elsewhere', () => {
  state.pathname = '/msp/clients';
  render(<TrialBanner />);
  expect(state.props.at(-1)?.prefetch).toBe(false);

  cleanup();
  state.pathname = '/msp/dashboard';
  render(<TrialBanner />);
  expect(state.props.at(-1)?.prefetch).toBeUndefined();
});
