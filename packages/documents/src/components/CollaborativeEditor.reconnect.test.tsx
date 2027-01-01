/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { act, render } from '@testing-library/react';
import { DOCUMENT_ROOM_RECONNECT_GRACE_MS } from '../lib/documentRoomConnection';
import { CollaborativeEditor } from './CollaborativeEditor';
import { getDocumentRoomToken } from '../actions/collaborativeEditingActions';

const listeners = new Map<string, Array<(payload: any) => void>>();
const emit = (event: string, payload: unknown) => act(() => { (listeners.get(event) ?? []).forEach((fn) => fn(payload)); });
const mockProvider = {
  awareness: { getStates: vi.fn(() => new Map()), setLocalStateField: vi.fn() },
  on: vi.fn((event: string, fn: (payload: any) => void) => { listeners.set(event, [...(listeners.get(event) ?? []), fn]); }),
  off: vi.fn(),
  setConfiguration: vi.fn(),
  connect: vi.fn(async () => undefined),
  disconnect: vi.fn(),
  destroy: vi.fn(),
  // No open socket: the renewal close resolves immediately.
  configuration: { websocketProvider: { webSocket: null, on: vi.fn(), off: vi.fn() } },
  status: 'disconnected',
  synced: false,
  hasUnsyncedChanges: false,
};
const mockYdoc = { getXmlFragment: vi.fn(() => ({ length: 0 })), destroy: vi.fn() };

vi.mock('@tiptap/react', () => ({ useEditor: vi.fn(() => null), EditorContent: () => null }));
vi.mock('@alga-psa/ui/editor', () => ({
  Emoticon: {},
  createYjsProvider: vi.fn(() => ({ provider: mockProvider, ydoc: mockYdoc })),
  AiResponseBlock: {},
  EmojiSuggestionExtension: { configure: vi.fn(() => ({})) },
  EmojiSuggestionPopup: () => null,
  MentionNode: {},
  MentionSuggestionExtension: { configure: vi.fn(() => ({})) },
  MentionSuggestionPopup: () => null,
}));
vi.mock('../actions/documentBlockContentActions', () => ({ getBlockContent: vi.fn(), updateBlockContent: vi.fn() }));
vi.mock('../actions/collaborativeEditingActions', () => ({
  getDocumentRoomToken: vi.fn(async () => ({ token: 't', expiresAt: Date.now() + 900_000 })),
}));
vi.mock('react-hot-toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const emitStatus = (status: string) => emit('status', { status });

function mount() {
  const statuses: string[] = [];
  const view = render(
    <CollaborativeEditor
      documentId="doc-1"
      tenantId="tenant-1"
      userId="user-1"
      userName="User"
      onConnectionStatusChange={(s) => statuses.push(s)}
    />
  );
  return { statuses, ...view };
}

describe('CollaborativeEditor reconnect grace', () => {
  beforeEach(() => {
    listeners.clear();
    mockProvider.status = 'disconnected';
    vi.mocked(getDocumentRoomToken).mockReset().mockResolvedValue({ token: 't', expiresAt: Date.now() + 900_000 } as any);
  });
  afterEach(() => vi.useRealTimers());

  it('reports "disconnected" before the first connection as it is (provider waiting for a token)', () => {
    const { statuses } = mount();
    expect(statuses.at(-1)).toBe('disconnected');
  });

  it('a socket that returns within the grace window never reports "disconnected"', () => {
    vi.useFakeTimers();
    const { statuses } = mount();
    emitStatus('connected');
    emitStatus('disconnected'); // planned renewal close or brief drop
    expect(statuses.at(-1)).toBe('reconnecting');
    act(() => { vi.advanceTimersByTime(DOCUMENT_ROOM_RECONNECT_GRACE_MS - 1_000); });
    emitStatus('connecting');
    emitStatus('connected');
    act(() => { vi.advanceTimersByTime(DOCUMENT_ROOM_RECONNECT_GRACE_MS * 2); });
    expect(statuses).not.toContain('stale');
    expect(statuses.filter((s) => s === 'disconnected')).toHaveLength(1); // only the pre-connect one
    expect(statuses.at(-1)).toBe('connected');
  });

  it('a socket that never returns reports "disconnected" once the grace window ends', () => {
    vi.useFakeTimers();
    const { statuses } = mount();
    emitStatus('connected');
    emitStatus('disconnected');
    emitStatus('connecting');
    act(() => { vi.advanceTimersByTime(DOCUMENT_ROOM_RECONNECT_GRACE_MS - 1); });
    expect(statuses.at(-1)).toBe('reconnecting');
    act(() => { vi.advanceTimersByTime(1); });
    expect(statuses.at(-1)).toBe('disconnected');
  });

  it('an authentication failure is a real loss immediately, even inside the grace window', () => {
    vi.useFakeTimers();
    const { statuses } = mount();
    emitStatus('connected');
    emitStatus('disconnected');
    emit('authenticationFailed', { reason: 'denied' });
    expect(statuses.at(-1)).toBe('disconnected');
    // The pending grace timer is cancelled and later raw statuses do not re-arm it.
    emitStatus('disconnected');
    expect(statuses.at(-1)).toBe('disconnected');
  });

  it('a failed credential renewal is a real loss immediately, not after the grace window', async () => {
    // First credential expires in 100ms so renewal runs almost at once; the
    // renewal credential request is then denied.
    vi.mocked(getDocumentRoomToken)
      .mockResolvedValueOnce({ token: 't1', expiresAt: Date.now() + 100 } as any)
      .mockResolvedValue({ permissionError: 'Permission denied' } as any);
    const { statuses } = mount();
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    emitStatus('connected');
    await act(async () => { await new Promise((r) => setTimeout(r, 300)); });
    expect(statuses.at(-1)).toBe('disconnected');
  });
});
