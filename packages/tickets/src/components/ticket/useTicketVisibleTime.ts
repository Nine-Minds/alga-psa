import { useCallback, useEffect, useRef } from 'react';
import {
  openTicketView, restartTicketVisibleTime, ticketVisibleMinutes, ticketVisibleTimeKey,
} from '../../lib/ticketVisibleTime';

interface UseTicketVisibleTimeParams {
  userId: string | undefined;
  ticketId: string | undefined;
  /** The viewer can log time with a comment; otherwise nothing is counted. */
  enabled: boolean;
  /** The viewer's open stopwatch session on this ticket. */
  stopwatchSessionId: string | null;
}

/** The ticket view's own count of visible time, offered to the comment composer as a suggestion. */
export function useTicketVisibleTime({ userId, ticketId, enabled, stopwatchSessionId }: UseTicketVisibleTimeParams) {
  const key = enabled && userId && ticketId ? ticketVisibleTimeKey(userId, ticketId) : null;

  useEffect(() => (key ? openTicketView(key) : undefined), [key]);

  const getMinutes = useCallback(() => (key ? ticketVisibleMinutes(key) : 1), [key]);
  const restart = useCallback(() => { if (key) restartTicketVisibleTime(key); }, [key]);

  // The stopwatch covered these minutes too: once its session is logged or discarded, start over.
  const previous = useRef({ key, stopwatchSessionId });
  useEffect(() => {
    const { key: previousKey, stopwatchSessionId: previousSessionId } = previous.current;
    if (previousKey === key && previousSessionId && previousSessionId !== stopwatchSessionId) restart();
    previous.current = { key, stopwatchSessionId };
  }, [key, stopwatchSessionId, restart]);

  return { getMinutes, restart };
}
