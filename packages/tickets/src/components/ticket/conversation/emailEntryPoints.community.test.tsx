/** S27: Community has no email entry point. `@enterprise` resolves to the stubs here, as in a CE build. */
import React from 'react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Conversation } from '@alga-psa/conversations';
import { FeatureFlagBootstrapProvider } from '@alga-psa/ui/capability/bootstrapContext';
import { emailConversationExtension } from '@enterprise/components/tickets/emailConversations';
import * as actions from '../../../actions/ticketConversationActions';
import { TicketConversationNavigator } from '../TicketConversationNavigator';
import { conversationComposer } from './conversationComposers';

vi.mock('../../../actions/ticketConversationActions', () => ({
  getTicketConversationAttention: vi.fn(), acknowledgeTicketConversationMessages: vi.fn(),
  setTicketConversationFollowing: vi.fn(), setTicketConversationStatus: vi.fn(),
  createTicketConversation: vi.fn(), getTicketConversation: vi.fn(),
  canReadTicketConversationAnchor: vi.fn(), getTicketConversationActivity: vi.fn(),
  getTicketConversationCreationAudiences: vi.fn(), listTicketConversations: vi.fn(),
}));
vi.mock('../../../../../../ee/server/src/components/tickets/emailConversations', () => {
  throw new Error('Community loaded the Enterprise email screens');
});
vi.mock('next/navigation', async (load) => ({
  ...(await load()) as typeof import('next/navigation'), useRouter: () => ({ push: vi.fn(), back: vi.fn() }),
}));

const en = JSON.parse(readFileSync(resolve(__dirname,
  '../../../../../../server/public/locales/en/features/tickets.json'), 'utf8'));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => String(key.split('.').reduce<any>((data, part) => data?.[part], en) ?? key)
      .replace(/{{(\w+)}}/g, (match, name) => String(options?.[name] ?? match)),
  }),
  useFormatters: () => ({ formatDate: (date: string) => date }),
}));

const emailRow: Conversation = {
  conversationId: 'email-row', name: 'Vendor', audience: 'organization_private', ownerId: 'ticket', ownerType: 'ticket',
  tenant: 'tenant', kind: 'email', kindRegistered: false, status: 'open', revision: 1, attentionVersion: 0,
  createdBy: 'other', createdAt: '2026-12-24T12:00:00.000Z', updatedAt: '2026-12-24T12:00:00.000Z', canPost: false,
};

beforeAll(() => {
  Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: () => {} });
});
beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ width: 720 } as DOMRect);
  vi.mocked(actions.listTicketConversations).mockResolvedValue([emailRow]);
  vi.mocked(actions.getTicketConversationAttention).mockResolvedValue([] as never);
  vi.mocked(actions.getTicketConversationCreationAudiences).mockResolvedValue(['organization_private']);
  vi.mocked(actions.getTicketConversationActivity).mockResolvedValue({ entries: [] } as never);
  vi.mocked(actions.getTicketConversation).mockResolvedValue({ conversation: emailRow, messages: [{
    comment_id: 'comment', thread_id: 'thread', parent_comment_id: null, user_id: 'other', note: 'Stored message',
    markdown_content: null, created_at: emailRow.createdAt,
  }] } as never);
});

describe('Community email entry points', () => {
  it('provides no email screens or composer', () => {
    expect(emailConversationExtension).toBeNull();
    expect(conversationComposer('email')).toBeNull();
  });

  it('renders none with the flag on: not in New conversation, nor on a stored email conversation', async () => {
    render(
      <FeatureFlagBootstrapProvider initialFeatureFlags={{
        'capability:ticket-conversations': true, 'capability:ticket-conversations:admit': true,
      }}>
        <TicketConversationNavigator id="nav" ticketId="ticket">
          <textarea aria-label="Native ticket composer" />
        </TicketConversationNavigator>
      </FeatureFlagBootstrapProvider>,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'New conversation' }));
    await act(async () => {});
    expect(screen.queryByRole('combobox', { name: 'Type' })).toBeNull();
    expect(screen.queryByRole('textbox', { name: 'Subject' })).toBeNull();
    expect(screen.getByRole('textbox', { name: 'Name' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'common:actions.cancel' }));

    fireEvent.click(await screen.findByRole('button', { name: /Vendor/ }));
    expect(await screen.findByText('Stored message')).toBeVisible();
    for (const name of ['Review', 'Send', 'Send again', 'Attach files']) {
      expect(screen.queryByRole('button', { name })).toBeNull();
    }
    expect(screen.queryByRole('textbox', { name: 'To' })).toBeNull();
    expect(screen.queryByRole('textbox', { name: 'Message' })).toBeNull();
    expect(document.querySelector('[id^="nav-send-"]')).toBeNull();
  });
});
