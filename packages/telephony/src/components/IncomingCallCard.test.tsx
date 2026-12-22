// @vitest-environment jsdom
import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IncomingCallPayload } from '../types/incomingCall';
import {
  patchIncomingCall,
  reduceIncomingCalls,
  type IncomingCallCardEntry,
} from '../lib/incomingCallCard';

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (_key: string, options?: { defaultValue?: string; [key: string]: unknown }) => {
      if (_key === 'telephony.incomingCall.types.Call') return 'Anruf';
      const template = options?.defaultValue ?? _key;
      return template.replace(/\{\{(\w+)\}\}/g, (_m, name) => String(options?.[name] ?? ''));
    },
  }),
  useFormatters: () => ({
    formatDate: (date: string | Date) => new Date(date).toISOString().slice(0, 10),
  }),
}));

vi.mock('@alga-psa/ui/components/Input', () => ({
  Input: ({ id, value, onChange, ...rest }: any) => (
    <input id={id} value={value} onChange={onChange} {...rest} />
  ),
}));

vi.mock('@alga-psa/ui/components/TextArea', () => ({
  TextArea: ({ id, value, onChange, ...rest }: any) => (
    <textarea id={id} value={value} onChange={onChange} {...rest} />
  ),
}));

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: any) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

import { IncomingCallCard, incomingCallIdPrefix } from './IncomingCallCard';

const matched: IncomingCallPayload = {
  callId: 'call-1',
  participantId: 'p-1',
  dn: '101',
  number: '+1 555-123-4567',
  numberE164: '+15551234567',
  callerName: 'Ada Lovelace',
  matchStatus: 'matched',
  contact: { id: 'c-1', name: 'Ada Lovelace', email: 'ada@example.com', phone: '+15551234567' },
  client: { id: 'cl-1', name: 'Analytical Engines' },
  tickets: [
    { id: 't-1', number: '1001', title: 'Printer offline', status: 'Open' },
    { id: 't-2', number: '1002', title: 'VPN drops', status: 'In progress' },
  ],
  interactions: [{ id: 'i-1', type: 'Call', title: 'Follow-up', date: '2026-09-14T09:00:00.000Z' }],
  at: '2026-09-15T10:00:00.000Z',
};

const unknown: IncomingCallPayload = {
  callId: 'call-2',
  participantId: 'p-2',
  dn: '101',
  number: '+1 555-987-6543',
  numberE164: '+15559876543',
  callerName: null,
  matchStatus: 'unmatched',
  contact: null,
  client: null,
  tickets: [],
  interactions: [],
};

const ringAt = '2026-09-15T10:00:00.000Z';

function cardFor(call: IncomingCallPayload, state: 'ringing' | 'connected' | 'wrapUp' = 'ringing'): IncomingCallCardEntry {
  const now = Date.parse(ringAt) + 1_000;
  let cards = reduceIncomingCalls([], { event: 'ringing', call, receivedAt: ringAt }, now);
  if (state !== 'ringing') {
    cards = reduceIncomingCalls(cards, { event: 'connected', call, receivedAt: '2026-09-15T10:00:05.000Z' }, now);
  }
  if (state === 'wrapUp') {
    cards = reduceIncomingCalls(cards, { event: 'ended', call, receivedAt: '2026-09-15T10:01:05.000Z' }, now);
  }
  return cards[0];
}

function renderCard(
  call: IncomingCallPayload,
  overrides: Partial<React.ComponentProps<typeof IncomingCallCard>> = {},
) {
  const props = {
    entry: cardFor(call),
    onDismiss: vi.fn(),
    onNotesChange: vi.fn(),
    onToggleCollapsed: vi.fn(),
    onNewTicket: vi.fn(),
    onCreateContact: vi.fn(),
    ...overrides,
  };
  const utils = render(<IncomingCallCard {...props} />);
  return { ...utils, ...props };
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('IncomingCallCard', () => {
  it('T057: renders name, number, client, extension, email, ticket links and interactions for a matched call', () => {
    renderCard(matched);

    expect(screen.getByText('Ada Lovelace')).toBeTruthy();
    expect(screen.getByText('+1 555-123-4567')).toBeTruthy();
    expect(screen.getByText('Analytical Engines')).toBeTruthy();
    expect(screen.getByText('Ringing extension 101')).toBeTruthy();
    expect(screen.getByText('ada@example.com')).toBeTruthy();

    const ticketLink = document.getElementById('incoming-call-ticket-t-1') as HTMLAnchorElement;
    expect(ticketLink.getAttribute('href')).toBe('/msp/tickets/t-1');
    expect(ticketLink.textContent).toContain('#1001 Printer offline');
    expect(screen.getByText('(Open)')).toBeTruthy();

    const interaction = document.getElementById('incoming-call-interaction-i-1');
    expect(interaction?.textContent).toContain('Call: Follow-up');
    expect(interaction?.textContent).toContain('2026-09-14');

    expect(document.getElementById('incoming-call-open-contact')?.getAttribute('href')).toBe('/msp/contacts/c-1');
    expect(document.getElementById('incoming-call-open-client')?.getAttribute('href')).toBe('/msp/clients/cl-1');
    expect(document.getElementById('incoming-call-new-ticket')).toBeTruthy();
    expect(document.getElementById('incoming-call-create-contact')).toBeNull();
  });

  it('localizes system interaction types while retaining custom labels', () => {
    const entry = matched.interactions![0];
    renderCard({ ...matched, interactions: [entry, { ...entry, id: 'system', isSystemType: true }] });
    expect(screen.getByText('Anruf: Follow-up')).toBeTruthy();
    expect(screen.getByText('Call: Follow-up')).toBeTruthy();
  });

  it('shows open tickets when only the client matched', () => {
    renderCard({ ...matched, contact: null, interactions: [] });
    expect(screen.getByText('#1001 Printer offline')).toBeTruthy();
    expect(document.getElementById('incoming-call-contact-email')).toBeNull();
  });

  it('T058: renders Unknown caller and Create contact for an unmatched call', () => {
    const { onCreateContact } = renderCard(unknown);

    expect(screen.getByText('Unknown caller')).toBeTruthy();
    expect(screen.getByText('+1 555-987-6543')).toBeTruthy();
    expect(document.getElementById('incoming-call-open-contact')).toBeNull();
    expect(document.getElementById('incoming-call-new-ticket')).toBeNull();
    expect(document.getElementById('incoming-call-tickets')).toBeNull();

    fireEvent.click(document.getElementById('incoming-call-create-contact')!);
    expect(onCreateContact).toHaveBeenCalledWith(unknown);
  });

  it('offers a ticket for a call matched to a client with no contact', () => {
    // The quick screen takes a client-only prefill, so a known client calling
    // from a number no contact owns is still one click from a ticket.
    const clientOnly: IncomingCallPayload = {
      ...unknown,
      matchStatus: 'matched',
      client: { id: 'cl-9', name: 'Emerald City IT' },
    };
    const { onNewTicket } = renderCard(clientOnly);
    expect(document.getElementById('incoming-call-open-client')).toBeTruthy();
    fireEvent.click(document.getElementById('incoming-call-new-ticket')!);
    expect(onNewTicket).toHaveBeenCalledWith(expect.objectContaining({ call: clientOnly }));
  });

  it('T229: Answer shows only when the PBX grants direct control and an answer handler exists', () => {
    const onAnswer = vi.fn();
    const { unmount } = renderCard({ ...matched, directControl: true }, { onAnswer });
    fireEvent.click(document.getElementById('incoming-call-answer')!);
    expect(onAnswer).toHaveBeenCalledWith({ ...matched, directControl: true });
    unmount();

    // Answering is a ring-time action; once the call is up there is nothing to answer.
    renderCard({ ...matched, directControl: true }, { entry: cardFor({ ...matched, directControl: true }, 'connected'), onAnswer });
    expect(document.getElementById('incoming-call-answer')).toBeNull();
    cleanup();

    renderCard({ ...matched, directControl: false }, { onAnswer: vi.fn() });
    expect(document.getElementById('incoming-call-answer')).toBeNull();
    cleanup();

    renderCard({ ...matched, directControl: true });
    expect(document.getElementById('incoming-call-answer')).toBeNull();
  });

  it('T059: New ticket hands the matched call, with its notes, to the host', () => {
    const entry = patchIncomingCall(
      [cardFor(matched, 'connected')],
      cardFor(matched).key,
      { notes: 'toner replaced' },
    )[0];
    const { onNewTicket } = renderCard(matched, { entry });
    fireEvent.click(document.getElementById('incoming-call-new-ticket')!);
    expect(onNewTicket).toHaveBeenCalledWith(expect.objectContaining({ notes: 'toner replaced' }));
  });

  it('Dismiss closes the card from both the header and the action row', () => {
    const { onDismiss } = renderCard(matched);
    fireEvent.click(document.getElementById('incoming-call-dismiss')!);
    fireEvent.click(document.getElementById('incoming-call-dismiss-action')!);
    expect(onDismiss).toHaveBeenCalledTimes(2);
  });

  describe('auto close', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    it('T061: closes after 60 seconds', () => {
      const { onDismiss } = renderCard(matched);
      act(() => {
        vi.advanceTimersByTime(59_999);
      });
      expect(onDismiss).not.toHaveBeenCalled();
      act(() => {
        vi.advanceTimersByTime(1);
      });
      expect(onDismiss).toHaveBeenCalledTimes(1);
    });

    it('T062: a newer call restarts the countdown', () => {
      const onDismiss = vi.fn();
      const common = {
        onDismiss,
        onNotesChange: vi.fn(),
        onToggleCollapsed: vi.fn(),
        onNewTicket: vi.fn(),
        onCreateContact: vi.fn(),
      };
      const { rerender } = render(<IncomingCallCard entry={cardFor(matched)} {...common} />);
      act(() => {
        vi.advanceTimersByTime(40_000);
      });
      rerender(<IncomingCallCard entry={cardFor(unknown)} {...common} />);
      expect(screen.getByText('Unknown caller')).toBeTruthy();
      act(() => {
        vi.advanceTimersByTime(30_000);
      });
      expect(onDismiss).not.toHaveBeenCalled();
      act(() => {
        vi.advanceTimersByTime(30_000);
      });
      expect(onDismiss).toHaveBeenCalledTimes(1);
    });

    it('a call that was answered is never closed by the countdown', () => {
      const { onDismiss } = renderCard(matched, { entry: cardFor(matched, 'connected') });
      act(() => {
        vi.advanceTimersByTime(10 * 60_000);
      });
      expect(onDismiss).not.toHaveBeenCalled();
    });
  });

  describe('the in-call state', () => {
    it('shows On call with a running timer and a notes field', () => {
      vi.setSystemTime(new Date('2026-09-15T10:01:05.000Z'));
      const { onNotesChange } = renderCard(matched, { entry: cardFor(matched, 'connected') });
      expect(screen.getByText('On call')).toBeTruthy();
      expect(document.getElementById('incoming-call-timer')?.textContent).toBe('01:00');

      const notes = document.getElementById('incoming-call-notes') as HTMLTextAreaElement;
      fireEvent.change(notes, { target: { value: 'printer offline again' } });
      expect(onNotesChange).toHaveBeenCalledWith(cardFor(matched).key, 'printer offline again');
    });

    it('reads as finished, not still talking, when the hangup never arrived', () => {
      // Dropped socket or crashed adapter: the card is still `connected` hours
      // later and the timer sits at its ceiling (plan D).
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-09-15T15:00:05.000Z'));
      renderCard(matched, { entry: cardFor(matched, 'connected') });
      expect(screen.getByText('Call ended')).toBeTruthy();
      expect(screen.queryByText('On call')).toBeNull();
      expect(document.getElementById('incoming-call-timer')?.textContent).toBe('240:00+');
    });

    it('stays up after hangup, as Call ended with a stopped timer', () => {
      renderCard(matched, { entry: cardFor(matched, 'wrapUp') });
      expect(screen.getByText('Call ended')).toBeTruthy();
      expect(document.getElementById('incoming-call-timer')?.textContent).toBe('01:00');
      expect(document.getElementById('incoming-call-notes')).toBeTruthy();
    });

    it('collapses so it does not cover the page, and says so to a screen reader', () => {
      const key = cardFor(matched).key;
      const { onToggleCollapsed, rerender } = renderCard(matched, { entry: cardFor(matched, 'connected') });
      const toggle = document.getElementById('incoming-call-collapse')!;
      expect(toggle.getAttribute('aria-expanded')).toBe('true');
      expect(toggle.getAttribute('aria-controls')).toBe('incoming-call-body');
      fireEvent.click(toggle);
      expect(onToggleCollapsed).toHaveBeenCalledWith(key, true);

      const collapsed = patchIncomingCall([cardFor(matched, 'connected')], key, { collapsed: true })[0];
      rerender(
        <IncomingCallCard
          entry={collapsed}
          onDismiss={vi.fn()}
          onNotesChange={vi.fn()}
          onToggleCollapsed={vi.fn()}
          onNewTicket={vi.fn()}
          onCreateContact={vi.fn()}
        />,
      );
      expect((document.getElementById('incoming-call-body') as HTMLElement).hidden).toBe(true);
      expect(document.getElementById('incoming-call-collapse')?.getAttribute('aria-expanded')).toBe('false');
    });

    it('never drops typed notes on the first close: it asks first', () => {
      const key = cardFor(matched).key;
      const entry = patchIncomingCall([cardFor(matched, 'wrapUp')], key, { notes: 'call back at 4' })[0];
      const { onDismiss } = renderCard(matched, { entry });
      fireEvent.click(document.getElementById('incoming-call-dismiss')!);
      expect(onDismiss).not.toHaveBeenCalled();
      expect(document.getElementById('incoming-call-discard-warning')).toBeTruthy();
      fireEvent.click(document.getElementById('incoming-call-dismiss-action')!);
      expect(onDismiss).toHaveBeenCalledWith(key);
    });

    it('opens a collapsed card to ask, rather than discarding notes unseen', () => {
      // The warning lives in the body, which a collapsed card hides: without
      // opening it, the second click on the header's X would drop typed notes
      // with nothing shown and nothing announced.
      const key = cardFor(matched).key;
      const entry = patchIncomingCall([cardFor(matched, 'connected')], key, {
        notes: 'call back at 4',
        collapsed: true,
      })[0];
      const { onDismiss, onToggleCollapsed } = renderCard(matched, { entry });

      fireEvent.click(document.getElementById('incoming-call-dismiss')!);

      expect(onDismiss).not.toHaveBeenCalled();
      expect(onToggleCollapsed).toHaveBeenCalledWith(key, false);
    });

    it('a caller the agent may not see is not named, and Create contact is withheld', () => {
      renderCard({ ...unknown, matchStatus: 'restricted' });
      expect(screen.getByText('Caller cannot be shown')).toBeTruthy();
      expect(document.getElementById('incoming-call-create-contact')).toBeNull();
      expect(document.getElementById('incoming-call-restricted-note')).toBeTruthy();
    });
  });

  describe('finding the right person', () => {
    const ambiguous: IncomingCallPayload = {
      ...unknown,
      callId: 'call-3',
      matchStatus: 'ambiguous',
      candidates: [
        { contactId: 'c-1', contactName: 'Ada Lovelace', clientId: 'cl-1', clientName: 'Analytical Engines' },
        { contactId: 'c-2', contactName: 'Grace Hopper', clientId: 'cl-2', clientName: 'Mark I' },
      ],
    };

    it('lists the candidates for an ambiguous number instead of offering Create contact', () => {
      const onPickParty = vi.fn();
      renderCard(ambiguous, { entry: cardFor(ambiguous, 'connected'), onPickParty, onSearch: vi.fn() });

      expect(document.getElementById('incoming-call-create-contact')).toBeNull();
      expect(screen.getByText('Ada Lovelace · Analytical Engines')).toBeTruthy();
      fireEvent.click(document.getElementById('incoming-call-candidate-1')!);
      expect(onPickParty).toHaveBeenCalledWith(
        expect.objectContaining({ key: cardFor(ambiguous).key }),
        { contactId: 'c-2', clientId: 'cl-2' },
      );
    });

    it('shows the search up front for an unknown caller and hides it behind a link for a known one', () => {
      renderCard(unknown, { onSearch: vi.fn() });
      expect(document.getElementById('incoming-call-search-input')).toBeTruthy();
      expect(document.getElementById('incoming-call-not-this-person')).toBeNull();
      cleanup();

      renderCard(matched, { onSearch: vi.fn() });
      expect(document.getElementById('incoming-call-search-input')).toBeNull();
      const link = document.getElementById('incoming-call-not-this-person')!;
      expect(link.getAttribute('aria-expanded')).toBe('false');
      fireEvent.click(link);
      expect(document.getElementById('incoming-call-search-input')).toBeTruthy();
    });

    it('a search hit picks a party, and a ticket hit links the call to that ticket', async () => {
      const onPickParty = vi.fn();
      const onLinkTicket = vi.fn();
      const onSearch = vi.fn(async () => [
        { type: 'contact' as const, id: 'c-7', title: 'Dorothy Gale', subtitle: 'Kansas Co' },
        { type: 'ticket' as const, id: 't-7', title: '#1007 Tornado damage' },
      ]);
      renderCard(unknown, { onSearch, onPickParty, onLinkTicket });

      await act(async () => {
        fireEvent.change(document.getElementById('incoming-call-search-input')!, { target: { value: 'doro' } });
      });
      expect(onSearch).toHaveBeenCalledWith('doro');

      fireEvent.click(document.getElementById('incoming-call-search-hit-contact-c-7')!);
      expect(onPickParty).toHaveBeenCalledWith(expect.anything(), { contactId: 'c-7' });

      fireEvent.click(document.getElementById('incoming-call-search-hit-ticket-t-7')!);
      expect(onLinkTicket).toHaveBeenCalledWith(expect.anything(), 't-7');
    });

    it('offers to save an unknown number onto the picked contact, but not one it already has', () => {
      const onSaveNumberToContact = vi.fn();
      const contactWithOtherNumber: IncomingCallPayload = {
        ...matched,
        contact: { ...matched.contact!, phone: '+15559999999' },
      };
      renderCard(contactWithOtherNumber, { onSaveNumberToContact });
      fireEvent.click(document.getElementById('incoming-call-save-number')!);
      expect(onSaveNumberToContact).toHaveBeenCalled();
      cleanup();

      renderCard(matched, { onSaveNumberToContact });
      expect(document.getElementById('incoming-call-save-number')).toBeNull();
    });

    it('logs the call on an open ticket straight from the card', () => {
      const onLinkTicket = vi.fn();
      renderCard(matched, { onLinkTicket });
      fireEvent.click(document.getElementById('incoming-call-link-ticket-t-1')!);
      expect(onLinkTicket).toHaveBeenCalledWith(expect.anything(), 't-1');
    });

    it('opens a recent interaction instead of printing it as text', () => {
      const onOpenInteraction = vi.fn();
      renderCard(matched, { onOpenInteraction });
      const interaction = document.getElementById('incoming-call-interaction-i-1')!;
      expect(interaction.tagName).toBe('BUTTON');
      fireEvent.click(interaction);
      expect(onOpenInteraction).toHaveBeenCalledWith('i-1');
    });
  });

  it('a second, stacked card carries its own ids', () => {
    renderCard(matched);
    render(
      <IncomingCallCard
        entry={cardFor(unknown, 'connected')}
        idPrefix={incomingCallIdPrefix(unknown.callId)}
        onDismiss={vi.fn()}
        onNotesChange={vi.fn()}
        onToggleCollapsed={vi.fn()}
        onNewTicket={vi.fn()}
        onCreateContact={vi.fn()}
      />,
    );
    expect(document.getElementById('incoming-call-card')).toBeTruthy();
    expect(document.getElementById('incoming-call-call-2-card')).toBeTruthy();
    // The stacked card owns its own notes field; nothing collides with the first card's ids.
    expect(document.getElementById('incoming-call-call-2-notes')).toBeTruthy();
    expect(document.querySelectorAll('[id="incoming-call-call-2-card"]')).toHaveLength(1);
  });

  it('T063: is a non-modal surface whose buttons all carry kebab-case ids', () => {
    renderCard(matched);
    const card = document.getElementById('incoming-call-card')!;
    // A landmark, with one small live region inside it: a live region around
    // the whole card would re-announce every field each second of the call.
    expect(card.getAttribute('role')).toBe('region');
    expect(card.getAttribute('aria-label')).toContain('Ada Lovelace');
    const announcement = document.getElementById('incoming-call-announcement')!;
    expect(announcement.getAttribute('role')).toBe('status');
    expect(announcement.className).toContain('sr-only');
    expect(card.getAttribute('aria-modal')).toBeNull();

    const buttons = Array.from(card.querySelectorAll('button, a'));
    expect(buttons.length).toBeGreaterThan(0);
    for (const element of buttons) {
      expect(element.id).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
    }
  });
});
