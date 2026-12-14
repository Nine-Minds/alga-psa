'use client'

import React, { useMemo, useState } from 'react';
import { AlertTriangle, ChevronDown, ExternalLink, Info, MessageSquare, Trash2, X } from 'lucide-react';
import {
  TICKET_ORIGINS,
  type IPriority,
  type ITeam,
  type ITicketCategory,
  type IUser,
  type TicketOrigin,
} from '@alga-psa/types';
import type {
  ChatChannelDestination,
  ChatChannelOption,
  ChatChannelProviderListResult,
} from '@alga-psa/shared/lib/notifications/chatChannelProvider';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Button } from '@alga-psa/ui/components/Button';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import { EmailRecipientsInput } from '@alga-psa/ui/components/EmailRecipientsInput';
import { Input } from '@alga-psa/ui/components/Input';
import { Label } from '@alga-psa/ui/components/Label';
import MultiUserAndTeamPicker from '@alga-psa/ui/components/MultiUserAndTeamPicker';
import SearchableSelect, { type SelectOption } from '@alga-psa/ui/components/SearchableSelect';
import { Switch } from '@alga-psa/ui/components/Switch';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

export const ESCALATION_MIN_MINUTES = 5;
export const ESCALATION_MAX_MINUTES = 10080;
export const ESCALATION_DEFAULT_MINUTES = 15;
export const ESCALATION_MIN_MAX_REMINDERS = 1;
export const ESCALATION_MAX_MAX_REMINDERS = 20;
export const ESCALATION_DEFAULT_MAX_REMINDERS = 3;
export const MAX_CHAT_CHANNELS_PER_RULE = 10;

const DEFAULT_CHAT_INTEGRATIONS_SETTINGS_PATH = '/msp/settings/integrations?category=communication';
const RAW_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RAW_CHAT_THREAD_ID_PATTERN = /(?:^19:|19:[^\s]*@thread\.|@thread\.tacv2)/i;

function isRawChatIdentifier(value: string | null | undefined): boolean {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (RAW_UUID_PATTERN.test(trimmed) || RAW_CHAT_THREAD_ID_PATTERN.test(trimmed)) {
    return true;
  }
  const segments = trimmed.split('/').map((segment) => segment.trim());
  return segments.some(
    (segment) => RAW_UUID_PATTERN.test(segment) || RAW_CHAT_THREAD_ID_PATTERN.test(segment)
  );
}

function sanitizeChatLabel(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || isRawChatIdentifier(trimmed)) return null;
  return trimmed;
}

export function resolveChatChannelSettingsPath(settingsPath?: string | null): string {
  const trimmed = typeof settingsPath === 'string' ? settingsPath.trim() : '';
  if (!trimmed || !trimmed.startsWith('/')) {
    return DEFAULT_CHAT_INTEGRATIONS_SETTINGS_PATH;
  }
  const normalized = trimmed.replace(/\/+$/, '');
  if (normalized === '/msp/settings/integrations') {
    return DEFAULT_CHAT_INTEGRATIONS_SETTINGS_PATH;
  }
  return trimmed;
}

function chatChannelDestinationKey(channel: Pick<ChatChannelDestination, 'provider' | 'channelId'>): string {
  return `${channel.provider}:${channel.channelId}`;
}

function formatChatChannelOptionLabel(option: ChatChannelOption, fallbackLabel: string): string {
  const direct = sanitizeChatLabel(option.displayName);
  if (direct) return direct;
  const container = sanitizeChatLabel(option.containerName);
  const channel = sanitizeChatLabel(option.channelName);
  if (container && channel) return `${container} / ${channel}`;
  if (channel) return channel;
  if (container) return container;
  return fallbackLabel;
}

function formatSavedChatChannelLabel(
  destination: ChatChannelDestination,
  matchedOption: ChatChannelOption | undefined,
  fallbackLabel: string
): string {
  if (matchedOption) {
    return formatChatChannelOptionLabel(matchedOption, fallbackLabel);
  }
  return sanitizeChatLabel(destination.displayName) ?? fallbackLabel;
}

export interface EditableNotificationRule {
  temp_id: string;
  rule_id?: string;
  notify_on_create: boolean;
  notify_on_unassigned_client_reply: boolean;
  notify_on_customer_reply: boolean;
  only_when_unassigned: boolean;
  exclude_automated_alerts: boolean;
  filter_priority_ids: string[];
  filter_category_ids: string[];
  filter_ticket_origins: string[];
  deliver_email: boolean;
  deliver_in_app: boolean;
  escalation_enabled: boolean;
  unassigned_escalation_minutes: number | null;
  escalation_repeat_minutes: number | null;
  escalation_max_reminders: number | null;
  status_ids: string[];
  user_ids: string[];
  team_ids: string[];
  email_addresses: string[];
  /** Provider-agnostic chat channel destinations. */
  chat_channels: ChatChannelDestination[];
  is_enabled: boolean;
}

export function createEmptyNotificationRule(index: number): EditableNotificationRule {
  return {
    temp_id: `notification-rule-${Date.now()}-${index}`,
    notify_on_create: true,
    notify_on_unassigned_client_reply: false,
    notify_on_customer_reply: false,
    only_when_unassigned: false,
    exclude_automated_alerts: false,
    filter_priority_ids: [],
    filter_category_ids: [],
    filter_ticket_origins: [],
    deliver_email: true,
    deliver_in_app: true,
    escalation_enabled: false,
    unassigned_escalation_minutes: null,
    escalation_repeat_minutes: null,
    escalation_max_reminders: ESCALATION_DEFAULT_MAX_REMINDERS,
    status_ids: [],
    user_ids: [],
    team_ids: [],
    email_addresses: [],
    chat_channels: [],
    is_enabled: true,
  };
}

export function isValidEscalationMinutes(value: number | null): value is number {
  return (
    value !== null &&
    Number.isInteger(value) &&
    value >= ESCALATION_MIN_MINUTES &&
    value <= ESCALATION_MAX_MINUTES
  );
}

export function isValidEscalationMaxReminders(value: number | null): value is number {
  return (
    value !== null &&
    Number.isInteger(value) &&
    value >= ESCALATION_MIN_MAX_REMINDERS &&
    value <= ESCALATION_MAX_MAX_REMINDERS
  );
}

export type NotificationRuleValidationErrorKey =
  | 'notificationsEscalationThresholdInvalid'
  | 'notificationsEscalationRepeatInvalid'
  | 'notificationsEscalationMaxRemindersInvalid'
  | 'notificationsTriggerRequired'
  | 'notificationsEmailInvalid'
  | 'notificationsRecipientRequired'
  | 'notificationsDeliveryPathRequired';

export function validateEditableNotificationRule(
  rule: EditableNotificationRule,
  invalidEmails: string[]
): NotificationRuleValidationErrorKey | null {
  if (rule.escalation_enabled) {
    if (!isValidEscalationMinutes(rule.unassigned_escalation_minutes)) {
      return 'notificationsEscalationThresholdInvalid';
    }
    if (
      rule.escalation_repeat_minutes !== null &&
      !isValidEscalationMinutes(rule.escalation_repeat_minutes)
    ) {
      return 'notificationsEscalationRepeatInvalid';
    }
    if (!isValidEscalationMaxReminders(rule.escalation_max_reminders)) {
      return 'notificationsEscalationMaxRemindersInvalid';
    }
  }

  const hasEscalationTrigger =
    rule.escalation_enabled && rule.unassigned_escalation_minutes !== null;
  if (
    !rule.notify_on_create &&
    !rule.notify_on_unassigned_client_reply &&
    !rule.notify_on_customer_reply &&
    rule.status_ids.length === 0 &&
    !hasEscalationTrigger
  ) {
    return 'notificationsTriggerRequired';
  }

  if (invalidEmails.length > 0) {
    return 'notificationsEmailInvalid';
  }

  if (
    rule.user_ids.length === 0 &&
    rule.team_ids.length === 0 &&
    rule.email_addresses.length === 0 &&
    rule.chat_channels.length === 0
  ) {
    return 'notificationsRecipientRequired';
  }

  const hasUserOrTeamDelivery =
    (rule.user_ids.length > 0 || rule.team_ids.length > 0) &&
    (rule.deliver_email || rule.deliver_in_app);
  const hasEmailAddressDelivery =
    rule.email_addresses.length > 0 && rule.deliver_email;
  const hasChatChannelDelivery = rule.chat_channels.length > 0;
  if (!hasUserOrTeamDelivery && !hasEmailAddressDelivery && !hasChatChannelDelivery) {
    return 'notificationsDeliveryPathRequired';
  }

  return null;
}

const TICKET_ORIGIN_OPTIONS: Array<{
  value: TicketOrigin;
  labelKey: string;
  fallback: string;
}> = [
  { value: TICKET_ORIGINS.INTERNAL, labelKey: 'origin.internal', fallback: 'Created Internally' },
  { value: TICKET_ORIGINS.CLIENT_PORTAL, labelKey: 'origin.clientPortal', fallback: 'Created via Client Portal' },
  { value: TICKET_ORIGINS.INBOUND_EMAIL, labelKey: 'origin.inboundEmail', fallback: 'Created via Inbound Email' },
  { value: TICKET_ORIGINS.API, labelKey: 'origin.api', fallback: 'Created via API' },
  { value: TICKET_ORIGINS.RECURRING, labelKey: 'origin.recurring', fallback: 'Created by Recurring Schedule' },
];

function parseNumericInput(raw: string): number | null {
  const trimmed = raw.trim();
  if (trimmed === '') {
    return null;
  }
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

function toggleStringSelection(list: string[], value: string, checked: boolean): string[] {
  return checked
    ? [...list.filter((item) => item !== value), value]
    : list.filter((item) => item !== value);
}

export interface BoardNotificationRuleStatusOption {
  status_id: string;
  name: string;
}

interface BoardNotificationRuleCardProps {
  rule: EditableNotificationRule;
  index: number;
  hasSavedBoard: boolean;
  boardStatuses: BoardNotificationRuleStatusOption[];
  boardPriorities: IPriority[];
  allPriorities: IPriority[];
  boardCategories: ITicketCategory[];
  users: IUser[];
  teams: ITeam[];
  chatChannelProviders?: ChatChannelProviderListResult[];
  isLoadingChatChannelProviders?: boolean;
  invalidEmails: string[];
  getUserAvatarUrlsBatch: (userIds: string[], tenant: string) => Promise<Map<string, string | null>>;
  getTeamAvatarUrlsBatch: (teamIds: string[], tenant: string) => Promise<Map<string, string | null>>;
  onUpdate: (updates: Partial<EditableNotificationRule>) => void;
  onRemove: () => void;
  onInvalidEmailsChange: (entries: string[]) => void;
}

export const BoardNotificationRuleCard: React.FC<BoardNotificationRuleCardProps> = ({
  rule,
  index,
  hasSavedBoard,
  boardStatuses,
  boardPriorities,
  allPriorities,
  boardCategories,
  users,
  teams,
  chatChannelProviders = [],
  isLoadingChatChannelProviders = false,
  invalidEmails,
  getUserAvatarUrlsBatch,
  getTeamAvatarUrlsBatch,
  onUpdate,
  onRemove,
  onInvalidEmailsChange,
}) => {
  const { t } = useTranslation('msp/settings');
  const { t: tTickets } = useTranslation('features/tickets');
  const [filtersExpanded, setFiltersExpanded] = useState(false);

  const categoryNameById = useMemo(() => {
    const rawById = new Map<string, ITicketCategory>();
    for (const category of boardCategories) {
      rawById.set(category.category_id, category);
    }
    const labels = new Map<string, string>();
    for (const category of boardCategories) {
      const parent = category.parent_category ? rawById.get(category.parent_category) : undefined;
      labels.set(
        category.category_id,
        parent ? `${parent.category_name} / ${category.category_name}` : category.category_name
      );
    }
    return labels;
  }, [boardCategories]);

  const priorityNameById = useMemo(() => {
    const labels = new Map<string, string>();
    for (const priority of allPriorities) {
      labels.set(priority.priority_id, priority.priority_name);
    }
    for (const priority of boardPriorities) {
      labels.set(priority.priority_id, priority.priority_name);
    }
    return labels;
  }, [allPriorities, boardPriorities]);

  const originLabelByValue = useMemo(() => {
    const labels = new Map<string, string>();
    for (const option of TICKET_ORIGIN_OPTIONS) {
      labels.set(option.value, tTickets(option.labelKey, option.fallback));
    }
    return labels;
  }, [tTickets]);

  const unnamedChatChannelLabel = t(
    'ticketing.boards.editor.sections.notificationsChatChannelUnnamed',
    'Unnamed channel'
  );
  const unavailableChatChannelLabel = t(
    'ticketing.boards.editor.sections.notificationsChatChannelUnavailable',
    'Unavailable channel'
  );
  const setupRequiredHintFallback = t(
    'ticketing.boards.editor.sections.notificationsChatChannelSetupRequiredHint',
    'Setup required before cards can be delivered to this channel.'
  );

  const {
    providerById,
    channelOptionByKey,
    totalAvailableChannelCount,
    selectableChatChannelOptions,
    chatOptionBySelectValue,
    providersWithRemediation,
  } = useMemo(() => {
    const providerMap = new Map<string, ChatChannelProviderListResult>();
    const optionMap = new Map<string, ChatChannelOption>();
    const selectedKeys = new Set(rule.chat_channels.map(chatChannelDestinationKey));
    const selectOptions: SelectOption[] = [];
    const valueMap = new Map<string, ChatChannelOption>();
    const remediationProviders: ChatChannelProviderListResult[] = [];
    let totalChannels = 0;
    let optionCounter = 0;

    for (const provider of chatChannelProviders) {
      providerMap.set(provider.provider, provider);
      if (provider.remediationHint?.message) {
        remediationProviders.push(provider);
      }

      for (const option of provider.channels) {
        totalChannels += 1;
        const key = chatChannelDestinationKey(option);
        if (!optionMap.has(key)) {
          optionMap.set(key, option);
        }
        if (selectedKeys.has(key)) {
          continue;
        }
        const opaqueValue = `chat-channel-option-${optionCounter++}`;
        const label = formatChatChannelOptionLabel(option, unnamedChatChannelLabel);
        const needsSetup = option.ready === false || option.readinessStatus === 'setup_required';
        const secondaryLabel = needsSetup
          ? sanitizeChatLabel(option.readinessHint) ?? setupRequiredHintFallback
          : undefined;
        selectOptions.push({
          value: opaqueValue,
          label,
          group: sanitizeChatLabel(provider.displayName) ?? undefined,
          secondaryLabel,
        });
        valueMap.set(opaqueValue, option);
      }
    }

    return {
      providerById: providerMap,
      channelOptionByKey: optionMap,
      totalAvailableChannelCount: totalChannels,
      selectableChatChannelOptions: selectOptions,
      chatOptionBySelectValue: valueMap,
      providersWithRemediation: remediationProviders,
    };
  }, [
    chatChannelProviders,
    rule.chat_channels,
    unnamedChatChannelLabel,
    setupRequiredHintFallback,
  ]);

  const atChatChannelLimit = rule.chat_channels.length >= MAX_CHAT_CHANNELS_PER_RULE;

  const handleAddChatChannel = (opaqueValue: string) => {
    const option = chatOptionBySelectValue.get(opaqueValue);
    if (!option) return;
    if (rule.chat_channels.length >= MAX_CHAT_CHANNELS_PER_RULE) return;
    const key = chatChannelDestinationKey(option);
    if (rule.chat_channels.some((existing) => chatChannelDestinationKey(existing) === key)) {
      return;
    }
    const destination: ChatChannelDestination = {
      provider: option.provider,
      channelId: option.channelId,
      containerId: option.containerId ?? null,
      displayName: formatChatChannelOptionLabel(option, unnamedChatChannelLabel),
    };
    onUpdate({
      chat_channels: [...rule.chat_channels, destination],
    });
  };

  const handleRemoveChatChannel = (channelKey: string) => {
    onUpdate({
      chat_channels: rule.chat_channels.filter(
        (existing) => chatChannelDestinationKey(existing) !== channelKey
      ),
    });
  };

  const filterSummaryPills = useMemo(() => {
    const pills: Array<{ key: string; label: string }> = [];
    if (rule.only_when_unassigned) {
      pills.push({
        key: 'only-unassigned',
        label: t('ticketing.boards.editor.sections.notificationsFilterOnlyUnassignedPill', 'Unassigned only'),
      });
    }
    if (rule.exclude_automated_alerts) {
      pills.push({
        key: 'exclude-automated',
        label: t('ticketing.boards.editor.sections.notificationsFilterExcludeAutomatedPill', 'Exclude automated alerts'),
      });
    }
    for (const priorityId of rule.filter_priority_ids) {
      const name = priorityNameById.get(priorityId);
      if (name) {
        pills.push({ key: `priority-${priorityId}`, label: name });
      }
    }
    for (const categoryId of rule.filter_category_ids) {
      const name = categoryNameById.get(categoryId);
      if (name) {
        pills.push({ key: `category-${categoryId}`, label: name });
      }
    }
    for (const origin of rule.filter_ticket_origins) {
      const label = originLabelByValue.get(origin);
      if (label) {
        pills.push({ key: `origin-${origin}`, label });
      }
    }
    return pills;
  }, [
    rule.only_when_unassigned,
    rule.exclude_automated_alerts,
    rule.filter_priority_ids,
    rule.filter_category_ids,
    rule.filter_ticket_origins,
    priorityNameById,
    categoryNameById,
    originLabelByValue,
    t,
  ]);

  const handleToggleEscalation = (enabled: boolean) => {
    if (enabled) {
      onUpdate({
        escalation_enabled: true,
        unassigned_escalation_minutes: rule.unassigned_escalation_minutes ?? ESCALATION_DEFAULT_MINUTES,
        escalation_max_reminders: isValidEscalationMaxReminders(rule.escalation_max_reminders)
          ? rule.escalation_max_reminders
          : ESCALATION_DEFAULT_MAX_REMINDERS,
      });
    } else {
      onUpdate({
        escalation_enabled: false,
        unassigned_escalation_minutes: null,
        escalation_repeat_minutes: null,
        escalation_max_reminders: isValidEscalationMaxReminders(rule.escalation_max_reminders)
          ? rule.escalation_max_reminders
          : ESCALATION_DEFAULT_MAX_REMINDERS,
      });
    }
  };

  return (
    <div
      id={`board-notification-rule-${index}`}
      className="space-y-4 rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] p-4"
    >
      {/* Header */}
      <div className="flex items-center justify-between">
        <span className="text-sm font-semibold text-[rgb(var(--color-text-900))]">
          {t('ticketing.boards.editor.sections.notificationsRuleTitle', { defaultValue: 'Rule {{number}}', number: index + 1 })}
        </span>
        <div className="flex items-center gap-3">
          <div className="flex items-center gap-2">
            <Label htmlFor={`board-notification-rule-${index}-enabled`}>
              {t('ticketing.boards.editor.sections.notificationsRuleEnabled', 'Enabled')}
            </Label>
            <Switch
              id={`board-notification-rule-${index}-enabled`}
              checked={rule.is_enabled}
              onCheckedChange={(checked) => onUpdate({ is_enabled: checked })}
            />
          </div>
          <Button
            id={`board-notification-rule-${index}-remove`}
            type="button"
            variant="ghost"
            size="sm"
            aria-label={t('ticketing.boards.editor.sections.notificationsRemoveRule', 'Remove rule')}
            onClick={onRemove}
          >
            <Trash2 className="h-4 w-4" />
          </Button>
        </div>
      </div>

      {/* Triggers */}
      <div className="space-y-2.5">
        <Label>{t('ticketing.boards.editor.sections.notificationsTriggersLabel', 'Triggers')}</Label>
        <div className="space-y-2">
          <div className="flex items-center gap-2">
            <Checkbox
              id={`board-notification-rule-${index}-create`}
              checked={rule.notify_on_create}
              onChange={(e) => onUpdate({ notify_on_create: (e.target as HTMLInputElement).checked })}
            />
            <Label htmlFor={`board-notification-rule-${index}-create`}>
              {t('ticketing.boards.editor.sections.notificationsOnCreate', 'When a ticket is created on this board')}
            </Label>
          </div>

          <div className="flex items-center gap-2">
            <Checkbox
              id={`board-notification-rule-${index}-customer-reply`}
              checked={rule.notify_on_customer_reply}
              onChange={(e) => onUpdate({ notify_on_customer_reply: (e.target as HTMLInputElement).checked })}
            />
            <Label htmlFor={`board-notification-rule-${index}-customer-reply`}>
              {t('ticketing.boards.editor.sections.notificationsOnCustomerReply', 'Customer replies to a ticket')}
            </Label>
          </div>

          <div className="flex items-center gap-2">
            <Checkbox
              id={`board-notification-rule-${index}-client-reply`}
              checked={rule.notify_on_unassigned_client_reply}
              onChange={(e) => onUpdate({ notify_on_unassigned_client_reply: (e.target as HTMLInputElement).checked })}
            />
            <Label htmlFor={`board-notification-rule-${index}-client-reply`}>
              {t('ticketing.boards.editor.sections.notificationsOnClientReplyUnassigned', 'When a client replies on an unassigned ticket')}
            </Label>
          </div>

          <div>
            <Label>{t('ticketing.boards.editor.sections.notificationsOnStatus', 'When a ticket enters')}</Label>
            {boardStatuses.length === 0 ? (
              <p className="text-xs text-muted-foreground mt-1">
                {t('ticketing.boards.editor.sections.notificationsNoStatuses', 'Statuses can be selected once the board has been saved.')}
              </p>
            ) : (
              <div className="mt-1 grid grid-cols-2 gap-1">
                {boardStatuses.map((status) => (
                  <div key={status.status_id} className="flex items-center gap-2">
                    <Checkbox
                      id={`board-notification-rule-${index}-status-${status.status_id}`}
                      checked={rule.status_ids.includes(status.status_id)}
                      onChange={(e) => {
                        const checked = (e.target as HTMLInputElement).checked;
                        onUpdate({
                          status_ids: toggleStringSelection(rule.status_ids, status.status_id, checked),
                        });
                      }}
                    />
                    <Label htmlFor={`board-notification-rule-${index}-status-${status.status_id}`}>
                      {status.name}
                    </Label>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Unassigned ticket escalation */}
          <div className="space-y-3 rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-border-50))] p-3">
            <div className="flex items-start justify-between gap-3">
              <div>
                <Label htmlFor={`board-notification-rule-${index}-escalation-enabled`}>
                  {t('ticketing.boards.editor.sections.notificationsEscalationLabel', 'Unassigned ticket escalation')}
                </Label>
                <p className="text-xs text-muted-foreground mt-0.5">
                  {t(
                    'ticketing.boards.editor.sections.notificationsEscalationHelp',
                    'Assigning a ticket acknowledges it and stops unassigned reminders.'
                  )}
                </p>
              </div>
              <Switch
                id={`board-notification-rule-${index}-escalation-enabled`}
                checked={rule.escalation_enabled}
                onCheckedChange={handleToggleEscalation}
              />
            </div>

            {rule.escalation_enabled && (
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <div>
                  <Label htmlFor={`board-notification-rule-${index}-escalation-minutes`}>
                    {t('ticketing.boards.editor.sections.notificationsEscalationThresholdLabel', 'Threshold (minutes)')}
                  </Label>
                  <Input
                    id={`board-notification-rule-${index}-escalation-minutes`}
                    type="number"
                    min={ESCALATION_MIN_MINUTES}
                    max={ESCALATION_MAX_MINUTES}
                    value={rule.unassigned_escalation_minutes ?? ''}
                    onChange={(e) =>
                      onUpdate({ unassigned_escalation_minutes: parseNumericInput(e.target.value) })
                    }
                  />
                </div>
                <div>
                  <Label htmlFor={`board-notification-rule-${index}-escalation-repeat-minutes`}>
                    {t('ticketing.boards.editor.sections.notificationsEscalationRepeatLabel', 'Repeat every (minutes)')}
                  </Label>
                  <Input
                    id={`board-notification-rule-${index}-escalation-repeat-minutes`}
                    type="number"
                    min={ESCALATION_MIN_MINUTES}
                    max={ESCALATION_MAX_MINUTES}
                    value={rule.escalation_repeat_minutes ?? ''}
                    placeholder={t('ticketing.boards.editor.sections.notificationsEscalationRepeatPlaceholder', 'Send once')}
                    onChange={(e) =>
                      onUpdate({ escalation_repeat_minutes: parseNumericInput(e.target.value) })
                    }
                  />
                </div>
                <div>
                  <Label htmlFor={`board-notification-rule-${index}-escalation-max-reminders`}>
                    {t('ticketing.boards.editor.sections.notificationsEscalationMaxRemindersLabel', 'Max reminders')}
                  </Label>
                  <Input
                    id={`board-notification-rule-${index}-escalation-max-reminders`}
                    type="number"
                    min={ESCALATION_MIN_MAX_REMINDERS}
                    max={ESCALATION_MAX_MAX_REMINDERS}
                    value={rule.escalation_max_reminders ?? ''}
                    onChange={(e) =>
                      onUpdate({ escalation_max_reminders: parseNumericInput(e.target.value) })
                    }
                  />
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Collapsible Filters */}
      <div className="rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-border-50))]">
        <button
          id={`board-notification-rule-${index}-filters-toggle`}
          type="button"
          aria-expanded={filtersExpanded}
          onClick={() => setFiltersExpanded((prev) => !prev)}
          className="flex w-full items-center justify-between gap-2 px-3 py-2.5 text-left"
        >
          <span className="flex items-center gap-2 text-sm font-medium text-[rgb(var(--color-text-700))]">
            <ChevronDown className={`h-4 w-4 text-muted-foreground transition-transform ${filtersExpanded ? '' : '-rotate-90'}`} />
            {t('ticketing.boards.editor.sections.notificationsFiltersLabel', 'Filters')}
          </span>
        </button>

        {filterSummaryPills.length > 0 && (
          <div
            data-testid={`board-notification-rule-${index}-filter-pills`}
            className="flex flex-wrap gap-1.5 px-3 pb-2.5"
          >
            {filterSummaryPills.map((pill) => (
              <Badge key={pill.key} variant="secondary" size="md">
                {pill.label}
              </Badge>
            ))}
          </div>
        )}

        {filtersExpanded && (
          <div className="space-y-3 border-t border-[rgb(var(--color-border-200))] px-3 py-3">
            <div className="flex items-center gap-2">
              <Checkbox
                id={`board-notification-rule-${index}-only-unassigned`}
                checked={rule.only_when_unassigned}
                onChange={(e) => onUpdate({ only_when_unassigned: (e.target as HTMLInputElement).checked })}
              />
              <Label htmlFor={`board-notification-rule-${index}-only-unassigned`}>
                {t('ticketing.boards.editor.sections.notificationsFilterOnlyUnassigned', 'Only when unassigned')}
              </Label>
            </div>

            <div className="flex items-start justify-between gap-3">
              <div>
                <Label htmlFor={`board-notification-rule-${index}-exclude-automated`}>
                  {t('ticketing.boards.editor.sections.notificationsFilterExcludeAutomated', 'Exclude automated / RMM alerts')}
                </Label>
                <p className="text-xs text-muted-foreground mt-0.5">
                  {t(
                    'ticketing.boards.editor.sections.notificationsFilterExcludeAutomatedHelp',
                    'Skip tickets from RMM tools, monitoring alerts, recurring schedules, or automated emails.'
                  )}
                </p>
              </div>
              <Switch
                id={`board-notification-rule-${index}-exclude-automated`}
                checked={rule.exclude_automated_alerts}
                onCheckedChange={(checked) => onUpdate({ exclude_automated_alerts: checked })}
              />
            </div>

            {/* Priorities */}
            <div>
              <Label>{t('ticketing.boards.editor.sections.notificationsFilterPrioritiesLabel', 'Priorities')}</Label>
              {boardPriorities.length === 0 ? (
                <p className="text-xs text-muted-foreground mt-1">
                  {t('ticketing.boards.editor.sections.notificationsFilterNoPriorities', 'No ticket priorities are available for this board.')}
                </p>
              ) : (
                <div className="mt-1 grid grid-cols-2 gap-1 max-h-40 overflow-y-auto">
                  {boardPriorities.map((priority) => (
                    <div key={priority.priority_id} className="flex items-center gap-2">
                      <Checkbox
                        id={`board-notification-rule-${index}-priority-${priority.priority_id}`}
                        checked={rule.filter_priority_ids.includes(priority.priority_id)}
                        onChange={(e) => {
                          const checked = (e.target as HTMLInputElement).checked;
                          onUpdate({
                            filter_priority_ids: toggleStringSelection(
                              rule.filter_priority_ids,
                              priority.priority_id,
                              checked
                            ),
                          });
                        }}
                      />
                      <Label htmlFor={`board-notification-rule-${index}-priority-${priority.priority_id}`}>
                        {priority.priority_name}
                      </Label>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Categories */}
            <div>
              <Label>{t('ticketing.boards.editor.sections.notificationsFilterCategoriesLabel', 'Categories')}</Label>
              {!hasSavedBoard ? (
                <p className="text-xs text-muted-foreground mt-1">
                  {t(
                    'ticketing.boards.editor.sections.notificationsFilterNoCategoriesUnsaved',
                    'Categories can be selected once the board has been saved.'
                  )}
                </p>
              ) : boardCategories.length === 0 ? (
                <p className="text-xs text-muted-foreground mt-1">
                  {t('ticketing.boards.editor.sections.notificationsFilterNoCategories', 'No categories configured for this board.')}
                </p>
              ) : (
                <div className="mt-1 grid grid-cols-2 gap-1 max-h-40 overflow-y-auto">
                  {boardCategories.map((category) => (
                    <div key={category.category_id} className="flex items-center gap-2">
                      <Checkbox
                        id={`board-notification-rule-${index}-category-${category.category_id}`}
                        checked={rule.filter_category_ids.includes(category.category_id)}
                        onChange={(e) => {
                          const checked = (e.target as HTMLInputElement).checked;
                          onUpdate({
                            filter_category_ids: toggleStringSelection(
                              rule.filter_category_ids,
                              category.category_id,
                              checked
                            ),
                          });
                        }}
                      />
                      <Label htmlFor={`board-notification-rule-${index}-category-${category.category_id}`}>
                        {categoryNameById.get(category.category_id) ?? category.category_name}
                      </Label>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Ticket origins */}
            <div>
              <Label>{t('ticketing.boards.editor.sections.notificationsFilterOriginsLabel', 'Ticket origins')}</Label>
              <div className="mt-1 grid grid-cols-2 gap-1">
                {TICKET_ORIGIN_OPTIONS.map((option) => (
                  <div key={option.value} className="flex items-center gap-2">
                    <Checkbox
                      id={`board-notification-rule-${index}-origin-${option.value}`}
                      checked={rule.filter_ticket_origins.includes(option.value)}
                      onChange={(e) => {
                        const checked = (e.target as HTMLInputElement).checked;
                        onUpdate({
                          filter_ticket_origins: toggleStringSelection(
                            rule.filter_ticket_origins,
                            option.value,
                            checked
                          ),
                        });
                      }}
                    />
                    <Label htmlFor={`board-notification-rule-${index}-origin-${option.value}`}>
                      {originLabelByValue.get(option.value) ?? option.fallback}
                    </Label>
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Recipients */}
      <div className="space-y-3 border-t border-[rgb(var(--color-border-200))] pt-3">
        <div>
          <Label htmlFor={`board-notification-rule-${index}-recipients`}>
            {t('ticketing.boards.editor.sections.notificationsRecipients', 'Notify')}
          </Label>
          <MultiUserAndTeamPicker
            id={`board-notification-rule-${index}-recipients`}
            values={rule.user_ids}
            onValuesChange={(values) => onUpdate({ user_ids: values })}
            teamValues={rule.team_ids}
            onTeamValuesChange={(values) => onUpdate({ team_ids: values })}
            users={users}
            teams={teams}
            getUserAvatarUrlsBatch={getUserAvatarUrlsBatch}
            getTeamAvatarUrlsBatch={getTeamAvatarUrlsBatch}
            placeholder={t('ticketing.boards.editor.sections.notificationsRecipientsPlaceholder', 'Select users and teams...')}
          />
          <p className="text-xs text-muted-foreground mt-1">
            {t('ticketing.boards.editor.sections.notificationsRecipientsHelp', 'Team members are looked up each time a notification is sent.')}
          </p>
        </div>

        <div>
          <Label htmlFor={`board-notification-rule-${index}-emails`}>
            {t('ticketing.boards.editor.sections.notificationsEmails', 'Email addresses')}
          </Label>
          <EmailRecipientsInput
            id={`board-notification-rule-${index}-emails`}
            value={rule.email_addresses.map((email) => ({ email }))}
            onChange={(chips) => onUpdate({ email_addresses: chips.map((chip) => chip.email) })}
            invalidEntries={invalidEmails}
            onInvalidEntriesChange={onInvalidEmailsChange}
            placeholder={t('ticketing.boards.editor.sections.notificationsEmailsPlaceholder', 'Add a distribution list or shared mailbox...')}
          />
          <p
            id={`board-notification-rule-${index}-emails-warning`}
            className="mt-1 flex items-start gap-1 rounded-md border border-[rgb(var(--badge-warning-border))] bg-[rgb(var(--badge-warning-bg))] px-2 py-1 text-xs text-[rgb(var(--badge-warning-text))]"
          >
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>{t('ticketing.boards.editor.sections.notificationsEmailsHelp', 'These addresses receive the full ticket details for every matching ticket on this board, even though they are not Alga users and no permission check applies. Use for distribution lists you control. To notify a person who has an Alga account, choose them above instead.')}</span>
          </p>
        </div>

        {/* Chat Channels (CE-hidden when no chat channel providers are registered) */}
        {chatChannelProviders.length > 0 && (
          <div
            id={`board-notification-rule-${index}-chat-channels`}
            className="space-y-2.5 border-t border-[rgb(var(--color-border-200))] pt-3"
          >
            <div className="flex items-center justify-between gap-2">
              <Label htmlFor={`board-notification-rule-${index}-chat-channels-select`}>
                {t('ticketing.boards.editor.sections.notificationsChatChannelsLabel', 'Chat channels')}
              </Label>
              {rule.chat_channels.length > 0 && (
                <span className="text-xs text-muted-foreground">
                  {rule.chat_channels.length} / {MAX_CHAT_CHANNELS_PER_RULE}
                </span>
              )}
            </div>

            {totalAvailableChannelCount > 0 && (
              <div>
                <SearchableSelect
                  id={`board-notification-rule-${index}-chat-channels-select`}
                  options={selectableChatChannelOptions}
                  value=""
                  onChange={handleAddChatChannel}
                  disabled={isLoadingChatChannelProviders || atChatChannelLimit}
                  placeholder={
                    atChatChannelLimit
                      ? t(
                          'ticketing.boards.editor.sections.notificationsChatChannelsLimitPlaceholder',
                          'Channel limit reached'
                        )
                      : t(
                          'ticketing.boards.editor.sections.notificationsChatChannelsPlaceholder',
                          'Add a chat channel...'
                        )
                  }
                  searchPlaceholder={t(
                    'ticketing.boards.editor.sections.notificationsChatChannelsSearchPlaceholder',
                    'Search channels...'
                  )}
                  emptyMessage={
                    selectableChatChannelOptions.length === 0
                      ? t(
                          'ticketing.boards.editor.sections.notificationsChatChannelsAllSelected',
                          'All available channels have been added.'
                        )
                      : t(
                          'ticketing.boards.editor.sections.notificationsChatChannelsNoMatches',
                          'No matching channels found.'
                        )
                  }
                  dropdownMode="overlay"
                />
                {atChatChannelLimit && (
                  <p className="mt-1 text-xs text-muted-foreground">
                    {t('ticketing.boards.editor.sections.notificationsChatChannelsLimitHelp', {
                      defaultValue: 'A rule can notify at most {{max}} chat channels.',
                      max: MAX_CHAT_CHANNELS_PER_RULE,
                    })}
                  </p>
                )}
              </div>
            )}

            {rule.chat_channels.length > 0 && (
              <div
                data-testid={`board-notification-rule-${index}-chat-channels-list`}
                className="space-y-1.5"
              >
                {rule.chat_channels.map((channel, channelIndex) => {
                  const channelKey = chatChannelDestinationKey(channel);
                  const matchedOption = channelOptionByKey.get(channelKey);
                  const matchedProvider = providerById.get(channel.provider);
                  const providerLabel = sanitizeChatLabel(matchedProvider?.displayName);
                  const displayLabel = formatSavedChatChannelLabel(
                    channel,
                    matchedOption,
                    unavailableChatChannelLabel
                  );
                  const needsSetup =
                    matchedOption?.ready === false ||
                    matchedOption?.readinessStatus === 'setup_required';
                  const isUnavailable = matchedOption?.readinessStatus === 'unavailable';
                  const readinessHint = needsSetup
                    ? sanitizeChatLabel(matchedOption?.readinessHint) ?? setupRequiredHintFallback
                    : null;

                  return (
                    <div
                      key={channelKey}
                      className="flex items-start justify-between gap-2 rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-border-50))] px-2.5 py-2"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <MessageSquare className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                          <span className="truncate text-sm font-medium text-[rgb(var(--color-text-900))]">
                            {displayLabel}
                          </span>
                          {providerLabel && (
                            <Badge variant="secondary" size="sm">
                              {providerLabel}
                            </Badge>
                          )}
                          {needsSetup && (
                            <Badge variant="warning" size="sm">
                              {t(
                                'ticketing.boards.editor.sections.notificationsChatChannelSetupRequired',
                                'Setup required'
                              )}
                            </Badge>
                          )}
                          {isUnavailable && (
                            <Badge variant="default-muted" size="sm">
                              {t(
                                'ticketing.boards.editor.sections.notificationsChatChannelUnavailableBadge',
                                'Unavailable'
                              )}
                            </Badge>
                          )}
                        </div>
                        {readinessHint && (
                          <p className="mt-1 text-xs text-muted-foreground">{readinessHint}</p>
                        )}
                      </div>
                      <Button
                        id={`board-notification-rule-${index}-chat-channel-remove-${channelIndex}`}
                        type="button"
                        variant="ghost"
                        size="sm"
                        aria-label={t(
                          'ticketing.boards.editor.sections.notificationsChatChannelRemove',
                          {
                            defaultValue: 'Remove {{channel}}',
                            channel: displayLabel,
                          }
                        )}
                        onClick={() => handleRemoveChatChannel(channelKey)}
                      >
                        <X className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                  );
                })}
              </div>
            )}

            {providersWithRemediation.map((provider, providerIndex) => {
              const hint = provider.remediationHint;
              if (!hint) return null;
              const settingsHref = resolveChatChannelSettingsPath(hint.settingsPath);
              const providerLabel = sanitizeChatLabel(provider.displayName);
              const missingPermissions = (hint.missingPermissions ?? []).filter(
                (perm): perm is string => typeof perm === 'string' && perm.trim().length > 0
              );

              return (
                <Alert
                  key={provider.provider}
                  variant={provider.configured && provider.available ? 'info' : 'warning'}
                  className="py-3"
                >
                  <AlertDescription
                    data-testid={`board-notification-rule-${index}-chat-provider-remediation-${providerIndex}`}
                    className="space-y-1.5 text-xs"
                  >
                    <p className="text-[rgb(var(--color-text-800))]">
                      {providerLabel && <span className="font-semibold">{providerLabel}: </span>}
                      <span>{hint.message}</span>
                    </p>
                    {missingPermissions.length > 0 && (
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-medium text-[rgb(var(--color-text-700))]">
                          {t(
                            'ticketing.boards.editor.sections.notificationsChatChannelMissingPermissions',
                            'Missing permissions:'
                          )}
                        </span>
                        {missingPermissions.map((permission) => (
                          <Badge key={permission} variant="warning" size="sm">
                            {permission}
                          </Badge>
                        ))}
                      </div>
                    )}
                    <div>
                      <a
                        id={`board-notification-rule-${index}-chat-provider-link-${providerIndex}`}
                        href={settingsHref}
                        className="inline-flex items-center gap-1 font-medium text-primary underline underline-offset-2 hover:opacity-80"
                      >
                        <span>
                          {t(
                            'ticketing.boards.editor.sections.notificationsChatChannelOpenIntegrationSettings',
                            'Settings → Integrations → Communication'
                          )}
                          {providerLabel ? ` → ${providerLabel}` : ''}
                        </span>
                        <ExternalLink className="h-3 w-3 shrink-0" />
                      </a>
                    </div>
                  </AlertDescription>
                </Alert>
              );
            })}

            <p
              id={`board-notification-rule-${index}-chat-channels-privacy`}
              className="flex items-start gap-1.5 rounded-md border border-[rgb(var(--badge-info-border))] bg-[rgb(var(--badge-info-bg))] px-2.5 py-1.5 text-xs text-[rgb(var(--badge-info-text))]"
            >
              <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>
                {t(
                  'ticketing.boards.editor.sections.notificationsChatChannelsPrivacyNote',
                  'Channel notifications post ticket summary details to a shared channel whose membership is managed in the chat platform.'
                )}
              </span>
            </p>
          </div>
        )}
      </div>

      {/* Delivery Channels */}
      <div className="space-y-2 border-t border-[rgb(var(--color-border-200))] pt-3">
        <Label>{t('ticketing.boards.editor.sections.notificationsDeliveryChannelsLabel', 'Delivery channels')}</Label>
        <div className="flex flex-wrap gap-4">
          <div className="flex items-center gap-2">
            <Checkbox
              id={`board-notification-rule-${index}-deliver-email`}
              checked={rule.deliver_email}
              onChange={(e) => onUpdate({ deliver_email: (e.target as HTMLInputElement).checked })}
            />
            <Label htmlFor={`board-notification-rule-${index}-deliver-email`}>
              {t('ticketing.boards.editor.sections.notificationsDeliverEmail', 'Send Email')}
            </Label>
          </div>
          <div className="flex items-center gap-2">
            <Checkbox
              id={`board-notification-rule-${index}-deliver-in-app`}
              checked={rule.deliver_in_app}
              onChange={(e) => onUpdate({ deliver_in_app: (e.target as HTMLInputElement).checked })}
            />
            <Label htmlFor={`board-notification-rule-${index}-deliver-in-app`}>
              {t('ticketing.boards.editor.sections.notificationsDeliverInApp', 'Send In-App & Mobile Push')}
            </Label>
          </div>
        </div>
        <p className="text-xs text-muted-foreground">
          {t(
            'ticketing.boards.editor.sections.notificationsDeliveryChannelsHelp',
            'Unchecking Email while keeping In-App & Mobile Push enabled delivers native Alga Mobile push notifications without inbox clutter.'
          )}
        </p>
      </div>
    </div>
  );
};
