'use client';

import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { toast } from 'react-hot-toast';
import { useCapability } from '@alga-psa/ui/hooks/useCapability';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { TicketNamedConversationMethods } from '../../lib/ticketDataSource';

export function useOpenEmailConversationWarning({
  id, ticketId, countOpenEmailConversations, showingCloseDialog,
}: {
  id: string;
  ticketId?: string;
  countOpenEmailConversations?: TicketNamedConversationMethods['countOpenTicketEmailConversations'];
  showingCloseDialog: boolean;
}) {
  const { enabled, resolved } = useCapability('ticket-conversations');
  const { t } = useTranslation('features/tickets');
  const [count, setCount] = useState(0);
  const scope = useRef<{ ticketId: string; signal: AbortSignal } | null>(null);
  const active = Boolean(resolved && enabled && ticketId && countOpenEmailConversations);

  useLayoutEffect(() => {
    if (!active || !ticketId) return;
    const controller = new AbortController();
    scope.current = { ticketId, signal: controller.signal };
    return () => {
      controller.abort();
      scope.current = null;
    };
  }, [active, ticketId, countOpenEmailConversations]);

  useLayoutEffect(() => {
    setCount(0);
    if (!active || !showingCloseDialog || !ticketId || !countOpenEmailConversations) return;
    const controller = new AbortController();
    void countOpenEmailConversations(ticketId, controller.signal).then((result) => {
      if (!controller.signal.aborted) setCount(result);
    }).catch(() => { /* Closing is independent of this advisory read. */ });
    return () => controller.abort();
  }, [active, showingCloseDialog, ticketId, countOpenEmailConversations]);

  const warnOnDirectClose = useCallback(() => {
    const current = scope.current;
    if (!active || showingCloseDialog || !current || current.ticketId !== ticketId || !countOpenEmailConversations) return;
    const { signal } = current;
    void countOpenEmailConversations(ticketId, signal).then((result) => {
      if (!signal.aborted && result > 0) {
        toast(t('navigator.openEmailWarning', { count: result }), { id: `${id}-open-email-warning` });
      }
    }).catch(() => { /* Closing is independent of this advisory read. */ });
  }, [active, showingCloseDialog, ticketId, countOpenEmailConversations, t, id]);

  return {
    warnOnDirectClose,
    warning: active && showingCloseDialog && count > 0 ? t('navigator.openEmailWarning', { count }) : null,
  };
}
