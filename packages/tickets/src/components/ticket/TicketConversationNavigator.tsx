'use client';

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { Conversation } from '@alga-psa/conversations';
import { Button } from '@alga-psa/ui/components/Button';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { useCapability } from '@alga-psa/ui/hooks/useCapability';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { TicketConversationDetail } from '../../actions/ticketConversationActions';
import type { TicketNamedConversationMethods } from '../../lib/ticketDataSource';
import { extractTicketRichTextPlainText } from '../../lib/ticketRichText';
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

function ConversationSurface({ id, ticketId, namedConversations, canStart, selected, onSelect }: {
  id: string;
  ticketId: string;
  namedConversations: TicketNamedConversationMethods;
  canStart: boolean;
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
            <ConversationChoices id={id} rows={rows} selected={selected} onSelect={(value) => {
              setUnavailable(false);
              onSelect(value);
            }} />
          )}
          {canCreate && (
            <Button id={`${id}-new`} type="button" variant="outline" onClick={() => setCreating(true)}>
              {t('navigator.newConversation')}
            </Button>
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
          ticketId={ticketId}
          row={current}
          getConversation={namedConversations.getTicketConversation}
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

function NamedConversation({ ticketId, row, getConversation, onUnavailable }: {
  ticketId: string;
  row: Conversation;
  getConversation: TicketNamedConversationMethods['getTicketConversation'];
  onUnavailable: (conversationId: string) => void;
}) {
  const { t } = useTranslation('features/tickets');
  const { formatDate } = useFormatters();
  const [detail, setDetail] = useState<TicketConversationDetail | null | undefined>();
  useEffect(() => {
    let active = true;
    getConversation(ticketId, row.conversationId).then((result) => {
      if (!active) return;
      if (result) setDetail(result);
      else onUnavailable(row.conversationId);
    }).catch(() => {
      if (active) setDetail(null);
    });
    return () => { active = false; };
  }, [getConversation, ticketId, row.conversationId, onUnavailable]);

  if (detail === null) return <p role="alert" className="text-sm text-destructive">{t('navigator.readFailed')}</p>;

  const conversation = detail?.conversation ?? row;

  return (
    <section className="min-w-0 space-y-block rounded-lg border border-border p-tile">
      <header className="space-y-title">
        <h2 className="break-words text-base font-semibold">{conversation.name}</h2>
        <p className="text-sm text-muted-foreground">
          {t('navigator.metadata', { kind: kindLabel(t, conversation.kind), audience: audienceLabel(t, conversation.audience) })}
        </p>
      </header>
      {!detail ? (
        <p role="status" className="text-sm text-muted-foreground">{t('navigator.loadingMessages')}</p>
      ) : detail.messages.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t('navigator.noMessages')}</p>
      ) : (
        <ol className="divide-y divide-border">
          {detail.messages.map((message) => (
            <li key={message.comment_id} className="space-y-line py-list-row">
              <time className="text-xs text-muted-foreground" dateTime={message.created_at}>
                {formatDate(message.created_at, { dateStyle: 'medium', timeStyle: 'short' })}
              </time>
              <p className="whitespace-pre-wrap break-words text-sm">
                {extractTicketRichTextPlainText(message.note ?? message.markdown_content)}
              </p>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
