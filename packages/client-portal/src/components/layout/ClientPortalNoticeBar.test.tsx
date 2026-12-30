/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClientPortalNoticeBar, NOTICE_ALERT_VARIANT } from './ClientPortalNoticeBar';
import type { PortalNotice } from '../../lib/clientPortalNoticesPortalDb';

const dismissMock = vi.hoisted(() => vi.fn());

vi.mock('../../actions/client-portal-actions/clientPortalNoticeActions', () => ({
  dismissClientPortalNotice: dismissMock,
}));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({
    i18n: { language: 'en' },
    t: (key: string, opts?: { defaultValue?: string; remaining?: number }) =>
      (opts?.defaultValue ?? key).replace('{{remaining}}', String(opts?.remaining ?? '')),
  }),
}));

const make = (id: string, over: Partial<PortalNotice> = {}): PortalNotice => ({
  notice_id: id,
  severity: 'info',
  content: { default: { message: `Message ${id}` } },
  link_url: null,
  dismissible: true,
  created_at: new Date('2026-01-01T00:00:00Z'),
  ...over,
});

const alertFor = (id: string) => document.getElementById(`client-portal-notice-${id}`)!;

describe('ClientPortalNoticeBar', () => {
  beforeEach(() => {
    dismissMock.mockReset();
    dismissMock.mockResolvedValue({ success: true });
  });
  afterEach(cleanup);

  it('renders nothing at all when there are no notices', () => {
    const { container } = render(<ClientPortalNoticeBar notices={[]} />);
    expect(container.innerHTML).toBe('');
  });

  it('maps each severity to its Alert variant', () => {
    expect(NOTICE_ALERT_VARIANT).toEqual({ info: 'info', warning: 'warning', critical: 'destructive' });
    render(
      <ClientPortalNoticeBar
        notices={[
          make('c', { severity: 'critical', dismissible: false }),
          make('w', { severity: 'warning' }),
          make('i', { severity: 'info' }),
        ]}
      />,
    );
    // Real Alert: each variant carries a distinct background class.
    expect(alertFor('i').className).toContain('bg-alert-info-bg');
    expect(alertFor('w').className).toContain('bg-alert-warning-bg');
    expect(alertFor('c').className).toContain('bg-alert-destructive-bg');
    for (const id of ['i', 'w', 'c']) {
      expect(alertFor(id).className).toContain('rounded-none');
      expect(alertFor(id).className).toContain('border-x-0');
    }
  });

  it('renders the message as plain text, never as HTML', () => {
    render(<ClientPortalNoticeBar notices={[make('a', { content: { default: { message: '<b>x</b>' } } })]} />);
    expect(screen.getByTestId('client-portal-notice-message').textContent).toBe('<b>x</b>');
    expect(alertFor('a').querySelector('b')).toBeNull();
  });

  it('links to an allowed URL in a new tab with noopener noreferrer', () => {
    render(
      <ClientPortalNoticeBar
        notices={[make('a', { link_url: 'https://status.example.com/x', content: { default: { message: 'm', linkLabel: 'Status page' } } })]}
      />,
    );
    const link = screen.getByRole('link', { name: 'Status page' });
    expect(link.getAttribute('href')).toBe('https://status.example.com/x');
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toBe('noopener noreferrer');
  });

  it('falls back to a default link label and renders no link for a disallowed URL', () => {
    render(
      <ClientPortalNoticeBar
        notices={[
          make('ok', { link_url: '/client-portal/tickets' }),
          make('bad', { link_url: 'javascript:alert(1)' }),
          make('http', { link_url: 'http://insecure.example.com' }),
        ]}
      />,
    );
    expect(screen.getAllByRole('link')).toHaveLength(1);
    expect(screen.getByRole('link').textContent).toBe('Learn more');
    expect(alertFor('bad').querySelector('a')).toBeNull();
    expect(alertFor('http').querySelector('a')).toBeNull();
  });

  it('offers dismiss only on dismissible, non-critical notices', () => {
    render(
      <ClientPortalNoticeBar
        notices={[
          make('crit', { severity: 'critical', dismissible: true }), // stored flag must not matter
          make('pinned', { dismissible: false }),
          make('ok', { dismissible: true }),
        ]}
      />,
    );
    expect(document.getElementById('client-portal-notice-dismiss-crit')).toBeNull();
    expect(document.getElementById('client-portal-notice-dismiss-pinned')).toBeNull();
    expect(document.getElementById('client-portal-notice-dismiss-ok')).not.toBeNull();
    expect(screen.getAllByRole('button', { name: 'Dismiss notice' })).toHaveLength(1);
  });

  it('hides a dismissed notice at once, then calls the action with its id', async () => {
    let resolve!: (v: { success: true }) => void;
    dismissMock.mockReturnValue(new Promise((r) => (resolve = r)));
    render(<ClientPortalNoticeBar notices={[make('a'), make('b')]} />);

    fireEvent.click(document.getElementById('client-portal-notice-dismiss-a')!);
    expect(alertFor('a')).toBeNull();
    expect(alertFor('b')).not.toBeNull();
    expect(dismissMock).toHaveBeenCalledWith('a');
    await act(async () => resolve({ success: true }));
    expect(alertFor('a')).toBeNull();
  });

  it('restores the notice when the server refuses, but keeps it hidden on not_found', async () => {
    dismissMock.mockResolvedValueOnce({ success: false, code: 'not_dismissible' });
    render(<ClientPortalNoticeBar notices={[make('a'), make('b')]} />);
    await act(async () => {
      fireEvent.click(document.getElementById('client-portal-notice-dismiss-a')!);
    });
    expect(alertFor('a')).not.toBeNull();

    dismissMock.mockResolvedValueOnce({ success: false, code: 'not_found' });
    await act(async () => {
      fireEvent.click(document.getElementById('client-portal-notice-dismiss-b')!);
    });
    expect(alertFor('b')).toBeNull();

    dismissMock.mockRejectedValueOnce(new Error('network'));
    await act(async () => {
      fireEvent.click(document.getElementById('client-portal-notice-dismiss-a')!);
    });
    expect(alertFor('a')).not.toBeNull();
  });

  it('shows 3 of 5 with "+2 more", expands to all, and the count follows dismissals', async () => {
    const five = ['1', '2', '3', '4', '5'].map((i) => make(i));
    render(<ClientPortalNoticeBar notices={five} />);

    expect(document.querySelectorAll('[id^="client-portal-notice-"][role="alert"]')).toHaveLength(3);
    const toggle = screen.getByRole('button', { name: '+2 more' });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');

    // Dismissing a visible one pulls the next into view; N drops.
    await act(async () => {
      fireEvent.click(document.getElementById('client-portal-notice-dismiss-1')!);
    });
    expect(screen.getByRole('button', { name: '+1 more' })).toBeTruthy();
    expect(alertFor('4')).not.toBeNull();
    expect(alertFor('5')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '+1 more' }));
    expect(alertFor('5')).not.toBeNull();
    expect(document.querySelectorAll('[id^="client-portal-notice-"][role="alert"]')).toHaveLength(4);

    fireEvent.click(screen.getByRole('button', { name: 'Show fewer' }));
    expect(alertFor('5')).toBeNull();
  });

  it('shows no disclosure at exactly 3 notices', () => {
    render(<ClientPortalNoticeBar notices={[make('1'), make('2'), make('3')]} />);
    expect(document.getElementById('client-portal-notice-toggle-button')).toBeNull();
  });
});
