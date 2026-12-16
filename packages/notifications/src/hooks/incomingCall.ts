/**
 * The incoming-call card's state machine lives in the telephony package, next
 * to the card that renders it and the payload types both sides share. This hook
 * module stays the notification layer's entry point to it.
 */
export {
  capIncomingCalls,
  foreignIncomingCallStorageKeys,
  incomingCallElapsedMs,
  incomingCallKey,
  incomingCallStorageKey,
  incomingCallTimedOut,
  INCOMING_CALL_MAX_AGE_MS,
  INCOMING_CALL_STORAGE_PREFIX,
  MAX_CALL_DURATION_MS,
  MAX_INCOMING_CALL_CARDS,
  mergeIncomingCalls,
  parseStoredIncomingCalls,
  patchIncomingCall,
  pruneIncomingCalls,
  reduceIncomingCalls,
  serializeIncomingCalls,
  STORED_CALL_MAX_AGE_MS,
  touchIncomingCall,
  WRAP_UP_IDLE_MS,
} from '@alga-psa/telephony/lib/incomingCallCard';
export type {
  IncomingCallCardEntry,
  IncomingCallCardState,
  IncomingCallEntry,
} from '@alga-psa/telephony/lib/incomingCallCard';
