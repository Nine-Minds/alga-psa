'use client';

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { CONVERSATION_SHARE_READ_BATCH_SIZE } from '@alga-psa/conversations';
import type { ConversationShareDetails } from '@alga-psa/conversations/server';
import type { Conversation, ConversationDraft } from '@alga-psa/conversations';
import type { TicketNamedConversationMethods } from '../../../lib/ticketDataSource';
import type { PreparedDraftPrefill } from './usePreparedDraftPrefill';
import type { ShareDestination } from './TicketConversationShareDialog';

export type ShareSource = { commentId: string; conversationId: string | null };
export type SelectConversation = (conversationId: string | null, commentId?: string | null) => void;

type ConsumptionAttempt = { ticketId: string; revision: number; commentId: string; fileCount: number };

export function useTicketConversationSharing({
  ticketId, api, admitted, readOnly, rows, locationKey, mainSelected, select, ticketLabel,
}: {
  ticketId: string;
  api?: TicketNamedConversationMethods;
  admitted: boolean;
  readOnly?: boolean;
  rows: Conversation[];
  locationKey: string;
  mainSelected: boolean;
  select: SelectConversation;
  ticketLabel: string;
}) {
  const sharing = admitted ? api?.sharing : undefined;
  const hasNamedConversations = rows.length > 0;
  const writable = Boolean(sharing && hasNamedConversations && !readOnly);
  const [draft, setDraft] = useState<{ ticketId: string; value: ConversationDraft } | null>(null);
  const [source, setSource] = useState<{ ticketId: string; locationKey: string; value: ShareSource } | null>(null);
  const [originVersion, setOriginVersion] = useState(0);
  const [preparedVersion, setPreparedVersion] = useState(0);
  const [draftVersion, setDraftVersion] = useState(0);
  const [consumption, setConsumption] = useState<
    (ConsumptionAttempt & { state: 'pending' | 'failed' | 'conflict' }) | null
  >(null);
  const currentTicket = useRef<string | null>(null);
  const readScope = useRef<{ ticketId: string; sharing: typeof sharing } | null>(null);
  const consuming = useRef(false);

  useLayoutEffect(() => {
    currentTicket.current = writable ? ticketId : null;
    return () => { currentTicket.current = null; };
  }, [ticketId, writable]);

  useLayoutEffect(() => {
    readScope.current = { ticketId, sharing };
    return () => { readScope.current = null; };
  }, [sharing, ticketId]);

  const activeDraft = writable && draft?.ticketId === ticketId ? draft.value : null;
  const activeSource = writable && source?.ticketId === ticketId && source.locationKey === locationKey ? source.value : null;
  const activeConsumption = writable && consumption?.ticketId === ticketId ? consumption : null;

  useEffect(() => {
    setSource(null);
  }, [locationKey, ticketId, writable]);

  useEffect(() => {
    if (!api || !writable) {
      setDraft(null);
      return;
    }
    let active = true;
    api.getTicketConversationDraft(ticketId, null).then((response) => {
      if (active) setDraft(response.ok ? { ticketId, value: response.result } : null);
    }).catch(() => { if (active) setDraft(null); });
    return () => { active = false; };
  }, [api, draftVersion, mainSelected, ticketId, writable]);

  const invalidateDraft = () => {
    setDraft(null);
    setDraftVersion((value) => value + 1);
  };

  const consume = async (attempt: ConsumptionAttempt) => {
    if (!sharing || currentTicket.current !== attempt.ticketId || consuming.current) return;
    const { ticketId, revision, commentId } = attempt;
    consuming.current = true;
    setConsumption({ ...attempt, state: 'pending' });
    try {
      const response = await sharing.consumePreparedTicketConversationDraft(ticketId, { revision, commentId });
      if (currentTicket.current !== ticketId) return;
      if (response.ok === true) {
        setConsumption(null);
        setOriginVersion((value) => value + 1);
        invalidateDraft();
      } else if (response.code === 'CONVERSATION_DRAFT_CONFLICT') {
        setConsumption({ ...attempt, state: 'conflict' });
        invalidateDraft();
      } else {
        setConsumption({ ...attempt, state: 'failed' });
      }
    } catch {
      if (currentTicket.current === ticketId) setConsumption({ ...attempt, state: 'failed' });
    } finally {
      consuming.current = false;
    }
  };

  const readDetails = useMemo(() => {
    // Share one request across the messages mounted in the same render.
    // A confirmed consumption creates a new reader for the newly published lineage.
    if (!sharing) return undefined;
    let pending: Array<{ commentId: string; resolve: (details: ConversationShareDetails | null) => void }> = [];
    const flush = () => {
      const batch = pending;
      pending = [];
      if (readScope.current?.ticketId !== ticketId || readScope.current.sharing !== sharing) {
        for (const { resolve } of batch) resolve(null);
        return;
      }
      for (let offset = 0; offset < batch.length; offset += CONVERSATION_SHARE_READ_BATCH_SIZE) {
        const group = batch.slice(offset, offset + CONVERSATION_SHARE_READ_BATCH_SIZE);
        const ids = [...new Set(group.map(({ commentId }) => commentId))];
        void sharing.listTicketConversationShareDetails(ticketId, ids).then((response) => {
          for (const { commentId, resolve } of group) {
            resolve(response.ok ? response.result[commentId] ?? null : null);
          }
        }).catch(() => { for (const { resolve } of group) resolve(null); });
      }
    };
    return (commentId: string) => new Promise<ConversationShareDetails | null>((resolve) => {
      if (!pending.length) queueMicrotask(flush);
      pending.push({ commentId, resolve });
    });
  }, [sharing, ticketId, originVersion]);

  const destinations: ShareDestination[] = writable ? [
    ...(activeDraft ? [{ conversationId: null, label: ticketLabel }] : []),
    ...rows.filter((row) => row.canPost).map((row) => ({ conversationId: row.conversationId, label: row.name })),
  ] : [];

  const fileCount = activeDraft?.payload?.selectedFileIds.length ?? 0;
  const prefill: PreparedDraftPrefill | undefined = mainSelected && activeDraft?.payload &&
    activeConsumption?.state !== 'pending' && activeConsumption?.revision !== activeDraft.revision
    ? {
      revision: activeDraft.revision,
      content: activeDraft.payload.content,
      fileCount,
      onPublished: (commentId) => {
        void consume({ ticketId, revision: activeDraft.revision, commentId, fileCount });
      },
    } : undefined;

  const close = useCallback(() => setSource(null), []);
  const onPrepared = (conversationId: string | null, navigate = true) => {
    if (currentTicket.current !== ticketId || readScope.current?.sharing !== sharing) return;
    setPreparedVersion((value) => value + 1);
    if (conversationId === null) invalidateDraft();
    if (navigate) select(conversationId);
  };
  return {
    view: readDetails && {
      ticketId, hasNamedConversations, readDetails, select, destinations,
      open: (value: ShareSource) => setSource({ ticketId, locationKey, value }),
    },
    dialog: activeSource && api && sharing ? {
      api: { ...api, sharing },
      sourceCommentId: activeSource.commentId,
      destinations: destinations.filter(({ conversationId }) => conversationId !== activeSource.conversationId),
      onClose: close,
      onPrepared: (conversationId: string | null) => {
        close();
        onPrepared(conversationId);
      },
    } : null,
    onPrepared,
    prefill,
    preparedVersion,
    consumption: activeConsumption,
    retryConsumption: () => {
      if (activeConsumption?.state === 'failed') void consume(activeConsumption);
    },
  };
}
