'use client';

import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import Image from 'next/image';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { CodeBlock } from '@alga-psa/ui/components/Code';
import Feedback from '../feedback/Feedback';

import './message.css';

export type FunctionCallMeta = {
  displayName: string;
  method: string;
  endpoint: string;
  action: 'approve' | 'decline';
  status: 'success' | 'declined' | 'pending' | 'error';
  timestamp: string;
  preview?: string;
  notice?: string;
  details?: Record<string, unknown>;
  autoExecuted?: boolean;
  bundleItems?: FunctionCallMeta[];
};

type MessageProps = {
  messageId?: string;
  role: string;
  content: string;
  clientUrl?: string;
  isFunction?: boolean;
  showStreamingCursor?: boolean;
  status?: 'interrupted';
  statusDetail?: string;
  reasoning?: string;
  functionCallMeta?: FunctionCallMeta;
  onRetry?: () => void;
  onEdit?: () => void;
};

const classNames = (...values: Array<string | false | null | undefined>) =>
  values.filter(Boolean).join(' ');

const FunctionStatusIcon: React.FC<{ status: FunctionCallMeta['status'] }> = ({ status }) => {
  if (status === 'declined') {
    return (
      <svg viewBox="0 0 20 20" aria-hidden="true">
        <line x1="5" y1="5" x2="15" y2="15" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
        <line x1="15" y1="5" x2="5" y2="15" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
      </svg>
    );
  }

  if (status === 'error') {
    return (
      <svg viewBox="0 0 20 20" aria-hidden="true">
        <circle cx="10" cy="10" r="7" stroke="currentColor" strokeWidth="1.6" fill="none" />
        <line x1="10" y1="6" x2="10" y2="11" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
        <circle cx="10" cy="14" r="1.2" fill="currentColor" />
      </svg>
    );
  }

  if (status === 'pending') {
    return (
      <svg viewBox="0 0 20 20" aria-hidden="true">
        <path
          d="M4 10a6 6 0 1 1 2 4.47"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeLinejoin="round"
          fill="none"
        />
        <polyline
          points="4 14 6.4 14.4 6 16.8"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeLinejoin="round"
          fill="none"
        />
      </svg>
    );
  }

  return (
    <svg viewBox="0 0 20 20" aria-hidden="true">
      <polyline
        points="5 10.5 8.5 14 15 7"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
        fill="none"
      />
    </svg>
  );
};

const formatDetailValue = (value: unknown): string => {
  if (value === null || value === undefined || value === '') {
    return '—';
  }
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
};

const formatDetailKey = (key: string) =>
  key
    .replace(/_/g, ' ')
    .replace(/^./, (char) => char.toUpperCase());

const formatTimestamp = (timestamp?: string) => {
  if (!timestamp) {
    return '';
  }
  try {
    const date = new Date(timestamp);
    return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
};

export const Message: React.FC<MessageProps> = ({
  messageId,
  role,
  content,
  clientUrl,
  isFunction,
  showStreamingCursor,
  status,
  statusDetail,
  reasoning,
  functionCallMeta,
  onRetry,
  onEdit,
}) => {
  const { t } = useTranslation('msp/chat');
  const transformMessage = (value: any) => {
    if (value == null) {
      return '';
    }
    let msg = value;
    msg = msg.replace(/<think>[\s\S]*?<\/think>/gi, '');
    msg = msg.replace(/\[CONTEXT\][\s\S]*?\[\/CONTEXT\]/g, '');
    msg = msg.replace(/\[INST\]|\[\/INST\]/g, '').replace('<|end_of_text|><s>', '');
    msg = msg.replace(/%link_to_ticket\("(\d+)"\)%/g, (match: string, g1: string) =>
      `[Ticket ${g1}](${clientUrl?.replace('ticket_id', g1)})`,
    );
    msg = msg.replace(/###[\s\S]*?\[\/CONTEXT\]/g, '');
    msg = msg.replace('<|end_of_text|>', '');
    return msg;
  };

  const isAssistantMessage = role === 'bot';
  const isUserMessage = role === 'user';
  const isFunctionMarker = role === 'function-call' && functionCallMeta;
  const isNotice = role === 'notice';
  const authorLabel = isAssistantMessage
    ? t('message.authorAlga')
    : isUserMessage
      ? t('message.authorYou')
      : t('message.authorSystem');
  const statusLabel = isFunction ? t('message.draftingResponse') : null;
  const interruptionLabel = isAssistantMessage && status === 'interrupted' ? t('message.interrupted') : null;
  const interruptionDetail =
    interruptionLabel && (statusDetail?.trim().length ? statusDetail : t('message.interruptionDetail'));

  if (isFunctionMarker && functionCallMeta) {
    const previewRaw = functionCallMeta.preview?.trim();
    const preview =
      previewRaw && previewRaw.length > 220 ? `${previewRaw.slice(0, 217)}…` : previewRaw;
    const notice = functionCallMeta.notice?.trim();
    const bundleItems = functionCallMeta.bundleItems ?? [];
    const detailEntries = Object.entries(functionCallMeta.details ?? {}).filter(
      ([, value]) => value !== undefined,
    );
    const statusLabel =
      functionCallMeta.status === 'success'
        ? t('message.functionStatus.success')
        : functionCallMeta.status === 'declined'
          ? t('message.functionStatus.declined')
          : functionCallMeta.status === 'pending'
            ? t('message.functionStatus.pending')
            : t('message.functionStatus.error');

    return (
      <div className="message-wrapper">
        <div className={classNames('message-row', 'message-row--function')}>
          <div
            className={classNames(
              'function-card',
              `function-card--${functionCallMeta.status}`,
              `function-card--action-${functionCallMeta.action}`,
            )}
            role="note"
          >
            <div className="function-card__header">
              <span className="function-card__icon" data-status={functionCallMeta.status}>
                <FunctionStatusIcon status={functionCallMeta.status} />
              </span>
              <div className="function-card__titles">
                <span className="function-card__title">{statusLabel}</span>
                <span className="function-card__subtitle">{functionCallMeta.displayName}</span>
              </div>
            </div>
            <div className="function-card__meta">
              <span className="function-card__badge">{functionCallMeta.method}</span>
              <span className="function-card__endpoint">{functionCallMeta.endpoint}</span>
            </div>
            {bundleItems.length > 0 ? (
              <div className="function-card__bundle-strip" aria-label={t('message.executedCalls')}>
                {bundleItems.slice(0, 6).map((item, index) => (
                  <span key={`${item.method}-${item.endpoint}-${index}`} className="function-card__bundle-chip">
                    <span>{item.method}</span>
                    {item.endpoint}
                  </span>
                ))}
                {bundleItems.length > 6 ? (
                  <span className="function-card__bundle-more">
                    {t('message.bundleMore', { remaining: bundleItems.length - 6 })}
                  </span>
                ) : null}
              </div>
            ) : null}
            {preview ? <p className="function-card__preview">{preview}</p> : null}
            {notice ? <p className="function-card__preview">{notice}</p> : null}
            {bundleItems.length > 0 ? (
              <details className="function-card__details">
                <summary>{t('chat.viewDetails')}</summary>
                <div className="function-card__bundle-list">
                  {bundleItems.map((item, index) => {
                    const itemDetailEntries = Object.entries(item.details ?? {}).filter(
                      ([, value]) => value !== undefined,
                    );
                    return (
                      <section key={`${item.method}-${item.endpoint}-${index}`} className="function-card__bundle-item">
                        <div className="function-card__bundle-item-header">
                          <span className="function-card__badge">{item.method}</span>
                          <span className="function-card__endpoint">{item.endpoint}</span>
                        </div>
                        <div className="function-card__bundle-item-title">{item.displayName}</div>
                        {item.preview ? <p className="function-card__preview">{item.preview}</p> : null}
                        {itemDetailEntries.length > 0 ? (
                          <dl className="function-card__detail-list">
                            {itemDetailEntries.map(([key, value]) => {
                              const formatted = formatDetailValue(value);
                              const isStructured = formatted.includes('\n') || formatted.length > 90;
                              return (
                                <div key={key} className="function-card__detail-row">
                                  <dt>{formatDetailKey(key)}</dt>
                                  <dd>
                                    {isStructured ? <CodeBlock boxed={false}>{formatted}</CodeBlock> : <span>{formatted}</span>}
                                  </dd>
                                </div>
                              );
                            })}
                          </dl>
                        ) : null}
                      </section>
                    );
                  })}
                </div>
              </details>
            ) : detailEntries.length > 0 ? (
              <details className="function-card__details">
                <summary>{t('chat.viewDetails')}</summary>
                <dl className="function-card__detail-list">
                  {detailEntries.map(([key, value]) => {
                    const formatted = formatDetailValue(value);
                    const isStructured = formatted.includes('\n') || formatted.length > 90;
                    return (
                      <div key={key} className="function-card__detail-row">
                        <dt>{formatDetailKey(key)}</dt>
                        <dd>
                          {isStructured ? <CodeBlock boxed={false}>{formatted}</CodeBlock> : <span>{formatted}</span>}
                        </dd>
                      </div>
                    );
                  })}
                </dl>
              </details>
            ) : null}
            <span className="function-card__timestamp">
              {formatTimestamp(functionCallMeta.timestamp)}
            </span>
          </div>
        </div>
      </div>
    );
  }

  const bubbleClasses = classNames(
    'message-bubble',
    isAssistantMessage && 'message-bubble--assistant',
    isUserMessage && 'message-bubble--user',
    isNotice && 'message-bubble--notice',
    isFunction && 'message-bubble--processing',
  );

  const rowClasses = classNames(
    'message-row',
    isAssistantMessage && 'message-row--assistant',
    isUserMessage && 'message-row--user',
    isNotice && 'message-row--assistant',
  );

  const wrapperClasses = classNames(
    'message-wrapper',
    isAssistantMessage && 'message-wrapper--assistant',
    isUserMessage && 'message-wrapper--user',
  );

  const markdownContent = transformMessage(content);
  const reasoningContent = reasoning ? transformMessage(reasoning) : null;

  return (
    <div className={wrapperClasses}>
      <div className={rowClasses}>
        <div className={classNames('message-body', isUserMessage && 'message-body--user')}>
          {isAssistantMessage ? (
            <div className="message-avatar message-avatar--assistant">
              <Image src="/avatar-purple-no-shadow.svg" alt={t('message.avatarAlt')} width={32} height={32} />
            </div>
          ) : null}

          <div className={bubbleClasses}>
            {(isAssistantMessage || isUserMessage) && (
              <div className="message-header">
                <div className="message-header__left">
                  <span className="message-author">{authorLabel}</span>
                  {interruptionLabel ? (
                    <span className="message-interruption-badge" role="status">
                      {interruptionLabel}
                    </span>
                  ) : null}
                </div>
                <div className="message-header__actions">
                  {statusLabel ? (
                    <span className="message-status" role="status">
                      <span className="message-status__dot" aria-hidden="true" />
                      {statusLabel}
                    </span>
                  ) : null}
                  {isUserMessage && onEdit ? (
                    <button
                      type="button"
                      className="message-action-button"
                      onClick={onEdit}
                      aria-label={t('message.editAriaLabel')}
                      title={t('message.editTooltip')}
                    >
                      <svg viewBox="0 0 20 20" aria-hidden="true">
                        <path
                          d="M4 14.5V16h1.5l8-8-1.5-1.5-8 8Z"
                          stroke="currentColor"
                          strokeWidth="1.4"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          fill="none"
                        />
                        <path
                          d="M11.5 6.5 13 8"
                          stroke="currentColor"
                          strokeWidth="1.4"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        />
                        <path
                          d="M3.5 16.5h13"
                          stroke="currentColor"
                          strokeWidth="1.4"
                          strokeLinecap="round"
                        />
                      </svg>
                    </button>
                  ) : null}
                  {isUserMessage && onRetry ? (
                    <button
                      type="button"
                      className="message-action-button"
                      onClick={onRetry}
                      aria-label={t('message.regenerateAriaLabel')}
                      title={t('message.regenerateTooltip')}
                    >
                      <svg viewBox="0 0 20 20" aria-hidden="true">
                        <path
                          d="M4 10a6 6 0 1 1 2 4.47"
                          stroke="currentColor"
                          strokeWidth="1.6"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          fill="none"
                        />
                        <polyline
                          points="4 14 6.4 14.4 6 16.8"
                          stroke="currentColor"
                          strokeWidth="1.6"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          fill="none"
                        />
                      </svg>
                    </button>
                  ) : null}
                </div>
              </div>
            )}
            <div className="message-content">
              <ReactMarkdown
                remarkPlugins={[remarkGfm]}
                components={{
                  a: ({ node, ...props }) => (
                    <a {...props} target="_blank" rel="noopener noreferrer" />
                  ),
                }}
              >
                {markdownContent}
              </ReactMarkdown>
              {showStreamingCursor ? (
                <span className="message-streaming-cursor" aria-hidden="true">
                  ▍
                </span>
              ) : null}
            </div>
            {interruptionDetail ? (
              <div className="message-interruption-detail" role="status">
                {interruptionDetail}
              </div>
            ) : null}

            {reasoningContent ? (
              <details className="message-reasoning">
                <summary>{t('message.showAssistantReasoning')}</summary>
                <div className="message-reasoning__content">
                  <ReactMarkdown
                    remarkPlugins={[remarkGfm]}
                    components={{
                      a: ({ node, ...props }) => (
                        <a {...props} target="_blank" rel="noopener noreferrer" />
                      ),
                    }}
                  >
                    {reasoningContent}
                  </ReactMarkdown>
                </div>
              </details>
            ) : null}
          </div>

          {isUserMessage ? (
            <div className="message-avatar message-avatar--user" aria-hidden="true">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ width: '60%', height: '60%' }}>
                <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"></path>
                <circle cx="12" cy="7" r="4"></circle>
              </svg>
            </div>
          ) : null}
        </div>
      </div>

      {messageId ? (
        <div
          className={classNames(
            'message-feedback',
            isAssistantMessage ? 'message-feedback--assistant' : 'message-feedback--user',
          )}
        >
          <Feedback messageId={messageId} role={role} />
        </div>
      ) : null}
    </div>
  );
};

export default Message;
