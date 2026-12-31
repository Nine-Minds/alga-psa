/**
 * Posted conversation messages keep their author's formatting. Both views run against the real
 * RichTextViewer, so these tests also guard what it renders for hostile content.
 */
import React from 'react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Conversation } from '@alga-psa/conversations';
import { FeatureFlagBootstrapProvider } from '@alga-psa/ui/capability/bootstrapContext';
import * as actions from '../../../actions/ticketConversationActions';
import { TicketConversationNavigator } from '../TicketConversationNavigator';

vi.mock('../../../actions/ticketConversationActions', () => ({
  getTicketConversationAttention: vi.fn(), acknowledgeTicketConversationMessages: vi.fn(),
  setTicketConversationFollowing: vi.fn(), setTicketConversationStatus: vi.fn(),
  createTicketConversation: vi.fn(), getTicketConversation: vi.fn(),
  canReadTicketConversationAnchor: vi.fn(), getTicketConversationActivity: vi.fn(),
  getTicketConversationCreationAudiences: vi.fn(), listTicketConversations: vi.fn(),
}));
const updateComment = vi.hoisted(() => vi.fn());
vi.mock('../../../actions/comment-actions/commentActions', () => ({ updateComment }));

// Only the editor is replaced: it "types" whatever the test put in `edited`. The viewer is the real one.
const edited = vi.hoisted(() => ({ blocks: [] as unknown[] }));
vi.mock('@alga-psa/ui/editor', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/ui/editor')>(),
  TextEditor: ({ onContentChange }: { onContentChange: (blocks: unknown[]) => void }) => (
    <button type="button" onClick={() => onContentChange(edited.blocks)}>Apply edit</button>
  ),
}));

const localesRoot = resolve(__dirname, '../../../../../../server/public/locales/en');
const en = JSON.parse(readFileSync(resolve(localesRoot, 'features/tickets.json'), 'utf8'));
const commonEn = JSON.parse(readFileSync(resolve(localesRoot, 'common.json'), 'utf8'));

vi.mock('next/navigation', async (importOriginal) => ({
  ...await importOriginal<typeof import('next/navigation')>(),
  useRouter: () => ({ push: vi.fn(), back: vi.fn() }),
}));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => {
      const [source, path] = key.startsWith('common:') ? [commonEn, key.slice('common:'.length)] : [en, key];
      const translated = path.split('.').reduce((data: any, part: string) => data?.[part], source);
      return typeof translated === 'string'
        ? translated.replace(/{{(\w+)}}/g, (match, name: string) => String(options?.[name] ?? match))
        : typeof options?.defaultValue === 'string' ? options.defaultValue : key;
    },
  }),
  useFormatters: () => ({ formatDate: (date: string) => date }),
}));

const conversation: Conversation = {
  conversationId: 'conversation-a', name: 'Escalation', audience: 'organization_private', ownerId: 'ticket-a',
  ownerType: 'ticket', tenant: 'tenant-a', kind: 'internal', kindRegistered: true, status: 'open', revision: 1,
  attentionVersion: 0, createdBy: 'technician-a', createdAt: '2026-12-24T12:00:00.000Z',
  updatedAt: '2026-12-24T12:00:00.000Z', canPost: true,
};

const text = (value: string, styles: Record<string, boolean> = {}) => ({ type: 'text', text: value, styles });
const link = (href: string, label: string) => ({ type: 'link', href, content: [text(label)] });
/** A block as the composer saves it. */
const block = (type: string, content: unknown[] | undefined, props: Record<string, unknown> = {}, children: unknown[] = []) => ({
  id: `block-${Math.random()}`, type, content, children,
  props: { textAlignment: 'left', backgroundColor: 'default', textColor: 'default', ...props },
});
const note = (...blocks: unknown[]) => JSON.stringify(blocks);

const formatted = note(
  block('heading', [text('Plan')], { level: 2 }),
  block('paragraph', [text('Bold', { bold: true }), text(' and '), text('slanted', { italic: true }),
    text(' and '), text('inline', { code: true }), text(' '), link('https://example.com/runbook', 'runbook'), text(' '),
    { type: 'mention', props: { userId: 'u1', username: 'terry', displayName: 'Terry Tech' } }]),
  block('bulletListItem', [text('First item')]),
  block('numberedListItem', [text('Step one')]),
  block('checkListItem', [text('Checked')], { checked: true }),
  block('quote', [text('Quoted ', { italic: true }), link('https://example.com/quoted', 'source')], {},
    [block('paragraph', [text('Nested under quote', { bold: true })])]),
  block('toggleListItem', [text('Toggle title', { bold: true })], {}, [block('paragraph', [text('Hidden detail')])]),
  block('divider', undefined),
  block('codeBlock', [text('npm test')]),
);

/** Each view renders the same stored message. */
const views = ['named', 'activity'] as const;
type View = typeof views[number];

let stored: { note: string | null; markdown: string | null };

async function open(view: View, value: string | null, markdown: string | null = null) {
  stored = { note: value, markdown };
  window.history.replaceState(null, '', `/msp/tickets/ticket-a?conversation=${view === 'named' ? 'conversation-a' : 'all'}`);
  render(
    <FeatureFlagBootstrapProvider initialFeatureFlags={{ 'capability:ticket-conversations': true }}>
      <TicketConversationNavigator id="ticket-navigator" ticketId="ticket-a" isInDrawer={false} readOnly={false}>
        <span />
      </TicketConversationNavigator>
    </FeatureFlagBootstrapProvider>,
  );
  const region = await screen.findByRole('region', { name: view === 'named' ? 'Escalation' : 'All activity' });
  return within(region).getAllByRole('listitem')[0];
}

async function viewer(message: HTMLElement) {
  return waitFor(() => {
    const element = message.querySelector<HTMLElement>('.bn-editor');
    expect(element).not.toBeNull();
    return element!;
  });
}

const originalScrollIntoView = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView');
beforeAll(() => {
  Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: () => {} });
  // Without this BlockNote throws, and the viewer's error boundary quietly shows plain text.
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: false, media: query, onchange: null, addListener: () => {}, removeListener: () => {},
    addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => false,
  }));
});
afterAll(() => {
  vi.unstubAllGlobals();
  if (originalScrollIntoView) Object.defineProperty(Element.prototype, 'scrollIntoView', originalScrollIntoView);
  else Reflect.deleteProperty(Element.prototype, 'scrollIntoView');
});

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ width: 720 } as DOMRect);
  vi.mocked(actions.listTicketConversations).mockResolvedValue([conversation]);
  vi.mocked(actions.getTicketConversationAttention).mockResolvedValue([]);
  vi.mocked(actions.getTicketConversationCreationAudiences).mockResolvedValue([]);
  vi.mocked(actions.acknowledgeTicketConversationMessages).mockResolvedValue({ ok: true });
  vi.mocked(actions.getTicketConversation).mockImplementation(async () => ({
    conversation,
    messagesEditable: true,
    messages: [{
      comment_id: 'message-a', thread_id: 'thread-a', parent_comment_id: null, user_id: 'technician-a', isOwn: true,
      note: stored.note, markdown_content: stored.markdown, created_at: conversation.createdAt,
    }],
  }));
  vi.mocked(actions.getTicketConversationActivity).mockImplementation(async () => [{
    commentId: 'message-a', conversationId: conversation.conversationId, conversationName: conversation.name,
    audience: conversation.audience, note: stored.note, markdownContent: stored.markdown,
    createdAt: conversation.createdAt,
  }]);
});

describe.each(views)('conversation message body in the %s view', (view) => {
  it('renders formatting as elements', async () => {
    const body = await viewer(await open(view, formatted));
    const element = (selector: string, content: string) =>
      expect([...body.querySelectorAll(selector)].map((node) => node.textContent).join('|')).toContain(content);
    element('h2', 'Plan');
    element('strong', 'Bold');
    element('em', 'slanted');
    element('code', 'inline');
    element('[data-content-type="bulletListItem"]', 'First item');
    element('[data-content-type="numberedListItem"]', 'Step one');
    element('[data-content-type="checkListItem"]', 'Checked');
    element('[data-content-type="codeBlock"] code', 'npm test');
    element('blockquote em', 'Quoted');
    element('blockquote a[href="https://example.com/quoted"]', 'source');
    element('a[href="https://example.com/runbook"]', 'runbook');
    element('strong', 'Nested under quote');
    element('[data-content-type="toggleListItem"] strong', 'Toggle title');
    expect(body).toHaveTextContent('Hidden detail');
    expect(body).toHaveTextContent('@terry');
    expect(body.querySelector('[data-content-type="divider"] hr')).not.toBeNull();
    expect(body).toHaveAttribute('contenteditable', 'false');
  });

  it.each([
    ['an empty paragraph', note({ type: 'paragraph', content: [] })],
    ['an empty string', ''],
    ['no content', null],
  ])('renders no body for %s', async (_label, value) => {
    const message = await open(view, value);
    expect(message.querySelector('.bn-editor, .prose')).toBeNull();
  });

  it.each([
    ['plain text', 'Just plain words', null, 'Just plain words'],
    ['truncated JSON', '[{"type":"paragraph",', null, '[{"type":"paragraph",'],
    ['JSON that is not a document', '[null]', null, '[null]'],
    ['a broken ProseMirror document', '{"type":"doc","content":[null]}', null, '"type":"doc"'],
    ['the markdown fallback', null, 'Older **markdown** words', 'markdown'],
  ])('keeps %s readable', async (_label, value, markdown, expected) => {
    const message = await open(view, value, markdown);
    await waitFor(() => expect(message).toHaveTextContent(expected));
  });

  it.each([true, false])('keeps an image-only message (preview=%s)', async (showPreview) => {
    const message = await open(view, note(block('image', undefined, { url: 'https://example.com/a.png', name: 'a.png', showPreview })));
    expect(await viewer(message)).not.toBeEmptyDOMElement();
  });

  it('does not make a javascript: link followable', async () => {
    const opened = vi.spyOn(window, 'open').mockReturnValue(null);
    const body = await viewer(await open(view, note(block('paragraph', [link('javascript:alert(1)', 'click me')]))));
    const anchor = within(body).getByText('click me').closest('a')!;
    expect(anchor).not.toBeNull();
    expect(anchor.getAttribute('href')).not.toMatch(/javascript:/i);
    fireEvent.click(anchor);
    expect(opened.mock.calls.flat().join(' ')).not.toMatch(/javascript:/i);
  });

  it('shows HTML typed as text as text', async () => {
    const hostile = '<img src=x onerror="alert(1)"><script>alert(2)</script>';
    const body = await viewer(await open(view, note(block('paragraph', [text(hostile)]))));
    expect(body).toHaveTextContent(hostile);
    expect(body.querySelector('script, img[onerror], img[src="x"]')).toBeNull();
  });

  it.each(['file', 'image', 'video', 'audio'].flatMap((type) => [[type, true], [type, false]] as const))(
    'does not make a javascript: %s URL runnable (preview=%s)', async (type, showPreview) => {
      const message = await open(view, note(
        block(type, undefined, { url: 'javascript:alert(1)', name: 'evil', caption: '', showPreview }),
        block('paragraph', [text('after')]),
      ));
      const body = await viewer(message);
      expect(body).toHaveTextContent('after');
      expect(body.querySelector(`[data-content-type="${type}"]`)).not.toBeNull();
      expect(body.querySelector('iframe, object, embed, script')).toBeNull();
      for (const element of message.querySelectorAll('[href]')) {
        expect(element.getAttribute('href')).not.toMatch(/javascript:/i);
      }
      // With a preview on, BlockNote puts the stored URL in a media element's src. Browsers never run
      // a javascript: URL there; anywhere else it must not appear.
      for (const element of message.querySelectorAll('[src]:not(img, video, audio)')) {
        expect(element.getAttribute('src')).not.toMatch(/javascript:/i);
      }
    });
});

describe('editing a posted message', () => {
  it('shows the new formatting after the re-read', async () => {
    updateComment.mockImplementation(async (_id: string, change: { note: string }) => { stored.note = change.note; });
    edited.blocks = [block('paragraph', [text('Now slanted', { italic: true })])];
    const message = await open('named', note(block('paragraph', [text('Was bold', { bold: true })])));
    expect((await viewer(message)).querySelector('strong')).toHaveTextContent('Was bold');

    fireEvent.click(within(message).getByRole('button', { name: 'Edit' }));
    fireEvent.click(within(message).getByRole('button', { name: 'Apply edit' }));
    fireEvent.click(within(message).getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(message.querySelector('.bn-editor em')).toHaveTextContent('Now slanted'));
    expect(message).not.toHaveTextContent('Was bold');
  });
});
