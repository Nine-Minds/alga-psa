'use client';

import {
  Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore,
  type ComponentType, type ReactNode, type RefObject,
} from 'react';
import { useSearchParams } from 'next/navigation';
import type { Conversation, ConversationAttention } from '@alga-psa/conversations';
import BackNav from '@alga-psa/ui/components/BackNav';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Button } from '@alga-psa/ui/components/Button';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { useCapability } from '@alga-psa/ui/hooks/useCapability';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { ConversationToolbar as EditionToolbar } from '@enterprise/components/tickets/conversationToolbar';
import { emailConversationExtension } from './conversation/emailConversationExtension';
import type { TicketConversationViewDetail } from '../../actions/ticketConversationActions';
import type { TicketConversationActivityEntry } from '../../lib/conversations/ticketConversationActivity';
import type { TicketNamedConversationMethods } from '../../lib/ticketDataSource';
import type { ConversationComposerHandle } from './conversation/composerTypes';
import type { ConversationToolbarProps } from './conversation/conversationToolbarTypes';
import { conversationComposer } from './conversation/conversationComposers';
import { ConversationFileList } from './conversation/ConversationFileList';
import { TicketConversationShareDialog } from './conversation/TicketConversationShareDialog';
import { useTicketConversationSharing } from './conversation/useTicketConversationSharing';
import { ConversationMessageBody } from './conversation/ConversationMessageBody';
import { NamedConversationMessages } from './conversation/NamedConversationMessages';
import { NewTicketConversationDialog } from './NewTicketConversationDialog';
import { useTicketDataSource } from './TicketDataSourceContext';

import { TicketConversationViewContext } from './TicketConversationViewContext';
import {
  ALL_ACTIVITY, readTicketConversationLocation, TICKET_STREAM, ticketConversationHref,
  ticketConversationMessageAnchorId, type TicketConversationLocation,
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
const ConversationToolbar: ComponentType<ConversationToolbarProps> | null = EditionToolbar;

type Translate = ReturnType<typeof useTranslation>['t'];

// A conversation's kind, not the data source's: the screen never branches on the latter.
const EMAIL_KIND: Conversation['kind'] = 'email';

function kindLabel(t: Translate, kind: string) {
  if (kind === 'internal') return t('navigator.kind.internal');
  if (kind === 'email') return t('navigator.kind.email');
  return t('navigator.kind.other');
}

function audienceLabel(t: Translate, audience: Conversation['audience']) {
  return audience === 'organization_private' ? t('navigator.privateAudience') : t('navigator.sharedAudience');
}

function composerAudienceLabel(t: Translate, kind?: Conversation['kind'], audience?: Conversation['audience']) {
  if ((kind === 'internal' || kind === 'email') && audience !== undefined) return audienceLabel(t, audience);
  return undefined;
}

interface NavigatorProps {
  id: string;
  ticketId: string;
  readOnly?: boolean;
  isInDrawer?: boolean;
  children: ReactNode;
}

export function TicketConversationNavigator({ id, ticketId, readOnly, isInDrawer, children }: NavigatorProps) {
  const { t } = useTranslation('features/tickets');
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

  const [listed, setListed] = useState<{ ticketId: string; rows: Conversation[] } | null>(null);
  const onRowsChanged = useCallback((rows: Conversation[]) => setListed({ ticketId, rows }), [ticketId]);
  useLayoutEffect(() => {
    if (!open) setListed(null);
  }, [open]);
  const share = useTicketConversationSharing({
    ticketId, api: namedConversations, admitted: open && admitted, readOnly,
    rows: listed?.ticketId === ticketId ? listed.rows : [],
    locationKey: JSON.stringify(target), mainSelected: !hidden, select: onSelect,
    ticketLabel: t('navigator.ticket'),
  });
  const { dialog, consumption } = share;
  const [toolbarDialogOpen, setToolbarDialogOpen] = useState(false);

  return (
    <TicketConversationViewContext.Provider value={{
      hidden, managesAnchors: open || Boolean(isInDrawer), focus,
      sharing: share.view, prefill: share.prefill, shareDialogOpen: Boolean(dialog) || toolbarDialogOpen,
    }}>
      {open && namedConversations && (
        <ConversationSurface
          key={ticketId}
          id={id}
          ticketId={ticketId}
          namedConversations={namedConversations}
          canStart={admitted && !readOnly}
          readOnly={readOnly}
          isInDrawer={Boolean(isInDrawer)}
          target={target}
          onSelect={onSelect}
          onRowsChanged={onRowsChanged}
          preparedVersion={share.preparedVersion}
          onPrepared={share.onPrepared}
          onToolbarDialogOpenChange={setToolbarDialogOpen}
        />
      )}
      {mainAnchor !== null && !focus && (
        <DestinationStatus id={id} status={main.status} onRetry={main.retry} onReturn={() => onSelect(null)} />
      )}
      {/* Keep the layout's editor, reply state and handlers mounted across selections. */}
      {consumption && consumption.state !== 'pending' && (
        <div className="flex flex-wrap items-center gap-toolbar">
          <Alert variant="destructive">
            <AlertDescription>
            {consumption.state === 'conflict'
              ? t(consumption.fileCount > 0 ? 'sharing.consumeConflictFiles' : 'sharing.consumeConflict')
              : t(consumption.fileCount > 0 ? 'sharing.consumeFailedFiles' : 'sharing.consumeFailed')}
            </AlertDescription>
          </Alert>
          {consumption.state === 'failed' && (
            <Button id={`${id}-retry-draft-consumption`} type="button" variant="outline" onClick={share.retryConsumption}>
              {t(consumption.fileCount > 0 ? 'sharing.retryFilePublication' : 'sharing.retryConsumption')}
            </Button>
          )}
        </div>
      )}
      <div hidden={hidden} className={hidden ? 'hidden' : 'contents'}>
        {children}
      </div>
      {dialog && <TicketConversationShareDialog id={`${id}-share-dialog`} ticketId={ticketId} {...dialog} />}
    </TicketConversationViewContext.Provider>
  );
}

type AttentionChange = Pick<ConversationAttention, 'follow'> | Pick<ConversationAttention, 'status'>;
type SelectDestination = (conversationId: string | null, commentId?: string | null) => void;

function ConversationSurface({
  id, ticketId, namedConversations, canStart, readOnly, isInDrawer, target, onSelect, onRowsChanged,
  preparedVersion, onPrepared, onToolbarDialogOpenChange,
}: {
  id: string;
  ticketId: string;
  namedConversations: TicketNamedConversationMethods;
  canStart: boolean;
  readOnly?: boolean;
  isInDrawer: boolean;
  target: TicketConversationLocation;
  onSelect: SelectDestination;
  onRowsChanged: (rows: Conversation[]) => void;
  preparedVersion: number;
  onPrepared: (conversationId: string | null, navigate?: boolean) => void;
  onToolbarDialogOpenChange: ConversationToolbarProps['onDialogOpenChange'];
}) {
  const { t } = useTranslation('features/tickets');
  const [rows, setRows] = useState<Conversation[]>([]);
  useLayoutEffect(() => onRowsChanged(rows), [onRowsChanged, rows]);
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
  const currentCanStart = useRef(canStart);
  currentCanStart.current = canStart;
  const creationTarget = useRef(target);
  const [attention, setAttention] = useState<ConversationAttention[]>([]);
  const [attentionVersion, setAttentionVersion] = useState(0);
  const pending = useRef(new Set<string>());
  const [pendingIds, setPendingIds] = useState<ReadonlySet<string>>(new Set());

  const refreshAttention = useCallback(() => setAttentionVersion((version) => version + 1), []);
  useLayoutEffect(() => {
    if (rows.length === 0) {
      setAttention([]);
      return;
    }
    let active = true;
    namedConversations.getTicketConversationAttention(ticketId).then((result) => {
      if (active) setAttention(result);
    }).catch(() => {
      // Keep the last confirmed state. The next successful read or write refreshes it.
    });
    return () => { active = false; };
  }, [namedConversations, ticketId, rows, attentionVersion, preparedVersion]);

  const changeAttention = async (conversationId: string, change: AttentionChange) => {
    if (pending.current.has(conversationId)) return;
    pending.current.add(conversationId);
    setPendingIds(new Set(pending.current));
    try {
      const result = 'follow' in change
        ? await namedConversations.setTicketConversationFollowing(ticketId, conversationId, change.follow === 'on')
        : await namedConversations.setTicketConversationStatus(ticketId, conversationId, change.status);
      if (result.ok === false) throw new Error(result.code);
      setAttention((previous) => previous.map((state) =>
        state.conversationId === conversationId ? { ...state, ...change } : state));
      refreshAttention();
    } finally {
      pending.current.delete(conversationId);
      setPendingIds(new Set(pending.current));
    }
  };

  useLayoutEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  // Cancel the previous list read in the same commit that invalidates it.
  useLayoutEffect(() => {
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
  const attentionById = new Map(attention.map((state) => [state.conversationId, state]));
  const current = rows.find(({ conversationId }) => conversationId === selected);
  const toolbar = ConversationToolbar && canStart && listStatus === 'ready' && !unavailable && rows.length > 0 &&
    (selected === null || current) ? (
      <Suspense fallback={null}>
        <ConversationToolbar
          key={targetKey}
          id={id}
          ticketId={ticketId}
          source={current ?? null}
          destinations={rows}
          api={namedConversations}
          isDestinationOpen={(destination) => alive.current && currentCanStart.current &&
            currentTarget.current.conversationId === destination}
          onDialogOpenChange={onToolbarDialogOpenChange}
          onPrepared={(destination, navigate) => {
            if (!alive.current) return;
            onPrepared(destination, navigate && destination !== selected &&
              JSON.stringify(currentTarget.current) === targetKey);
          }}
        />
      </Suspense>
    ) : null;

  const handleUnavailable = useCallback(() => {
    // A missing message and revoked conversation access share the same response.
    // Keep the unavailable destination settled while the list is revalidated.
    setUnavailableTarget(targetKey);
    setRows([]);
    setListStatus('loading');
    setRefresh((value) => value + 1);
  }, [targetKey]);

  return (
    <>
      {(rows.length > 0 || canCreate || listStatus !== 'ready' || (canStart && audienceError)) && (
        <div className="mb-block space-y-head">
          {rows.length > 0 && (
            <ConversationChoices id={id} rows={rows} attention={attentionById} selected={selected} onSelect={(value) => {
              if (value !== selected) onSelect(value);
            }} />
          )}
          {canCreate && (
            <CreateButton id={`${id}-new`} type="button" variant="outline" onClick={() => { creationTarget.current = target; setCreating(true); }} label={t('navigator.newConversation')} />
          )}
          {selected === null && target.commentId === null && toolbar}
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
        <BackNav id={`${id}-return`} backTo="ticket" onBack={() => onSelect(null)} />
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
            attention={attentionById.get(selected)}
            readOnly={readOnly}
            pending={pendingIds.has(selected)}
            onChange={changeAttention}
            onAttentionChanged={refreshAttention}
            toolbar={toolbar}
            emailIds={new Set(rows.filter((row) => row.kind === EMAIL_KIND).map((row) => row.conversationId))}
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

function ConversationChoices({ id, rows, attention, selected, onSelect }: {
  id: string;
  rows: Conversation[];
  attention: ReadonlyMap<string, ConversationAttention>;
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
    ...rows.map((row) => {
      const state = attention.get(row.conversationId);
      const label = [
        t('navigator.choice', { name: row.name, kind: kindLabel(t, row.kind), audience: audienceLabel(t, row.audience) }),
        state && state.unreadCount > 0 ? t('navigator.unread', { count: state.unreadCount }) : null,
        state?.hasDraft ? t('navigator.draft') : null,
        (state?.status ?? row.status) === 'done' ? t('navigator.done') : null,
      ].filter(Boolean).join(' · ');
      return { value: row.conversationId, label };
    }),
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
      <BackNav id={`${id}-return`} backTo="ticket" onBack={onReturn} />
      <p role="alert" className="text-sm text-destructive">
        {t(status === 'error' ? 'navigator.messagesFailed' : 'navigator.readFailed')}
      </p>
      {status === 'error' && (
        <Button id={`${id}-retry-messages`} type="button" variant="outline" onClick={onRetry}>{t('navigator.retry')}</Button>
      )}
    </div>
  );
}

function AttentionControls({ id, conversation, attention, pending, onChange }: {
  id: string;
  conversation: Conversation;
  attention: ConversationAttention;
  pending: boolean;
  onChange: (conversationId: string, change: AttentionChange) => Promise<void>;
}) {
  const { t } = useTranslation('features/tickets');
  const [changeFailed, setChangeFailed] = useState(false);
  const following = attention.follow === 'on';
  const done = attention.status === 'done';
  const change = async (next: AttentionChange) => {
    setChangeFailed(false);
    try {
      await onChange(conversation.conversationId, next);
    } catch {
      setChangeFailed(true);
    }
  };
  return (
    <>
      <div className="flex flex-wrap gap-toolbar">
        <Button id={`${id}-follow`} type="button" variant="outline" disabled={pending}
          onClick={() => void change({ follow: following ? 'off' : 'on' })}>
          {t(following ? 'navigator.unfollow' : 'navigator.follow')}
        </Button>
        {conversation.canPost && (
          <Button id={`${id}-status`} type="button" variant="outline" disabled={pending}
            onClick={() => void change({ status: done ? 'open' : 'done' })}>
            {t(done ? 'navigator.reopen' : 'navigator.markDone')}
          </Button>
        )}
      </div>
      {changeFailed && <p role="alert" className="text-sm text-destructive">{t('navigator.attentionFailed')}</p>}
    </>
  );
}

/** A named conversation as the screen shows it, or the All activity entries. */
type Destination =
  | { view: TicketConversationViewDetail; entries?: undefined }
  | { view: null; entries: TicketConversationActivityEntry[] };

function ConversationDestination({
  id, ticketId, conversationId, commentId, isInDrawer, namedConversations, onSelect, onUnavailable,
  attention, readOnly, pending, onChange, onAttentionChanged, toolbar, emailIds,
}: {
  id: string;
  ticketId: string;
  conversationId: string;
  commentId: string | null;
  isInDrawer: boolean;
  namedConversations: TicketNamedConversationMethods;
  onSelect: SelectDestination;
  onUnavailable: () => void;
  attention?: ConversationAttention;
  readOnly?: boolean;
  pending: boolean;
  onChange: (conversationId: string, change: AttentionChange) => Promise<void>;
  onAttentionChanged: () => void;
  toolbar?: ReactNode;
  emailIds: ReadonlySet<string>;
}) {
  const { t } = useTranslation('features/tickets');
  const activity = conversationId === ALL_ACTIVITY;
  const load = useCallback(async (): Promise<Destination | null> => {
    if (activity) {
      const entries = await namedConversations.getTicketConversationActivity(ticketId, commentId ?? undefined);
      return entries && { view: null, entries };
    }
    const view = await namedConversations.getTicketConversation(ticketId, conversationId, commentId ?? undefined);
    return view && { view };
  }, [activity, commentId, conversationId, namedConversations, ticketId]);
  const result = useDestinationRead(load);
  const opened = result.status === 'ready' ? result.value : null;

  // Re-reads after a change keep what is on screen, so the composer and any open editor stay mounted.
  // They do not ask for the linked message: the viewer may have just deleted it.
  const [reread, setReread] = useState<{ opened: Destination; view: TicketConversationViewDetail } | null>(null);
  const rereads = useRef(0);
  useEffect(() => () => { rereads.current += 1; }, []);
  const refetch = useCallback(() => {
    if (!opened) return;
    const read = ++rereads.current;
    namedConversations.getTicketConversation(ticketId, conversationId).then((view) => {
      if (read !== rereads.current) return;
      if (view) setReread({ opened, view });
      else onUnavailable();
    }).catch(() => {
      // The messages already shown stay; the next change reads again.
    });
  }, [conversationId, namedConversations, onUnavailable, opened, ticketId]);
  const searchMentions = useCallback(
    (query: string) => namedConversations.searchTicketConversationMentions(ticketId, conversationId, query),
    [conversationId, namedConversations, ticketId],
  );
  const composer = useRef<ConversationComposerHandle>(null);

  const ref = useRef<HTMLLIElement>(null);
  const missing = result.status === 'ready' && (!opened || (commentId !== null && !(opened.view
    ? opened.view.messages.some((message) => message.comment_id === commentId)
    : opened.entries.some((entry) => entry.commentId === commentId))));
  useLayoutEffect(() => {
    if (missing) onUnavailable();
  }, [missing, onUnavailable]);
  useEffect(() => {
    // Only on opening: a re-read must not take focus from the composer.
    const target = ref.current;
    if (!target) return;
    target.scrollIntoView?.({ block: 'center' });
    target.focus({ preventScroll: true });
  }, [opened, commentId]);
  const view = reread && reread.opened === opened ? reread.view : opened?.view ?? null;
  const acknowledge = namedConversations.acknowledgeTicketConversationMessages;
  const acknowledged = useRef<TicketConversationViewDetail | null>(null);
  useEffect(() => {
    // All activity is read-only, so only opening a named conversation acknowledges what it displays.
    // This effect runs after the message list commits, with the IDs from that exact render.
    if (!view || missing || !view.messages.length || acknowledged.current === view) return;
    acknowledged.current = view;
    acknowledge(ticketId, conversationId, view.messages.map((message) => message.comment_id))
      .then((outcome) => { if (outcome.ok) onAttentionChanged(); })
      .catch(() => { /* Leave unread state intact if acknowledgement fails. */ });
  }, [acknowledge, conversationId, missing, onAttentionChanged, ticketId, view]);

  if (!opened || missing) {
    return <DestinationStatus id={id} status={result.status} onRetry={result.retry} onReturn={() => onSelect(null)} />;
  }

  const conversation = view?.conversation;
  const writable = Boolean(conversation?.canPost && !readOnly);
  const Composer = writable ? conversationComposer(view?.composer) : null;
  const empty = <p className="text-sm text-muted-foreground">{t('navigator.noMessages')}</p>;
  const MessageStatus = emailConversationExtension?.MessageStatus;
  const renderStatus = (destinationId: string, messageId: string, statusReadOnly?: boolean) => MessageStatus && (
    <Suspense fallback={null}>
      <MessageStatus id={`${id}-send-${messageId}`} ticketId={ticketId} conversationId={destinationId}
        commentId={messageId} readOnly={statusReadOnly} />
    </Suspense>
  );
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
        {conversation && attention && !readOnly && (
          <AttentionControls id={id} conversation={conversation} attention={attention} pending={pending} onChange={onChange} />
        )}
        {toolbar}
      </header>
      {opened.entries && (opened.entries.length === 0 ? empty : (
        <ActivityEntries id={id} entries={opened.entries} commentId={commentId} isInDrawer={isInDrawer} anchor={ref} onSelect={onSelect}
          renderStatus={(entry) => entry.conversationId !== null && emailIds.has(entry.conversationId)
            // All activity is read-only, so a decision is made in the conversation itself.
            ? renderStatus(entry.conversationId, entry.commentId, true) : null} />
      ))}
      {view && (view.messages.length === 0 ? empty : (
        <NamedConversationMessages
          id={id}
          messages={view.messages}
          conversationId={conversationId}
          readOnly={readOnly}
          userNames={view.userNames}
          writable={writable && view.messagesEditable === true}
          onReply={Composer ? (messageId) => composer.current?.replyTo(messageId) : undefined}
          searchMentions={searchMentions}
          onChanged={refetch}
          isInDrawer={isInDrawer}
          focusedId={commentId}
          anchor={ref}
          renderStatus={conversation?.kind === EMAIL_KIND
            ? (messageId) => renderStatus(conversationId, messageId, readOnly) : undefined}
        />
      ))}
      {Composer && view && (
        <Suspense fallback={null}>
          <Composer
            ref={composer}
            id={`${id}-composer`}
            ticketId={ticketId}
            conversationId={conversationId}
            audienceLabel={composerAudienceLabel(t, conversation?.kind, conversation?.audience)}
            api={namedConversations}
            messages={view.messages}
            maxFileBytes={view.maxFileBytes ?? 0}
            onDraftChanged={onAttentionChanged}
            onMessagesChanged={refetch}
          />
        </Suspense>
      )}
    </section>
  );
}

function ActivityEntries({ id, entries, commentId, isInDrawer, anchor, onSelect, renderStatus }: {
  id: string;
  entries: TicketConversationActivityEntry[];
  commentId: string | null;
  isInDrawer: boolean;
  anchor: RefObject<HTMLLIElement | null>;
  onSelect: SelectDestination;
  renderStatus: (entry: TicketConversationActivityEntry) => ReactNode;
}) {
  const { t } = useTranslation('features/tickets');
  const { formatDate } = useFormatters();
  return (
    <ol className="divide-y divide-border">
      {entries.map((message) => {
        const focused = message.commentId === commentId;
        return (
          <li key={message.commentId} id={ticketConversationMessageAnchorId(id, message.commentId, isInDrawer)} ref={focused ? anchor : undefined}
            tabIndex={focused ? -1 : undefined} aria-current={focused ? 'true' : undefined}
            className={`space-y-line py-list-row ${focused ? '-mx-fact rounded px-fact ring-2 ring-primary' : ''}`}>
            <p className="break-words text-sm font-medium">{message.conversationName ?? t('navigator.ticket')}</p>
            <time className="text-xs text-muted-foreground" dateTime={message.createdAt}>
              {formatDate(message.createdAt, { dateStyle: 'medium', timeStyle: 'short' })}
            </time>
            {message.authorType === 'ai' && <p className="text-sm font-medium">{t('navigator.messages.aiAuthor')}</p>}
            <ConversationMessageBody content={message.note ?? message.markdownContent} />
            <ConversationFileList id={`${id}-activity-${message.commentId}`} files={message.files}
              missing={message.missingFiles} refused={message.refusedFiles} />
            {renderStatus(message)}
            <Button id={`${id}-reply-${message.commentId}`} type="button" variant="ghost" size="sm"
              onClick={() => onSelect(message.conversationId, message.commentId)}>
              {t('navigator.reply')}
            </Button>
          </li>
        );
      })}
    </ol>
  );
}
