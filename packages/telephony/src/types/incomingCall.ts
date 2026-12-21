import type { CallMatchStatus } from './index';

export type IncomingCallEventKind = 'ringing' | 'connected' | 'ended';

/**
 * What the card may say about who is calling. `restricted` is a match the
 * agent's client access hides: the card must not name them, and must not offer
 * "Create contact" either — that would mint a duplicate of a contact that
 * already exists.
 */
export type IncomingCallMatchStatus = CallMatchStatus | 'restricted';

export interface IncomingCallTicket {
  id: string;
  number: string;
  title: string;
  status: string | null;
}

export interface IncomingCallInteraction {
  id: string;
  type: string | null;
  isSystemType?: boolean;
  title: string;
  date: string;
}

export interface IncomingCallContact {
  id: string;
  name: string;
  email: string | null;
  phone: string | null;
}

export interface IncomingCallClient {
  id: string;
  name: string;
}

/** One of several parties sharing the caller's number, for the agent to pick from. */
export interface IncomingCallCandidate {
  contactId: string | null;
  contactName: string | null;
  clientId: string | null;
  clientName: string | null;
}

/** Realtime payload for a ringing call; `connected`/`ended` carry only the identity fields. */
export interface IncomingCallPayload {
  callId: string;
  participantId: string;
  dn: string;
  /** Canonical provider key ('3cx', 'yeastar', …): half of the card's identity. */
  provider?: string;
  /** The PBX allows the API to answer on this extension; drives the Answer button. */
  directControl?: boolean;
  number?: string | null;
  numberE164?: string | null;
  callerName?: string | null;
  matchStatus?: IncomingCallMatchStatus;
  contact?: IncomingCallContact | null;
  client?: IncomingCallClient | null;
  tickets?: IncomingCallTicket[];
  interactions?: IncomingCallInteraction[];
  /** Populated for an ambiguous number: two contacts share it, so a human picks. */
  candidates?: IncomingCallCandidate[];
  /** Set once the agent chose the party, so a later provider event cannot undo it. */
  partyPickedBy?: 'agent';
  at?: string;
}

export interface IncomingCallMessage {
  event: IncomingCallEventKind;
  call: IncomingCallPayload;
}

/** What the Yjs `incomingCall` map (and the hook) hands to the card. */
export interface IncomingCallEntry extends IncomingCallMessage {
  receivedAt: string;
}

export const TELEPHONY_INCOMING_CALL_MESSAGE_TYPE = 'telephony.incoming_call';
