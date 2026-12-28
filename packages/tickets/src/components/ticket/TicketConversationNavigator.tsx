'use client';

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { useSearchParams } from 'next/navigation';
import type { Conversation } from '@alga-psa/conversations';
import { Button } from '@alga-psa/ui/components/Button';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { useCapability } from '@alga-psa/ui/hooks/useCapability';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { TicketConversationActivityEntry } from '../../lib/conversations/ticketConversationActivity';
import type { TicketNamedConversationMethods } from '../../lib/ticketDataSource';
import { extractTicketRichTextPlainText } from '../../lib/ticketRichText';
import { NewTicketConversationDialog } from './NewTicketConversationDialog';
import { useTicketDataSource } from './TicketDataSourceContext';

import { TicketConversationViewContext } from './TicketConversationViewContext';
import {
  ALL_ACTIVITY, readTicketConversationLocation, TICKET_STREAM, ticketConversationHref,
  type TicketConversationLocation,
} from './ticketConversationLocation';

const TICKET = 'ticket';
const LOCATION_CHANGED = 'ticket-conversation-location';

function subscribeToLocation(listener: () => void) {
  window.addEventListener('popstate', listener);
  window.addEventListener('hashchange', listener);
  window.addEventListener(LOCATION_CHANGED, listener);
  return () => {
    window.removeEventListener('popstate', listener);
    window.removeEventListener('hashchange', listener);
    window.removeEventListener(LOCATION_CHANGED, listener);
  };
}

const getHref = () => window.location.href;
const noHref = () => '';
const noSubscription = () => () => {};

const LABEL_BREAKPOINT = 480;

type Translate = ReturnType<typeof useTranslation>['t'];

function kindLabel(t: Translate, kind: string) {
  if (kind === 'internal') return t('navigator.kind.internal');
  if (kind === 'email') return t('navigator.kind.email');
  return t('navigator.kind.other');
}

function audienceLabel(t: Translate, audience: Conversation['audience']) {
  return audience === 'organization_private' ? t('navigator.privateAudience') : t('navigator.sharedAudience');
}

interface NavigatorProps {
  id: string;
  ticketId: string;
  readOnly?: boolean;
  isInDrawer?: boolean;
  children: ReactNode;
}

export function TicketConversationNavigator({ id, ticketId, readOnly, isInDrawer, children }: NavigatorProps) {
  const { namedConversations } = useTicketDataSource();
  const { resolved, admitted, enabled } = useCapability('ticket-conversations');
  const open = Boolean(namedConversations && ticketId && resolved && (admitted || enabled));
  const standalone = open && !isInDrawer;
  const standalonePath = useRef<string | null>(null);
  useLayoutEffect(() => {
    standalonePath.current = standalone ? window.location.pathname : null;
    return () => { standalonePath.current = null; };
  }, [standalone, ticketId]);

  // Next also updates this context for client-side links and native History writes.
  useSearchParams();
  const href = useSyncExternalStore(
    standalone ? subscribeToLocation : noSubscription, standalone ? getHref : noHref, noHref,
  );
  const [drawer, setDrawer] = useState<{ ticketId: string; target: TicketConversationLocation } | null>(null);
  if (drawer && (!open || drawer.ticketId !== ticketId)) setDrawer(null);
  const target = href ? readTicketConversationLocation(href)
    : open && drawer?.ticketId === ticketId ? drawer.target : TICKET_STREAM;

  const onSelect = useCallback((conversationId: string | null, commentId: string | null = null) => {
    if (isInDrawer) {
      setDrawer({ ticketId, target: { conversationId, commentId } });
      return;
    }
    if (window.location.pathname !== standalonePath.current) return;
    const currentHref = getHref();
    const current = readTicketConversationLocation(currentHref);
    if (current.conversationId === conversationId && current.commentId === commentId) return;
    window.history.pushState(null, '', ticketConversationHref(currentHref, { conversationId, commentId }));
    window.dispatchEvent(new Event(LOCATION_CHANGED));
  }, [isInDrawer, ticketId]);

  const { conversationId, commentId } = target;
  const mainAnchor = open && conversationId === null ? commentId : null;
  const mainRead = useMemo(() => mainAnchor === null || !namedConversations ? null
    : () => namedConversations.canReadTicketConversationAnchor(ticketId, mainAnchor), [mainAnchor, namedConversations, ticketId]);
  const main = useDestinationRead(mainRead);
  const focusedId = main.status === 'ready' && main.value ? mainAnchor : null;
  const focus = useMemo(() => focusedId ? { commentId: focusedId } : null, [focusedId]);
  const hidden = conversationId !== null || (mainAnchor !== null && !focus);

  return (
    <>
      {open && namedConversations && (
        <ConversationSurface
          key={ticketId}
          id={id}
          ticketId={ticketId}
          namedConversations={namedConversations}
          canStart={admitted && !readOnly}
          isInDrawer={Boolean(isInDrawer)}
          target={target}
          onSelect={onSelect}
        />
      )}
      {mainAnchor !== null && !focus && (
        <DestinationStatus id={id} status={main.status} onRetry={main.retry} onReturn={() => onSelect(null)} />
      )}
      {/* Keep the layout's editor, reply state and handlers mounted across selections. */}
      <TicketConversationViewContext.Provider value={{ hidden, managesAnchors: open || Boolean(isInDrawer), focus }}>
        <div hidden={hidden} className={hidden ? 'hidden' : 'contents'}>
          {children}
        </div>
      </TicketConversationViewContext.Provider>
    </>
  );
}

type SelectDestination = (conversationId: string | null, commentId?: string | null) => void;

function ConversationSurface({ id, ticketId, namedConversations, canStart, isInDrawer, target, onSelect }: {
  id: string;
  ticketId: string;
  namedConversations: TicketNamedConversationMethods;
  canStart: boolean;
  isInDrawer: boolean;
  target: TicketConversationLocation;
  onSelect: SelectDestination;
}) {
  const { t } = useTranslation('features/tickets');
  const [rows, setRows] = useState<Conversation[]>([]);
  const [listStatus, setListStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [refresh, setRefresh] = useState(0);
  const [audiences, setAudiences] = useState<Conversation['audience'][]>([]);
  const [audienceError, setAudienceError] = useState(false);
  const [creating, setCreating] = useState(false);
  const alive = useRef(false);
  const selected = target.conversationId;
  const targetKey = JSON.stringify(target);
  const [unavailableTarget, setUnavailableTarget] = useState<string | null>(null);
  if (unavailableTarget !== null && unavailableTarget !== targetKey) setUnavailableTarget(null);
  const unavailable = unavailableTarget === targetKey;
  const currentTarget = useRef(target);
  currentTarget.current = target;
  const creationTarget = useRef(target);

  useLayoutEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  useEffect(() => {
    let active = true;
    namedConversations.listTicketConversations(ticketId).then((result) => {
      if (!active) return;
      setRows(result);
      setListStatus('ready');
    }).catch(() => {
      if (!active) return;
      setRows([]);
      setListStatus('error');
    });
    return () => { active = false; };
  }, [namedConversations, ticketId, refresh]);

  useEffect(() => {
    setAudiences([]);
    setAudienceError(false);
    setCreating(false);
    if (!canStart) return;
    let active = true;
    namedConversations.getTicketConversationCreationAudiences(ticketId).then((result) => {
      if (active) setAudiences(result);
    }).catch(() => {
      if (active) setAudienceError(true);
    });
    return () => { active = false; };
  }, [namedConversations, ticketId, canStart]);

  const canCreate = canStart && audiences.length > 0;
  const current = rows.find(({ conversationId }) => conversationId === selected);

  const handleUnavailable = useCallback(() => {
    // A missing message and revoked conversation access share the same response.
    // Keep the unavailable destination settled while the list is revalidated.
    setUnavailableTarget(targetKey);
    if (target.commentId !== null || selected === ALL_ACTIVITY) {
      setRows([]);
      setListStatus('loading');
      setRefresh((value) => value + 1);
    } else {
      setRows((readable) => readable.filter((row) => row.conversationId !== selected));
    }
  }, [selected, target.commentId, targetKey]);

  return (
    <>
      {(rows.length > 0 || canCreate || listStatus !== 'ready' || (canStart && audienceError)) && (
        <div className="mb-block space-y-head">
          {rows.length > 0 && (
            <ConversationChoices id={id} rows={rows} selected={selected} onSelect={(value) => {
              if (value !== selected) onSelect(value);
            }} />
          )}
          {canCreate && (
            <Button id={`${id}-new`} type="button" variant="outline" onClick={() => { creationTarget.current = target; setCreating(true); }}>
              {t('navigator.newConversation')}
            </Button>
          )}
          {listStatus === 'loading' && <p role="status" className="text-sm text-muted-foreground">{t('navigator.loading')}</p>}
          {listStatus === 'error' && (
            <div className="flex flex-wrap items-center gap-toolbar">
              <p role="alert" className="text-sm text-destructive">{t('navigator.listFailed')}</p>
              <Button id={`${id}-retry`} type="button" variant="outline" onClick={() => {
                setListStatus('loading');
                setRefresh((value) => value + 1);
              }}>
                {t('navigator.retry')}
              </Button>
            </div>
          )}
          {canStart && audienceError && selected === null && target.commentId === null && <p role="alert" className="text-sm text-destructive">{t('navigator.audiencesFailed')}</p>}
        </div>
      )}
      {selected !== null && !unavailable && listStatus === 'error' && (
        <Button id={`${id}-return`} type="button" variant="outline" onClick={() => onSelect(null)}>
          {t('navigator.backToTicket')}
        </Button>
      )}
      {unavailable && <DestinationStatus id={id} status="ready" onReturn={() => onSelect(null)} />}
      {selected !== null && !unavailable && listStatus === 'ready' && (
        (current || (selected === ALL_ACTIVITY && rows.length > 0)) ? (
          <ConversationDestination
            key={targetKey}
            id={id}
            ticketId={ticketId}
            conversationId={selected}
            commentId={target.commentId}
            isInDrawer={isInDrawer}
            namedConversations={namedConversations}
            onSelect={onSelect}
            onUnavailable={handleUnavailable}
          />
        ) : <DestinationStatus id={id} status="ready" onReturn={() => onSelect(null)} />
      )}
      {creating && canCreate && (
        <NewTicketConversationDialog
          id={`${id}-create-dialog`}
          ticketId={ticketId}
          audiences={audiences.map((value) => ({ value, label: audienceLabel(t, value) }))}
          createConversation={namedConversations.createTicketConversation}
          onClose={() => setCreating(false)}
          onCreated={(createdId) => {
            if (!alive.current) return;
            setCreating(false);
            const previous = creationTarget.current;
            const active = currentTarget.current;
            if (previous.conversationId === active.conversationId && previous.commentId === active.commentId) onSelect(createdId);
            setListStatus('loading');
            setRefresh((value) => value + 1);
          }}
        />
      )}
    </>
  );
}

function ConversationChoices({ id, rows, selected, onSelect }: {
  id: string;
  rows: Conversation[];
  selected: string | null;
  onSelect: (conversationId: string | null) => void;
}) {
  const { t } = useTranslation('features/tickets');
  const ref = useRef<HTMLDivElement>(null);
  const [narrow, setNarrow] = useState(false);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const measure = () => setNarrow(element.getBoundingClientRect().width < LABEL_BREAKPOINT);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const choices = [
    { value: TICKET, label: t('navigator.ticket') },
    ...rows.map((row) => ({
      value: row.conversationId,
      label: t('navigator.choice', { name: row.name, kind: kindLabel(t, row.kind), audience: audienceLabel(t, row.audience) }),
    })),
    { value: ALL_ACTIVITY, label: t('navigator.allActivity') },
  ];
  const select = (value: string) => onSelect(value === TICKET ? null : value);

  return (
    <div ref={ref} className="min-w-0">
      {narrow ? (
        <CustomSelect
          id={`${id}-select`}
          label={t('navigator.label')}
          options={choices}
          value={selected === null ? TICKET : choices.find(({ value }) => value === selected)?.value ?? ''}
          onValueChange={select}
          showPlaceholderInDropdown={false}
          customStyles={{ item: 'whitespace-normal [overflow-wrap:anywhere]' }}
        />
      ) : (
        <nav aria-label={t('navigator.label')}>
          <ul className="flex flex-wrap gap-toolbar">
            {choices.map(({ value, label }) => (
              <li key={value} className="min-w-0 max-w-full">
                <Button
                  id={`${id}-choose-${value}`}
                  type="button"
                  variant={(selected ?? TICKET) === value ? 'secondary' : 'outline'}
                  aria-current={(selected ?? TICKET) === value ? 'true' : undefined}
                  onClick={() => select(value)}
                  className="max-w-full whitespace-normal [overflow-wrap:anywhere] text-start"
                >
                  {label}
                </Button>
              </li>
            ))}
          </ul>
        </nav>
      )}
    </div>
  );
}

type DestinationResult<T> =
  | { status: 'loading' | 'error' }
  | { status: 'ready'; value: T };

function useDestinationRead<T>(load: (() => Promise<T>) | null) {
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{ load: typeof load; attempt: number; result: DestinationResult<T> }>();
  useEffect(() => {
    if (!load) return;
    let active = true;
    load().then((value) => {
      if (active) setResult({ load, attempt, result: { status: 'ready', value } });
    }).catch(() => {
      if (active) setResult({ load, attempt, result: { status: 'error' } });
    });
    return () => { active = false; };
  }, [load, attempt]);
  const current: DestinationResult<T> = result?.load === load && result.attempt === attempt
    ? result.result : { status: 'loading' };
  return { ...current, retry: () => setAttempt((value) => value + 1) };
}

function DestinationStatus({ id, status, onRetry, onReturn }: {
  id: string;
  status: DestinationResult<unknown>['status'];
  onRetry?: () => void;
  onReturn: () => void;
}) {
  const { t } = useTranslation('features/tickets');
  if (status === 'loading') {
    return <p role="status" className="text-sm text-muted-foreground">{t('navigator.loadingMessages')}</p>;
  }
  return (
    <div className="flex flex-wrap items-center gap-toolbar">
      <p role="alert" className="text-sm text-destructive">
        {t(status === 'error' ? 'navigator.messagesFailed' : 'navigator.readFailed')}
      </p>
      {status === 'error' && (
        <Button id={`${id}-retry-messages`} type="button" variant="outline" onClick={onRetry}>{t('navigator.retry')}</Button>
      )}
      <Button id={`${id}-return`} type="button" variant="outline" onClick={onReturn}>{t('navigator.backToTicket')}</Button>
    </div>
  );
}

function ConversationDestination({ id, ticketId, conversationId, commentId, isInDrawer, namedConversations, onSelect, onUnavailable }: {
  id: string;
  ticketId: string;
  conversationId: string;
  commentId: string | null;
  isInDrawer: boolean;
  namedConversations: TicketNamedConversationMethods;
  onSelect: SelectDestination;
  onUnavailable: () => void;
}) {
  const { t } = useTranslation('features/tickets');
  const { formatDate } = useFormatters();
  const activity = conversationId === ALL_ACTIVITY;
  const load = useCallback(async () => {
    if (activity) {
      const entries = await namedConversations.getTicketConversationActivity(ticketId, commentId ?? undefined);
      return entries ? { conversation: null, entries } : null;
    }
    const detail = await namedConversations.getTicketConversation(ticketId, conversationId, commentId ?? undefined);
    if (!detail) return null;
    const entries = detail.messages.map((message): TicketConversationActivityEntry => ({
      commentId: message.comment_id,
      conversationId,
      conversationName: detail.conversation.name,
      note: message.note,
      markdownContent: message.markdown_content,
      createdAt: message.created_at,
    }));
    return { conversation: detail.conversation, entries };
  }, [activity, commentId, conversationId, namedConversations, ticketId]);
  const result = useDestinationRead(load);
  const detail = result.status === 'ready' ? result.value : null;
  const ref = useRef<HTMLLIElement>(null);
  const missing = result.status === 'ready' && (
    !detail || (commentId !== null && !detail.entries.some((message) => message.commentId === commentId))
  );
  useLayoutEffect(() => {
    if (missing) onUnavailable();
  }, [missing, onUnavailable]);
  useEffect(() => {
    const target = ref.current;
    if (!target) return;
    target.scrollIntoView?.({ block: 'center' });
    target.focus({ preventScroll: true });
  }, [detail, commentId]);

  if (!detail || missing) {
    return <DestinationStatus id={id} status={result.status} onRetry={result.retry} onReturn={() => onSelect(null)} />;
  }

  const { conversation, entries } = detail;
  return (
    <section id={`${id}-destination`} aria-labelledby={`${id}-heading`} className="min-w-0 space-y-block rounded-lg border border-border p-tile">
      <header className="space-y-title">
        <h2 id={`${id}-heading`} className="break-words text-base font-semibold">
          {conversation?.name ?? t('navigator.allActivity')}
        </h2>
        {conversation && (
          <p className="text-sm text-muted-foreground">
            {t('navigator.metadata', { kind: kindLabel(t, conversation.kind), audience: audienceLabel(t, conversation.audience) })}
          </p>
        )}
      </header>
      {entries.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t('navigator.noMessages')}</p>
      ) : (
        <ol className="divide-y divide-border">
          {entries.map((message) => {
            const focused = message.commentId === commentId;
            return (
              <li key={message.commentId} id={`${isInDrawer ? `${id}-` : ''}comment-${message.commentId}`} ref={focused ? ref : undefined}
                tabIndex={focused ? -1 : undefined} aria-current={focused ? 'true' : undefined}
                className={`space-y-line py-list-row ${focused ? 'rounded ring-2 ring-primary' : ''}`}>
                {activity && <p className="break-words text-sm font-medium">{message.conversationName ?? t('navigator.ticket')}</p>}
                <time className="text-xs text-muted-foreground" dateTime={message.createdAt}>
                  {formatDate(message.createdAt, { dateStyle: 'medium', timeStyle: 'short' })}
                </time>
                <p className="whitespace-pre-wrap break-words text-sm">
                  {extractTicketRichTextPlainText(message.note ?? message.markdownContent)}
                </p>
                {activity && (
                  <Button id={`${id}-reply-${message.commentId}`} type="button" variant="ghost" size="sm"
                    onClick={() => onSelect(message.conversationId, message.commentId)}>
                    {t('navigator.reply')}
                  </Button>
                )}
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}
