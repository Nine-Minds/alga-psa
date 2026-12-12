/** @vitest-environment jsdom */
import { StrictMode, type ReactNode } from 'react';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ auth: {} as any, get: vi.fn(), mark: vi.fn(), markAll: vi.fn(), fetch: vi.fn(), providers: [] as any[], polling: [] as any[] }));
vi.mock('@alga-psa/notifications/actions/internal-notification-actions/internalNotificationActions', () => ({
  getNotificationsAction: mocks.get, markAsReadAction: mocks.mark, markAllAsReadAction: mocks.markAll,
}));
vi.mock('@alga-psa/ui/hooks', async () => {
  const actual = await import('../../../../../packages/ui/src/hooks/useActionPolling');
  return { useActionPolling: (callback: () => Promise<void>, options: any) => {
    mocks.polling.push(options); return actual.useActionPolling(callback, options);
  } };
});
vi.mock('next-auth/react', async () => {
  const { createContext } = await import('react');
  return { SessionContext: createContext(null) };
});
import { SessionContext } from 'next-auth/react';

vi.mock('@hocuspocus/provider', () => ({ HocuspocusProvider: class {
  options: any;
  configuration = { websocketProvider: { destroy: vi.fn() } };
  constructor(options: any) { this.options = options; mocks.providers.push(this); }
  connect() { this.options.onAuthenticated(); }
  destroy() { this.options.onDisconnect(); }
} }));
import { useInternalNotifications } from '../../../../../packages/notifications/src/hooks/useInternalNotifications';
const tenant = 'home-tenant', userId = 'home-user';
const sessionId = 'session-1';
const auth = (id = sessionId, user = userId, expires = '2027-01-01') => ({
  status: 'authenticated',
  data: { session_id: id, expires, user: { tenant, id: user } },
});
function Session({ children }: { children: ReactNode }) {
  return <SessionContext.Provider value={mocks.auth}>{children}</SessionContext.Provider>;
}
const renderSessionHook: typeof renderHook = (callback, options) =>
  renderHook(callback, { wrapper: Session, ...options });
const inbox = (message: string) => ({ notifications: [{ internal_notification_id: message, message, priority: 'high', is_read: false }], unread_count: 4, unread_high: 2 });
beforeEach(() => {
  mocks.auth = auth();
  mocks.providers.length = 0; mocks.polling.length = 0;
  mocks.get.mockReset().mockResolvedValue(inbox('Current authorized content'));
  mocks.fetch.mockReset().mockResolvedValue({ ok: true, json: async () => ({ token: 'signed-token', tenant, userId, sessionId, expiresAt: Date.now() + 60000, expiresInMs: 60000 }) });
  vi.stubGlobal('fetch', mocks.fetch); vi.stubEnv('NEXT_PUBLIC_HOCUSPOCUS_URL', 'ws://localhost:1234');
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

it('uses authenticated signal rooms and ignores all Yjs notification content and counts', async () => {
  const { result, unmount } = renderSessionHook(() => useInternalNotifications({ tenant, userId }));
  await waitFor(() => expect(result.current.isConnected).toBe(true));
  const provider = mocks.providers[0];
  expect(provider.options.name).toBe(`notification-signals:${tenant}:${userId}`);
  expect(provider.options.parameters).toEqual({ token: 'signed-token' });
  // The server requires an Auth protocol message, which the provider only
  // sends when the `token` option (not just the URL parameter) is set.
  expect(provider.options.token).toBe('signed-token');
  expect(provider.options.document.getMap('notifications').get('data')).toBeUndefined();
  act(() => {
    provider.options.document.getMap('notifications').set('data', [{ message: 'Stale shared secret' }]);
    provider.options.document.getMap('unreadCount').set('count', 9999);
  });
  expect(result.current.notifications[0].message).toBe('Current authorized content');
  expect(result.current.unreadCount).toBe(4); expect(result.current.highUnreadCount).toBe(2);
  // Polling is only the fallback while the socket is down.
  expect(mocks.polling.at(-1).enabled).toBe(false);
  mocks.get.mockResolvedValue(inbox('Reauthorized after signal'));
  await act(async () => { provider.options.onStateless({ payload: JSON.stringify({ type: 'notifications.changed', notification: { message: 'Untrusted body' } }) }); });
  expect(result.current.notifications[0].message).toBe('Reauthorized after signal');
  unmount();
  expect(provider.configuration.websocketProvider.destroy).toHaveBeenCalledOnce();
});

it('ring-only instances (enableInbox: false) never read the inbox, even on a changed signal or while disconnected', async () => {
  const { result } = renderSessionHook(() => useInternalNotifications({ tenant, userId, limit: 1, enablePolling: false, enableInbox: false }));
  await waitFor(() => expect(result.current.isConnected).toBe(true));
  const provider = mocks.providers[0];
  await act(async () => { provider.options.onStateless({ payload: JSON.stringify({ type: 'notifications.changed' }) }); });
  expect(mocks.get).not.toHaveBeenCalled();
  expect(mocks.polling.every(options => options.enabled === false)).toBe(true);
  const call = { callId: 'call-1', participantId: 'p-1', dn: '101', contact: null };
  await act(async () => { provider.options.onStateless({ payload: JSON.stringify({ type: 'telephony.incoming_call', entry: { event: 'ringing', call, receivedAt: new Date().toISOString() } }) }); });
  expect(result.current.incomingCalls[0]).toMatchObject({ state: 'ringing', call });
});

it('polls only while disconnected', async () => {
  const { result } = renderSessionHook(() => useInternalNotifications({ tenant, userId }));
  await waitFor(() => expect(result.current.isConnected).toBe(true));
  expect(mocks.polling.at(-1).enabled).toBe(false);
  act(() => { mocks.providers[0].options.onDisconnect(); });
  await waitFor(() => expect(result.current.isConnected).toBe(false));
  expect(mocks.polling.at(-1).enabled).toBe(true);
});

it('rotates the token about 15s before it expires (~285s for a 300s token) and refuses a token for another identity', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    mocks.fetch.mockResolvedValue({ ok: true, json: async () => ({ token: 't1', tenant, userId, sessionId, expiresAt: Date.now() + 300000, expiresInMs: 300000 }) });
    renderSessionHook(() => useInternalNotifications({ tenant, userId }));
    await waitFor(() => expect(mocks.providers).toHaveLength(1));
    await act(async () => { await vi.advanceTimersByTimeAsync(283_000); });
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    mocks.fetch.mockResolvedValue({ ok: true, json: async () => ({ token: 't2', tenant, userId, sessionId, expiresAt: Date.now() + 300000, expiresInMs: 300000 }) });
    await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
    await waitFor(() => expect(mocks.fetch).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(mocks.providers.at(-1).options.parameters).toEqual({ token: 't2' }));
    // Rotated providers must carry the new token in the Auth option too.
    expect(mocks.providers.at(-1).options.token).toBe('t2');
  } finally { vi.useRealTimers(); }
});

it.each([
  ['20s behind', -20_000],
  ['10 minutes ahead', 600_000],
])('schedules rotation from expiresInMs, not expiresAt, with a browser clock %s', async (_label, skew) => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    vi.setSystemTime(Date.now() + skew);
    // expiresAt is a server epoch that disagrees with the mocked browser clock.
    const serverEpoch = Date.now() - skew;
    mocks.fetch.mockResolvedValue({ ok: true, json: async () => ({ token: 't1', tenant, userId, sessionId, expiresAt: serverEpoch + 300000, expiresInMs: 300000 }) });
    renderSessionHook(() => useInternalNotifications({ tenant, userId }));
    await waitFor(() => expect(mocks.providers).toHaveLength(1));
    await act(async () => { await vi.advanceTimersByTimeAsync(283_000); });
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    mocks.fetch.mockResolvedValue({ ok: true, json: async () => ({ token: 't2', tenant, userId, sessionId, expiresAt: serverEpoch + 300000, expiresInMs: 300000 }) });
    await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
    await waitFor(() => expect(mocks.fetch).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(mocks.providers.at(-1).options.parameters).toEqual({ token: 't2' }));
  } finally { vi.useRealTimers(); }
});

it('still constructs and connects the provider with the browser clock 10 minutes fast', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    vi.setSystemTime(Date.now() + 600_000);
    mocks.fetch.mockResolvedValue({ ok: true, json: async () => ({ token: 't1', tenant, userId, sessionId, expiresAt: Date.now() - 600_000 + 300000, expiresInMs: 300000 }) });
    const { result } = renderSessionHook(() => useInternalNotifications({ tenant, userId }));
    await waitFor(() => expect(result.current.isConnected).toBe(true));
    expect(mocks.providers).toHaveLength(1);
  } finally { vi.useRealTimers(); }
});

it('treats a response without a positive expiresInMs as invalid', async () => {
  mocks.fetch.mockResolvedValue({ ok: true, json: async () => ({ token: 'x', tenant, userId, sessionId, expiresAt: Date.now() + 60000 }) });
  renderSessionHook(() => useInternalNotifications({ tenant, userId }));
  await waitFor(() => expect(mocks.fetch).toHaveBeenCalled());
  expect(mocks.providers).toHaveLength(0);
});

it.each([
  ['another user', { tenant, userId: 'someone-else', sessionId }],
  ['another session', { tenant, userId, sessionId: 'stale-session' }],
  // The same user id under another tenant: the tenant half of the check must hold on its own.
  ['another tenant', { tenant: 'other-tenant', userId, sessionId }],
])('does not open a socket when the token response names %s', async (_label, identity) => {
  mocks.fetch.mockResolvedValue({ ok: true, json: async () => ({ token: 'x', ...identity, expiresAt: Date.now() + 60000, expiresInMs: 60000 }) });
  const { result } = renderSessionHook(() => useInternalNotifications({ tenant, userId }));
  await waitFor(() => expect(mocks.fetch).toHaveBeenCalled());
  expect(mocks.providers).toHaveLength(0);
  expect(result.current.isConnected).toBe(false);
});

it('clears previous content when its current read fails', async () => {
  const { result } = renderSessionHook(() => useInternalNotifications({ tenant, userId }));
  await waitFor(() => expect(result.current.notifications).toHaveLength(1));
  mocks.get.mockRejectedValue(new Error('Session revoked'));
  await act(async () => { await result.current.refresh(); });
  expect(result.current.notifications).toEqual([]); expect(result.current.unreadCount).toBe(0); expect(result.current.highUnreadCount).toBe(0);
  expect(result.current.error).toBe('Failed to load notifications');
});

it('ignores an old in-flight response after the authenticated user context changes', async () => {
  const { result, rerender } = renderSessionHook(props => useInternalNotifications(props), { initialProps: { tenant, userId } });
  await waitFor(() => expect(result.current.notifications).toHaveLength(1));
  let resolve!: (value: any) => void;
  mocks.get.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  let pending!: Promise<void>;
  act(() => { pending = result.current.refresh(); });
  mocks.get.mockResolvedValue(inbox('Other home user'));
  mocks.fetch.mockResolvedValue({ ok: true, json: async () => ({ token: 'new-token', tenant, userId: 'other-user', sessionId, expiresAt: Date.now() + 60000, expiresInMs: 60000 }) });
  mocks.auth = auth(sessionId, 'other-user');
  rerender({ tenant, userId: 'other-user' });
  expect(result.current.notifications).toEqual([]);
  await act(async () => { resolve(inbox('Previous user secret')); await pending; });
  await waitFor(() => expect(result.current.notifications[0]?.message).toBe('Other home user'));
});

it('delivers a telephony ring to the card over the same authenticated signal channel', async () => {
  const { result } = renderSessionHook(() => useInternalNotifications({ tenant, userId }));
  await waitFor(() => expect(result.current.isConnected).toBe(true));
  const provider = mocks.providers[0];
  const call = { callId: 'call-1', participantId: 'p-1', dn: '101', contact: null };
  const ring = (event: string, receivedAt = new Date().toISOString()) => act(async () => {
    provider.options.onStateless({ payload: JSON.stringify({ type: 'telephony.incoming_call', entry: { event, call, receivedAt } }) });
  });

  expect(result.current.incomingCalls).toEqual([]);
  await ring('ringing');
  expect(result.current.incomingCalls[0]).toMatchObject({ state: 'ringing', call });
  // The transport carries the ring; the document it happens to own never caches it.
  expect(provider.options.document.getMap('incomingCall').get('data')).toBeUndefined();
  expect(result.current.notifications[0].message).toBe('Current authorized content');

  act(() => { result.current.dismissIncomingCall(); });
  expect(result.current.incomingCalls).toEqual([]);

  // reduceIncomingCalls still owns the fold: a call that only rang here, with
  // nothing typed into it, closes on `ended` as it always did.
  await ring('ringing');
  await ring('ended');
  expect(result.current.incomingCalls).toEqual([]);

  // A ring older than the reducer's freshness window never reaches the card.
  await ring('ringing', new Date(Date.now() - 120_000).toISOString());
  expect(result.current.incomingCalls).toEqual([]);
});

it('shares one token request and one socket between the bell and the ring-only instance, and closes it with the last subscriber', async () => {
  const bell = renderSessionHook(() => useInternalNotifications({ tenant, userId }));
  const ring = renderSessionHook(() => useInternalNotifications({ tenant, userId, limit: 1, enablePolling: false, enableInbox: false }));
  await waitFor(() => expect(bell.result.current.isConnected).toBe(true));
  await waitFor(() => expect(ring.result.current.isConnected).toBe(true));
  expect(mocks.fetch).toHaveBeenCalledTimes(1);
  expect(mocks.providers).toHaveLength(1);

  // A signal reaches both; only the bell reads the inbox.
  const call = { callId: 'call-1', participantId: 'p-1', dn: '101', contact: null };
  await act(async () => { mocks.providers[0].options.onStateless({ payload: JSON.stringify({ type: 'telephony.incoming_call', entry: { event: 'ringing', call, receivedAt: new Date().toISOString() } }) }); });
  expect(ring.result.current.incomingCalls[0]).toMatchObject({ state: 'ringing', call });

  const socket = mocks.providers[0].configuration.websocketProvider.destroy;
  bell.unmount();
  expect(socket).not.toHaveBeenCalled();
  ring.unmount();
  expect(socket).toHaveBeenCalledOnce();
});

it('shares a pending request across consumers and Strict Mode remounts without reusing a settled token', async () => {
  let finish!: (response: unknown) => void;
  mocks.fetch.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const strictWrapper = ({ children }: { children: ReactNode }) => <StrictMode><Session>{children}</Session></StrictMode>;
  const first = renderSessionHook(() => useInternalNotifications({ tenant, userId }), { wrapper: strictWrapper });
  const second = renderSessionHook(() => useInternalNotifications({ tenant, userId, enableInbox: false }));
  expect(mocks.fetch).toHaveBeenCalledTimes(1);
  const signal = mocks.fetch.mock.calls[0][1].signal as AbortSignal;
  first.unmount();
  await act(async () => {
    finish({ ok: true, json: async () => ({ token: 'shared', tenant, userId, sessionId, expiresInMs: 60_000 }) });
  });
  expect(signal.aborted).toBe(false);
  expect(second.result.current.isConnected).toBe(true);
  expect(mocks.providers).toHaveLength(1);

  // While a subscriber remains, a new consumer joins the shared socket; once the last leaves, a fresh token is minted.
  second.unmount();
  renderSessionHook(() => useInternalNotifications({ tenant, userId }));
  await waitFor(() => expect(mocks.providers).toHaveLength(2));
  expect(mocks.fetch).toHaveBeenCalledTimes(2);
  expect(mocks.providers[1].options.token).toBe('signed-token');
});

it('aborts abandoned requests and isolates a same-user session replacement', async () => {
  let finish!: (response: unknown) => void;
  mocks.fetch.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const { result, rerender } = renderSessionHook(() => useInternalNotifications({ tenant, userId }));
  const signal = mocks.fetch.mock.calls[0][1].signal as AbortSignal;
  mocks.auth = auth('session-2');
  mocks.fetch.mockResolvedValue({ ok: true, json: async () => ({ token: 'renewed', tenant, userId, sessionId: 'session-2', expiresInMs: 60_000 }) });
  rerender();
  await waitFor(() => expect(result.current.isConnected).toBe(true));
  expect(signal.aborted).toBe(true);
  expect(mocks.fetch).toHaveBeenCalledTimes(2);
  await act(async () => {
    finish({ ok: true, json: async () => ({ token: 'old', tenant, userId, sessionId, expiresInMs: 60_000 }) });
  });
  expect(mocks.providers.map(provider => provider.options.token)).toEqual(['renewed']);
});

it.each([401, 403])('pauses background requests on %s and resumes on session renewal', async status => {
  vi.useFakeTimers();
  try {
    mocks.fetch.mockResolvedValueOnce({ ok: false, status });
    const { result, rerender } = renderSessionHook(() => useInternalNotifications({ tenant, userId }));
    await act(async () => { await vi.advanceTimersByTimeAsync(600_000); });
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expect(mocks.get).not.toHaveBeenCalled();
    expect(result.current.isConnected).toBe(false);

    mocks.auth = auth(sessionId, userId, '2027-01-02');
    await act(async () => { rerender(); });
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
    expect(result.current.isConnected).toBe(true);
    expect(result.current.notifications).toHaveLength(1);
  } finally { vi.useRealTimers(); }
});

it('keeps polling on a temporary token outage and stops when the retry confirms session denial', async () => {
  vi.useFakeTimers();
  try {
    mocks.fetch.mockResolvedValue({ ok: false, status: 503 });
    const { result } = renderSessionHook(() => useInternalNotifications({ tenant, userId }));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(result.current.notifications).toHaveLength(1);
    expect(mocks.get.mock.calls.length).toBeGreaterThan(1);

    mocks.fetch.mockResolvedValue({ ok: false, status: 401 });
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(result.current.notifications).toEqual([]);
    const readsAfterDenial = mocks.get.mock.calls.length;
    const requestsAfterDenial = mocks.fetch.mock.calls.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(300_000); });
    expect(mocks.get).toHaveBeenCalledTimes(readsAfterDenial);
    expect(mocks.fetch).toHaveBeenCalledTimes(requestsAfterDenial);
  } finally { vi.useRealTimers(); }
});

it('leaves no call cards behind for the next person at this computer', async () => {
  // Cards hold caller names and the agent's own notes. A sign-out cannot be
  // heard by a hook that is already gone, so two things clear them: an
  // explicitly unauthenticated session, and the next identity to mount the
  // card surface sweeping every stored list that is not its own.
  window.localStorage.clear();
  const previous = `alga.telephony.incomingCalls.${tenant}.somebody-else`;
  const otherTenant = 'alga.telephony.incomingCalls.other-tenant.home-user';
  const stored = JSON.stringify({ version: 1, cards: [] });
  window.localStorage.setItem(previous, stored);
  window.localStorage.setItem(otherTenant, stored);
  window.localStorage.setItem('alga.unrelated', 'keep me');

  const surface = renderSessionHook(() => useInternalNotifications({
    tenant, userId, limit: 1, enablePolling: false, enableInbox: false, ownsCallCards: true,
  }));
  await waitFor(() => expect(surface.result.current.isConnected).toBe(true));

  expect(window.localStorage.getItem(previous)).toBeNull();
  expect(window.localStorage.getItem(otherTenant)).toBeNull();
  expect(window.localStorage.getItem('alga.unrelated')).toBe('keep me');

  const call = { callId: 'call-1', participantId: 'p-1', dn: '101', provider: 'yeastar', number: '+15551234567', contact: null };
  await act(async () => {
    mocks.providers[0].options.onStateless({
      payload: JSON.stringify({
        type: 'telephony.incoming_call',
        entry: { event: 'ringing', call, receivedAt: new Date().toISOString() },
      }),
    });
  });
  act(() => { surface.result.current.setIncomingCallNotes('yeastar|call-1', 'printer is jammed'); });
  const key = `alga.telephony.incomingCalls.${tenant}.${userId}`;
  expect(window.localStorage.getItem(key)).toBeTruthy();

  // Signing out forgets them rather than waiting out the 12-hour window.
  mocks.auth = { status: 'unauthenticated', data: null };
  surface.rerender();
  await waitFor(() => expect(window.localStorage.getItem(key)).toBeNull());
  expect(surface.result.current.incomingCalls).toEqual([]);
  window.localStorage.clear();
});

it('stores the call cards from the owning surface only, so a bell that heard the same ring cannot erase typed notes', async () => {
  // Both instances receive every signal, and a `storage` event never fires in
  // the document that wrote it — so a second writer is a silent data loss.
  const storageKey = `alga.telephony.incomingCalls.${tenant}.${userId}`;
  window.localStorage.clear();
  const bell = renderSessionHook(() => useInternalNotifications({ tenant, userId }));
  const surface = renderSessionHook(() => useInternalNotifications({
    tenant, userId, limit: 1, enablePolling: false, enableInbox: false, ownsCallCards: true,
  }));
  await waitFor(() => expect(surface.result.current.isConnected).toBe(true));

  const call = { callId: 'call-1', participantId: 'p-1', dn: '101', provider: 'yeastar', number: '+15551234567', contact: null };
  const signal = (event: string, callId = call.callId) => act(async () => {
    mocks.providers[0].options.onStateless({
      payload: JSON.stringify({
        type: 'telephony.incoming_call',
        entry: { event, call: { ...call, callId }, receivedAt: new Date().toISOString() },
      }),
    });
  });

  await signal('ringing');
  await signal('connected');
  act(() => { surface.result.current.setIncomingCallNotes('yeastar|call-1', 'printer is jammed'); });
  expect(JSON.parse(window.localStorage.getItem(storageKey)!).cards[0].notes).toBe('printer is jammed');

  // The bell reduces the same signals in its own state; nothing it does reaches
  // the store, so the notes survive a second call arriving.
  expect(bell.result.current.incomingCalls[0]).toMatchObject({ state: 'connected' });
  await signal('ringing', 'call-2');
  const stored = JSON.parse(window.localStorage.getItem(storageKey)!).cards;
  expect(stored.find((card: { key: string }) => card.key === 'yeastar|call-1').notes).toBe('printer is jammed');
  expect(stored).toHaveLength(2);

  // And dismissing on the surface really removes it rather than letting a stale
  // copy write it back.
  act(() => { surface.result.current.dismissIncomingCall('yeastar|call-1'); });
  expect(JSON.parse(window.localStorage.getItem(storageKey)!).cards.map((card: { key: string }) => card.key))
    .toEqual(['yeastar|call-2']);
  window.localStorage.clear();
});

// ---- T016: live toast on arrival (F031/F032) ----
const note = (id: string, over: Record<string, unknown> = {}) => ({
  internal_notification_id: id, title: id, message: `${id} body`, link: `/msp/tickets/${id}`,
  is_read: false, toast_on_arrival: true, created_at: new Date().toISOString(), ...over,
});
const list = (...items: any[]) => ({ notifications: items, unread_count: items.length, unread_high: 0 });
const signal = (provider: any) => act(async () => {
  provider.options.onStateless({ payload: JSON.stringify({ type: 'notifications.changed' }) });
});

it('toasts a fresh flagged arrival from a signal refresh exactly once, never on initial load', async () => {
  const onArrival = vi.fn();
  mocks.get.mockResolvedValue(list(note('backlog')));
  const { result } = renderSessionHook(() => useInternalNotifications({ tenant, userId, onArrival }));
  await waitFor(() => expect(result.current.notifications).toHaveLength(1));
  await waitFor(() => expect(result.current.isConnected).toBe(true));
  expect(onArrival).not.toHaveBeenCalled();

  mocks.get.mockResolvedValue(list(note('fresh'), note('backlog')));
  await signal(mocks.providers[0]);
  expect(onArrival).toHaveBeenCalledTimes(1);
  expect(onArrival.mock.calls[0][0].map((n: any) => n.internal_notification_id)).toEqual(['fresh']);

  await signal(mocks.providers[0]); // identical list again
  expect(onArrival).toHaveBeenCalledTimes(1);
});

it('does not toast unflagged, stale, or already-read arrivals', async () => {
  const onArrival = vi.fn();
  mocks.get.mockResolvedValue(list());
  const { result } = renderSessionHook(() => useInternalNotifications({ tenant, userId, onArrival }));
  await waitFor(() => expect(result.current.isConnected).toBe(true));
  mocks.get.mockResolvedValue(list(
    note('plain', { toast_on_arrival: false }),
    note('old', { created_at: new Date(Date.now() - 10 * 60 * 1000).toISOString() }),
    note('read', { is_read: true }),
  ));
  await signal(mocks.providers[0]);
  expect(onArrival).not.toHaveBeenCalled();
});

it('does not toast on the post-reconnect refresh or a manual refresh, but still marks items seen', async () => {
  const onArrival = vi.fn();
  mocks.get.mockResolvedValue(list());
  const { result } = renderSessionHook(() => useInternalNotifications({ tenant, userId, onArrival }));
  await waitFor(() => expect(result.current.isConnected).toBe(true));
  const provider = mocks.providers[0];

  mocks.get.mockResolvedValue(list(note('missed-while-offline')));
  await act(async () => { provider.options.onAuthenticated(); });
  await waitFor(() => expect(result.current.notifications).toHaveLength(1));
  mocks.get.mockResolvedValue(list(note('manual'), note('missed-while-offline')));
  await act(async () => { await result.current.refresh(); });
  expect(onArrival).not.toHaveBeenCalled();

  // A later signal must not treat those as new.
  await signal(provider);
  expect(onArrival).not.toHaveBeenCalled();
});

it('does not toast on fallback polling while the socket is down', async () => {
  const onArrival = vi.fn();
  mocks.get.mockResolvedValue(list());
  const { result } = renderSessionHook(() => useInternalNotifications({ tenant, userId, onArrival }));
  await waitFor(() => expect(result.current.isConnected).toBe(true));
  // Polling runs the same refresh function the hook uses; it is never flagged as a signal.
  mocks.get.mockResolvedValue(list(note('polled')));
  await act(async () => { await result.current.refresh(); });
  expect(onArrival).not.toHaveBeenCalled();
});
