import type { IncomingCallEntry, IncomingCallPayload } from '../types/incomingCall';

export type { IncomingCallEntry };

/** A ring older than this on reconnect is stale: the phone stopped ringing long ago. */
export const INCOMING_CALL_MAX_AGE_MS = 60_000;

/**
 * How long an answered call's card lingers after hangup with nobody touching
 * it. People write the ticket after hanging up, so the card must not vanish on
 * `ended` — but it must not sit there for the rest of the shift either.
 */
export const WRAP_UP_IDLE_MS = 10 * 60_000;

/**
 * Ceiling on the in-call timer. A PBX that never delivers `ended` (dropped
 * socket, crashed adapter) must not grow an eight-hour call the quick form
 * would then prefill as billable time.
 */
export const MAX_CALL_DURATION_MS = 4 * 60 * 60_000;

/** Restored state older than this is dropped: it is yesterday's call, not this one. */
export const STORED_CALL_MAX_AGE_MS = 12 * 60 * 60_000;

/** More cards than this cannot be read anyway; the oldest wrap-up goes first. */
export const MAX_INCOMING_CALL_CARDS = 3;

export type IncomingCallCardState = 'ringing' | 'connected' | 'wrapUp';

/**
 * One call's card. Identity is `provider + callId`, so two providers cannot
 * collide and a second call during the first is a second card rather than a
 * replacement.
 */
export interface IncomingCallCardEntry {
  key: string;
  state: IncomingCallCardState;
  call: IncomingCallPayload;
  /** Ring (or first seen) event time; drives stale-ring expiry and restore expiry. */
  receivedAt: string;
  connectedAt: string | null;
  endedAt: string | null;
  /** Agent-typed notes. No event ever discards these. */
  notes: string;
  collapsed: boolean;
  /** Ticket claim this card opened, once the agent started a ticket for the call. */
  claimId: string | null;
  /** Last agent interaction, for the wrap-up idle timeout. */
  touchedAt: string;
}

export function incomingCallKey(call: Pick<IncomingCallPayload, 'callId' | 'provider'>): string {
  return `${call.provider ?? 'unknown'}|${call.callId}`;
}

function isIncomingCallEntry(value: unknown): value is IncomingCallEntry {
  if (!value || typeof value !== 'object') return false;
  const entry = value as Partial<IncomingCallEntry>;
  return (
    (entry.event === 'ringing' || entry.event === 'connected' || entry.event === 'ended') &&
    !!entry.call &&
    typeof entry.call === 'object' &&
    typeof entry.call.callId === 'string' &&
    typeof entry.receivedAt === 'string'
  );
}

function hasNotes(entry: IncomingCallCardEntry): boolean {
  return entry.notes.trim().length > 0;
}

/** Whether a payload says anything about who is on the other end. */
function hasCallerContext(call: IncomingCallPayload): boolean {
  return Boolean(call.number || call.numberE164 || call.callerName || call.contact || call.client);
}

function newCard(entry: IncomingCallEntry, state: IncomingCallCardState, now: number): IncomingCallCardEntry {
  const stamp = new Date(now).toISOString();
  return {
    key: incomingCallKey(entry.call),
    state,
    call: entry.call,
    receivedAt: entry.receivedAt,
    connectedAt: state === 'ringing' ? null : entry.receivedAt,
    endedAt: null,
    notes: '',
    collapsed: false,
    claimId: null,
    touchedAt: stamp,
  };
}

/**
 * Folds one `incomingCall` signal into the card list.
 *
 * `connected` is the moment the agent needs the card most, so it promotes the
 * entry to an in-call state (keeping the ring payload, which is the only
 * message that carries the caller's context) instead of closing it. `ended`
 * moves an answered call to wrap-up; a call that only rang here closes as it
 * always did, unless the agent already typed notes into it.
 */
export function reduceIncomingCalls(
  current: readonly IncomingCallCardEntry[],
  entry: unknown,
  now: number = Date.now(),
): IncomingCallCardEntry[] {
  if (!isIncomingCallEntry(entry)) {
    return current as IncomingCallCardEntry[];
  }
  const key = incomingCallKey(entry.call);
  const existing = current.find((card) => card.key === key) ?? null;
  const stamp = new Date(now).toISOString();

  if (entry.event === 'ringing') {
    const receivedAt = Date.parse(entry.receivedAt);
    if (Number.isFinite(receivedAt) && now - receivedAt > INCOMING_CALL_MAX_AGE_MS) {
      return current as IncomingCallCardEntry[];
    }
    // A re-delivered ring for a call already on screen must not reset its
    // state (or wipe notes) back to ringing.
    if (existing) {
      return current.map((card) =>
        card.key === key ? { ...card, call: { ...entry.call, ...pickedParty(card) } } : card,
      );
    }
    return capIncomingCalls([...current, newCard(entry, 'ringing', now)]);
  }

  if (entry.event === 'connected') {
    if (!existing) {
      // Connected without a ring is either a reconnect mid-call or a call this
      // user placed: a provider only suppresses the ring for the extension that
      // dialled. The caller's context is the difference — a `connected` that
      // carries one is a call to show, one carrying only identity would be a
      // nameless card for the technician's own outgoing call.
      return hasCallerContext(entry.call)
        ? capIncomingCalls([...current, newCard(entry, 'connected', now)])
        : (current as IncomingCallCardEntry[]);
    }
    if (existing.state !== 'ringing') {
      return current as IncomingCallCardEntry[];
    }
    return current.map((card) =>
      card.key === key
        ? { ...card, state: 'connected', connectedAt: entry.receivedAt, touchedAt: stamp }
        : card,
    );
  }

  // ended
  if (!existing) {
    return current as IncomingCallCardEntry[];
  }
  const answeredHere = existing.state === 'connected';
  if (!answeredHere && !hasNotes(existing)) {
    return current.filter((card) => card.key !== key);
  }
  // `endedAt` is what the wrap-up window runs from, so a call that lasted
  // longer than WRAP_UP_IDLE_MS is not swept within seconds of hanging up —
  // exactly when the technician reaches for "New ticket". The hangup must not
  // also stamp `touchedAt`: that stamp means "the agent worked this card", and
  // every tab folds this one event in for itself, so a tab the typed notes had
  // not reached yet would become the newest writer and win the merge with its
  // empty ones.
  return current.map((card) =>
    card.key === key ? { ...card, state: 'wrapUp', endedAt: entry.receivedAt } : card,
  );
}

/** Fields the agent chose on the card; a later provider payload must not undo them. */
function pickedParty(card: IncomingCallCardEntry): Partial<IncomingCallPayload> {
  return card.call.partyPickedBy === 'agent'
    ? {
        contact: card.call.contact,
        client: card.call.client,
        tickets: card.call.tickets,
        interactions: card.call.interactions,
        matchStatus: card.call.matchStatus,
        partyPickedBy: card.call.partyPickedBy,
      }
    : {};
}

/**
 * Trims a card list to what the screen holds, by one rule used everywhere a
 * list is assembled — a new ring, a restore from storage, a merge with another
 * tab. The oldest wrap-up card nobody typed into goes first, then the oldest
 * untouched card of any state. Nothing the agent wrote is ever thrown away to
 * make room: a fourth card on a busy phone is a crowded screen, while a dropped
 * card is notes gone with no warning and nothing to copy them from. The list
 * shrinks again as they close the ones they are done with.
 *
 * The newest card is never the one dropped: it is the call ringing (or running)
 * now, which is the one the agent is about to need. Lists are held oldest-first,
 * so that is the last entry.
 */
export function capIncomingCalls(
  cards: readonly IncomingCallCardEntry[],
): IncomingCallCardEntry[] {
  let kept = cards as IncomingCallCardEntry[];
  while (kept.length > MAX_INCOMING_CALL_CARDS) {
    const older = kept.slice(0, -1);
    const droppable = older.findIndex((card) => card.state === 'wrapUp' && !hasNotes(card));
    const index = droppable >= 0 ? droppable : older.findIndex((card) => !hasNotes(card));
    if (index < 0) return kept;
    kept = kept.filter((_, position) => position !== index);
  }
  return kept;
}

/**
 * Retires wrap-up cards nobody has touched for `WRAP_UP_IDLE_MS`, and rings
 * that went stale while the tab was asleep. Notes are never dropped by the
 * timer: a card the agent typed into waits for an explicit close.
 */
export function pruneIncomingCalls(
  current: readonly IncomingCallCardEntry[],
  now: number = Date.now(),
): IncomingCallCardEntry[] {
  const kept = current.filter((card) => {
    if (hasNotes(card)) return true;
    if (card.state === 'ringing') {
      const receivedAt = Date.parse(card.receivedAt);
      return !Number.isFinite(receivedAt) || now - receivedAt <= INCOMING_CALL_MAX_AGE_MS;
    }
    if (card.state === 'wrapUp') {
      // Ten minutes from the hangup, or from the agent's last action on the
      // card if that came later — "New ticket" restarts the window while the
      // form is being filled. Whichever stamp is unreadable simply does not
      // vote; a card with neither waits for an explicit close.
      const stamps = [card.endedAt, card.touchedAt]
        .map((value) => (value ? Date.parse(value) : Number.NaN))
        .filter((value) => Number.isFinite(value));
      return stamps.length === 0 || now - Math.max(...stamps) <= WRAP_UP_IDLE_MS;
    }
    return true;
  });
  return kept.length === current.length ? (current as IncomingCallCardEntry[]) : kept;
}

/** How long the call has been up, capped so a missing `ended` cannot invent hours. */
export function incomingCallElapsedMs(
  card: Pick<IncomingCallCardEntry, 'connectedAt' | 'endedAt'>,
  now: number = Date.now(),
): number {
  if (!card.connectedAt) return 0;
  const start = Date.parse(card.connectedAt);
  if (!Number.isFinite(start)) return 0;
  const end = card.endedAt ? Date.parse(card.endedAt) : now;
  const elapsed = (Number.isFinite(end) ? end : now) - start;
  return Math.max(0, Math.min(elapsed, MAX_CALL_DURATION_MS));
}

/** True once the timer hit its ceiling without an `ended` event (plan D). */
export function incomingCallTimedOut(
  card: Pick<IncomingCallCardEntry, 'connectedAt' | 'endedAt'>,
  now: number = Date.now(),
): boolean {
  return !card.endedAt && incomingCallElapsedMs(card, now) >= MAX_CALL_DURATION_MS;
}

/**
 * Whole minutes of talk time a quick-call form may offer as a billable time
 * entry — 0 whenever there is nothing trustworthy to offer: a call that never
 * connected, and a call whose `ended` never arrived, whose timer is at its
 * ceiling rather than at what was actually said (plan D).
 */
export function incomingCallTimePrefillMinutes(
  card: Pick<IncomingCallCardEntry, 'connectedAt' | 'endedAt'>,
  now: number = Date.now(),
): number {
  if (incomingCallTimedOut(card, now)) return 0;
  return Math.round(incomingCallElapsedMs(card, now) / 60_000);
}

/**
 * The minutes a quick-call save may actually send.
 *
 * One rule, asked by the form rather than inferred in three places. A
 * technician without the time-entry permission never sends any: their time
 * section is not rendered, so minutes they can neither see nor clear would be
 * refused *after* the ticket exists — leaving a ticket that can never be
 * closed from that screen. The screen works without the time part instead.
 * Minutes an earlier attempt already filed are likewise not sent twice.
 */
export function quickCallMinutesToLog(input: {
  canLogTime: boolean;
  /** An earlier attempt of this save already filed the time entry. */
  alreadyLogged: boolean;
  minutes: string | number | null | undefined;
}): number {
  if (!input.canLogTime || input.alreadyLogged) return 0;
  const minutes = Number(input.minutes);
  return Number.isFinite(minutes) ? Math.max(0, Math.round(minutes)) : 0;
}

export function patchIncomingCall(
  current: readonly IncomingCallCardEntry[],
  key: string,
  patch: Partial<IncomingCallCardEntry>,
  now: number = Date.now(),
): IncomingCallCardEntry[] {
  return current.map((card) =>
    card.key === key ? { ...card, ...patch, touchedAt: new Date(now).toISOString() } : card,
  );
}

/**
 * Says the agent is still working this call, changing nothing else.
 *
 * The card's own actions that leave it for another screen — "New ticket", which
 * navigates to the quick call form, and "Log this call here" — restart the
 * wrap-up window, which otherwise runs out ten minutes after the hangup while
 * the technician is still typing the ticket.
 */
export function touchIncomingCall(
  current: readonly IncomingCallCardEntry[],
  key: string,
  now: number = Date.now(),
): IncomingCallCardEntry[] {
  return patchIncomingCall(current, key, {}, now);
}

/** Prefix every identity's stored card list shares. */
export const INCOMING_CALL_STORAGE_PREFIX = 'alga.telephony.incomingCalls.';

/** localStorage key: one call list per tenant *and* user, never shared. */
export function incomingCallStorageKey(tenant: string, userId: string): string {
  return `${INCOMING_CALL_STORAGE_PREFIX}${tenant}.${userId}`;
}

/**
 * Stored card lists that are not this identity's.
 *
 * Cards hold caller names and the agent's own notes, so the next person to sign
 * in on a shared computer must not find the previous one's: whoever mounts the
 * card surface sweeps every other identity's list, which is also what a
 * sign-out leaves behind.
 */
export function foreignIncomingCallStorageKeys(
  keys: readonly (string | null)[],
  currentKey: string | null,
): string[] {
  return keys.filter(
    (key): key is string =>
      typeof key === 'string' && key.startsWith(INCOMING_CALL_STORAGE_PREFIX) && key !== currentKey,
  );
}

export function serializeIncomingCalls(cards: readonly IncomingCallCardEntry[]): string {
  return JSON.stringify({ version: 1, cards });
}

/**
 * Restores the card list written by this tab or another one. Anything
 * unreadable, from an older shape, or older than `STORED_CALL_MAX_AGE_MS` is
 * discarded rather than shown: stored cards carry caller names and notes.
 */
export function parseStoredIncomingCalls(
  raw: string | null | undefined,
  now: number = Date.now(),
): IncomingCallCardEntry[] {
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  const cards = (parsed as { version?: number; cards?: unknown })?.cards;
  if ((parsed as { version?: number })?.version !== 1 || !Array.isArray(cards)) return [];
  const restored: IncomingCallCardEntry[] = [];
  for (const value of cards) {
    const card = value as Partial<IncomingCallCardEntry>;
    if (
      typeof card?.key !== 'string' ||
      !card.call ||
      typeof card.call !== 'object' ||
      typeof (card.call as IncomingCallPayload).callId !== 'string' ||
      typeof card.receivedAt !== 'string' ||
      (card.state !== 'ringing' && card.state !== 'connected' && card.state !== 'wrapUp')
    ) {
      continue;
    }
    const receivedAt = Date.parse(card.receivedAt);
    if (Number.isFinite(receivedAt) && now - receivedAt > STORED_CALL_MAX_AGE_MS) continue;
    restored.push({
      key: card.key,
      state: card.state,
      call: card.call as IncomingCallPayload,
      receivedAt: card.receivedAt,
      connectedAt: typeof card.connectedAt === 'string' ? card.connectedAt : null,
      endedAt: typeof card.endedAt === 'string' ? card.endedAt : null,
      notes: typeof card.notes === 'string' ? card.notes : '',
      collapsed: card.collapsed === true,
      claimId: typeof card.claimId === 'string' ? card.claimId : null,
      touchedAt: typeof card.touchedAt === 'string' ? card.touchedAt : card.receivedAt,
    });
  }
  // Trimmed by the same rule a new ring uses, never by position: stored lists
  // are oldest-first, so cutting the tail would drop the call in progress and
  // whatever the agent had just typed into it.
  return capIncomingCalls(pruneIncomingCalls(restored, now));
}

/** How far along a card is. A call only ever moves forward through these. */
const CARD_STATE_ORDER: Record<IncomingCallCardState, number> = {
  ringing: 0,
  connected: 1,
  wrapUp: 2,
};

/** The earlier of two call stamps; a missing or unreadable one does not vote. */
function earlierStamp(mine: string | null, theirs: string | null): string | null {
  if (!mine) return theirs;
  if (!theirs) return mine;
  const left = Date.parse(mine);
  const right = Date.parse(theirs);
  if (!Number.isFinite(left)) return theirs;
  if (!Number.isFinite(right)) return mine;
  return left <= right ? mine : theirs;
}

/**
 * One card held by two tabs. The newest `touchedAt` decides how the agent left
 * the card — whether it is collapsed, which party they picked, what they
 * typed — so acting on it in one tab reaches the others.
 *
 * Two things recency may not decide:
 *
 * Typed notes. A copy that has none never erases the other's, because the tab
 * that wrote them is not always the tab that acted last, and the agent's own
 * words are the one thing no tab may discard on another's behalf. Closing a
 * card is still how notes go, and a close shows up as absence from the other
 * list, not as emptied notes.
 *
 * Where the call stands. `connectedAt`, `endedAt` and the state they imply are
 * facts of the call rather than of any tab: a write queued mid-call can reach
 * another tab after the hangup, and that older copy winning would put the card
 * back in call, erase the hangup, and leave the quick form prefilling the
 * minutes since the call connected instead of the minutes that were spoken. A
 * call only moves forward, so the furthest-along copy says where it is.
 */
function reconcileIncomingCall(
  mine: IncomingCallCardEntry,
  theirs: IncomingCallCardEntry,
): IncomingCallCardEntry {
  const newest = Date.parse(mine.touchedAt) >= Date.parse(theirs.touchedAt) ? mine : theirs;
  const other = newest === mine ? theirs : mine;
  return {
    ...newest,
    notes: hasNotes(newest) || !hasNotes(other) ? newest.notes : other.notes,
    state:
      CARD_STATE_ORDER[other.state] > CARD_STATE_ORDER[newest.state] ? other.state : newest.state,
    connectedAt: earlierStamp(newest.connectedAt, other.connectedAt),
    endedAt: earlierStamp(newest.endedAt, other.endedAt),
  };
}

/**
 * Merges what another tab stored with what this tab holds, card by card, so
 * closing a card, typing notes or picking a person in one tab reaches the
 * others without either side losing work.
 */
export function mergeIncomingCalls(
  mine: readonly IncomingCallCardEntry[],
  theirs: readonly IncomingCallCardEntry[],
): IncomingCallCardEntry[] {
  const byKey = new Map<string, IncomingCallCardEntry>();
  for (const card of theirs) byKey.set(card.key, card);
  for (const card of mine) {
    const other = byKey.get(card.key);
    if (!other) {
      // Absent from the other tab's list means it was closed there.
      continue;
    }
    byKey.set(card.key, reconcileIncomingCall(card, other));
  }
  const merged = [...byKey.values()].sort(
    (a, b) => Date.parse(a.receivedAt) - Date.parse(b.receivedAt),
  );
  return capIncomingCalls(merged);
}
