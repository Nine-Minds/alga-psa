'use client';

import React, { useEffect, useRef, useState, useCallback, useId } from 'react';
import Image from 'next/image';
import { generateUUID } from '@alga-psa/core';

import { Message, type FunctionCallMeta } from '../../components/message/Message';
import { IChat } from '../../interfaces/chat.interface';
import {
  createNewChatAction,
  addMessageToChatAction,
} from '../../lib/chat-actions/chatActions';
import { HfInference } from '@huggingface/inference';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { Button } from '@alga-psa/ui/components/Button';
import { Switch } from '@alga-psa/ui/components/Switch';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { Code, TextPreview } from '@alga-psa/ui/components/Code';
import type { TFunction } from 'i18next';
import { useAIChatContext } from '@product/chat/context';

import {
  readAssistantContentFromSse,
  type SseContinuationAvailable,
  type SseFunctionProposal,
  type SseToolExecuted,
} from './readAssistantContentFromSse';
import { ChatMentionChip, type ChatMention } from './ChatMentionChip';
import {
  ChatMentionPopup,
  MENTION_QUERY_PATTERN,
  mentionTypeLabel,
  type ChatMentionPopupHandle,
} from './ChatMentionPopup';
import type { MentionableEntity } from '../../lib/chat-actions/searchEntitiesForMention';
import type { AiCreditsErrorReason } from '../../lib/aiGateway/types';
import { getAiAccountSummary } from '../../lib/actions/aiUsageActions';

/** Chat AI-credits blocked state, derived from a 402 { type: 'ai_credits', reason } response. */
type AiCreditsBlock = { reason: AiCreditsErrorReason; balanceCredits?: number };

/**
 * Parse an AI-credits 402 body ({ type: 'ai_credits', reason }) from a chat
 * route response. Returns the reason when it matches, otherwise null.
 */
async function parseAiCreditsBlock(response: Response): Promise<AiCreditsErrorReason | null> {
  if (response.status !== 402) {
    return null;
  }
  try {
    const data = await response.clone().json();
    if (data?.type === 'ai_credits' && typeof data.reason === 'string') {
      return data.reason as AiCreditsErrorReason;
    }
  } catch {
    // Not an AI-credits payload; fall through.
  }
  return null;
}

import './chat.css';

type ChatCompletionMessage = {
  role: 'user' | 'assistant' | 'function';
  content?: string;
  reasoning?: string;
  reasoning_content?: string;
  name?: string;
  function_call?: {
    name: string;
    arguments: Record<string, unknown>;
  };
  tool_call_id?: string;
};

type DisplayChatMessage = {
  _id?: string;
  role?: string;
  chat_role?: string;
  content?: string;
  reasoning?: string;
  reasoning_content?: string;
  status?: 'interrupted';
  statusDetail?: string;
  functionCallMeta?: FunctionCallMeta;
  tool_call_id?: string;
};

type FunctionMetadata = {
  id: string;
  displayName: string;
  description?: string;
  rbacResource?: string;
  approvalRequired: boolean;
  playbooks?: string[];
  examples?: unknown[];
  arguments: Record<string, unknown>;
};

type FunctionCallInfo = {
  name: string;
  arguments: Record<string, unknown>;
  toolCallId?: string;
  entryId?: string;
  toolResultTruncated?: boolean;
};

type PendingFunctionState = {
  metadata: FunctionMetadata;
  assistantPreview: string;
  assistantReasoning?: string;
  functionCall: FunctionCallInfo;
  nextMessages: ChatCompletionMessage[];
  chatId?: string | null;
};

type PendingContinuationState = {
  reason: string;
  nextMessages: ChatCompletionMessage[];
  chatId?: string | null;
};

const sanitizeThinking = (text: string) =>
  text.replace(/<think>/gi, '').replace(/<\/think>/gi, '').trim();

const determineHttpDetails = (fn: PendingFunctionState | null) => {
  if (!fn) {
    return {
      method: 'GET',
      normalizedMethod: undefined as string | undefined,
      isHttpMethod: false,
      endpointLabel: 'GET',
    };
  }

  const callArgs = fn.functionCall?.arguments ?? {};
  const metadataArgs = fn.metadata?.arguments ?? {};
  const methodValue =
    typeof callArgs['method'] === 'string'
      ? callArgs['method']
      : typeof metadataArgs['method'] === 'string'
        ? metadataArgs['method']
        : undefined;
  let normalizedMethod = methodValue ? methodValue.trim().toUpperCase() : undefined;

  if (!normalizedMethod) {
    const candidates = [
      fn.functionCall?.entryId,
      fn.metadata?.id,
      fn.functionCall?.name,
    ];
    for (const candidate of candidates) {
      if (typeof candidate !== 'string') {
        continue;
      }
      const match = candidate.trim().match(/^[A-Za-z]+/);
      if (!match) {
        continue;
      }
      const inferred = match[0].toUpperCase();
      if (STANDARD_HTTP_METHOD_SET.has(inferred)) {
        normalizedMethod = inferred;
        break;
      }
    }
  }

  const method = normalizedMethod ?? 'GET';
  const isHttpMethod = STANDARD_HTTP_METHOD_SET.has(method);
  const effectiveNormalizedMethod = isHttpMethod ? method : undefined;

  const pathValue =
    typeof callArgs['path'] === 'string'
      ? callArgs['path']
      : typeof metadataArgs['path'] === 'string'
        ? metadataArgs['path']
        : undefined;

  const fallbackIdentifier =
    fn.functionCall?.entryId ??
    fn.metadata?.id ??
    fn.functionCall?.name ??
    method;

  let endpointLabel: string;
  if (pathValue) {
    endpointLabel = `${method} ${pathValue}`;
  } else {
    const stripped = fallbackIdentifier.replace(/^[A-Za-z]+-/, '');
    const normalizedPath = stripped.startsWith('_')
      ? stripped.replace(/_/g, '/')
      : stripped;
    const cleanedPath = normalizedPath
      .replace(/\/+/g, '/')
      .replace(/\/$/, '')
      .trim();
    if (cleanedPath.length > 0) {
      const prefixed = cleanedPath.startsWith('/') ? cleanedPath : `/${cleanedPath}`;
      endpointLabel = `${method} ${prefixed}`;
    } else {
      endpointLabel = fallbackIdentifier;
    }
  }

  return {
    method,
    normalizedMethod: effectiveNormalizedMethod,
    isHttpMethod,
    endpointLabel,
  };
};

type ChatTranslateFn = (key: string, options?: Record<string, unknown>) => string;

const buildFunctionCallMeta = (
  t: ChatTranslateFn,
  fn: PendingFunctionState,
  action: 'approve' | 'decline',
  status: FunctionCallMeta['status'],
): FunctionCallMeta => {
  const httpDetails = determineHttpDetails(fn);
  const rawDetails = {
    ...(fn.metadata?.arguments ?? {}),
    ...(fn.functionCall?.arguments ?? {}),
  };
  const details = Object.fromEntries(
    Object.entries(rawDetails).filter(
      ([key, value]) => value !== undefined && !['method', 'path'].includes(key),
    ),
  );

  return {
    displayName: fn.metadata.displayName ?? fn.functionCall?.name ?? t('chat.defaultFunctionName'),
    method: httpDetails.method,
    endpoint: httpDetails.endpointLabel,
    action,
    status,
    timestamp: new Date().toISOString(),
    preview: sanitizeThinking(fn.assistantPreview ?? ''),
    details: Object.keys(details).length > 0 ? details : undefined,
    notice:
      fn.functionCall.toolResultTruncated && action === 'approve'
        ? t('chat.resultTruncated')
        : undefined,
  };
};

const buildAutoToolBundleMeta = (items: FunctionCallMeta[], t: TFunction): FunctionCallMeta => ({
  displayName: t('chat.function.bundleTitle', {
    count: items.length,
    defaultValue_one: 'Ran {{count}} read-only call',
    defaultValue_other: 'Ran {{count}} read-only calls',
  }),
  method: 'AUTO',
  endpoint: t('chat.function.bundleSummary', {
    count: items.length,
    defaultValue_one: '{{count}} search/API call',
    defaultValue_other: '{{count}} searches/API calls',
  }),
  action: 'approve',
  status: items.some((item) => item.status === 'error') ? 'error' : 'success',
  timestamp: items.at(-1)?.timestamp ?? new Date().toISOString(),
  preview: t('chat.function.bundlePreview', {
    defaultValue: 'Alga automatically gathered read-only context. Expand to inspect each call.',
  }),
  autoExecuted: true,
  bundleItems: items,
});

type ChatProps = {
  clientUrl: string;
  accountId: string;
  messages: any[];
  userRole: string;
  userId: string | null;
  selectedAccount: string;
  handleSelectAccount: any;
  auth_token: string;
  setChatTitle: any;
  isTitleLocked: boolean;
  onUserInput: () => void;
  hf: HfInference | null;
  initialChatId?: string | null;
  autoSendPrompt?: string | null;
  initialMentions?: ChatMention[];
  onChatIdChange?: (chatId: string | null) => void;
  autoApprovedHttpMethods?: string[];
  onHasMessagesChange?: (hasMessages: boolean) => void;
  onInterruptibleStateChange?: (isInterruptible: boolean) => void;
  onRegisterCancelHandler?: (cancelHandler: (() => void) | null) => void;
};

const AUTO_APPROVED_METHODS_STORAGE_KEY = 'chat:autoApprovedHttpMethods';
const STANDARD_HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'] as const;
const STANDARD_HTTP_METHOD_SET = new Set<string>(STANDARD_HTTP_METHODS);

const mapMessagesFromProps = (records: any[]): ChatCompletionMessage[] =>
  records.map((record: any) => ({
    role: record.chat_role === 'bot' ? 'assistant' : 'user',
    content: record.content ?? '',
    reasoning: record.reasoning ?? record.reasoning_content ?? undefined,
    reasoning_content: record.reasoning_content ?? record.reasoning ?? undefined,
  }));

const resolveDisplayMessageRole = (message: DisplayChatMessage): string => {
  if (typeof message.role === 'string' && message.role.trim().length > 0) {
    return message.role;
  }
  if (typeof message.chat_role === 'string' && message.chat_role.trim().length > 0) {
    return message.chat_role;
  }
  return '';
};

const mapDisplayMessageToCompletion = (
  message: DisplayChatMessage,
): ChatCompletionMessage | null => {
  const resolvedRole = resolveDisplayMessageRole(message);
  if (resolvedRole !== 'user' && resolvedRole !== 'bot' && resolvedRole !== 'assistant') {
    return null;
  }
  const assistantReasoning = message.reasoning ?? message.reasoning_content ?? undefined;
  return {
    role: resolvedRole === 'user' ? 'user' : 'assistant',
    content: message.content ?? '',
    reasoning: assistantReasoning,
    reasoning_content: assistantReasoning,
  };
};


export const Chat: React.FC<ChatProps> = ({
  clientUrl,
  accountId,
  messages,
  userRole,
  userId,
  selectedAccount,
  handleSelectAccount,
  auth_token,
  setChatTitle,
  isTitleLocked,
  onUserInput,
  hf,
  initialChatId,
  autoSendPrompt,
  initialMentions,
  onChatIdChange,
  autoApprovedHttpMethods,
  onHasMessagesChange,
  onInterruptibleStateChange,
  onRegisterCancelHandler,
}) => {
  const { t } = useTranslation('msp/chat');
  const textareaId = useId();
  const [messageText, setMessageText] = useState('');
  const [incomingMessage, setIncomingMessage] = useState('');
  const [generatingResponse, setGeneratingResponse] = useState(false);
  const [isFunction, setIsFunction] = useState(false);
  const [newChatMessages, setNewChatMessages] = useState<
    {
      _id: any;
      role: string;
      content: string;
      reasoning?: string;
      functionCallMeta?: FunctionCallMeta;
      status?: 'interrupted';
      statusDetail?: string;
      tool_call_id?: string;
    }[]
  >([]);
  const [fullMessage, setFullMessage] = useState('');
  const [fullReasoning, setFullReasoning] = useState<string | null>(null);
  const [fullMessageStatus, setFullMessageStatus] = useState<'interrupted' | null>(null);
  const [fullMessageStatusDetail, setFullMessageStatusDetail] = useState<string | null>(
    null,
  );
  const [chatId, setChatId] = useState<string | null>(initialChatId ?? null);
  const [userMessageId, setUserMessageId] = useState<string | null>(null);
  const [persistedMessageCutoff, setPersistedMessageCutoff] = useState<number | null>(null);
  const [editingMessageIndex, setEditingMessageIndex] = useState<number | null>(null);
  const [isMultilineMode, setIsMultilineMode] = useState(false);
  const [conversation, setConversation] = useState<ChatCompletionMessage[]>(() =>
    mapMessagesFromProps(messages),
  );
  const [pendingFunction, setPendingFunction] = useState<PendingFunctionState | null>(
    null,
  );
  const [isExecutingFunction, setIsExecutingFunction] = useState(false);
  const [pendingFunctionStatus, setPendingFunctionStatus] = useState<'idle' | 'awaiting' | 'executing'>('idle');
  const [pendingFunctionAction, setPendingFunctionAction] = useState<'none' | 'approve' | 'decline'>('none');
  const [functionError, setFunctionError] = useState<string | null>(null);
  const [pendingContinuation, setPendingContinuation] = useState<PendingContinuationState | null>(null);
  const [autoApprovedMethods, setAutoApprovedMethods] = useState<string[]>([]);
  const [mentions, setMentions] = useState<ChatMention[]>([]);
  const [mentionQuery, setMentionQuery] = useState<string | null>(null);
  const mentionPopupRef = useRef<ChatMentionPopupHandle | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const chatScrollRef = useRef<HTMLDivElement | null>(null);
  const [showValidationDialog, setShowValidationDialog] = useState(false);
  const [validationMessage, setValidationMessage] = useState('');
  const [aiBlocked, setAiBlocked] = useState<AiCreditsBlock | null>(null);
  const autoSendRef = useRef(false);
  const aiContext = useAIChatContext();
  const streamAbortControllerRef = useRef<AbortController | null>(null);
  const executeAbortControllerRef = useRef<AbortController | null>(null);
  const messageOrderRef = useRef<number>(0);
  const streamingTextRef = useRef<string | null>(null);
  const generationIdRef = useRef<number>(0);
  const pendingAssistantMessageIdRef = useRef<string | null>(null);
  const shouldAutoScrollRef = useRef(true);

  const SCROLL_BOTTOM_THRESHOLD_PX = 40;

  const resolveMessageId = (candidate?: string | null) =>
    candidate ?? generateUUID();

  const isNearBottom = useCallback((container: HTMLDivElement) => {
    const distanceFromBottom =
      container.scrollHeight - container.scrollTop - container.clientHeight;
    return distanceFromBottom <= SCROLL_BOTTOM_THRESHOLD_PX;
  }, []);

  const scrollToBottom = useCallback((behavior: ScrollBehavior = 'auto') => {
    const container = chatScrollRef.current;
    if (!container) {
      return;
    }

    container.scrollTo({
      top: container.scrollHeight,
      behavior,
    });
  }, []);

  const appendFunctionCallMarker = (
    fn: PendingFunctionState | null,
    action: 'approve' | 'decline',
    status: FunctionCallMeta['status'],
  ) => {
    if (!fn) {
      return;
    }
    const meta = buildFunctionCallMeta(t, fn, action, status);
    setNewChatMessages((prev) => [
      ...prev,
      {
        _id: resolveMessageId(),
        role: 'function-call',
        content: '',
        functionCallMeta: meta,
      },
    ]);
  };

  const appendAutoExecutedToolMarker = (event: SseToolExecuted) => {
    const meta = buildFunctionCallMeta(
      t,
      {
        metadata: event.function,
        assistantPreview: event.assistantPreview,
        assistantReasoning: event.assistantReasoning,
        functionCall: event.functionCall,
        nextMessages: (event.modelMessages ?? event.nextMessages) as ChatCompletionMessage[],
        chatId,
      },
      'approve',
      'success',
    );
    meta.autoExecuted = true;

    setNewChatMessages((prev) => {
      const last = prev.at(-1);
      const lastMeta = last?.functionCallMeta;
      if (last?.role !== 'function-call' || !lastMeta?.autoExecuted) {
        return [
          ...prev,
          {
            _id: resolveMessageId(),
            role: 'function-call',
            content: '',
            functionCallMeta: meta,
          },
        ];
      }

      const bundleItems = lastMeta.bundleItems ? [...lastMeta.bundleItems, meta] : [lastMeta, meta];
      return [
        ...prev.slice(0, -1),
        {
          ...last,
          functionCallMeta: buildAutoToolBundleMeta(bundleItems, t),
        },
      ];
    });
  };

  void accountId;
  void userRole;
  void selectedAccount;
  void handleSelectAccount;
  void auth_token;
  void setChatTitle;
  void isTitleLocked;
  void hf;

  useEffect(() => {
    if (inputRef.current) {
      inputRef.current.focus();
    }
    // Reset auto-approval preferences on component mount (new chat)
    const forcedMethods = (autoApprovedHttpMethods ?? [])
      .map((method) => method.trim().toUpperCase())
      .filter((method) => STANDARD_HTTP_METHOD_SET.has(method));
    setAutoApprovedMethods(forcedMethods);
    if (typeof window !== 'undefined') {
      try {
        window.localStorage.removeItem(AUTO_APPROVED_METHODS_STORAGE_KEY);
      } catch (error) {
        console.error('Failed to clear auto-approved methods preference', error);
      }
    }
  }, []);

  useEffect(() => {
    return () => {
      streamAbortControllerRef.current?.abort();
      executeAbortControllerRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    const maxOrderFromRecords = Array.isArray(messages)
      ? Math.max(
          0,
          ...messages.map((record: any) =>
            typeof record?.message_order === 'number' ? record.message_order : 0,
          ),
        )
      : 0;
    messageOrderRef.current = Math.max(maxOrderFromRecords, Array.isArray(messages) ? messages.length : 0);
  }, [messages]);

  useEffect(() => {
    onChatIdChange?.(chatId);
  }, [chatId, onChatIdChange]);

  useEffect(() => {
    if (!generatingResponse && inputRef.current) {
      inputRef.current.focus();
    }
  }, [generatingResponse]);

  useEffect(() => {
    if (!generatingResponse && fullMessage) {
      setNewChatMessages((prev) => [
        ...prev,
        {
          _id: resolveMessageId(pendingAssistantMessageIdRef.current),
          role: 'bot',
          content: fullMessage,
          reasoning: fullReasoning ?? undefined,
          functionCallMeta: undefined,
          status: fullMessageStatus ?? undefined,
          statusDetail: fullMessageStatusDetail ?? undefined,
        },
      ]);
      pendingAssistantMessageIdRef.current = null;
      setFullMessage('');
      setFullReasoning(null);
      setFullMessageStatus(null);
      setFullMessageStatusDetail(null);
    }
  }, [
    generatingResponse,
    fullMessage,
    fullReasoning,
    fullMessageStatus,
    fullMessageStatusDetail,
  ]);

  const autoResizeTextarea = useCallback(() => {
    if (!inputRef.current) {
      return;
    }
    const textarea = inputRef.current;
    textarea.style.height = 'auto';
    textarea.style.height = `${Math.min(textarea.scrollHeight, 320)}px`;
  }, []);

  useEffect(() => {
    autoResizeTextarea();
  }, [autoResizeTextarea]);

  useEffect(() => {
    if (!pendingFunction) {
      setPendingFunctionStatus('idle');
      setPendingFunctionAction('none');
    }
  }, [pendingFunction]);

  useEffect(() => {
    const container = chatScrollRef.current;
    if (!container) {
      return;
    }

    shouldAutoScrollRef.current = isNearBottom(container);
  }, [isNearBottom]);

  const closeValidationDialog = useCallback(() => {
    setShowValidationDialog(false);
    setTimeout(() => inputRef.current?.focus(), 0);
  }, []);

  const handleInputChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const value = e.target.value;
    setMessageText(value);
    if (!isMultilineMode && value.includes('\n')) {
      setIsMultilineMode(true);
    }
    requestAnimationFrame(autoResizeTextarea);

    const cursorPos = e.target.selectionStart ?? value.length;
    const textBeforeCursor = value.slice(0, cursorPos);
    const mentionMatch = textBeforeCursor.match(MENTION_QUERY_PATTERN);
    setMentionQuery(mentionMatch ? mentionMatch[1] : null);

    if (onUserInput) {
      onUserInput();
    }
  };

  const addAssistantMessageToPersistence = useCallback(async (
    chatIdentifier: string | null,
    content: string,
    messageOrder?: number,
  ): Promise<string | null> => {
    if (!content || !chatIdentifier) {
      return null;
    }

    try {
      const messageInfo = {
        chat_id: chatIdentifier,
        chat_role: 'bot' as const,
        content,
        thumb: null,
        feedback: null,
        message_order: messageOrder,
      };
      const saved = await addMessageToChatAction(messageInfo);
      return saved._id || null;
    } catch (error) {
      console.error('Failed to persist assistant message', error);
      return null;
    }
  }, []);

  const handleAutoApprovePreferenceChange = useCallback(
    (methodName: string, enabled: boolean) => {
      const normalized = methodName.toUpperCase();
      if (!STANDARD_HTTP_METHOD_SET.has(normalized)) {
        return;
      }

      setAutoApprovedMethods((prev) => {
        if (enabled) {
          if (prev.includes(normalized)) {
            return prev;
          }
          const next = [...prev, normalized];
          return next;
        }

        const next = prev.filter((value) => value !== normalized);
        if (next.length !== prev.length) {
          return next;
        }

        return prev;
      });
    },
    [],
  );

  const handleMentionSelect = useCallback(
    (entity: MentionableEntity) => {
      // Avoid duplicate mentions
      if (mentions.some((m) => m.type === entity.type && m.id === entity.id)) {
        setMentionQuery(null);
        return;
      }

      const displayText = `@${mentionTypeLabel(entity.type, t)}: ${entity.displayName}`;

      setMentions((prev) => [
        ...prev,
        { type: entity.type, id: entity.id, displayText },
      ]);

      // Replace @query text in the textarea with the display text
      const textarea = inputRef.current;
      if (textarea) {
        const cursorPos = textarea.selectionStart ?? messageText.length;
        const textBeforeCursor = messageText.slice(0, cursorPos);
        const atIndex = textBeforeCursor.lastIndexOf('@');
        if (atIndex !== -1) {
          const before = messageText.slice(0, atIndex);
          const after = messageText.slice(cursorPos);
          const newText = `${before}${displayText} ${after}`;
          setMessageText(newText);

          // Set cursor position after the inserted text
          requestAnimationFrame(() => {
            if (inputRef.current) {
              const newPos = before.length + displayText.length + 1;
              inputRef.current.selectionStart = newPos;
              inputRef.current.selectionEnd = newPos;
              inputRef.current.focus();
            }
          });
        }
      }

      setMentionQuery(null);
    },
    [mentions, messageText, t],
  );

  const handleMentionRemove = useCallback((mention: ChatMention) => {
    setMentions((prev) => prev.filter((m) => !(m.type === mention.type && m.id === mention.id)));
  }, []);

  const sendMessage = () => {
    const trimmedMessage = messageText.trim();
    if (!trimmedMessage.length) {
      setValidationMessage(t('chat.validation.enterMessage'));
      setShowValidationDialog(true);
      return;
    }

    if (editingMessageIndex !== null) {
      handleEditAndResendFromMessage(editingMessageIndex, trimmedMessage);
    } else {
      handleSend(trimmedMessage);
    }

    if (inputRef.current) {
      inputRef.current.focus();
    }
  };

  const handleTextareaKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // When mention popup is active, delegate navigation keys to it
    if (mentionQuery !== null && mentionPopupRef.current) {
      const handled = mentionPopupRef.current.handleKeyDown(e);
      if (handled) return;
    }

    if (e.key !== 'Enter') {
      return;
    }

    const commandSend = e.metaKey || e.ctrlKey;

    if (isMultilineMode) {
      if (!commandSend) {
        return;
      }
      e.preventDefault();
      sendMessage();
      return;
    }

    if (e.shiftKey) {
      setIsMultilineMode(true);
      return;
    }

    e.preventDefault();
    sendMessage();
  };

  const handleClick = () => {
    sendMessage();
  };

  const handleStop = useCallback(() => {
    generationIdRef.current += 1;
    streamAbortControllerRef.current?.abort();
    streamAbortControllerRef.current = null;
    pendingAssistantMessageIdRef.current = null;
    if (streamingTextRef.current) {
      setIncomingMessage('');
      setFullMessageStatus(null);
      setFullMessageStatusDetail(null);
      setFullMessage(streamingTextRef.current);
      streamingTextRef.current = null;
    }
    executeAbortControllerRef.current?.abort();
    executeAbortControllerRef.current = null;
    setGeneratingResponse(false);
    setIsFunction(false);
    setPendingFunctionStatus(pendingFunction ? 'awaiting' : 'idle');
    setPendingFunctionAction('none');
    setIsExecutingFunction(false);
  }, [pendingFunction]);

  // Enter a blocking AI-credits state from a 402 { type: 'ai_credits', reason }.
  // For out_of_credits, best-effort fetch the balance for the panel; the state
  // is set immediately regardless so the panel always renders.
  const handleAiCreditsBlock = useCallback((reason: AiCreditsErrorReason) => {
    setAiBlocked({ reason });
    setIncomingMessage('');
    setIsFunction(false);
    setGeneratingResponse(false);
    streamingTextRef.current = null;
    streamAbortControllerRef.current = null;
    if (reason === 'out_of_credits') {
      getAiAccountSummary()
        .then((result) => {
          if (result.status !== 'ok') {
            return;
          }
          const summary = result.data;
          setAiBlocked((prev) =>
            prev && prev.reason === 'out_of_credits'
              ? { ...prev, balanceCredits: summary.totalBalanceCredits }
              : prev,
          );
        })
        .catch(() => {
          // Balance is optional in the panel.
        });
    }
  }, []);

  const handleSend = useCallback(async (
    trimmedMessage: string,
    options?: {
      reuseExistingUserMessage?: boolean;
      baseConversation?: ChatCompletionMessage[];
      mentionsOverride?: ChatMention[];
    },
  ) => {
    const reuseExistingUserMessage = options?.reuseExistingUserMessage ?? false;
    setFunctionError(null);
    setAiBlocked(null);
    setPendingContinuation(null);
    setEditingMessageIndex(null);
    setFullMessageStatus(null);
    setFullMessageStatusDetail(null);
    setFullReasoning(null);
    setIsMultilineMode(false);
    pendingAssistantMessageIdRef.current = null;
    setGeneratingResponse(true);
    setIsFunction(true);
    setIncomingMessage(t('chat.thinking'));

    if (!userId) {
      setGeneratingResponse(false);
      setIsFunction(false);
      setFunctionError(t('chat.errors.userNotIdentified'));
      return;
    }

    const baseConversation = options?.baseConversation ?? conversation;
    const userMessage: ChatCompletionMessage = { role: 'user', content: trimmedMessage };
    const conversationWithUser = reuseExistingUserMessage
      ? baseConversation
      : [...baseConversation, userMessage];
    setConversation(conversationWithUser);

    // Create new chat if needed and persist the user message
    let createdChatId: string | null = chatId;

    try {
      if (chatId == null) {
        const conversationInfo: Omit<IChat, 'tenant'> = {
          user_id: userId!,
          title_text: trimmedMessage,
          title_is_locked: false,
        };
        const created = await createNewChatAction(conversationInfo);
        if (created?._id) {
          createdChatId = created._id;
          setChatId(created._id);
        }
      }

      if (createdChatId && !reuseExistingUserMessage) {
        const order = messageOrderRef.current + 1;
        messageOrderRef.current = order;
        const messageInfo = {
          chat_id: createdChatId,
          chat_role: 'user' as const,
          content: trimmedMessage,
          thumb: null,
          feedback: null,
          message_order: order,
        };
        const saved = await addMessageToChatAction(messageInfo);
        setUserMessageId(saved._id || null);
      }
    } catch (error) {
      console.error('Failed to persist user message', error);
      setFunctionError(t('chat.errors.unableToSave'));
    }

    if (!reuseExistingUserMessage) {
      setNewChatMessages((prev) => [
        ...prev,
        {
          _id: resolveMessageId(userMessageId),
          role: 'user',
          content: trimmedMessage,
          functionCallMeta: undefined,
        },
      ]);
    }

    // Send all mentions that have chips visible — user controls removal via chip X button
    const activeMentions = options?.mentionsOverride ?? mentions;

    setMessageText('');
    setMentions([]);
    setMentionQuery(null);
    setIsMultilineMode(false);
    if (inputRef.current) {
      inputRef.current.style.height = '';
      requestAnimationFrame(autoResizeTextarea);
    }

    try {
      const generationId = generationIdRef.current + 1;
      generationIdRef.current = generationId;

      streamAbortControllerRef.current?.abort();
      const abortController = new AbortController();
      streamAbortControllerRef.current = abortController;

      const response = await fetch('/api/chat/v1/completions/stream', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          messages: conversationWithUser,
          uiContext: aiContext,
          ...(activeMentions.length > 0
            ? { mentions: activeMentions.map((m) => ({ type: m.type, id: m.id })) }
            : {}),
        }),
        signal: abortController.signal,
      });

      if (!response.ok) {
        const blockedReason = await parseAiCreditsBlock(response);
        if (blockedReason) {
          handleAiCreditsBlock(blockedReason);
          return;
        }
        let errorMessage = t('chat.errors.requestFailedStatus', { status: response.status });
        try {
          const data = await response.json();
          if (data?.error) {
            errorMessage = data.error;
          }
        } catch {
          // best-effort
        }
        throw new Error(errorMessage);
      }

      streamingTextRef.current = '';
      let renderScheduled = false;
      let sawToken = false;
      let shouldContinueStreaming = true;
      let streamedFunctionProposal: PendingFunctionState | null = null;
      let streamedContinuation: PendingContinuationState | null = null;
      let streamedReasoning: string | null = null;

      const scheduleIncomingRender = () => {
        if (renderScheduled) {
          return;
        }
        renderScheduled = true;
        requestAnimationFrame(() => {
          renderScheduled = false;
          if (generationIdRef.current !== generationId) {
            return;
          }
          setIncomingMessage(streamingTextRef.current ?? '');
        });
      };

      const { content: finalAssistantContent, doneReceived } =
        await readAssistantContentFromSse(response, {
          shouldContinue: () =>
            generationIdRef.current === generationId && shouldContinueStreaming,
          onToken: (_token, accumulated) => {
            streamingTextRef.current = accumulated;
            if (!sawToken) {
              sawToken = true;
              setIsFunction(false);
            }
            scheduleIncomingRender();
          },
          onReasoning: (_token, accumulated) => {
            if (generationIdRef.current !== generationId) {
              return;
            }
            streamedReasoning = accumulated;
            setFullReasoning(accumulated);
          },
          onToolCalls: (proposal: SseFunctionProposal) => {
            const modelMessages = (proposal.modelMessages ??
              proposal.nextMessages) as ChatCompletionMessage[];
            streamedFunctionProposal = {
              metadata: proposal.function,
              assistantPreview: proposal.assistantPreview,
              assistantReasoning: proposal.assistantReasoning,
              functionCall: proposal.functionCall,
              nextMessages: modelMessages,
              chatId: createdChatId ?? chatId,
            };
            shouldContinueStreaming = false;
          },
          onToolExecuted: (event: SseToolExecuted) => {
            if (generationIdRef.current !== generationId) {
              return;
            }
            appendAutoExecutedToolMarker(event);
          },
          onContinuationAvailable: (event: SseContinuationAvailable) => {
            const modelMessages = (event.modelMessages ??
              event.nextMessages) as ChatCompletionMessage[];
            streamedContinuation = {
              reason: event.reason,
              nextMessages: modelMessages,
              chatId: createdChatId ?? chatId,
            };
          },
        });

      if (generationIdRef.current !== generationId) {
        return;
      }

      if (streamedFunctionProposal) {
        setConversation(streamedFunctionProposal.nextMessages);
        setPendingFunction(streamedFunctionProposal);
        setPendingFunctionStatus('awaiting');
        setPendingFunctionAction('none');
        setIncomingMessage('');
        setIsFunction(true);
        setGeneratingResponse(false);
        streamingTextRef.current = null;
        streamAbortControllerRef.current = null;
        return;
      }

      if (streamedContinuation) {
        setConversation(streamedContinuation.nextMessages);
        setPendingContinuation(streamedContinuation);
        setIncomingMessage('');
        setIsFunction(false);
        setGeneratingResponse(false);
        streamingTextRef.current = null;
        streamAbortControllerRef.current = null;
        return;
      }

      const wasInterrupted = !doneReceived;
      if (!wasInterrupted) {
        const assistantOrder = messageOrderRef.current + 1;
        messageOrderRef.current = assistantOrder;
        const persistedMessageId = await addAssistantMessageToPersistence(
          createdChatId ?? chatId,
          finalAssistantContent,
          assistantOrder,
        );
        pendingAssistantMessageIdRef.current = persistedMessageId;
        setFullMessageStatus(null);
        setFullMessageStatusDetail(null);
      } else {
        setFullMessageStatus('interrupted');
        setFullMessageStatusDetail(t('chat.errors.connectionInterrupted'));
      }

      setFullReasoning(streamedReasoning);
      const assistantReasoning = streamedReasoning ?? undefined;
      setConversation([
        ...conversationWithUser,
        {
          role: 'assistant',
          content: finalAssistantContent,
          reasoning: assistantReasoning,
          reasoning_content: assistantReasoning,
        },
      ]);

      setIsFunction(false);
      setIncomingMessage('');
      streamingTextRef.current = null;
      streamAbortControllerRef.current = null;
      setFullMessage(finalAssistantContent);
      setGeneratingResponse(false);
      setPendingFunctionStatus('idle');
      setPendingFunctionAction('none');
      setPendingFunction(null);
    } catch (error) {
      if (
        streamAbortControllerRef.current?.signal.aborted ||
        (typeof error === 'object' &&
          error != null &&
          'name' in error &&
          (error as { name?: unknown }).name === 'AbortError')
      ) {
        return;
      }
      console.error('Error generating completion', error);
      const partial = streamingTextRef.current ?? '';
      if (partial.trim().length > 0) {
        pendingAssistantMessageIdRef.current = null;
        setIncomingMessage('');
        setFullMessageStatus('interrupted');
        setFullMessageStatusDetail(
          error instanceof Error
            ? t('chat.errors.connectionInterruptedWithReason', { reason: error.message })
            : t('chat.errors.connectionInterrupted'),
        );
        setFullMessage(partial);
      } else {
        setIncomingMessage(t('chat.errors.generationError'));
      }

      streamingTextRef.current = null;
      streamAbortControllerRef.current = null;
      setIsFunction(false);
      setGeneratingResponse(false);
    }
  }, [
    chatId,
    conversation,
    userId,
    userMessageId,
    autoResizeTextarea,
    addAssistantMessageToPersistence,
    aiContext,
    mentions,
    handleAiCreditsBlock,
    t,
  ]);

  const handleContinueFromToolLimit = useCallback(async () => {
    if (!pendingContinuation) {
      return;
    }
    const lastUserMessage = [...pendingContinuation.nextMessages]
      .reverse()
      .find((message) => message.role === 'user' && typeof message.content === 'string');
    const prompt = typeof lastUserMessage?.content === 'string' && lastUserMessage.content.trim().length > 0
      ? lastUserMessage.content
      : t('chat.continuation.defaultPrompt');
    await handleSend(prompt, {
      reuseExistingUserMessage: true,
      baseConversation: pendingContinuation.nextMessages,
    });
  }, [handleSend, pendingContinuation, t]);

  useEffect(() => {
    if (!autoSendPrompt) {
      return;
    }
    if (autoSendRef.current) {
      return;
    }
    const prompt = autoSendPrompt.trim();
    if (!prompt.length) {
      return;
    }
    autoSendRef.current = true;
    void handleSend(prompt, { mentionsOverride: initialMentions });
  }, [autoSendPrompt, handleSend, initialMentions]);

  const handleFunctionAction = useCallback(async (action: 'approve' | 'decline') => {
    if (!pendingFunction) {
      return;
    }

    setFunctionError(null);
    setIsExecutingFunction(true);
    setIsFunction(true);
    setPendingFunctionStatus('executing');
    setPendingFunctionAction(action);
    setIncomingMessage('');

    try {
      executeAbortControllerRef.current?.abort();
      const executeAbortController = new AbortController();
      executeAbortControllerRef.current = executeAbortController;

      const response = await fetch('/api/chat/v1/execute', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          messages: pendingFunction.nextMessages,
          functionCall: pendingFunction.functionCall,
          action,
          chatId: pendingFunction.chatId ?? chatId,
          uiContext: aiContext,
        }),
        signal: executeAbortController.signal,
      });

      const data = await response.json();
      if (!response.ok) {
        if (response.status === 402 && data?.type === 'ai_credits' && typeof data.reason === 'string') {
          handleAiCreditsBlock(data.reason as AiCreditsErrorReason);
          setIsExecutingFunction(false);
          setPendingFunctionStatus('idle');
          setPendingFunctionAction('none');
          return;
        }
        throw new Error(data?.error || t('chat.errors.requestFailedStatus', { status: response.status }));
      }

      const outcomeStatus: FunctionCallMeta['status'] =
        action === 'decline'
          ? 'declined'
          : data.type === 'assistant_message'
            ? 'success'
            : 'pending';
      const completedFunctionState: PendingFunctionState =
        data.type === 'assistant_message' && data.functionCall
          ? {
              ...pendingFunction,
              functionCall: {
                ...pendingFunction.functionCall,
                ...data.functionCall,
              },
            }
          : pendingFunction;
      appendFunctionCallMarker(completedFunctionState, action, outcomeStatus);

      if (data.type === 'assistant_message') {
        const modelMessages = data.modelMessages ?? data.nextMessages;
        const assistantContentRaw = (data.message?.content ?? '').trim();
        const assistantReasoning: string | null =
          data.message?.reasoning_content ?? data.message?.reasoning ?? null;
        let finalAssistantContent =
          assistantContentRaw.length > 0
            ? assistantContentRaw
            : (assistantReasoning ?? '').trim();

        if (finalAssistantContent.length === 0) {
          const preview = pendingFunction.assistantPreview?.trim() ?? '';
          finalAssistantContent =
            preview.length > 0 ? preview : t('chat.function.completedNoDetails');
        }
        const assistantOrder = messageOrderRef.current + 1;
        messageOrderRef.current = assistantOrder;
        const persistedMessageId = await addAssistantMessageToPersistence(
          pendingFunction.chatId ?? chatId,
          finalAssistantContent,
          assistantOrder,
        );
        pendingAssistantMessageIdRef.current = persistedMessageId;

        setConversation(
          modelMessages ?? [
            ...pendingFunction.nextMessages,
            {
              role: 'assistant',
              content: finalAssistantContent,
              reasoning: assistantReasoning ?? undefined,
              reasoning_content: assistantReasoning ?? undefined,
            },
          ],
        );
        setFullMessage(finalAssistantContent);
        setFullReasoning(assistantReasoning);
        setIncomingMessage('');
        setIsFunction(false);
        setGeneratingResponse(false);
        setPendingFunctionStatus('idle');
        setPendingFunctionAction('none');
        setPendingFunction(null);
      } else if (data.type === 'function_proposed') {
        const modelMessages = data.modelMessages ?? data.nextMessages;
        setPendingFunction({
          metadata: data.function,
          assistantPreview: data.assistantPreview,
          assistantReasoning: data.assistantReasoning,
          functionCall: data.functionCall,
          nextMessages: modelMessages,
          chatId: pendingFunction.chatId ?? chatId,
        });
        setConversation(modelMessages);
        setPendingFunctionStatus('awaiting');
        setPendingFunctionAction('none');
        setIncomingMessage('');
        setIsFunction(true);
        setGeneratingResponse(false);
      } else {
        throw new Error(t('chat.errors.unexpectedResponse'));
      }
    } catch (error) {
      if (
        executeAbortControllerRef.current?.signal.aborted ||
        (typeof error === 'object' &&
          error != null &&
          'name' in error &&
          (error as { name?: unknown }).name === 'AbortError')
      ) {
        setPendingFunctionStatus('awaiting');
        setPendingFunctionAction('none');
        setIncomingMessage('');
        setIsFunction(true);
        setGeneratingResponse(false);
        return;
      }

      console.error('Error executing function call', error);
      appendFunctionCallMarker(pendingFunction, action, 'error');
      setFunctionError(
        error instanceof Error ? error.message : t('chat.errors.unexpectedError'),
      );
      setPendingFunctionStatus('awaiting');
      setPendingFunctionAction('none');
      setIncomingMessage('');
      setIsFunction(true);
      setGeneratingResponse(false);
    } finally {
      executeAbortControllerRef.current = null;
      setIsExecutingFunction(false);
    }
  }, [pendingFunction, chatId, addAssistantMessageToPersistence, aiContext, handleAiCreditsBlock, t]);

  const persistedDisplayMessages = (messages as DisplayChatMessage[]).filter(
    (message) => resolveDisplayMessageRole(message) !== 'function',
  );
  const activePersistedCount =
    persistedMessageCutoff == null
      ? persistedDisplayMessages.length
      : Math.min(persistedMessageCutoff, persistedDisplayMessages.length);
  const activePersistedMessages = persistedDisplayMessages.slice(0, activePersistedCount);
  const displayMessages = [...activePersistedMessages, ...newChatMessages].filter(
    (message) => resolveDisplayMessageRole(message as DisplayChatMessage) !== 'function',
  );
  const hasVisibleMessages =
    displayMessages.length > 0 ||
    incomingMessage.trim().length > 0 ||
    fullMessage.trim().length > 0;

  useEffect(() => {
    if (!shouldAutoScrollRef.current) {
      return;
    }

    requestAnimationFrame(() => {
      if (!shouldAutoScrollRef.current) {
        return;
      }
      scrollToBottom();
    });
  }, [
    displayMessages.length,
    incomingMessage,
    pendingFunction,
    functionError,
    fullMessage,
    fullReasoning,
    scrollToBottom,
  ]);

  useEffect(() => {
    onHasMessagesChange?.(hasVisibleMessages);
  }, [hasVisibleMessages, onHasMessagesChange]);

  const handleRetryFromMessage = useCallback(
    (messageIndex: number) => {
      if (generatingResponse || isFunction || isExecutingFunction || pendingFunction) {
        return;
      }

      const selectedMessage = displayMessages[messageIndex] as DisplayChatMessage | undefined;
      if (!selectedMessage || resolveDisplayMessageRole(selectedMessage) !== 'user') {
        return;
      }

      const messageContent = (selectedMessage.content ?? '').trim();
      if (!messageContent.length) {
        return;
      }

      const replayWindow = displayMessages.slice(0, messageIndex + 1) as DisplayChatMessage[];
      const replayConversation = replayWindow
        .map(mapDisplayMessageToCompletion)
        .filter((message): message is ChatCompletionMessage => message != null);

      if (!replayConversation.length || replayConversation.at(-1)?.role !== 'user') {
        return;
      }

      streamAbortControllerRef.current?.abort();
      streamAbortControllerRef.current = null;
      streamingTextRef.current = null;
      pendingAssistantMessageIdRef.current = null;

      if (messageIndex < activePersistedCount) {
        setPersistedMessageCutoff(messageIndex + 1);
        setNewChatMessages([]);
      } else {
        const nextNewMessageCount = messageIndex - activePersistedCount + 1;
        setNewChatMessages((prev) => prev.slice(0, nextNewMessageCount));
      }

      setPendingFunction(null);
      setPendingFunctionStatus('idle');
      setPendingFunctionAction('none');
      setFunctionError(null);
      setEditingMessageIndex(null);
      setIncomingMessage('');
      setFullMessage('');
      setFullReasoning(null);
      setFullMessageStatus(null);
      setFullMessageStatusDetail(null);

      void handleSend(messageContent, {
        reuseExistingUserMessage: true,
        baseConversation: replayConversation,
      });
    },
    [
      generatingResponse,
      isFunction,
      isExecutingFunction,
      pendingFunction,
      displayMessages,
      activePersistedCount,
      handleSend,
    ],
  );

  const handleEditMessage = useCallback(
    (messageIndex: number) => {
      if (generatingResponse || isFunction || isExecutingFunction || pendingFunction) {
        return;
      }

      const selectedMessage = displayMessages[messageIndex] as DisplayChatMessage | undefined;
      if (!selectedMessage || resolveDisplayMessageRole(selectedMessage) !== 'user') {
        return;
      }

      const editableContent = (selectedMessage.content ?? '').trim();
      if (!editableContent.length) {
        return;
      }

      setEditingMessageIndex(messageIndex);
      setMessageText(editableContent);
      setIsMultilineMode(editableContent.includes('\n'));
      requestAnimationFrame(() => {
        autoResizeTextarea();
        inputRef.current?.focus();
      });
    },
    [
      generatingResponse,
      isFunction,
      isExecutingFunction,
      pendingFunction,
      displayMessages,
      autoResizeTextarea,
    ],
  );

  const handleEditAndResendFromMessage = useCallback(
    (messageIndex: number, updatedMessage: string) => {
      if (generatingResponse || isFunction || isExecutingFunction || pendingFunction) {
        return;
      }

      const selectedMessage = displayMessages[messageIndex] as DisplayChatMessage | undefined;
      if (!selectedMessage || resolveDisplayMessageRole(selectedMessage) !== 'user') {
        return;
      }

      const replacementContent = updatedMessage.trim();
      if (!replacementContent.length) {
        setValidationMessage(t('chat.validation.enterMessage'));
        setShowValidationDialog(true);
        return;
      }

      const replayWindow = displayMessages
        .slice(0, messageIndex + 1)
        .map((message, index) =>
          index === messageIndex
            ? { ...message, content: replacementContent }
            : message,
        ) as DisplayChatMessage[];

      const replayConversation = replayWindow
        .map(mapDisplayMessageToCompletion)
        .filter((message): message is ChatCompletionMessage => message != null);

      if (!replayConversation.length || replayConversation.at(-1)?.role !== 'user') {
        return;
      }

      streamAbortControllerRef.current?.abort();
      streamAbortControllerRef.current = null;
      streamingTextRef.current = null;
      pendingAssistantMessageIdRef.current = null;

      if (messageIndex < activePersistedCount) {
        setPersistedMessageCutoff(messageIndex);
        setNewChatMessages([
          {
            _id: resolveMessageId(selectedMessage._id),
            role: 'user',
            content: replacementContent,
            functionCallMeta: undefined,
          },
        ]);
      } else {
        const nextNewMessageCount = messageIndex - activePersistedCount;
        setNewChatMessages((prev) => [
          ...prev.slice(0, Math.max(0, nextNewMessageCount)),
          {
            _id: resolveMessageId(selectedMessage._id),
            role: 'user',
            content: replacementContent,
            functionCallMeta: undefined,
          },
        ]);
      }

      setPendingFunction(null);
      setPendingFunctionStatus('idle');
      setPendingFunctionAction('none');
      setFunctionError(null);
      setEditingMessageIndex(null);
      setIncomingMessage('');
      setFullMessage('');
      setFullReasoning(null);
      setFullMessageStatus(null);
      setFullMessageStatusDetail(null);
      setIsMultilineMode(false);

      void handleSend(replacementContent, {
        reuseExistingUserMessage: true,
        baseConversation: replayConversation,
      });
    },
    [
      generatingResponse,
      isFunction,
      isExecutingFunction,
      pendingFunction,
      displayMessages,
      activePersistedCount,
      handleSend,
    ],
  );

  const handleCancelEdit = useCallback(() => {
    setEditingMessageIndex(null);
    setMessageText('');
    setIsMultilineMode(false);
    requestAnimationFrame(() => {
      autoResizeTextarea();
      inputRef.current?.focus();
    });
  }, [autoResizeTextarea]);

  const canModifyHistory =
    !generatingResponse && !isFunction && !isExecutingFunction && !pendingFunction && !pendingContinuation;
  const canStop = generatingResponse || isExecutingFunction;

  const handleChatScroll = useCallback(() => {
    const container = chatScrollRef.current;
    if (!container) {
      return;
    }

    shouldAutoScrollRef.current = isNearBottom(container);
  }, [isNearBottom]);

  useEffect(() => {
    onInterruptibleStateChange?.(canStop);
  }, [canStop, onInterruptibleStateChange]);

  useEffect(() => {
    onRegisterCancelHandler?.(handleStop);
    return () => {
      onRegisterCancelHandler?.(null);
    };
  }, [handleStop, onRegisterCancelHandler]);

  const { method, normalizedMethod, isHttpMethod, endpointLabel } = determineHttpDetails(pendingFunction);
  const autoApprovalEnabledForMethod =
    normalizedMethod !== undefined
      ? autoApprovedMethods.includes(normalizedMethod)
      : false;
  const autoApprovalCheckboxId = normalizedMethod
    ? `auto-approve-${normalizedMethod.toLowerCase()}`
    : undefined;

  useEffect(() => {
    if (
      !pendingFunction ||
      !normalizedMethod ||
      !isHttpMethod ||
      pendingFunctionStatus !== 'awaiting' ||
      isExecutingFunction ||
      pendingFunctionAction !== 'none' ||
      !autoApprovedMethods.includes(normalizedMethod) ||
      functionError
    ) {
      return;
    }

    (async () => {
      try {
        await handleFunctionAction('approve');
      } catch (error) {
        console.error('Failed to auto-approve function call', error);
      }
    })();
  }, [
    pendingFunction,
    normalizedMethod,
    isHttpMethod,
    pendingFunctionStatus,
    isExecutingFunction,
    pendingFunctionAction,
    autoApprovedMethods,
    functionError,
    handleFunctionAction,
  ]);

  const formatArgumentKey = (key: string) =>
    key
      .replace(/_/g, ' ')
      .replace(/^./, (char) => char.toUpperCase());

  const formatArgumentValue = (value: unknown): string => {
    if (value === null || value === undefined) {
      return '—';
    }
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      return String(value);
    }
    if (Array.isArray(value)) {
      try {
        return JSON.stringify(value, null, 2);
      } catch {
        return value.map((item) => formatArgumentValue(item)).join(', ');
      }
    }
    if (typeof value === 'object') {
      try {
        return JSON.stringify(value, null, 2);
      } catch {
        const nested = Object.entries(value as Record<string, unknown>);
        if (!nested.length) {
          return '{}';
        }
        return nested
          .map(([nestedKey, nestedValue]) => `${nestedKey}: ${formatArgumentValue(nestedValue)}`)
          .join(', ');
      }
    }
    return String(value);
  };

  const renderArgumentValue = (value: unknown) => {
    const formatted = formatArgumentValue(value);
    if (formatted === '—') {
      return formatted;
    }

    const isLongValue =
      formatted.length > 140 ||
      formatted.includes('\n') ||
      formatted.split(',').length > 6;

    const isStructured = value !== null && typeof value === 'object';
    if (!isLongValue) {
      return isStructured ? <Code>{formatted}</Code> : formatted;
    }

    return (
      <details className="function-arg-value-collapsible">
        <summary>{t('chat.viewFullValue')}</summary>
        <TextPreview mimeType={isStructured ? 'application/json' : undefined} className="function-arg-value-full">
          {formatted}
        </TextPreview>
      </details>
    );
  };

  const pendingArgumentEntries = pendingFunction
    ? Object.entries(pendingFunction.metadata.arguments ?? {}).filter(([key]) => key !== 'entryId')
    : [];

  const extractPlanItems = (text: string): string[] => {
    if (!text) {
      return [];
    }

    const normalized = text
      .split(/\n+/)
      .map((segment) => segment.trim())
      .filter(Boolean)
      .flatMap((segment) => {
        const cleaned = segment.replace(/^[\d\s]*[\-\u2022\*\)]\s*/, '').replace(/^\d+\.\s*/, '');
        return cleaned
          .split(/(?<=\.)\s+(?=[A-Z])/)
          .map((part) => part.trim())
          .filter(Boolean);
      })
      .map((segment) => segment.replace(/^\d+\.\s*/, '').replace(/^[\-\u2022\*]\s*/, '').trim())
      .filter(Boolean);

    const unique: string[] = [];
    for (const segment of normalized) {
      const lower = segment.toLowerCase();
      if (!unique.some((existing) => existing.toLowerCase() === lower)) {
        unique.push(segment);
      }
    }

    return unique.slice(0, 4);
  };

  const previewText = sanitizeThinking(pendingFunction?.assistantPreview ?? '');
  const assistantPlanText = pendingFunction?.assistantReasoning
    ? sanitizeThinking(pendingFunction.assistantReasoning)
    : '';
  const assistantPlanItems = extractPlanItems(assistantPlanText);
  const statusText =
    pendingFunctionStatus === 'executing'
      ? pendingFunctionAction === 'approve'
        ? t('chat.function.executingRequest')
        : t('chat.function.continuingWithoutCall')
      : autoApprovalEnabledForMethod && isHttpMethod
        ? t('chat.function.autoApprovalEnabled', { method })
        : t('chat.function.reviewAndApprove');

  return (
    <div className="chat-container">
      <div
        ref={chatScrollRef}
        className="chats"
        onScroll={handleChatScroll}
      >
        <div className="mb-auto w-full">
          {!displayMessages.length && !incomingMessage ? (
            <div className="m-auto justify-center flex items-center text-center" style={{ minHeight: '300px' }}>
              <div className="initial-alga">
                <Image
                  className="mb-block"
                  src="/avatar-purple-no-shadow.svg"
                  alt={t('chat.avatarAlt')}
                  width={150}
                  height={150}
                />
                <h1 className="mt-block text-2xl mx-fact">
                  {t('chat.greeting')}
                </h1>
              </div>
            </div>
          ) : (
            <>
              {displayMessages.map((message, index) => (
                <Message
                  key={message._id ?? message.tool_call_id ?? `msg-${index}`}
                  messageId={message._id}
                  role={resolveDisplayMessageRole(message as DisplayChatMessage)}
                  content={message.content ?? ''}
                  clientUrl={clientUrl}
                  reasoning={message.reasoning}
                  functionCallMeta={message.functionCallMeta}
                  status={message.status}
                  statusDetail={message.statusDetail}
                  onRetry={
                    canModifyHistory &&
                    resolveDisplayMessageRole(message as DisplayChatMessage) === 'user'
                      ? () => handleRetryFromMessage(index)
                      : undefined
                  }
                  onEdit={
                    canModifyHistory &&
                    resolveDisplayMessageRole(message as DisplayChatMessage) === 'user'
                      ? () => handleEditMessage(index)
                      : undefined
                  }
                />
              ))}
              {!!incomingMessage && (
                <Message
                  role="bot"
                  isFunction={isFunction}
                  content={incomingMessage}
                  reasoning={fullReasoning ?? undefined}
                  showStreamingCursor={generatingResponse && !isFunction}
                />
              )}
              {pendingContinuation && (
                <div className="function-approval-wrapper">
                  <Image
                    className="chat-img"
                    src="/avatar-purple-no-shadow.svg"
                    alt={t('chat.avatarAlt')}
                    width={18}
                    height={18}
                  />
                  <div className="function-approval-bubble function-approval-bubble--continuation">
                    <div className="function-approval-header">
                      <span className="function-approval-badge">{t('chat.continuation.badge')}</span>
                      <span className="function-approval-endpoint">{t('chat.continuation.endpoint')}</span>
                    </div>
                    <h3 className="function-approval-title">{t('chat.continuation.title')}</h3>
                    <p className="function-approval-preview">
                      {pendingContinuation.reason || t('chat.continuation.description')}
                    </p>
                    <div className="function-approval-status">{t('chat.continuation.status')}</div>
                    <div className="function-approval-actions">
                      <Button
                        id="chat-continue-tool-chain"
                        label={t('chat.continuation.continueAriaLabel')}
                        size="sm"
                        variant="default"
                        onClick={() => void handleContinueFromToolLimit()}
                        disabled={generatingResponse || isFunction}
                      >
                        {t('chat.continuation.continue')}
                      </Button>
                    </div>
                  </div>
                </div>
              )}
              {pendingFunction && (
                <div className="function-approval-wrapper">
                  <Image
                    className="chat-img"
                    src="/avatar-purple-no-shadow.svg"
                    alt={t('chat.avatarAlt')}
                    width={18}
                    height={18}
                  />
                  <div className="function-approval-bubble">
                    <div className="function-approval-header">
                      <span className="function-approval-badge">{method}</span>
                      <span className="function-approval-endpoint font-identifier">{endpointLabel}</span>
                    </div>
                    <h3 className="function-approval-title">
                      {pendingFunction.metadata.displayName}
                    </h3>
                    {previewText && (
                      <p className="function-approval-preview">{previewText}</p>
                    )}
                    {(pendingFunction.metadata.description || assistantPlanText || pendingFunction.metadata.playbooks?.length || pendingArgumentEntries.length > 0) && (
                      <details className="function-approval-details">
                        <summary>{t('chat.viewDetails')}</summary>
                        {pendingFunction.metadata.description && (
                          <p className="function-approval-description">
                            {pendingFunction.metadata.description}
                          </p>
                        )}
                        {assistantPlanText ? (
                          <div className="function-approval-reasoning">
                            <span className="function-arg-key">{t('chat.plan')}</span>
                            {assistantPlanItems.length ? (
                              <ol className="function-approval-plan">
                                {assistantPlanItems.map((item) => (
                                  <li key={item}>{item}</li>
                                ))}
                              </ol>
                            ) : (
                              <p>{assistantPlanText}</p>
                            )}
                          </div>
                        ) : null}
                        {pendingFunction.metadata.playbooks?.length ? (
                          <div className="function-approval-playbooks">
                            <span className="function-arg-key">{t('chat.playbooks')}</span>
                            <span className="function-arg-value">
                              {pendingFunction.metadata.playbooks.join(', ')}
                            </span>
                          </div>
                        ) : null}
                        {pendingArgumentEntries.length > 0 && (
                          <div className="function-approval-arguments">
                            <h4>{t('chat.parameters')}</h4>
                            <ul className="function-arg-list">
                              {pendingArgumentEntries.map(([key, value]) => (
                                <li key={key} className="function-arg-item">
                                  <span className="function-arg-key">{formatArgumentKey(key)}</span>
                                  <div className="function-arg-value">{renderArgumentValue(value)}</div>
                                </li>
                              ))}
                            </ul>
                          </div>
                        )}
                      </details>
                    )}
                    {functionError && (
                      <div className="function-approval-error">{functionError}</div>
                    )}
                    {isHttpMethod && normalizedMethod && autoApprovalCheckboxId ? (
                      <div className="function-approval-preferences">
                        <div className="function-approval-preference-toggle">
                          <Switch
                            id={autoApprovalCheckboxId}
                            checked={autoApprovalEnabledForMethod}
                            onCheckedChange={(checked) =>
                              handleAutoApprovePreferenceChange(normalizedMethod, checked)
                            }
                            label={t('chat.function.autoApproveLabel', { method: normalizedMethod })}
                          />
                        </div>
                      </div>
                    ) : null}
                    <div className="function-approval-status">{statusText}</div>
                    <div className="function-approval-actions">
                      <Button
                        id="chat-approve-function"
                        label={t('chat.function.approveAriaLabel')}
                        size="sm"
                        variant="default"
                        onClick={() => handleFunctionAction('approve')}
                        disabled={isExecutingFunction}
                      >
                        {isExecutingFunction && pendingFunctionAction === 'approve'
                          ? t('chat.function.approving')
                          : t('chat.function.approve')}
                      </Button>
                      <Button
                        id="chat-decline-function"
                        label={t('chat.function.declineAriaLabel')}
                        size="sm"
                        variant="outline"
                        onClick={() => handleFunctionAction('decline')}
                        disabled={isExecutingFunction}
                      >
                        {isExecutingFunction && pendingFunctionAction === 'decline'
                          ? t('chat.function.processing')
                          : t('chat.function.deny')}
                      </Button>
                    </div>
                  </div>
                </div>
              )}
            </>
          )}
          {aiBlocked && (
            <div className="ai-credits-block" id="chat-ai-credits-block" role="alert">
              {aiBlocked.reason === 'no_subscription' && (
                <div className="ai-credits-block__panel ai-credits-block__panel--upsell">
                  <h3 className="ai-credits-block__title">
                    {t('aiCredits.noSubscription.title', { defaultValue: 'AI is a paid add-on' })}
                  </h3>
                  <p className="ai-credits-block__body">
                    {t('aiCredits.noSubscription.body', {
                      defaultValue:
                        'Subscribe to the AI add-on to use Alga AI. Your plan includes a monthly credit allotment.',
                    })}
                  </p>
                  <a className="ai-credits-block__link" href="/msp/account" id="chat-ai-credits-subscribe-link">
                    {t('aiCredits.noSubscription.cta', { defaultValue: 'View AI usage settings' })}
                  </a>
                </div>
              )}
              {aiBlocked.reason === 'out_of_credits' && (
                <div className="ai-credits-block__panel ai-credits-block__panel--empty">
                  <h3 className="ai-credits-block__title">
                    {t('aiCredits.outOfCredits.title', { defaultValue: 'Out of AI credits' })}
                  </h3>
                  <p className="ai-credits-block__body">
                    {aiBlocked.balanceCredits !== undefined
                      ? t('aiCredits.outOfCredits.bodyWithBalance', {
                          defaultValue:
                            'Your balance is {{balance}} credits. Top up to keep using Alga AI.',
                          balance: aiBlocked.balanceCredits.toLocaleString(),
                        })
                      : t('aiCredits.outOfCredits.body', {
                          defaultValue: 'Top up to keep using Alga AI.',
                        })}
                  </p>
                  <a className="ai-credits-block__link" href="/msp/account" id="chat-ai-credits-topup-link">
                    {t('aiCredits.outOfCredits.cta', { defaultValue: 'Buy top-up credits' })}
                  </a>
                </div>
              )}
              {aiBlocked.reason === 'consent_required' && (
                <div className="ai-credits-block__panel ai-credits-block__panel--consent">
                  <h3 className="ai-credits-block__title">
                    {t('aiCredits.consentRequired.title', { defaultValue: 'Data-sharing consent required' })}
                  </h3>
                  <p className="ai-credits-block__body">
                    {t('aiCredits.consentRequired.body', {
                      defaultValue:
                        'An administrator must accept AI data-sharing terms on this appliance before AI can be used.',
                    })}
                  </p>
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      <footer className="chat-footer">
        <div className="chat-footer__inner">
          <div className="chat-footer__input">
            {mentions.length > 0 && (
              <div className="chat-mention-chips">
                {mentions.map((m) => (
                  <ChatMentionChip
                    key={`${m.type}-${m.id}`}
                    mention={m}
                    onRemove={handleMentionRemove}
                  />
                ))}
              </div>
            )}
            <div className="chat-input-wrapper">
              <textarea
                ref={inputRef}
                id={textareaId}
                value={messageText}
                onChange={handleInputChange}
                placeholder={generatingResponse ? t('chat.inputPlaceholderGenerating') : t('chat.inputPlaceholder')}
                className="chat-input"
                onKeyDown={handleTextareaKeyDown}
                rows={3}
                disabled={generatingResponse || isFunction}
                aria-label={t('chat.inputAriaLabel')}
                aria-busy={generatingResponse || isFunction}
                data-automation-id="chat-input"
              />
              {mentionQuery !== null && (
                <ChatMentionPopup
                  ref={mentionPopupRef}
                  query={mentionQuery}
                  onSelect={handleMentionSelect}
                  onDismiss={() => setMentionQuery(null)}
                />
              )}
            </div>
            <p className="chat-input__hint">
              {isMultilineMode
                ? t('chat.hintMultiline')
                : t('chat.hintSingleLine')}
            </p>
            {editingMessageIndex !== null ? (
              <p className="chat-input__hint chat-input__hint--editing">
                {t('chat.editingNotice')}
                <button
                  type="button"
                  className="chat-input__cancel-edit"
                  onClick={handleCancelEdit}
                >
                  {t('chat.cancelEdit')}
                </button>
              </p>
            ) : null}
          </div>

          <div className="chat-action-group">
            {canStop ? (
              <button
                onClick={handleStop}
                type="button"
                className="chat-action chat-action--stop"
              >
                {t('chat.stop')}
              </button>
            ) : null}
            <button
              onClick={handleClick}
              type="submit"
              className="chat-action chat-action--send"
              disabled={generatingResponse || isFunction}
            >
              {t('chat.send')}
            </button>
          </div>
        </div>
      </footer>

      <Dialog
        isOpen={showValidationDialog}
        onClose={closeValidationDialog}
        title={t('chat.validation.dialogTitle')}
        id="chat-empty-message-dialog"
        footer={(
          <div className="flex justify-end space-x-toolbar">
            <Button
              id="chat-empty-message-dialog-ok"
              onClick={closeValidationDialog}
            >
              {t('chat.validation.ok')}
            </Button>
          </div>
        )}
      >
        <DialogContent>
          <p className="text-sm text-gray-700">{validationMessage}</p>
        </DialogContent>
      </Dialog>
    </div>
  );
};

export default Chat;
