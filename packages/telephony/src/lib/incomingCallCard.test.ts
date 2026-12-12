import { describe, expect, it } from 'vitest';
import {
  incomingCallElapsedMs,
  foreignIncomingCallStorageKeys,
  incomingCallStorageKey,
  INCOMING_CALL_STORAGE_PREFIX,
  incomingCallTimedOut,
  incomingCallTimePrefillMinutes,
  INCOMING_CALL_MAX_AGE_MS,
  MAX_CALL_DURATION_MS,
  mergeIncomingCalls,
  parseStoredIncomingCalls,
  patchIncomingCall,
  pruneIncomingCalls,
  quickCallMinutesToLog,
  reduceIncomingCalls,
  serializeIncomingCalls,
  STORED_CALL_MAX_AGE_MS,
  touchIncomingCall,
  WRAP_UP_IDLE_MS,
  type IncomingCallEntry,
} from './incomingCallCard';

const now = Date.parse('2026-09-15T10:00:30.000Z');

const ringing: IncomingCallEntry = {
  event: 'ringing',
  call: {
    callId: 'call-1',
    participantId: 'p-1',
    dn: '101',
    provider: 'yeastar',
    number: '+1 555',
    contact: null,
    client: null,
  },
  receivedAt: '2026-09-15T10:00:00.000Z',
};

const event = (
  kind: IncomingCallEntry['event'],
  overrides: Partial<IncomingCallEntry['call']> = {},
  receivedAt = '2026-09-15T10:00:20.000Z',
): IncomingCallEntry => ({
  event: kind,
  call: { ...ringing.call, ...overrides },
  receivedAt,
});

describe('reduceIncomingCalls', () => {
  it('T055: a ringing entry becomes a ringing card', () => {
    const cards = reduceIncomingCalls([], ringing, now);
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({
      key: 'yeastar|call-1',
      state: 'ringing',
      notes: '',
      collapsed: false,
      connectedAt: null,
    });
  });

  it('connected keeps the card up, in an in-call state with the ring payload', () => {
    const ring = reduceIncomingCalls([], ringing, now);
    const cards = reduceIncomingCalls(ring, event('connected', { number: undefined }), now);
    expect(cards).toHaveLength(1);
    expect(cards[0].state).toBe('connected');
    expect(cards[0].connectedAt).toBe('2026-09-15T10:00:20.000Z');
    // `connected` carries only identity fields; the caller's context must survive it.
    expect(cards[0].call.number).toBe('+1 555');
  });

  it('T055: ended after an answered call moves it to wrap-up, even with no notes', () => {
    const connected = reduceIncomingCalls(reduceIncomingCalls([], ringing, now), event('connected'), now);
    const cards = reduceIncomingCalls(connected, event('ended', {}, '2026-09-15T10:00:40.000Z'), now);
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ state: 'wrapUp', endedAt: '2026-09-15T10:00:40.000Z' });
  });

  it('ended on a call that only rang here closes it, unless notes were typed', () => {
    const ring = reduceIncomingCalls([], ringing, now);
    expect(reduceIncomingCalls(ring, event('ended'), now)).toEqual([]);

    const withNotes = patchIncomingCall(ring, 'yeastar|call-1', { notes: 'left a voicemail' }, now);
    const kept = reduceIncomingCalls(withNotes, event('ended'), now);
    expect(kept).toHaveLength(1);
    expect(kept[0]).toMatchObject({ state: 'wrapUp', notes: 'left a voicemail' });
  });

  it('ended for a different call leaves the current one up', () => {
    const ring = reduceIncomingCalls([], ringing, now);
    expect(reduceIncomingCalls(ring, event('ended', { callId: 'call-other' }), now)).toBe(ring);
  });

  it('T062: a second call during the first stacks instead of evicting it', () => {
    const first = reduceIncomingCalls(reduceIncomingCalls([], ringing, now), event('connected'), now);
    const cards = reduceIncomingCalls(
      first,
      event('ringing', { callId: 'call-2' }, '2026-09-15T10:00:25.000Z'),
      now,
    );
    expect(cards.map((card) => card.key)).toEqual(['yeastar|call-1', 'yeastar|call-2']);
    expect(cards[0].state).toBe('connected');
    expect(cards[1].state).toBe('ringing');
  });

  describe('more calls than the screen holds', () => {
    /** `count` cards, each in wrap-up, each carrying the notes the agent typed. */
    const withNotes = (count: number) => {
      let cards = reduceIncomingCalls([], ringing, now);
      for (let index = 2; index <= count; index += 1) {
        cards = reduceIncomingCalls(cards, event('ringing', { callId: `call-${index}` }), now);
      }
      return cards.map((card) => ({ ...card, state: 'wrapUp' as const, notes: `note ${card.key}` }));
    };

    it('retires the oldest untouched card to make room', () => {
      const cards = reduceIncomingCalls(
        withNotes(3).map((card, index) => (index === 0 ? { ...card, notes: '' } : card)),
        event('ringing', { callId: 'call-4' }),
        now,
      );
      expect(cards.map((card) => card.key)).toEqual(['yeastar|call-2', 'yeastar|call-3', 'yeastar|call-4']);
    });

    it('keeps a fourth card rather than throwing away what the agent wrote', () => {
      // Nothing here is droppable: every card carries notes, and notes are only
      // ever discarded by the agent (with the card's own confirmation).
      const cards = reduceIncomingCalls(withNotes(3), event('ringing', { callId: 'call-4' }), now);
      expect(cards.map((card) => card.key)).toEqual([
        'yeastar|call-1',
        'yeastar|call-2',
        'yeastar|call-3',
        'yeastar|call-4',
      ]);
      expect(cards.map((card) => card.notes)).toEqual([
        'note yeastar|call-1',
        'note yeastar|call-2',
        'note yeastar|call-3',
        '',
      ]);
    });
  });

  it('keys cards by provider, so two providers cannot collide on a call id', () => {
    const cards = reduceIncomingCalls(
      reduceIncomingCalls([], ringing, now),
      event('ringing', { provider: '3cx' }, '2026-09-15T10:00:25.000Z'),
      now,
    );
    expect(cards.map((card) => card.key)).toEqual(['yeastar|call-1', '3cx|call-1']);
  });

  it('a re-delivered ring never resets an answered card or wipes its notes', () => {
    const connected = reduceIncomingCalls(reduceIncomingCalls([], ringing, now), event('connected'), now);
    const typed = patchIncomingCall(connected, 'yeastar|call-1', { notes: 'printer jam' }, now);
    const cards = reduceIncomingCalls(typed, { ...ringing, receivedAt: '2026-09-15T10:00:28.000Z' }, now);
    expect(cards[0]).toMatchObject({ state: 'connected', notes: 'printer jam' });
  });

  it('a party the agent picked survives a later provider payload', () => {
    const picked = patchIncomingCall(reduceIncomingCalls([], ringing, now), 'yeastar|call-1', {
      call: {
        ...ringing.call,
        partyPickedBy: 'agent',
        contact: { id: 'c-9', name: 'Dorothy Gale', email: null, phone: null },
        matchStatus: 'matched',
      },
    }, now);
    const cards = reduceIncomingCalls(picked, { ...ringing, receivedAt: '2026-09-15T10:00:28.000Z' }, now);
    expect(cards[0].call.contact?.id).toBe('c-9');
  });

  it('ignores a stale ringing replayed from the shared document', () => {
    const stale = { ...ringing, receivedAt: new Date(now - INCOMING_CALL_MAX_AGE_MS - 1).toISOString() };
    expect(reduceIncomingCalls([], stale, now)).toEqual([]);
  });

  it('ignores malformed entries', () => {
    const ring = reduceIncomingCalls([], ringing, now);
    expect(reduceIncomingCalls(ring, undefined, now)).toBe(ring);
    expect(reduceIncomingCalls(ring, { event: 'ringing' }, now)).toBe(ring);
    expect(reduceIncomingCalls([], 'nope', now)).toEqual([]);
  });

  it('shows a call that connects without a ring having arrived, when it says who is calling', () => {
    const cards = reduceIncomingCalls([], event('connected'), now);
    expect(cards).toHaveLength(1);
    expect(cards[0].state).toBe('connected');
  });

  it('raises no card for a connect that names nobody (an outgoing call answered)', () => {
    // A provider suppresses the ring for the extension that dialled, and a
    // non-ringing payload carries identity only — so a bare `connected` here is
    // the technician's own call, not an incoming one.
    const bare = {
      event: 'connected' as const,
      call: { callId: 'call-out', participantId: 'call-out', dn: '1000', provider: 'yeastar' },
      receivedAt: '2026-09-15T10:00:20.000Z',
    };
    expect(reduceIncomingCalls([], bare, now)).toEqual([]);
    // And its `ended` finds nothing to close, which is also a no-op.
    expect(reduceIncomingCalls([], { ...bare, event: 'ended' as const }, now)).toEqual([]);
  });
});

describe('pruneIncomingCalls', () => {
  const connected = reduceIncomingCalls(reduceIncomingCalls([], ringing, now), event('connected'), now);

  it('retires an untouched wrap-up card after the idle window', () => {
    const wrapUp = reduceIncomingCalls(connected, event('ended'), now);
    expect(pruneIncomingCalls(wrapUp, now + WRAP_UP_IDLE_MS - 1)).toHaveLength(1);
    expect(pruneIncomingCalls(wrapUp, now + WRAP_UP_IDLE_MS + 1)).toEqual([]);
  });

  it('never drops a card with notes, however long it sits', () => {
    const wrapUp = patchIncomingCall(reduceIncomingCalls(connected, event('ended'), now), 'yeastar|call-1', {
      notes: 'call back tomorrow',
    }, now);
    expect(pruneIncomingCalls(wrapUp, now + 10 * WRAP_UP_IDLE_MS)).toHaveLength(1);
  });

  it('keeps a call in progress no matter how long it runs', () => {
    expect(pruneIncomingCalls(connected, now + 10 * WRAP_UP_IDLE_MS)).toHaveLength(1);
  });

  it('retires a ring nobody answered while the tab slept', () => {
    const ring = reduceIncomingCalls([], ringing, now);
    expect(pruneIncomingCalls(ring, now + INCOMING_CALL_MAX_AGE_MS + 1)).toEqual([]);
  });

  it('gives a long call its full wrap-up window after the hangup', () => {
    // The window was once measured from the answer, so any call longer than
    // WRAP_UP_IDLE_MS — a support call, in other words — lost its card seconds
    // after hanging up, exactly as the technician reached for "New ticket".
    const hangup = now + 12 * 60_000;
    const answered = reduceIncomingCalls(connected, event('ended', {}, new Date(hangup).toISOString()), hangup);
    expect(answered[0]).toMatchObject({ state: 'wrapUp', notes: '' });
    expect(pruneIncomingCalls(answered, hangup + 1_000)).toHaveLength(1);
    expect(pruneIncomingCalls(answered, hangup + WRAP_UP_IDLE_MS - 1)).toHaveLength(1);
    expect(pruneIncomingCalls(answered, hangup + WRAP_UP_IDLE_MS + 1)).toEqual([]);
  });

  it('starts the wrap-up window again when the agent acts on the card', () => {
    // "New ticket" and "Log this call here" leave for another screen without
    // changing the card, so they say so explicitly — otherwise the card is
    // swept while the ticket they opened is still being typed.
    const wrapUp = reduceIncomingCalls(connected, event('ended'), now);
    const clicked = touchIncomingCall(wrapUp, 'yeastar|call-1', now + 9 * 60_000);
    expect(clicked[0]).toMatchObject({ state: 'wrapUp', notes: '', endedAt: wrapUp[0].endedAt });
    expect(pruneIncomingCalls(clicked, now + 9 * 60_000 + WRAP_UP_IDLE_MS - 1)).toHaveLength(1);
    expect(pruneIncomingCalls(clicked, now + 9 * 60_000 + WRAP_UP_IDLE_MS + 1)).toEqual([]);
  });
});

describe('the in-call timer', () => {
  const connected = reduceIncomingCalls(reduceIncomingCalls([], ringing, now), event('connected'), now)[0];

  it('runs from the connect stamp', () => {
    expect(incomingCallElapsedMs(connected, Date.parse('2026-09-15T10:02:20.000Z'))).toBe(120_000);
  });

  it('stops at the hangup stamp', () => {
    const ended = { ...connected, endedAt: '2026-09-15T10:00:50.000Z' };
    expect(incomingCallElapsedMs(ended, now + 10 * 60_000)).toBe(30_000);
  });

  it('caps when the ended event never arrives, and says so', () => {
    const late = Date.parse(connected.connectedAt!) + MAX_CALL_DURATION_MS + 60_000;
    expect(incomingCallElapsedMs(connected, late)).toBe(MAX_CALL_DURATION_MS);
    expect(incomingCallTimedOut(connected, late)).toBe(true);
    expect(incomingCallTimedOut(connected, now)).toBe(false);
  });

  describe('what the quick form may prefill as time', () => {
    const ringOnly = reduceIncomingCalls([], ringing, now)[0];

    it('offers the talk time of a call that ended', () => {
      const ended = { ...connected, endedAt: '2026-09-15T10:07:20.000Z' };
      expect(incomingCallTimePrefillMinutes(ended, now + 60 * 60_000)).toBe(7);
    });

    it('offers the running talk time of a live call', () => {
      expect(incomingCallTimePrefillMinutes(connected, Date.parse(connected.connectedAt!) + 7 * 60_000)).toBe(7);
    });

    it('offers nothing from a card whose hangup never arrived', () => {
      const late = Date.parse(connected.connectedAt!) + MAX_CALL_DURATION_MS + 60_000;
      expect(incomingCallElapsedMs(connected, late)).toBe(MAX_CALL_DURATION_MS);
      expect(incomingCallTimePrefillMinutes(connected, late)).toBe(0);
    });

    it('offers nothing from a call that never connected', () => {
      expect(incomingCallTimePrefillMinutes(ringOnly, now + 60 * 60_000)).toBe(0);
    });
  });

  /**
   * What the form actually sends. The permission gate has to live here rather
   * than only in the rendering: a technician who may not log time has no
   * minutes input to clear, so sending the call's talk time would create the
   * ticket, then refuse the time — and never reach the close of "Save and
   * close". The screen must work without the time part.
   */
  describe('the minutes a quick call save sends', () => {
    it('sends nothing at all for a technician who may not log time', () => {
      expect(quickCallMinutesToLog({ canLogTime: false, alreadyLogged: false, minutes: '7' })).toBe(0);
    });

    it('sends the minutes on the form for a technician who may', () => {
      expect(quickCallMinutesToLog({ canLogTime: true, alreadyLogged: false, minutes: '7' })).toBe(7);
    });

    it('does not file the same minutes twice when an earlier attempt logged them', () => {
      expect(quickCallMinutesToLog({ canLogTime: true, alreadyLogged: true, minutes: '7' })).toBe(0);
    });

    it('treats an emptied or nonsense field as no time, never as a refusal', () => {
      expect(quickCallMinutesToLog({ canLogTime: true, alreadyLogged: false, minutes: '' })).toBe(0);
      expect(quickCallMinutesToLog({ canLogTime: true, alreadyLogged: false, minutes: 'abc' })).toBe(0);
      expect(quickCallMinutesToLog({ canLogTime: true, alreadyLogged: false, minutes: null })).toBe(0);
      expect(quickCallMinutesToLog({ canLogTime: true, alreadyLogged: false, minutes: '-5' })).toBe(0);
      expect(quickCallMinutesToLog({ canLogTime: true, alreadyLogged: false, minutes: '2.6' })).toBe(3);
    });
  });
});

describe('restore and several tabs', () => {
  const connected = reduceIncomingCalls(reduceIncomingCalls([], ringing, now), event('connected'), now);
  const typed = patchIncomingCall(connected, 'yeastar|call-1', { notes: 'vpn drops', collapsed: true }, now);

  it('keys storage by tenant and user', () => {
    expect(incomingCallStorageKey('t1', 'u1')).toBe('alga.telephony.incomingCalls.t1.u1');
    expect(incomingCallStorageKey('t1', 'u2')).not.toBe(incomingCallStorageKey('t1', 'u1'));
  });

  it('round-trips a card through a reload, keeping notes and collapsed state', () => {
    const restored = parseStoredIncomingCalls(serializeIncomingCalls(typed), now + 5_000);
    expect(restored).toHaveLength(1);
    expect(restored[0]).toMatchObject({ state: 'connected', notes: 'vpn drops', collapsed: true });
  });

  it('drops anything unreadable, foreign-shaped or older than the retention window', () => {
    expect(parseStoredIncomingCalls(null, now)).toEqual([]);
    expect(parseStoredIncomingCalls('{', now)).toEqual([]);
    expect(parseStoredIncomingCalls(JSON.stringify({ version: 99, cards: typed }), now)).toEqual([]);
    expect(parseStoredIncomingCalls(JSON.stringify({ version: 1, cards: [{ key: 'x' }] }), now)).toEqual([]);
    expect(parseStoredIncomingCalls(serializeIncomingCalls(typed), now + STORED_CALL_MAX_AGE_MS + 1)).toEqual([]);
  });

  it('merges another tab: the newest touch wins and a card closed there closes here', () => {
    const theirs = patchIncomingCall(typed, 'yeastar|call-1', { notes: 'vpn drops at 4pm' }, now + 1_000);
    expect(mergeIncomingCalls(typed, theirs)[0].notes).toBe('vpn drops at 4pm');
    expect(mergeIncomingCalls(typed, [])).toEqual([]);
    expect(mergeIncomingCalls([], theirs)).toHaveLength(1);
  });

  it('the tab that hears the hangup first cannot wipe notes typed in the other', () => {
    // Two tabs, one identity, one call. The notes were typed in the first tab
    // and had not reached the second when the hangup arrived there. `ended`
    // must therefore not pass for "the agent worked this card here": an event
    // every tab receives would make the quiet tab the newest writer, its empty
    // notes would win the merge, and the card — now holding nothing — would be
    // swept out of both tabs a wrap-up window later.
    const hangupAt = now + 3_000;
    const hangup = event('ended', {}, new Date(hangupAt).toISOString());
    const noted = reduceIncomingCalls(
      patchIncomingCall(connected, 'yeastar|call-1', { notes: 'vpn drops' }, now + 2_000),
      hangup,
      hangupAt,
    );
    // The quiet tab folds the same hangup in a moment later.
    const quiet = reduceIncomingCalls(connected, hangup, hangupAt + 1_000);

    for (const merged of [mergeIncomingCalls(noted, quiet), mergeIncomingCalls(quiet, noted)]) {
      expect(merged[0]).toMatchObject({ state: 'wrapUp', notes: 'vpn drops' });
      // And what the agent wrote still keeps the card up afterwards.
      expect(pruneIncomingCalls(merged, hangupAt + WRAP_UP_IDLE_MS + 1)).toHaveLength(1);
    }
  });

  it('a write queued before the hangup cannot put the card back in call', () => {
    // The quiet tab's write was made mid-call and only reaches this one after
    // the hangup: its copy is the newer *touch* and the older *call*. Where
    // the call stands is a fact of the call, not of which tab acted last, so
    // letting recency decide it would restore the in-call state and erase the
    // hangup — and the quick form would then prefill the minutes since the
    // call connected instead of the two minutes that were spoken.
    const hangupAt = now + 120_000;
    const endedAt = new Date(hangupAt).toISOString();
    const heard = reduceIncomingCalls(connected, event('ended', {}, endedAt), hangupAt);
    const queued = patchIncomingCall(connected, 'yeastar|call-1', { notes: 'vpn drops' }, hangupAt - 1_000);

    for (const merged of [mergeIncomingCalls(heard, queued), mergeIncomingCalls(queued, heard)]) {
      expect(merged[0]).toMatchObject({ state: 'wrapUp', endedAt, notes: 'vpn drops' });
      // Five minutes later, opening a ticket still offers the talk time.
      expect(incomingCallTimePrefillMinutes(merged[0], hangupAt + 5 * 60_000)).toBe(2);
    }
  });

  it('an action in another tab keeps the notes that tab had not seen yet', () => {
    // Collapsing the card there is a real, later agent action, so it decides
    // how the card looks — but never that the notes typed here were nothing.
    const notedHere = patchIncomingCall(connected, 'yeastar|call-1', { notes: 'vpn drops' }, now + 2_000);
    const collapsedThere = patchIncomingCall(connected, 'yeastar|call-1', { collapsed: true }, now + 3_000);
    expect(mergeIncomingCalls(notedHere, collapsedThere)[0]).toMatchObject({
      collapsed: true,
      notes: 'vpn drops',
    });
  });

  /**
   * A busy shift leaves more cards than the screen holds: three calls already
   * handled, each carrying notes (which nothing retires but the agent), and a
   * fourth call in progress. A reload must not be the thing that throws the
   * live call away.
   */
  const busyShift = (oldestNotes: string) => {
    let handled = reduceIncomingCalls([], ringing, now);
    for (const callId of ['call-2', 'call-3']) {
      handled = reduceIncomingCalls(handled, event('ringing', { callId }), now);
    }
    handled = handled.map((card, index) => ({
      ...card,
      state: 'wrapUp' as const,
      endedAt: '2026-09-15T10:00:25.000Z',
      notes: index === 0 ? oldestNotes : `note ${card.key}`,
    }));
    const live = reduceIncomingCalls(
      handled,
      event('ringing', { callId: 'call-4' }, '2026-09-15T10:00:28.000Z'),
      now,
    );
    return patchIncomingCall(live, 'yeastar|call-4', { state: 'connected', notes: 'on the phone now' }, now);
  };

  it('restoring keeps the call in progress, never cutting the newest card off', () => {
    // Stored lists are oldest-first, so truncating at the cap dropped the one
    // card that must not go — the live call, with what the agent just typed.
    const cards = busyShift('note yeastar|call-1');
    const restored = parseStoredIncomingCalls(serializeIncomingCalls(cards), now + 5_000);
    expect(restored.map((card) => card.key)).toEqual([
      'yeastar|call-1',
      'yeastar|call-2',
      'yeastar|call-3',
      'yeastar|call-4',
    ]);
    expect(restored[3]).toMatchObject({ state: 'connected', notes: 'on the phone now' });
  });

  it('restoring over the cap drops the oldest card nobody typed into', () => {
    // A list that outgrew the cap while nothing was droppable, whose oldest
    // card has since had its notes filed away: that is the one to let go of.
    const stored = busyShift('note yeastar|call-1').map((card, index) =>
      index === 0 ? { ...card, notes: '' } : card,
    );
    const restored = parseStoredIncomingCalls(serializeIncomingCalls(stored), now + 5_000);
    expect(restored.map((card) => card.key)).toEqual([
      'yeastar|call-2',
      'yeastar|call-3',
      'yeastar|call-4',
    ]);
  });

  it('a second tab cannot erase the live call by holding fewer cards', () => {
    // What the other tab stored is read back the same way, so the live card is
    // in its list too and the merge no longer reads it as "closed there".
    const cards = busyShift('note yeastar|call-1');
    const theirs = parseStoredIncomingCalls(serializeIncomingCalls(cards), now + 5_000);
    const merged = mergeIncomingCalls(cards, theirs);
    expect(merged.map((card) => card.key)).toContain('yeastar|call-4');
    expect(merged.find((card) => card.key === 'yeastar|call-4')?.notes).toBe('on the phone now');
  });
});

describe('cards left on a shared computer', () => {
  it('names every other identity’s stored list, and never this one’s', () => {
    // A sign-out that never comes back cannot clear anything itself, so the
    // next identity to mount the card surface sweeps what it finds. Cards hold
    // caller names and the agent's own notes.
    const mine = incomingCallStorageKey('t1', 'u1');
    const keys = [
      mine,
      incomingCallStorageKey('t1', 'u2'),
      incomingCallStorageKey('t2', 'u1'),
      'alga.theme',
      null,
    ];
    expect(foreignIncomingCallStorageKeys(keys, mine)).toEqual([
      incomingCallStorageKey('t1', 'u2'),
      incomingCallStorageKey('t2', 'u1'),
    ]);
    // No identity of our own yet: everything stored is somebody else's.
    expect(foreignIncomingCallStorageKeys(keys, null)).toHaveLength(3);
    expect(mine.startsWith(INCOMING_CALL_STORAGE_PREFIX)).toBe(true);
  });
});
