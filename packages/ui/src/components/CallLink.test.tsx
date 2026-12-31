/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import {
  CALL_BUTTON_COOLDOWN_MS,
  CallLink,
  CallLinkProvider,
  TeamsCallLink,
  buildTeamsCallDeepLink,
  buildTelHref,
} from './CallLink';

describe('T045/T046 click-to-call', () => {
  it('builds tel: hrefs from formatted numbers and refuses empty input', () => {
    expect(buildTelHref('+1 (555) 123-4567')).toBe('tel:+15551234567');
    expect(buildTelHref('555.123.4567')).toBe('tel:5551234567');
    expect(buildTelHref('')).toBeNull();
    expect(buildTelHref(null)).toBeNull();
  });

  it('offers a normalized Zoom Phone link alongside the default dialer', () => {
    const recordCallIntent = vi.fn();
    render(<CallLinkProvider teamsCallEnabled={false} zoomPhoneConnected recordCallIntent={recordCallIntent}>
      <CallLink id="zoom-number" callIntent={{ ticketId: 'ticket' }} phoneNumber="+1 (202) 555-0100" />
    </CallLinkProvider>);
    expect(document.getElementById('zoom-number-zoom-phone')?.getAttribute('href')).toBe('zoomphonecall://+12025550100');
    const link = document.getElementById('zoom-number-zoom-phone')!;
    link.addEventListener('click', event => event.preventDefault());
    fireEvent.click(link);
    expect(recordCallIntent).toHaveBeenCalledWith({ provider: 'zoom-phone', ticketId: 'ticket', phoneNumber: '+12025550100' });
    expect(document.getElementById('zoom-number')?.getAttribute('href')).toBe('tel:+12025550100');
    cleanup();
  });

  it('builds a Teams PSTN deep link', () => {
    expect(buildTeamsCallDeepLink('+15551234567')).toBe(
      'https://teams.microsoft.com/l/call/0/0?users=4:%2B15551234567',
    );
  });

  it('renders a tel: link and no Teams link by default', () => {
    render(<CallLink id="contact-phone-1" phoneNumber="+15551234567" />);
    expect(screen.getByText('+1 555 123 4567').getAttribute('href')).toBe('tel:+15551234567');
    expect(document.getElementById('contact-phone-1-teams')).toBeNull();
    cleanup();
  });

  it('formats an extension while preserving the click-to-call E.164 target', () => {
    render(<CallLink id="contact-phone-ext" phoneNumber="+13202521658" extension="42" />);
    expect(screen.getByText('+1 320 252 1658 ext. 42').getAttribute('href')).toBe('tel:+13202521658;ext=42');
    cleanup();
  });

  it('adds the Teams call link with the custom tooltip only when Teams is active for the tenant', async () => {
    render(
      <CallLinkProvider teamsCallEnabled>
        <CallLink id="contact-phone-2" phoneNumber="+15551234567" />
      </CallLinkProvider>,
    );
    expect(document.getElementById('contact-phone-2-teams')?.getAttribute('href')).toContain(
      'teams.microsoft.com/l/call',
    );
    // The custom tooltip replaces the browser-native title while the accessible
    // name remains available to assistive technology.
    expect(document.getElementById('contact-phone-2-teams')?.getAttribute('title')).toBeNull();
    expect(document.getElementById('contact-phone-2-teams')?.getAttribute('aria-label')).toBe(
      'Call in Microsoft Teams',
    );
    fireEvent.focus(document.getElementById('contact-phone-2-teams')!);
    expect((await screen.findByRole('tooltip')).textContent).toBe('Call in Microsoft Teams');
    cleanup();
  });

  it('shows the labelled Call action only when Teams Phone is connected', () => {
    const { rerender } = render(
      <CallLinkProvider teamsCallEnabled teamsPhoneConnected={false}>
        <TeamsCallLink id="ticket-call" phoneNumber="+15551234567">Call</TeamsCallLink>
      </CallLinkProvider>,
    );
    expect(document.getElementById('ticket-call')).toBeNull();

    rerender(
      <CallLinkProvider teamsCallEnabled teamsPhoneConnected>
        <TeamsCallLink id="ticket-call" phoneNumber="+15551234567">Call</TeamsCallLink>
      </CallLinkProvider>,
    );
    expect(screen.getByText('Call').getAttribute('href')).toContain('teams.microsoft.com/l/call');
    cleanup();
  });

  it('records the ticket call intent while allowing the Teams link to open', () => {
    const recordCallIntent = vi.fn();
    render(
      <CallLinkProvider teamsCallEnabled teamsPhoneConnected recordCallIntent={recordCallIntent}>
        <TeamsCallLink
          id="ticket-call-intent"
          phoneNumber="+15551234567"
          callIntent={{ ticketId: 'ticket-1' }}
        >
          Call
        </TeamsCallLink>
      </CallLinkProvider>,
    );

    fireEvent.click(screen.getByText('Call'));

    expect(recordCallIntent).toHaveBeenCalledWith({
      ticketId: 'ticket-1',
      phoneNumber: '+15551234567',
    });
    cleanup();
  });

  it('F019: the Yeastar dial action appears only for a connected, mapped user', () => {
    const placeYeastarCall = vi.fn();
    const { rerender } = render(
      <CallLinkProvider
        teamsCallEnabled={false}
        yeastar={{ connected: true, extension: null }}
        placeYeastarCall={placeYeastarCall}
      >
        <CallLink id="contact-phone-ys" phoneNumber="+15551234567" />
      </CallLinkProvider>,
    );
    expect(document.getElementById('contact-phone-ys-yeastar')).toBeNull();

    rerender(
      <CallLinkProvider
        teamsCallEnabled={false}
        yeastar={{ connected: true, extension: '1000' }}
        placeYeastarCall={placeYeastarCall}
      >
        <CallLink id="contact-phone-ys" phoneNumber="+15551234567" callIntent={{ ticketId: 'ticket-7' }} />
      </CallLinkProvider>,
    );
    const button = document.getElementById('contact-phone-ys-yeastar')!;
    expect(button.getAttribute('aria-label')).toBe('Call via Yeastar');

    fireEvent.click(button);
    expect(placeYeastarCall).toHaveBeenCalledWith({ phoneNumber: '+15551234567', ticketId: 'ticket-7' });
    cleanup();
  });

  it('F019: two providers collapse into one call button with a menu naming each', async () => {
    const placeThreecxCall = vi.fn();
    render(
      <CallLinkProvider
        teamsCallEnabled={false}
        threecx={{ connected: true, extension: '101' }}
        placeThreecxCall={placeThreecxCall}
        yeastar={{ connected: true, extension: '1000' }}
        placeYeastarCall={vi.fn()}
      >
        <CallLink id="contact-phone-both" phoneNumber="+15551234567" />
      </CallLinkProvider>,
    );
    // Three near-identical phone icons in a row is the defect; one button is the fix.
    const trigger = document.getElementById('contact-phone-both-call-menu')!;
    expect(trigger.getAttribute('aria-label')).toBe('Call this number');

    fireEvent.keyDown(trigger, { key: 'Enter' });
    const threecxItem = await screen.findByText('Call via 3CX');
    expect(await screen.findByText('Call via Yeastar')).toBeTruthy();

    fireEvent.click(threecxItem);
    expect(placeThreecxCall).toHaveBeenCalledWith({ phoneNumber: '+15551234567', ticketId: null });
    cleanup();
  });

  it('the provider menu is guarded against repeated dialling too, not just the single button', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let release: (() => void) | undefined;
      const placeThreecxCall = vi.fn(() => new Promise<void>((resolve) => { release = resolve; }));
      const placeYeastarCall = vi.fn();
      render(
        <CallLinkProvider
          teamsCallEnabled={false}
          threecx={{ connected: true, extension: '101' }}
          placeThreecxCall={placeThreecxCall}
          yeastar={{ connected: true, extension: '1000' }}
          placeYeastarCall={placeYeastarCall}
        >
          <CallLink id="contact-phone-menu-rapid" phoneNumber="+15551234567" />
        </CallLinkProvider>,
      );
      const trigger = document.getElementById('contact-phone-menu-rapid-call-menu') as HTMLButtonElement;
      fireEvent.keyDown(trigger, { key: 'Enter' });
      fireEvent.click(await screen.findByText('Call via 3CX'));
      expect(placeThreecxCall).toHaveBeenCalledTimes(1);

      // The guard belongs to the number: while that call is in flight the menu
      // cannot be opened to place another, by either provider.
      expect(trigger.disabled).toBe(true);
      await act(async () => { release?.(); });
      expect(trigger.disabled).toBe(true);
      await act(async () => { await vi.advanceTimersByTimeAsync(CALL_BUTTON_COOLDOWN_MS + 1); });
      expect(trigger.disabled).toBe(false);
      cleanup();
    } finally {
      vi.useRealTimers();
    }
  });

  it('a call button is disabled while the call is in flight and briefly after it succeeds', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let release: (() => void) | undefined;
      const placeYeastarCall = vi.fn(() => new Promise<void>((resolve) => { release = resolve; }));
      render(
        <CallLinkProvider
          teamsCallEnabled={false}
          yeastar={{ connected: true, extension: '1000' }}
          placeYeastarCall={placeYeastarCall}
        >
          <CallLink id="contact-phone-rapid" phoneNumber="+15551234567" />
        </CallLinkProvider>,
      );
      const button = document.getElementById('contact-phone-rapid-yeastar') as HTMLButtonElement;

      // Three clicks in a few seconds placed three calls; now they place one.
      fireEvent.click(button);
      fireEvent.click(button);
      fireEvent.click(button);
      expect(placeYeastarCall).toHaveBeenCalledTimes(1);
      expect(button.disabled).toBe(true);

      await act(async () => { release?.(); });
      expect(button.disabled).toBe(true);
      await act(async () => { await vi.advanceTimersByTimeAsync(CALL_BUTTON_COOLDOWN_MS + 1); });
      expect(button.disabled).toBe(false);

      fireEvent.click(button);
      expect(placeYeastarCall).toHaveBeenCalledTimes(2);
      cleanup();
    } finally {
      vi.useRealTimers();
    }
  });
});
