/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import AgreementAcceptancePage from './AgreementAcceptancePage';

const featureFlagState = vi.hoisted(() => ({
  enabled: false,
  loading: false,
  error: null as Error | null,
}));

const getAgreementAcceptanceStateMock = vi.hoisted(() => vi.fn());
const acceptMasterTermsMock = vi.hoisted(() => vi.fn());

vi.mock('@alga-psa/ui/hooks', () => ({
  useFeatureFlag: () => featureFlagState,
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string | ({ defaultValue?: string } & Record<string, unknown>)) => {
      if (!fallback) return key;
      if (typeof fallback === 'string') return fallback;
      const base = typeof fallback.defaultValue === 'string' ? fallback.defaultValue : key;
      return base.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(fallback[name] ?? ''));
    },
  }),
  useFormatters: () => ({
    formatDate: (date: Date, options?: Intl.DateTimeFormatOptions) =>
      new Intl.DateTimeFormat('en-US', options).format(date),
  }),
}));

vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: any) => <a href={href} {...props}>{children}</a>,
}));

vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ children, asChild, ...props }: any) => {
    const cls = props.className ?? '';
    const buttonProps = { ...props };
    delete buttonProps.variant;
    delete buttonProps.size;
    return (
      <button {...buttonProps} className={cls}>
        {children}
      </button>
    );
  },
}));

vi.mock('@alga-psa/ui/components/Card', () => ({
  Card: ({ children, ...props }: any) => <div {...props}>{children}</div>,
  CardHeader: ({ children, ...props }: any) => <div {...props}>{children}</div>,
  CardTitle: ({ children, ...props }: any) => <h3 {...props}>{children}</h3>,
  CardDescription: ({ children, ...props }: any) => <p {...props}>{children}</p>,
  CardContent: ({ children, ...props }: any) => <div {...props}>{children}</div>,
}));

vi.mock('../../actions/client-portal-actions/client-agreement', () => ({
  CLICKWRAP_RELEASE_FLAG: 'release-v1.5-feature',
  getAgreementAcceptanceState: (...args: unknown[]) => getAgreementAcceptanceStateMock(...args),
  acceptMasterTerms: (...args: unknown[]) => acceptMasterTermsMock(...args),
}));

const AGREEMENT = {
  contentHash: '1fac92f148900954f7a33835c76c8cda8c65e657992409a3afa016829c776917',
  agreementId: 'nine-minds-master-terms',
  version: '2026-04-22',
  effectiveDate: '2026-04-22',
  title: 'NINE MINDS MASTER TERMS',
  shortTitle: 'Master Terms',
};

function acceptanceState(overrides: Record<string, unknown> = {}) {
  return {
    enabled: true,
    agreement: AGREEMENT,
    acceptance: null,
    clientId: 'client-1',
    clientHasCurrentAcceptance: false,
    ...overrides,
  };
}

function acceptanceSummary(overrides: Record<string, unknown> = {}) {
  return {
    acceptanceId: 'acc-1',
    agreementId: AGREEMENT.agreementId,
    version: AGREEMENT.version,
    contentHash: 'a'.repeat(64),
    acceptedAt: '2026-09-04T12:00:00.000Z',
    typedConfirmation: 'yes',
    isCurrent: true,
    ...overrides,
  };
}

function setRegionMetrics(
  region: HTMLElement,
  metrics: { clientHeight: number; scrollHeight: number; scrollTop: number }
) {
  Object.defineProperty(region, 'clientHeight', { configurable: true, value: metrics.clientHeight });
  Object.defineProperty(region, 'scrollHeight', { configurable: true, value: metrics.scrollHeight });
  Object.defineProperty(region, 'scrollTop', { configurable: true, writable: true, value: metrics.scrollTop });
}

beforeEach(() => {
  vi.clearAllMocks();
  featureFlagState.enabled = false;
  featureFlagState.loading = false;
  featureFlagState.error = null;
  getAgreementAcceptanceStateMock.mockResolvedValue(acceptanceState());
  acceptMasterTermsMock.mockResolvedValue({ success: true, acceptance: acceptanceSummary() });
});

afterEach(() => {
  cleanup();
});

describe('AgreementAcceptancePage flag gating', () => {
  it('renders nothing when the release flag is off (no fetch, no UI)', async () => {
    featureFlagState.enabled = false;
    render(<AgreementAcceptancePage />);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByTestId('agreement-scroll-region')).not.toBeInTheDocument();
    expect(screen.queryByTestId('agreement-accept-button')).not.toBeInTheDocument();
    expect(getAgreementAcceptanceStateMock).not.toHaveBeenCalled();
  });

  it('renders the acceptance form when the flag is on', async () => {
    featureFlagState.enabled = true;
    render(<AgreementAcceptancePage />);
    expect(
      await screen.findByTestId('agreement-scroll-region', undefined, { timeout: 2000 })
    ).toBeInTheDocument();
    expect(getAgreementAcceptanceStateMock).toHaveBeenCalledTimes(1);
  });
});

describe('AgreementAcceptancePage scroll gate', () => {
  beforeEach(() => {
    featureFlagState.enabled = true;
  });

  async function renderOverflowing() {
    render(<AgreementAcceptancePage />);
    const region = await screen.findByTestId('agreement-scroll-region', undefined, { timeout: 2000 });
    const button = screen.getByTestId('agreement-accept-button');
    const input = screen.getByTestId('agreement-confirm-input');
    return { region, button, input };
  }

  it('keeps accept disabled until the reader reaches the end, even with yes typed', async () => {
    const { region, button, input } = await renderOverflowing();
    setRegionMetrics(region, { clientHeight: 300, scrollHeight: 5000, scrollTop: 0 });
    fireEvent.scroll(region);

    fireEvent.change(input, { target: { value: 'yes' } });
    await waitFor(() => expect(button).toBeDisabled());

    // Scroll to (near) the end: the gate unlocks.
    setRegionMetrics(region, { clientHeight: 300, scrollHeight: 5000, scrollTop: 4700 });
    fireEvent.scroll(region);
    await waitFor(() => expect(button).toBeEnabled());
  });

  it('does not unlock when scrolled only part-way', async () => {
    const { region, button, input } = await renderOverflowing();
    setRegionMetrics(region, { clientHeight: 300, scrollHeight: 5000, scrollTop: 2000 });
    fireEvent.scroll(region);
    fireEvent.change(input, { target: { value: 'yes' } });
    await waitFor(() => expect(button).toBeDisabled());
  });

  it('treats content that fits without scrolling as read (no accessibility trap)', async () => {
    const { region, button, input } = await renderOverflowing();
    setRegionMetrics(region, { clientHeight: 600, scrollHeight: 400, scrollTop: 0 });
    fireEvent(window, new Event('resize'));

    fireEvent.change(input, { target: { value: 'yes' } });
    await waitFor(() => expect(button).toBeEnabled());
  });

  it('requires the typed confirmation to be valid even after reaching the end', async () => {
    const { region, button, input } = await renderOverflowing();
    setRegionMetrics(region, { clientHeight: 300, scrollHeight: 5000, scrollTop: 4700 });
    fireEvent.scroll(region);
    fireEvent.change(input, { target: { value: 'nope' } });
    await waitFor(() => expect(button).toBeDisabled());

    fireEvent.change(input, { target: { value: 'YES' } });
    await waitFor(() => expect(button).toBeEnabled());
  });

  it.each([
    { clientHeight: 0, scrollHeight: 0, scrollTop: 0 },
    { clientHeight: 300, scrollHeight: 5000, scrollTop: 0 },
  ])('rechecks completion at submit when metrics change without an event: %j', async metrics => {
    const { region, button, input } = await renderOverflowing();
    setRegionMetrics(region, { clientHeight: 300, scrollHeight: 5000, scrollTop: 4700 });
    fireEvent.scroll(region);
    fireEvent.change(input, { target: { value: 'yes' } });
    await waitFor(() => expect(button).toBeEnabled());
    setRegionMetrics(region, metrics);
    fireEvent.click(button);
    expect(acceptMasterTermsMock).not.toHaveBeenCalled();
    expect(button).toBeDisabled();
  });

  it('attests to the rendered bundle even when the server advertises newer terms', async () => {
    getAgreementAcceptanceStateMock.mockResolvedValue(acceptanceState({
      agreement: { ...AGREEMENT, version: '2099-01-01', contentHash: 'b'.repeat(64) },
    }));
    const { region, button, input } = await renderOverflowing();
    setRegionMetrics(region, { clientHeight: 300, scrollHeight: 5000, scrollTop: 4700 });
    fireEvent.scroll(region);
    fireEvent.change(input, { target: { value: 'yes' } });
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);
    await waitFor(() => expect(acceptMasterTermsMock).toHaveBeenCalledWith(expect.objectContaining({
      scrollEvidence: expect.objectContaining({ version: AGREEMENT.version, contentHash: AGREEMENT.contentHash }),
    })));
  });

  it('submits the typed value with scroll evidence and shows the confirmation', async () => {
    const { region, button, input } = await renderOverflowing();
    setRegionMetrics(region, { clientHeight: 300, scrollHeight: 5000, scrollTop: 4700 });
    fireEvent.scroll(region);
    fireEvent.change(input, { target: { value: 'Yes' } });
    await waitFor(() => expect(button).toBeEnabled());

    fireEvent.click(button);
    await waitFor(() => {
      expect(acceptMasterTermsMock).toHaveBeenCalledWith({
        typedConfirmation: 'Yes',
        scrollEvidence: expect.objectContaining({
          agreementId: AGREEMENT.agreementId,
          version: AGREEMENT.version,
          contentHash: AGREEMENT.contentHash,
          method: 'scrolled',
          reachedEnd: true,
        }),
      });
    });
    expect(
      await screen.findByTestId('agreement-acceptance-confirmation', undefined, { timeout: 2000 })
    ).toBeInTheDocument();
  });

  it('shows the effective calendar date unchanged in a timezone west of UTC', async () => {
    // A YYYY-MM-DD effective date parsed as UTC midnight would render as the
    // previous day here (April 21); the legal effective date must not shift.
    const previousTz = process.env.TZ;
    process.env.TZ = 'America/Los_Angeles';
    try {
      const { region, button, input } = await renderOverflowing();
      setRegionMetrics(region, { clientHeight: 300, scrollHeight: 5000, scrollTop: 4700 });
      fireEvent.scroll(region);
      fireEvent.change(input, { target: { value: 'yes' } });
      await waitFor(() => expect(button).toBeEnabled());
      fireEvent.click(button);

      const confirmation = await screen.findByTestId('agreement-acceptance-confirmation', undefined, {
        timeout: 2000,
      });
      expect(confirmation).toHaveTextContent('April 22, 2026');
      expect(confirmation).not.toHaveTextContent('April 21, 2026');
    } finally {
      if (previousTz === undefined) delete process.env.TZ;
      else process.env.TZ = previousTz;
    }
  });
});
