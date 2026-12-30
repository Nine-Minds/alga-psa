'use client';

import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { Conversation, ConversationAttention } from '@alga-psa/conversations';
import { Button } from '@alga-psa/ui/components/Button';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { useCapability } from '@alga-psa/ui/hooks/useCapability';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { TicketConversationViewDetail } from '../../actions/ticketConversationActions';
import type { TicketNamedConversationMethods } from '../../lib/ticketDataSource';
import type { ConversationComposerHandle } from './conversation/composerTypes';
import { conversationComposer } from './conversation/conversationComposers';
import { NamedConversationMessages } from './conversation/NamedConversationMessages';
import { NewTicketConversationDialog } from './NewTicketConversationDialog';
import { useTicketDataSource } from './TicketDataSourceContext';

const TICKET = 'ticket';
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
  children: ReactNode;
}

export function TicketConversationNavigator({ id, ticketId, readOnly, children }: NavigatorProps) {
  const { namedConversations } = useTicketDataSource();
  const { resolved, admitted, enabled } = useCapability('ticket-conversations');
  const open = Boolean(namedConversations && ticketId && resolved && (admitted || enabled));
  const [selection, setSelection] = useState<{ ticketId: string; conversationId: string } | null>(null);
  const selected = open && selection?.ticketId === ticketId ? selection.conversationId : null;

  if (selection && !selected) setSelection(null);
  const selectConversation = useCallback((conversationId: string | null) => {
    setSelection(conversationId ? { ticketId, conversationId } : null);
  }, [ticketId]);

  return (
    <>
      {open && namedConversations && (
        <ConversationSurface
          key={ticketId}
          id={id}
          ticketId={ticketId}
          namedConversations={namedConversations}
          canStart={admitted && !readOnly}
          readOnly={readOnly}
          selected={selected}
          onSelect={selectConversation}
        />
      )}
      {/* Keep the layout's editor, reply state and handlers mounted across selections. */}
      <div hidden={selected !== null} className={selected === null ? 'contents' : 'hidden'}>
        {children}
      </div>
    </>
  );
}

function ConversationSurface({ id, ticketId, namedConversations, canStart, readOnly, selected, onSelect }: {
  id: string;
  ticketId: string;
  namedConversations: TicketNamedConversationMethods;
  canStart: boolean;
  readOnly?: boolean;
  selected: string | null;
  onSelect: (conversationId: string | null) => void;
}) {
  const { t } = useTranslation('features/tickets');
  const [rows, setRows] = useState<Conversation[]>([]);
  const [listStatus, setListStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [refresh, setRefresh] = useState<{ createdId: string | null }>({ createdId: null });
  const [audiences, setAudiences] = useState<Conversation['audience'][]>([]);
  const [audienceError, setAudienceError] = useState(false);
  const [creating, setCreating] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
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
  }, [namedConversations, ticketId, rows, attentionVersion]);

  const changeAttention = async (conversationId: string, change: Pick<ConversationAttention, 'follow'> | Pick<ConversationAttention, 'status'>) => {
    if (pending.current.has(conversationId)) return;
    pending.current.add(conversationId);
    setPendingIds(new Set(pending.current));
    try {
      const result = 'follow' in change
        ? await namedConversations.setTicketConversationFollowing(ticketId, conversationId, change.follow === 'on')
        : await namedConversations.setTicketConversationStatus(ticketId, conversationId, change.status);
      if (!result.ok) throw new Error(result.code);
      setAttention((previous) => previous.map((state) =>
        state.conversationId === conversationId ? { ...state, ...change } : state));
      refreshAttention();
    } finally {
      pending.current.delete(conversationId);
      setPendingIds(new Set(pending.current));
    }
  };

  useEffect(() => {
    let active = true;
    namedConversations.listTicketConversations(ticketId).then((result) => {
      if (!active) return;
      setRows(result);
      setListStatus('ready');
      const created = refresh.createdId;
      if (created) {
        const readable = result.some((row) => row.conversationId === created);
        onSelect(readable ? created : null);
        setUnavailable(!readable);
      }
    }).catch(() => {
      if (!active) return;
      setRows([]);
      onSelect(null);
      setListStatus('error');
    });
    return () => { active = false; };
  }, [namedConversations, ticketId, refresh, onSelect]);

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

  const removeUnavailable = useCallback((conversationId: string) => {
    setRows((readable) => readable.filter((row) => row.conversationId !== conversationId));
    onSelect(null);
    setUnavailable(true);
  }, [onSelect]);

  return (
    <>
      {(rows.length > 0 || canCreate || listStatus !== 'ready' || (canStart && audienceError)) && (
        <div className="mb-block space-y-head">
          {rows.length > 0 && (
            <ConversationChoices id={id} rows={rows} attention={attentionById} selected={selected} onSelect={(value) => {
              setUnavailable(false);
              onSelect(value);
            }} />
          )}
          {canCreate && (
            <CreateButton id={`${id}-new`} type="button" variant="outline" onClick={() => setCreating(true)} label={t('navigator.newConversation')} />
          )}
          {listStatus === 'loading' && <p role="status" className="text-sm text-muted-foreground">{t('navigator.loading')}</p>}
          {listStatus === 'error' && (
            <div className="flex flex-wrap items-center gap-toolbar">
              <p role="alert" className="text-sm text-destructive">{t('navigator.listFailed')}</p>
              <Button id={`${id}-retry`} type="button" variant="outline" onClick={() => {
                setListStatus('loading');
                setRefresh({ createdId: refresh.createdId });
              }}>
                {t('navigator.retry')}
              </Button>
            </div>
          )}
          {canStart && audienceError && <p role="alert" className="text-sm text-destructive">{t('navigator.audiencesFailed')}</p>}
        </div>
      )}
      {unavailable && <p role="alert" className="mb-block text-sm text-destructive">{t('navigator.readFailed')}</p>}
      {current && (
        <NamedConversation
          key={current.conversationId}
          id={id}
          ticketId={ticketId}
          row={current}
          attention={attentionById.get(current.conversationId)}
          readOnly={readOnly}
          pending={pendingIds.has(current.conversationId)}
          onChange={changeAttention}
          namedConversations={namedConversations}
          onAttentionChanged={refreshAttention}
          onUnavailable={removeUnavailable}
        />
      )}
      {creating && canCreate && (
        <NewTicketConversationDialog
          id={`${id}-create-dialog`}
          ticketId={ticketId}
          audiences={audiences.map((value) => ({ value, label: audienceLabel(t, value) }))}
          createConversation={namedConversations.createTicketConversation}
          onClose={() => setCreating(false)}
          onCreated={(createdId) => {
            setCreating(false);
            setUnavailable(false);
            setListStatus('loading');
            setRefresh({ createdId });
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
  ];
  const select = (value: string) => onSelect(value === TICKET ? null : value);

  return (
    <div ref={ref} className="min-w-0">
      {narrow ? (
        <CustomSelect
          id={`${id}-select`}
          label={t('navigator.label')}
          options={choices}
          value={selected ?? TICKET}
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

function NamedConversation({
  id, ticketId, row, attention, readOnly, pending, onChange, namedConversations, onAttentionChanged, onUnavailable,
}: {
  id: string;
  ticketId: string;
  row: Conversation;
  attention?: ConversationAttention;
  readOnly?: boolean;
  pending: boolean;
  onChange: (id: string, change: Pick<ConversationAttention, 'follow'> | Pick<ConversationAttention, 'status'>) => Promise<void>;
  namedConversations: TicketNamedConversationMethods;
  onAttentionChanged: () => void;
  onUnavailable: (conversationId: string) => void;
}) {
  const { t } = useTranslation('features/tickets');
  const { getTicketConversation: getConversation, acknowledgeTicketConversationMessages: acknowledge } = namedConversations;
  const [detail, setDetail] = useState<TicketConversationViewDetail | null | undefined>();
  const composer = useRef<ConversationComposerHandle>(null);
  const reads = useRef(0);
  const [changeFailed, setChangeFailed] = useState(false);
  useLayoutEffect(() => {
    setDetail(undefined);
    const read = ++reads.current;
    getConversation(ticketId, row.conversationId).then((result) => {
      if (read !== reads.current) return;
      if (result) setDetail(result);
      else onUnavailable(row.conversationId);
    }).catch(() => {
      if (read === reads.current) setDetail(null);
    });
    return () => { reads.current += 1; };
  }, [getConversation, ticketId, row.conversationId, onUnavailable]);

  // Re-reads keep what is on screen, so the composer and any open editor stay mounted.
  const refetch = useCallback(() => {
    const read = ++reads.current;
    getConversation(ticketId, row.conversationId).then((result) => {
      if (read !== reads.current) return;
      if (result) setDetail(result);
      else onUnavailable(row.conversationId);
    }).catch(() => {
      // The messages already shown stay; the next change reads again.
    });
  }, [getConversation, ticketId, row.conversationId, onUnavailable]);
  const searchMentions = useCallback(
    (query: string) => namedConversations.searchTicketConversationMentions(ticketId, row.conversationId, query),
    [namedConversations, ticketId, row.conversationId],
  );

  const displayed = useRef<TicketConversationViewDetail | null>(null);
  useEffect(() => {
    // This effect runs after the message list commits, with the IDs from that exact render.
    if (!detail?.messages.length || displayed.current === detail) return;
    displayed.current = detail;
    acknowledge(ticketId, row.conversationId, detail.messages.map((message) => message.comment_id))
      .then((result) => { if (result.ok) onAttentionChanged(); })
      .catch(() => { /* Leave unread state intact if acknowledgement fails. */ });
  }, [acknowledge, detail, onAttentionChanged, row.conversationId, ticketId]);

  const change = async (next: Pick<ConversationAttention, 'follow'> | Pick<ConversationAttention, 'status'>) => {
    setChangeFailed(false);
    try {
      await onChange(row.conversationId, next);
    } catch {
      setChangeFailed(true);
    }
  };

  if (detail === null) return <p role="alert" className="text-sm text-destructive">{t('navigator.readFailed')}</p>;

  const conversation = detail?.conversation ?? row;
  const following = attention?.follow === 'on';
  const done = (attention?.status ?? conversation.status) === 'done';
  const writable = Boolean(detail && conversation.canPost && !readOnly);
  const Composer = writable ? conversationComposer(detail?.composer) : null;

  return (
    <section className="min-w-0 space-y-block rounded-lg border border-border p-tile">
      <header className="space-y-title">
        <h2 className="break-words text-base font-semibold">{conversation.name}</h2>
        <p className="text-sm text-muted-foreground">
          {t('navigator.metadata', { kind: kindLabel(t, conversation.kind), audience: audienceLabel(t, conversation.audience) })}
        </p>
        {detail && attention && !readOnly && (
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
        )}
        {changeFailed && <p role="alert" className="text-sm text-destructive">{t('navigator.attentionFailed')}</p>}
      </header>
      {!detail ? (
        <p role="status" className="text-sm text-muted-foreground">{t('navigator.loadingMessages')}</p>
      ) : detail.messages.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t('navigator.noMessages')}</p>
      ) : (
        <NamedConversationMessages
          id={id}
          messages={detail.messages}
          userNames={detail.userNames}
          // A reviewed send records what left the mailbox, so only internal messages change here.
          writable={writable && conversation.kind === 'internal'}
          onReply={Composer ? (commentId) => composer.current?.replyTo(commentId) : undefined}
          searchMentions={searchMentions}
          onChanged={refetch}
        />
      )}
      {Composer && detail && (
        <Suspense fallback={null}>
          <Composer
            ref={composer}
            id={`${id}-composer`}
            ticketId={ticketId}
            conversationId={row.conversationId}
            api={namedConversations}
            messages={detail.messages}
            maxFileBytes={detail.maxFileBytes ?? 0}
            onDraftChanged={onAttentionChanged}
            onMessagesChanged={refetch}
          />
        </Suspense>
      )}
    </section>
  );
}
