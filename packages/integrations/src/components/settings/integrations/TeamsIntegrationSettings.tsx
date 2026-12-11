'use client';

import React from 'react';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Button } from '@alga-psa/ui/components/Button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { Label } from '@alga-psa/ui/components/Label';
import { Skeleton } from '@alga-psa/ui/components/Skeleton';
import { Switch } from '@alga-psa/ui/components/Switch';
import {
  getMicrosoftIntegrationStatus,
  getTeamsAppPackageStatus,
  getTeamsIntegrationStatus,
  listTeamsDiagnosticChannels,
  runTeamsDiagnostics,
  saveTeamsIntegrationSettings,
  sendTeamsTestChannelCardAction,
  sendTeamsTestMessage,
  validateTeamsGraphCredentials,
  probeTeamsGraphPermissions,
  validateTeamsBotConnector,
  validateTeamsChannelBotReadiness,
  type TeamsChannelBotReadinessResult,
  type TeamsDiagnosticChannel,
  type TeamsDiagnosticChannelsResult,
  type TeamsGraphCredentialValidationResult,
  type TeamsGraphPermissionsProbeResult,
  type TeamsBotConnectorValidationResult,
  type TeamsTestChannelCardResult,
} from '../../../actions';
import {
  AlertTriangle,
  ArrowUpRight,
  CheckCircle2,
  Download,
  ExternalLink,
  MessageSquareShare,
  Package,
  RefreshCw,
  Save,
  Send,
  ShieldCheck,
} from 'lucide-react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { TeamsDeliveryLogViewer } from './teams/TeamsDeliveryLogViewer';
import { TeamsAuditLogViewer } from './teams/TeamsAuditLogViewer';
import { TeamsTroubleshootingPanel } from './teams/TeamsTroubleshootingPanel';
import { TeamsStaleManifestWarning } from './teams/TeamsStaleManifestWarning';
import { teamsRunbookHref, type TeamsRunbookSection } from './teams/teamsRunbook';

type MicrosoftIntegrationStatus = Awaited<ReturnType<typeof getMicrosoftIntegrationStatus>>;
type MicrosoftProfile = NonNullable<MicrosoftIntegrationStatus['profiles']>[number];
type TeamsIntegrationStatus = Awaited<ReturnType<typeof getTeamsIntegrationStatus>>;
type TeamsIntegration = NonNullable<TeamsIntegrationStatus['integration']>;
type TeamsPackageStatus = Awaited<ReturnType<typeof getTeamsAppPackageStatus>>;
type TeamsPackage = NonNullable<TeamsPackageStatus['package']>;
type TeamsDiagnosticsReport = Awaited<ReturnType<typeof runTeamsDiagnostics>>;
type TeamsDiagnosticsStep = TeamsDiagnosticsReport['steps'][number];
type TeamsTestMessageResult = Awaited<ReturnType<typeof sendTeamsTestMessage>>;

type TeamsNotificationChannelValue = 'activity_feed' | 'bot_dm' | 'both';

type TeamsFormState = {
  selectedProfileId: string;
  enabledCapabilities: string[];
  notificationCategories: string[];
  notificationChannels: Record<string, TeamsNotificationChannelValue>;
  allowedActions: string[];
  defaultMeetingOrganizerUpn: string;
  sendMeetingInvites: boolean;
  downloadRecordings: boolean;
  exposeRecordingsInPortal: boolean;
};

type TeamsCheckboxGroupField = 'enabledCapabilities' | 'notificationCategories' | 'allowedActions';

const TEAMS_CAPABILITY_VALUES = ['personal_tab', 'personal_bot', 'group_chat_bot', 'channel_bot', 'message_extension', 'activity_notifications', 'guest_ticket_submission'] as const;
const TEAMS_NOTIFICATION_VALUES = ['assignment', 'customer_reply', 'approval_request', 'escalation', 'sla_risk', 'new_ticket'] as const;
const TEAMS_ALLOWED_ACTION_VALUES = ['assign_ticket', 'add_note', 'reply_to_contact', 'log_time', 'approval_response', 'change_status'] as const;

const TEAMS_OPT_IN_CAPABILITY_VALUES = new Set<string>(['group_chat_bot', 'channel_bot', 'guest_ticket_submission']);
const TEAMS_OPT_IN_NOTIFICATION_VALUES = new Set<string>(['new_ticket']);
const RAW_TEAMS_THREAD_ID_PATTERN = /(?:^|[\s/])19:[^/\s]+@thread\.(tacv2|skype)(?:;[^\s/]*)?(?:$|[\s/])/i;
const RAW_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type TranslateFn = (key: string, options?: Record<string, unknown>) => string;

function getTeamsCapabilityOptions(t: TranslateFn) {
  return [
    { value: 'personal_tab', label: t('integrations.teams.settings.capabilities.personalTab.label', { defaultValue: 'Personal tab' }), description: t('integrations.teams.settings.capabilities.personalTab.description', { defaultValue: 'Launch the PSA personal tab entry point.' }) },
    { value: 'personal_bot', label: t('integrations.teams.settings.capabilities.personalBot.label', { defaultValue: 'Personal bot' }), description: t('integrations.teams.settings.capabilities.personalBot.description', { defaultValue: 'Enable personal-scope bot commands for technicians.' }) },
    { value: 'group_chat_bot', label: t('integrations.teams.settings.capabilities.groupChatBot.label', { defaultValue: 'Group chat bot' }), description: t('integrations.teams.settings.capabilities.groupChatBot.description', { defaultValue: 'Allow the bot to respond in Teams group chats. Bot replies (including ticket details) are visible to every member of the chat.' }) },
    { value: 'channel_bot', label: t('integrations.teams.settings.capabilities.channelBot.label', { defaultValue: 'Channel bot' }), description: t('integrations.teams.settings.capabilities.channelBot.description', { defaultValue: 'Allow the bot to respond when @mentioned and post proactive interactive ticket cards in team channels. Channel messages and ticket details are visible to every channel member.' }) },
    { value: 'message_extension', label: t('integrations.teams.settings.capabilities.messageExtension.label', { defaultValue: 'Message extension' }), description: t('integrations.teams.settings.capabilities.messageExtension.description', { defaultValue: 'Enable lookup and message-driven PSA actions.' }) },
    { value: 'activity_notifications', label: t('integrations.teams.settings.capabilities.activityNotifications.label', { defaultValue: 'Activity notifications' }), description: t('integrations.teams.settings.capabilities.activityNotifications.description', { defaultValue: 'Deliver personal Teams activity-feed notifications.' }) },
    { value: 'guest_ticket_submission', label: t('integrations.teams.settings.capabilities.guestTicketSubmission.label', { defaultValue: 'Guest ticket submission' }), description: t('integrations.teams.settings.capabilities.guestTicketSubmission.description', { defaultValue: 'Let client contacts who message the bot submit tickets without signing in. Senders are matched to contacts by their verified Microsoft identity; unmatched senders are declined.' }) },
  ];
}

function getTeamsNotificationOptions(t: TranslateFn) {
  return [
    { value: 'assignment', label: t('integrations.teams.settings.notifications.assignment.label', { defaultValue: 'Assignment events' }), description: t('integrations.teams.settings.notifications.assignment.description', { defaultValue: 'Notify technicians when work is assigned.' }) },
    { value: 'customer_reply', label: t('integrations.teams.settings.notifications.customerReply.label', { defaultValue: 'Customer replies' }), description: t('integrations.teams.settings.notifications.customerReply.description', { defaultValue: 'Notify technicians when customers respond.' }) },
    { value: 'approval_request', label: t('integrations.teams.settings.notifications.approvalRequest.label', { defaultValue: 'Approval requests' }), description: t('integrations.teams.settings.notifications.approvalRequest.description', { defaultValue: 'Notify approvers about pending decisions.' }) },
    { value: 'escalation', label: t('integrations.teams.settings.notifications.escalation.label', { defaultValue: 'Escalations' }), description: t('integrations.teams.settings.notifications.escalation.description', { defaultValue: 'Notify owners when work escalates.' }) },
    { value: 'sla_risk', label: t('integrations.teams.settings.notifications.slaRisk.label', { defaultValue: 'SLA risk' }), description: t('integrations.teams.settings.notifications.slaRisk.description', { defaultValue: 'Notify technicians when SLA risk thresholds are reached.' }) },
    { value: 'new_ticket', label: t('integrations.teams.settings.notifications.newTicket.label', { defaultValue: 'New tickets' }), description: t('integrations.teams.settings.notifications.newTicket.description', { defaultValue: 'Notify technicians when new tickets are created.' }) },
  ];
}

function getTeamsNotificationChannelOptions(t: TranslateFn): Array<{ value: TeamsNotificationChannelValue; label: string }> {
  return [
    { value: 'activity_feed', label: t('integrations.teams.settings.notifications.channel.activityFeed', { defaultValue: 'Activity feed' }) },
    { value: 'bot_dm', label: t('integrations.teams.settings.notifications.channel.botDm', { defaultValue: 'Bot DM' }) },
    { value: 'both', label: t('integrations.teams.settings.notifications.channel.both', { defaultValue: 'Both' }) },
  ];
}

function getTeamsAllowedActionOptions(t: TranslateFn) {
  return [
    { value: 'assign_ticket', label: t('integrations.teams.settings.actions.assignTicket.label', { defaultValue: 'Assign ticket' }), description: t('integrations.teams.settings.actions.assignTicket.description', { defaultValue: 'Allow ticket assignment quick actions.' }) },
    { value: 'add_note', label: t('integrations.teams.settings.actions.addNote.label', { defaultValue: 'Add note' }), description: t('integrations.teams.settings.actions.addNote.description', { defaultValue: 'Allow internal note quick actions.' }) },
    { value: 'reply_to_contact', label: t('integrations.teams.settings.actions.replyToContact.label', { defaultValue: 'Reply to contact' }), description: t('integrations.teams.settings.actions.replyToContact.description', { defaultValue: 'Allow customer-visible reply quick actions.' }) },
    { value: 'log_time', label: t('integrations.teams.settings.actions.logTime.label', { defaultValue: 'Log time' }), description: t('integrations.teams.settings.actions.logTime.description', { defaultValue: 'Allow time-entry quick actions.' }) },
    { value: 'approval_response', label: t('integrations.teams.settings.actions.approvalResponse.label', { defaultValue: 'Approval response' }), description: t('integrations.teams.settings.actions.approvalResponse.description', { defaultValue: 'Allow approve and reject quick actions.' }) },
    { value: 'change_status', label: t('integrations.teams.settings.actions.changeStatus.label', { defaultValue: 'Change status' }), description: t('integrations.teams.settings.actions.changeStatus.description', { defaultValue: 'Allow ticket status change quick actions.' }) },
  ];
}

const EMPTY_FORM_STATE: TeamsFormState = {
  selectedProfileId: '',
  enabledCapabilities: [],
  notificationCategories: [],
  notificationChannels: {},
  allowedActions: [],
  defaultMeetingOrganizerUpn: '',
  sendMeetingInvites: true,
  downloadRecordings: false,
  exposeRecordingsInPortal: false,
};

function isTeamsEligible(profile: MicrosoftProfile): boolean {
  return !profile.isArchived && profile.readiness.ready;
}

function getTeamsApplicationIdUri(baseUrl?: string, clientId?: string): string | null {
  if (!baseUrl || !clientId) {
    return null;
  }

  try {
    const url = new URL(baseUrl);
    return `api://${url.host}/teams/${clientId}`;
  } catch {
    return null;
  }
}

function GuidanceBlock({
  title,
  items,
}: {
  title: string;
  items: Array<{ label: string; value: string }>;
}) {
  return (
    <div className="space-y-2">
      <div className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{title}</div>
      <div className="space-y-2">
        {items.map((item) => (
          <div key={`${title}-${item.label}`} className="rounded-md border bg-muted/20 p-2">
            <div className="text-xs font-medium text-muted-foreground">{item.label}</div>
            <div className="mt-1 break-all font-mono text-xs">{item.value}</div>
          </div>
        ))}
      </div>
    </div>
  );
}

function ChecklistItem({
  label,
  detail,
  complete,
  readyLabel,
  needsActionLabel,
}: {
  label: string;
  detail: string;
  complete: boolean;
  readyLabel: string;
  needsActionLabel: string;
}) {
  return (
    <div className="flex items-start justify-between gap-4 rounded-md border bg-muted/10 p-3">
      <div>
        <div className="text-sm font-medium">{label}</div>
        <div className="mt-1 text-xs text-muted-foreground">{detail}</div>
      </div>
      <Badge variant={complete ? 'success' : 'warning'}>{complete ? readyLabel : needsActionLabel}</Badge>
    </div>
  );
}

function getInstallStatusBadge(installStatus: TeamsIntegration['installStatus'], t: TranslateFn) {
  switch (installStatus) {
    case 'active':
      return { label: t('integrations.teams.settings.installStatus.active', { defaultValue: 'Active' }), variant: 'success' as const };
    case 'install_pending':
      return { label: t('integrations.teams.settings.installStatus.installPending', { defaultValue: 'Install Pending' }), variant: 'warning' as const };
    case 'error':
      return { label: t('integrations.teams.settings.installStatus.error', { defaultValue: 'Error' }), variant: 'error' as const };
    default:
      return { label: t('integrations.teams.settings.installStatus.notConfigured', { defaultValue: 'Not Configured' }), variant: 'secondary' as const };
  }
}

function getDiagnosticsStatusBadge(status: TeamsDiagnosticsStep['status'], t: TranslateFn) {
  switch (status) {
    case 'pass':
      return { label: t('integrations.teams.settings.diagnostics.status.pass', { defaultValue: 'Pass' }), variant: 'success' as const };
    case 'warn':
      return { label: t('integrations.teams.settings.diagnostics.status.warn', { defaultValue: 'Warn' }), variant: 'warning' as const };
    case 'fail':
      return { label: t('integrations.teams.settings.diagnostics.status.fail', { defaultValue: 'Fail' }), variant: 'error' as const };
    default:
      return { label: t('integrations.teams.settings.diagnostics.status.skip', { defaultValue: 'Skip' }), variant: 'secondary' as const };
  }
}

function formatDiagnosticsTimestamp(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) {
    return null;
  }
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

function getTestMessageResultText(result: TeamsTestMessageResult, t: TranslateFn): string {
  if (result.status === 'sent') {
    return t('integrations.teams.settings.diagnostics.test.sent', { defaultValue: 'Teams test message sent.' });
  }

  if (result.status === 'failed') {
    return result.errorMessage || t('integrations.teams.settings.diagnostics.test.failed', { defaultValue: 'Teams test message failed.' });
  }

  switch (result.reason) {
    case 'integration_inactive':
      return t('integrations.teams.settings.diagnostics.test.integrationInactive', { defaultValue: 'Activate the Teams integration before sending a test message.' });
    case 'capability_disabled':
      return t('integrations.teams.settings.diagnostics.test.capabilityDisabled', { defaultValue: 'Enable the personal bot capability before sending a test message.' });
    case 'bot_not_configured':
      return t('integrations.teams.settings.diagnostics.test.botNotConfigured', { defaultValue: 'Configure the Teams bot credentials before sending a test message.' });
    case 'missing_user_linkage':
      return t('integrations.teams.settings.diagnostics.test.missingUserLinkage', { defaultValue: 'Link your Microsoft account before sending a Teams test message.' });
    case 'missing_conversation_reference':
      return t('integrations.teams.settings.diagnostics.test.missingConversationReference', { defaultValue: 'Open the AlgaPSA bot in Teams and send it any message first, then retry.' });
    default:
      return result.detail || t('integrations.teams.settings.diagnostics.test.skipped', { defaultValue: 'Teams test message was skipped.' });
  }
}

function getDiagnosticsStepTitle(step: TeamsDiagnosticsStep, t: TranslateFn): string {
  switch (step.id) {
    case 'integration_status':
      return t('integrations.teams.settings.diagnostics.steps.integrationStatus', { defaultValue: 'Teams integration status' });
    case 'capabilities':
      return t('integrations.teams.settings.diagnostics.steps.capabilities', { defaultValue: 'Teams capabilities' });
    case 'microsoft_profile':
      return t('integrations.teams.settings.diagnostics.steps.microsoftProfile', { defaultValue: 'Microsoft profile readiness' });
    case 'recording_permissions':
      return t('integrations.teams.settings.diagnostics.steps.recordingPermissions', { defaultValue: 'Teams recording and transcript permissions' });
    case 'package_metadata':
      return t('integrations.teams.settings.diagnostics.steps.packageMetadata', { defaultValue: 'Teams package metadata' });
    case 'bot_connector':
      return t('integrations.teams.settings.diagnostics.steps.botConnector', { defaultValue: 'Bot connector credentials' });
    case 'user_linkage':
      return t('integrations.teams.settings.diagnostics.steps.userLinkage', { defaultValue: 'Admin Microsoft account linkage' });
    case 'conversation_reference':
      return t('integrations.teams.settings.diagnostics.steps.conversationReference', { defaultValue: 'Admin Teams conversation reference' });
    case 'recent_delivery_health':
      return t('integrations.teams.settings.diagnostics.steps.recentDeliveryHealth', { defaultValue: 'Recent Teams delivery health' });
    default:
      return step.title;
  }
}

function getDiagnosticsRecommendationText(recommendation: string, t: TranslateFn): string {
  switch (recommendation) {
    case 'Activate the Teams integration in settings.':
      return t('integrations.teams.settings.diagnostics.recommendation.activate', { defaultValue: recommendation });
    case 'Enable personal bot and activity notifications for Teams.':
      return t('integrations.teams.settings.diagnostics.recommendation.capabilities', { defaultValue: recommendation });
    case 'Select a ready Microsoft profile for Teams.':
      return t('integrations.teams.settings.diagnostics.recommendation.profile', { defaultValue: recommendation });
    case 'Select an active Microsoft profile for Teams.':
      return t('integrations.teams.settings.diagnostics.recommendation.activeProfile', { defaultValue: recommendation });
    case 'Complete Microsoft profile credentials before activating Teams.':
      return t('integrations.teams.settings.diagnostics.recommendation.profileCredentials', { defaultValue: recommendation });
    case 'Configure the default Teams meeting organizer in Teams settings.':
      return t('integrations.teams.settings.diagnostics.recommendation.meetingOrganizer', { defaultValue: recommendation });
    case 'Save the default Teams meeting organizer again so AlgaPSA can resolve its Microsoft Entra object id.':
      return t('integrations.teams.settings.diagnostics.recommendation.meetingOrganizerObjectId', { defaultValue: recommendation });
    case 'Generate the Teams app package before running end-to-end validation.':
      return t('integrations.teams.settings.diagnostics.recommendation.package', { defaultValue: recommendation });
    case 'Regenerate the Teams package with a reachable base URL.':
      return t('integrations.teams.settings.diagnostics.recommendation.baseUrl', { defaultValue: recommendation });
    case 'Configure TEAMS_BOT_APP_ID, TEAMS_BOT_APP_TENANT_ID, and TEAMS_BOT_APP_PASSWORD.':
      return t('integrations.teams.settings.diagnostics.recommendation.botEnv', { defaultValue: recommendation });
    case 'Select a Microsoft profile with a client ID, directory (tenant) ID and client secret for Teams under Settings -> Integrations -> Microsoft.':
      return t('integrations.teams.settings.diagnostics.recommendation.botProfile', { defaultValue: recommendation });
    case 'Regenerate the Teams app package so its bot id matches the Microsoft profile selected for Teams.':
      return t('integrations.teams.settings.diagnostics.recommendation.botProfileManifest', { defaultValue: recommendation });
    case 'Link your Microsoft account in your profile settings.':
      return t('integrations.teams.settings.diagnostics.recommendation.userLinkage', { defaultValue: recommendation });
    case 'Open the AlgaPSA bot in Teams and send it any message first, then retry.':
      return t('integrations.teams.settings.diagnostics.recommendation.conversationReference', { defaultValue: recommendation });
    case 'Review the most recent Teams delivery failure and retry after correcting the cause.':
      return t('integrations.teams.settings.diagnostics.recommendation.deliveryFailure', { defaultValue: recommendation });
    default:
      return recommendation;
  }
}

function getSafeChannelDisplayName(displayName: string | null | undefined, t: TranslateFn): string {
  const trimmed = typeof displayName === 'string' ? displayName.trim() : '';
  if (!trimmed || RAW_TEAMS_THREAD_ID_PATTERN.test(trimmed) || RAW_UUID_PATTERN.test(trimmed)) {
    return t('integrations.teams.settings.diagnostics.channelTest.unnamedChannel', { defaultValue: 'Teams channel' });
  }
  return trimmed;
}

function getTestChannelCardResultText(
  result: TeamsTestChannelCardResult,
  channelName: string | null,
  t: TranslateFn
): string {
  if (result.status === 'sent') {
    return channelName
      ? t('integrations.teams.settings.diagnostics.channelTest.result.sentToChannel', {
          defaultValue: 'Teams test ticket card sent to {{channel}}.',
          channel: channelName,
        })
      : t('integrations.teams.settings.diagnostics.channelTest.result.sent', {
          defaultValue: 'Teams test ticket card sent.',
        });
  }

  if (result.status === 'failed') {
    return (
      result.errorMessage
      || result.detail
      || t('integrations.teams.settings.diagnostics.channelTest.result.failed', {
        defaultValue: 'Teams test ticket card failed.',
      })
    );
  }

  switch (result.reason) {
    case 'integration_inactive':
      return t('integrations.teams.settings.diagnostics.channelTest.result.integrationInactive', {
        defaultValue: 'Activate the Teams integration before sending a test ticket card.',
      });
    case 'capability_disabled':
      return t('integrations.teams.settings.diagnostics.channelTest.result.capabilityDisabled', {
        defaultValue: 'Enable the Channel bot capability before sending a test ticket card.',
      });
    case 'missing_channel_id':
      return t('integrations.teams.settings.diagnostics.channelTest.result.missingChannelId', {
        defaultValue: 'Select a Teams channel before sending a test ticket card.',
      });
    case 'duplicate_delivery':
      return t('integrations.teams.settings.diagnostics.channelTest.result.duplicateDelivery', {
        defaultValue: 'The test ticket card was skipped as a duplicate delivery.',
      });
    case 'ee_unavailable':
      return t('integrations.teams.settings.diagnostics.channelTest.result.eeUnavailable', {
        defaultValue: 'Microsoft Teams integration is only available in Enterprise Edition.',
      });
    default:
      return result.detail || t('integrations.teams.settings.diagnostics.channelTest.result.skipped', {
        defaultValue: 'Teams test ticket card was skipped.',
      });
  }
}

function mapIntegrationToForm(integration?: TeamsIntegration | null): TeamsFormState {
  return {
    selectedProfileId: integration?.selectedProfileId ?? '',
    enabledCapabilities:
      integration?.enabledCapabilities
      ?? TEAMS_CAPABILITY_VALUES.filter((capability) => !TEAMS_OPT_IN_CAPABILITY_VALUES.has(capability)),
    notificationCategories:
      integration?.notificationCategories
      ?? TEAMS_NOTIFICATION_VALUES.filter((category) => !TEAMS_OPT_IN_NOTIFICATION_VALUES.has(category)),
    notificationChannels: (integration?.notificationChannels ?? {}) as Record<string, TeamsNotificationChannelValue>,
    allowedActions: integration?.allowedActions ?? [...TEAMS_ALLOWED_ACTION_VALUES],
    defaultMeetingOrganizerUpn: integration?.defaultMeetingOrganizerUpn ?? '',
    sendMeetingInvites: integration?.sendMeetingInvites !== false,
    downloadRecordings: Boolean(integration?.downloadRecordings),
    exposeRecordingsInPortal: Boolean(integration?.exposeRecordingsInPortal),
  };
}

function toggleValue(values: string[], value: string, checked: boolean): string[] {
  const next = new Set(values);
  if (checked) {
    next.add(value);
  } else {
    next.delete(value);
  }
  return [...next];
}

async function getDownloadErrorMessage(response: Response, t: TranslateFn): Promise<string> {
  const contentType = response.headers.get('content-type') || '';

  if (contentType.includes('application/json')) {
    const payload = await response.json().catch(() => null) as { error?: unknown } | null;
    if (typeof payload?.error === 'string' && payload.error.trim().length > 0) {
      return payload.error;
    }
  }

  const text = await response.text().catch(() => '');
  return text.trim() || t('integrations.teams.settings.errors.downloadPackage', { defaultValue: 'Failed to download Teams app package' });
}

const WIZARD_STEP_I18N_KEY: Record<string, string> = {
  'microsoft-profile': 'microsoftProfile',
  'graph-permissions': 'graphPermissions',
  'bot-framework': 'botFramework',
  activate: 'activate',
  package: 'package',
  sideload: 'sideload',
  verify: 'verify',
};

const WIZARD_STEP_DEFAULT_TITLE: Record<string, string> = {
  'microsoft-profile': 'Microsoft profile',
  'graph-permissions': 'Graph permissions',
  'bot-framework': 'Bot Framework registration',
  activate: 'Activate Teams',
  package: 'Generate and download package',
  sideload: 'Sideload the app',
  verify: 'Verify',
};

function permissionSlug(permission: string): string {
  return permission.replace(/[^a-zA-Z0-9]+/g, '-').toLowerCase();
}

function RunbookLink({
  id,
  section,
  label,
}: {
  id: string;
  section: TeamsRunbookSection;
  label: string;
}) {
  return (
    <a
      id={id}
      href={teamsRunbookHref(section)}
      target="_blank"
      rel="noreferrer"
      className="inline-flex items-center gap-1 text-xs font-medium text-primary underline-offset-2 hover:underline"
    >
      <ExternalLink className="h-3 w-3" />
      {label}
    </a>
  );
}

export function TeamsIntegrationSettings() {
  const { t } = useTranslation('msp/integrations');
  const TEAMS_CAPABILITY_OPTIONS = React.useMemo(() => getTeamsCapabilityOptions(t), [t]);
  const TEAMS_NOTIFICATION_OPTIONS = React.useMemo(() => getTeamsNotificationOptions(t), [t]);
  const TEAMS_NOTIFICATION_CHANNEL_OPTIONS = React.useMemo(() => getTeamsNotificationChannelOptions(t), [t]);
  const TEAMS_ALLOWED_ACTION_OPTIONS = React.useMemo(() => getTeamsAllowedActionOptions(t), [t]);
  const [loading, setLoading] = React.useState(true);
  const [saving, setSaving] = React.useState(false);
  const [packageLoading, setPackageLoading] = React.useState(false);
  const [downloadLoading, setDownloadLoading] = React.useState(false);
  const [diagnosticsLoading, setDiagnosticsLoading] = React.useState(false);
  const [testMessageLoading, setTestMessageLoading] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [packageError, setPackageError] = React.useState<string | null>(null);
  const [diagnosticsError, setDiagnosticsError] = React.useState<string | null>(null);
  const [statusMessage, setStatusMessage] = React.useState<string | null>(null);
  const [microsoftStatus, setMicrosoftStatus] = React.useState<MicrosoftIntegrationStatus | null>(null);
  const [teamsStatus, setTeamsStatus] = React.useState<TeamsIntegrationStatus | null>(null);
  const [packageStatus, setPackageStatus] = React.useState<TeamsPackage | null>(null);
  const [diagnosticsReport, setDiagnosticsReport] = React.useState<TeamsDiagnosticsReport | null>(null);
  const [testMessageResult, setTestMessageResult] = React.useState<TeamsTestMessageResult | null>(null);
  const [formState, setFormState] = React.useState<TeamsFormState>(EMPTY_FORM_STATE);
  const [profileValidation, setProfileValidation] = React.useState<TeamsGraphCredentialValidationResult | null>(null);
  const [profileValidating, setProfileValidating] = React.useState(false);
  const [permissionsProbe, setPermissionsProbe] = React.useState<TeamsGraphPermissionsProbeResult | null>(null);
  const [permissionsProbing, setPermissionsProbing] = React.useState(false);
  const [botValidation, setBotValidation] = React.useState<TeamsBotConnectorValidationResult | null>(null);
  const [botValidating, setBotValidating] = React.useState(false);
  const [channelReadiness, setChannelReadiness] = React.useState<TeamsChannelBotReadinessResult | null>(null);
  const [channelReadinessLoading, setChannelReadinessLoading] = React.useState(false);
  const [channelReadinessError, setChannelReadinessError] = React.useState<string | null>(null);
  const [channelDiscoveryResult, setChannelDiscoveryResult] = React.useState<TeamsDiagnosticChannelsResult | null>(null);
  const [channelsLoading, setChannelsLoading] = React.useState(false);
  const [channelDiscoveryError, setChannelDiscoveryError] = React.useState<string | null>(null);
  const [selectedTestChannelId, setSelectedTestChannelId] = React.useState<string>('');
  const [testChannelCardLoading, setTestChannelCardLoading] = React.useState(false);
  const [testChannelCardResult, setTestChannelCardResult] = React.useState<{
    result: TeamsTestChannelCardResult;
    channelName: string | null;
  } | null>(null);
  const [testChannelCardError, setTestChannelCardError] = React.useState<string | null>(null);

  const load = React.useCallback(async () => {
    setLoading(true);
    setError(null);

    try {
      const [microsoftResult, teamsResult] = await Promise.all([
        getMicrosoftIntegrationStatus(),
        getTeamsIntegrationStatus(),
      ]);

      setMicrosoftStatus(microsoftResult);
      setTeamsStatus(teamsResult);

      if (!microsoftResult.success) {
        throw new Error(microsoftResult.error || t('integrations.teams.settings.errors.loadGuidance', { defaultValue: 'Failed to load Teams setup guidance' }));
      }

      if (!teamsResult.success) {
        throw new Error(teamsResult.error || t('integrations.teams.settings.errors.loadGuidance', { defaultValue: 'Failed to load Teams setup guidance' }));
      }

      setFormState(mapIntegrationToForm(teamsResult.integration));
    } catch (err: any) {
      setError(err?.message || t('integrations.teams.settings.errors.loadGuidance', { defaultValue: 'Failed to load Teams setup guidance' }));
    } finally {
      setLoading(false);
    }
  }, [t]);

  React.useEffect(() => {
    void load();
  }, [load]);

  const profiles = microsoftStatus?.success ? microsoftStatus.profiles ?? [] : [];
  const eligibleProfiles = profiles.filter(isTeamsEligible);
  const hasEligibleProfiles = eligibleProfiles.length > 0;
  const currentIntegration = teamsStatus?.success ? teamsStatus.integration ?? null : null;
  const installStatus = currentIntegration?.installStatus ?? 'not_configured';
  const installStatusBadge = getInstallStatusBadge(installStatus, t);

  const selectedProfile = eligibleProfiles.find((profile) => profile.profileId === formState.selectedProfileId) ?? null;
  const selectedProfileRecord = profiles.find((profile) => profile.profileId === formState.selectedProfileId) ?? null;
  const selectedProfileInvalid = Boolean(formState.selectedProfileId) && (!selectedProfileRecord || !isTeamsEligible(selectedProfileRecord));
  const canPersist = Boolean(selectedProfile);
  const isActive = installStatus === 'active';
  const canActivate = canPersist && !isActive;
  const canDeactivate = installStatus !== 'not_configured';
  const diagnosticsDisabled = !teamsStatus?.success || !isActive;
  const hasSavedPackageContext = Boolean(currentIntegration?.selectedProfileId)
    && installStatus !== 'not_configured'
    && currentIntegration?.selectedProfileId === formState.selectedProfileId;

  const teamsScopes = microsoftStatus?.success ? (microsoftStatus.scopes?.teams ?? []) : [];
  const redirectUris = microsoftStatus?.success ? microsoftStatus.redirectUris : undefined;
  const teamsApplicationIdUri = getTeamsApplicationIdUri(microsoftStatus?.success ? microsoftStatus.baseUrl : undefined, selectedProfile?.clientId);

  const selectedProfileSummary = selectedProfile
    ? selectedProfile.displayName
    : selectedProfileInvalid
      ? t('integrations.teams.settings.profileSummary.needsRepair', { defaultValue: 'Selected profile needs repair' })
      : t('integrations.teams.settings.profileSummary.none', { defaultValue: 'No profile selected' });

  const checklist = [
    {
      label: t('integrations.teams.settings.checklist.profileSelected.label', { defaultValue: 'Microsoft profile selected' }),
      detail: selectedProfile
        ? t('integrations.teams.settings.checklist.profileSelected.completed', { defaultValue: '{{name}} is bound for Teams.', name: selectedProfile.displayName })
        : t('integrations.teams.settings.checklist.profileSelected.pending', { defaultValue: 'Select one eligible Microsoft profile before saving or activating Teams.' }),
      complete: Boolean(selectedProfile),
    },
    {
      label: t('integrations.teams.settings.checklist.profileReady.label', { defaultValue: 'Profile ready for Teams install' }),
      detail: selectedProfile
        ? t('integrations.teams.settings.checklist.profileReady.completed', { defaultValue: 'The selected profile has client ID, tenant ID, and stored secret material.' })
        : t('integrations.teams.settings.checklist.profileReady.pending', { defaultValue: 'No selected Teams profile is ready yet.' }),
      complete: Boolean(selectedProfile?.readiness.ready),
    },
    {
      label: t('integrations.teams.settings.checklist.installState.label', { defaultValue: 'Teams install state' }),
      detail: installStatus === 'active'
        ? t('integrations.teams.settings.checklist.installState.active', { defaultValue: 'Teams is active for this tenant.' })
        : installStatus === 'install_pending'
          ? t('integrations.teams.settings.checklist.installState.pending', { defaultValue: 'Draft setup is saved and ready for install or consent.' })
          : installStatus === 'error'
            ? currentIntegration?.lastError || t('integrations.teams.settings.checklist.installState.error', { defaultValue: 'Teams setup has an error that needs remediation.' })
            : t('integrations.teams.settings.checklist.installState.notConfigured', { defaultValue: 'Save a draft or activate Teams when setup is ready.' }),
      complete: installStatus === 'active' || installStatus === 'install_pending',
    },
  ];

  const updateCheckboxGroup = React.useCallback((field: TeamsCheckboxGroupField, value: string, checked: boolean) => {
    setFormState((current) => ({
      ...current,
      [field]: toggleValue(current[field], value, checked),
    }));
  }, []);

  const updateNotificationChannel = React.useCallback((category: string, channel: TeamsNotificationChannelValue) => {
    setFormState((current) => ({
      ...current,
      notificationChannels: {
        ...current.notificationChannels,
        [category]: channel,
      },
    }));
  }, []);

  const handleSave = React.useCallback(async (nextInstallStatus?: TeamsIntegration['installStatus']) => {
    setSaving(true);
    setError(null);
    setStatusMessage(null);

    const fallbackStatus: TeamsIntegration['installStatus'] = canPersist
      ? (isActive ? 'active' : 'install_pending')
      : 'not_configured';
    const resolvedStatus = nextInstallStatus ?? fallbackStatus;

    try {
      const result = await saveTeamsIntegrationSettings({
        selectedProfileId: formState.selectedProfileId || null,
        installStatus: resolvedStatus,
        enabledCapabilities: formState.enabledCapabilities as any,
        notificationCategories: formState.notificationCategories as any,
        notificationChannels: formState.notificationChannels as any,
        allowedActions: formState.allowedActions as any,
        defaultMeetingOrganizerUpn: formState.defaultMeetingOrganizerUpn.trim() || null,
        sendMeetingInvites: formState.sendMeetingInvites,
        downloadRecordings: formState.downloadRecordings,
        exposeRecordingsInPortal: formState.exposeRecordingsInPortal,
        lastError: null,
      });

      if (!result.success) {
        throw new Error(t('integrations.teams.settings.errors.saveSettings', { defaultValue: 'Failed to save Teams settings' }));
      }

      setTeamsStatus(result);
      setFormState(mapIntegrationToForm(result.integration));
      setStatusMessage(
        resolvedStatus === 'active' && !isActive
          ? t('integrations.teams.settings.statusMessage.activated', { defaultValue: 'Teams setup activated.' })
          : resolvedStatus === 'not_configured'
            ? t('integrations.teams.settings.statusMessage.deactivated', { defaultValue: 'Teams setup deactivated.' })
            : t('integrations.teams.settings.statusMessage.saved', { defaultValue: 'Teams setup saved.' })
      );
    } catch (err: any) {
      setError(err?.message || t('integrations.teams.settings.errors.saveSettings', { defaultValue: 'Failed to save Teams settings' }));
    } finally {
      setSaving(false);
    }
  }, [canPersist, formState, isActive, t]);

  const handlePackageRefresh = React.useCallback(async () => {
    setPackageLoading(true);
    setPackageError(null);
    setStatusMessage(null);

    try {
      const result = await getTeamsAppPackageStatus();
      if (!result.success || !result.package) {
        throw new Error(t('integrations.teams.settings.errors.generatePackage', { defaultValue: 'Failed to generate Teams app package' }));
      }

      setPackageStatus(result.package);
      setStatusMessage(t('integrations.teams.settings.statusMessage.packageGenerated', { defaultValue: 'Teams app package generated.' }));
    } catch (err: any) {
      setPackageError(err?.message || t('integrations.teams.settings.errors.generatePackage', { defaultValue: 'Failed to generate Teams app package' }));
    } finally {
      setPackageLoading(false);
    }
  }, [t]);

  const handleZipDownload = React.useCallback(async () => {
    if (!packageStatus) {
      return;
    }

    setDownloadLoading(true);
    setPackageError(null);
    setStatusMessage(null);

    try {
      const response = await fetch('/api/teams/package/download', {
        method: 'GET',
        credentials: 'include',
      });

      if (!response.ok) {
        throw new Error(await getDownloadErrorMessage(response, t));
      }

      const blob = await response.blob();
      const objectUrl = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = objectUrl;
      anchor.download = packageStatus.fileName;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(objectUrl);
      setStatusMessage(t('integrations.teams.settings.statusMessage.packageDownloaded', { defaultValue: 'Teams app package downloaded.' }));
    } catch (err: any) {
      setPackageError(err?.message || t('integrations.teams.settings.errors.downloadPackage', { defaultValue: 'Failed to download Teams app package' }));
    } finally {
      setDownloadLoading(false);
    }
  }, [packageStatus, t]);

  const handleCheckChannelReadiness = React.useCallback(async () => {
    setChannelReadinessLoading(true);
    setChannelReadinessError(null);

    try {
      const result = await validateTeamsChannelBotReadiness();
      setChannelReadiness(result);
    } catch (err: any) {
      setChannelReadinessError(
        err?.message || t('integrations.teams.settings.diagnostics.channelReadiness.error', {
          defaultValue: 'Failed to check Teams channel readiness',
        })
      );
    } finally {
      setChannelReadinessLoading(false);
    }
  }, [t]);

  const handleLoadDiagnosticChannels = React.useCallback(async () => {
    setChannelsLoading(true);
    setChannelDiscoveryError(null);
    setTestChannelCardResult(null);
    setTestChannelCardError(null);

    try {
      const result = await listTeamsDiagnosticChannels();
      setChannelDiscoveryResult(result);
      setSelectedTestChannelId((current) => {
        if (current && result.channels.some((channel) => channel.channelId === current)) {
          return current;
        }
        const preferred = result.channels.find((channel) => channel.botInstalled) ?? result.channels[0];
        return preferred ? preferred.channelId : '';
      });
    } catch (err: any) {
      setChannelDiscoveryError(
        err?.message || t('integrations.teams.settings.diagnostics.channelTest.errors.loadChannels', {
          defaultValue: 'Failed to load Microsoft Teams channels',
        })
      );
    } finally {
      setChannelsLoading(false);
    }
  }, [t]);

  const handleSendTestChannelCard = React.useCallback(async (channel: TeamsDiagnosticChannel | null) => {
    if (!channel) {
      return;
    }

    setTestChannelCardLoading(true);
    setTestChannelCardError(null);
    setTestChannelCardResult(null);

    const safeLabel = getSafeChannelDisplayName(channel.displayName, t);
    try {
      const result = await sendTeamsTestChannelCardAction({
        channelId: channel.channelId,
        containerId: channel.teamId,
        displayName: safeLabel,
      });
      setTestChannelCardResult({ result, channelName: safeLabel });
    } catch (err: any) {
      setTestChannelCardError(
        err?.message || t('integrations.teams.settings.diagnostics.channelTest.errors.sendCard', {
          defaultValue: 'Failed to send Teams test ticket card',
        })
      );
    } finally {
      setTestChannelCardLoading(false);
    }
  }, [t]);

  const handleRunDiagnostics = React.useCallback(async () => {
    setDiagnosticsLoading(true);
    setDiagnosticsError(null);
    setDiagnosticsReport(null);

    try {
      const report = await runTeamsDiagnostics();
      setDiagnosticsReport(report);
    } catch (err: any) {
      setDiagnosticsError(err?.message || t('integrations.teams.settings.diagnostics.errors.run', { defaultValue: 'Failed to run Teams diagnostics' }));
    } finally {
      setDiagnosticsLoading(false);
    }
  }, [t]);

  const handleSendTestMessage = React.useCallback(async () => {
    setTestMessageLoading(true);
    setDiagnosticsError(null);
    setTestMessageResult(null);

    try {
      const result = await sendTeamsTestMessage();
      setTestMessageResult(result);
    } catch (err: any) {
      setDiagnosticsError(err?.message || t('integrations.teams.settings.diagnostics.errors.testMessage', { defaultValue: 'Failed to send Teams test message' }));
    } finally {
      setTestMessageLoading(false);
    }
  }, [t]);

  const handleValidateProfile = React.useCallback(async () => {
    setProfileValidating(true);
    try {
      const result = await validateTeamsGraphCredentials();
      setProfileValidation(result);
    } catch (err: any) {
      setProfileValidation({ status: 'failed', reason: 'network_error', message: err?.message || t('integrations.teams.settings.wizard.validate.error', { defaultValue: 'Validation failed' }) });
    } finally {
      setProfileValidating(false);
    }
  }, [t]);

  const handleProbePermissions = React.useCallback(async () => {
    setPermissionsProbing(true);
    try {
      const result = await probeTeamsGraphPermissions();
      setPermissionsProbe(result);
    } catch (err: any) {
      setPermissionsProbe({ status: 'failed', reason: 'network_error', message: err?.message || t('integrations.teams.settings.wizard.validate.error', { defaultValue: 'Validation failed' }) });
    } finally {
      setPermissionsProbing(false);
    }
  }, [t]);

  const handleValidateBot = React.useCallback(async () => {
    setBotValidating(true);
    try {
      const result = await validateTeamsBotConnector();
      setBotValidation(result);
    } catch (err: any) {
      setBotValidation({ status: 'failed', reason: 'network_error', message: err?.message || t('integrations.teams.settings.wizard.validate.error', { defaultValue: 'Validation failed' }) });
    } finally {
      setBotValidating(false);
    }
  }, [t]);

  const discoveredChannels = channelDiscoveryResult?.channels ?? [];
  const selectedTestChannel = discoveredChannels.find((channel) => channel.channelId === selectedTestChannelId) ?? null;
  const testChannelSelectOptions = React.useMemo(
    () =>
      discoveredChannels.map((channel) => {
        const label = getSafeChannelDisplayName(channel.displayName, t);
        return {
          value: channel.channelId,
          label,
          textValue: label,
          dropdownHint: channel.botInstalled
            ? undefined
            : t('integrations.teams.settings.diagnostics.channelTest.notInstalledBadge', {
                defaultValue: 'App not installed',
              }),
        };
      }),
    [discoveredChannels, t]
  );

  const recentDeliveryStep = diagnosticsReport?.steps.find((step) => step.id === 'recent_delivery_health');
  const recentDeliveryData = recentDeliveryStep?.data as {
    lastSuccess?: { createdAt?: string | null; status?: string | null; errorMessage?: string | null } | null;
    lastFailure?: { createdAt?: string | null; status?: string | null; errorMessage?: string | null; errorCode?: string | null } | null;
  } | undefined;

  // F059: client-side stale-manifest detection. The freshly-generated package (this
  // session) wins over the persisted metadata so regeneration clears the warning.
  const persistedPackageMeta = (currentIntegration?.packageMetadata ?? null) as
    | { baseUrl?: unknown; webApplicationInfo?: { id?: unknown } }
    | null;
  const packageBaseUrl =
    packageStatus?.baseUrl
    ?? (typeof persistedPackageMeta?.baseUrl === 'string' ? persistedPackageMeta.baseUrl : undefined);
  const packageProfileClientId =
    packageStatus?.webApplicationInfo?.id
    ?? (typeof persistedPackageMeta?.webApplicationInfo?.id === 'string' ? persistedPackageMeta.webApplicationInfo.id : undefined);
  const deploymentBaseUrl = microsoftStatus?.success ? microsoftStatus.baseUrl : undefined;
  const currentProfileClientId = selectedProfile?.clientId;
  const packageStale = Boolean(packageBaseUrl) && (
    (Boolean(deploymentBaseUrl) && packageBaseUrl !== deploymentBaseUrl)
    || (Boolean(currentProfileClientId) && Boolean(packageProfileClientId) && packageProfileClientId !== currentProfileClientId)
  );

  // F053: wizard step completion + resume target.
  const profileValidated = profileValidation?.status === 'ok';
  const profileComplete = Boolean(selectedProfile);
  const permissionsComplete = permissionsProbe ? permissionsProbe.status === 'ok' : profileComplete;
  const botComplete = botValidation ? botValidation.status === 'ok' : Boolean(currentIntegration?.botConnectorConfigured);
  const activateComplete = installStatus === 'install_pending' || installStatus === 'active';
  const packageComplete = Boolean(packageStatus) || Boolean(currentIntegration?.packageMetadata);
  const verifyComplete = installStatus === 'active';
  const wizardSteps: Array<{ id: string; section: TeamsRunbookSection; complete: boolean }> = [
    { id: 'microsoft-profile', section: 'entraApp', complete: profileComplete },
    { id: 'graph-permissions', section: 'graphPermissions', complete: permissionsComplete },
    { id: 'bot-framework', section: 'botRegistration', complete: botComplete },
    { id: 'activate', section: 'activate', complete: activateComplete },
    { id: 'package', section: 'package', complete: packageComplete },
    { id: 'sideload', section: 'package', complete: packageComplete },
    { id: 'verify', section: 'verify', complete: verifyComplete },
  ];
  const firstIncompleteStepId = (wizardSteps.find((step) => !step.complete) ?? wizardSteps[wizardSteps.length - 1]).id;
  const showWizard = Boolean(teamsStatus?.success) && !isActive;

  if (loading) {
    return (
      <div className="space-y-4">
        <Skeleton className="h-10 w-56" />
        <Skeleton className="h-80 w-full" />
      </div>
    );
  }

  const viewGuideLabel = t('integrations.teams.settings.runbook.viewGuide', { defaultValue: 'View setup guide' });

  const renderWizardStepControls = (stepId: string) => {
    switch (stepId) {
      case 'microsoft-profile':
        return (
          <div className="space-y-2">
            <div className="flex flex-wrap items-center gap-3">
              <Button id="teams-validate-profile" variant="secondary" onClick={() => void handleValidateProfile()} disabled={profileValidating}>
                <ShieldCheck className="mr-2 h-4 w-4" />
                {profileValidating
                  ? t('integrations.teams.settings.wizard.validate.validating', { defaultValue: 'Validating...' })
                  : t('integrations.teams.settings.wizard.validate.profile', { defaultValue: 'Validate Microsoft profile' })}
              </Button>
              <RunbookLink id="teams-wizard-runbook-microsoft-profile" section="entraApp" label={viewGuideLabel} />
            </div>
            {profileValidation ? (
              <Alert variant={profileValidation.status === 'ok' ? 'default' : 'destructive'}>
                {profileValidation.status === 'ok' ? <CheckCircle2 className="h-4 w-4" /> : <AlertTriangle className="h-4 w-4" />}
                <AlertDescription>
                  {profileValidation.status === 'ok'
                    ? t('integrations.teams.settings.wizard.validate.profileOk', { defaultValue: 'Microsoft profile credentials are valid.' })
                    : profileValidation.message}
                </AlertDescription>
              </Alert>
            ) : null}
          </div>
        );
      case 'graph-permissions':
        return (
          <div className="space-y-2">
            <div className="flex flex-wrap items-center gap-3">
              <Button id="teams-probe-permissions" variant="secondary" onClick={() => void handleProbePermissions()} disabled={permissionsProbing}>
                <ShieldCheck className="mr-2 h-4 w-4" />
                {permissionsProbing
                  ? t('integrations.teams.settings.wizard.validate.validating', { defaultValue: 'Validating...' })
                  : t('integrations.teams.settings.wizard.validate.permissions', { defaultValue: 'Probe Graph permissions' })}
              </Button>
              <RunbookLink id="teams-wizard-runbook-graph-permissions" section="graphPermissions" label={viewGuideLabel} />
            </div>
            {permissionsProbe && permissionsProbe.status === 'failed' ? (
              <Alert variant="destructive">
                <AlertTriangle className="h-4 w-4" />
                <AlertDescription>{permissionsProbe.message}</AlertDescription>
              </Alert>
            ) : null}
            {permissionsProbe && (permissionsProbe.status === 'ok' || permissionsProbe.status === 'missing_permissions') ? (
              <div className="space-y-2">
                <Alert variant={permissionsProbe.status === 'ok' ? 'default' : 'warning'}>
                  {permissionsProbe.status === 'ok' ? <CheckCircle2 className="h-4 w-4" /> : <AlertTriangle className="h-4 w-4" />}
                  <AlertDescription>
                    {permissionsProbe.status === 'ok'
                      ? t('integrations.teams.settings.wizard.validate.permissionsOk', { defaultValue: 'All required Graph permissions are granted.' })
                      : permissionsProbe.message}
                  </AlertDescription>
                </Alert>
                <ul className="space-y-1">
                  {permissionsProbe.permissions.map((entry) => (
                    <li
                      key={entry.permission}
                      id={`teams-permission-${permissionSlug(entry.permission)}`}
                      className="flex items-center justify-between gap-3 rounded-md border bg-muted/10 px-3 py-1.5"
                    >
                      <span className="font-mono text-xs">{entry.permission}</span>
                      <Badge variant={entry.granted ? 'success' : 'error'}>
                        {entry.granted
                          ? t('integrations.teams.settings.wizard.validate.permissionGranted', { defaultValue: 'Granted' })
                          : t('integrations.teams.settings.wizard.validate.permissionMissing', { defaultValue: 'Missing' })}
                      </Badge>
                    </li>
                  ))}
                </ul>
                {permissionsProbe.channelDiscoveryPermissions && permissionsProbe.channelDiscoveryPermissions.length > 0 ? (
                  <div id="teams-wizard-channel-discovery-permissions" className="space-y-1.5 pt-2">
                    <div className="text-xs font-medium text-muted-foreground">
                      {t('integrations.teams.settings.wizard.validate.channelDiscoveryTitle', {
                        defaultValue: 'Channel discovery permissions (for Teams channel notifications)',
                      })}
                    </div>
                    <ul className="space-y-1">
                      {permissionsProbe.channelDiscoveryPermissions.map((entry) => (
                        <li
                          key={entry.permission}
                          id={`teams-permission-${permissionSlug(entry.permission)}`}
                          className="flex items-center justify-between gap-3 rounded-md border bg-muted/10 px-3 py-1.5"
                        >
                          <span className="font-mono text-xs">{entry.permission}</span>
                          <Badge variant={entry.granted ? 'success' : 'error'}>
                            {entry.granted
                              ? t('integrations.teams.settings.wizard.validate.permissionGranted', { defaultValue: 'Granted' })
                              : t('integrations.teams.settings.wizard.validate.permissionMissing', { defaultValue: 'Missing' })}
                          </Badge>
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        );
      case 'bot-framework':
        return (
          <div className="space-y-2">
            <div className="flex flex-wrap items-center gap-3">
              <Button id="teams-validate-bot" variant="secondary" onClick={() => void handleValidateBot()} disabled={botValidating}>
                <ShieldCheck className="mr-2 h-4 w-4" />
                {botValidating
                  ? t('integrations.teams.settings.wizard.validate.validating', { defaultValue: 'Validating...' })
                  : t('integrations.teams.settings.wizard.validate.bot', { defaultValue: 'Validate Bot Framework connector' })}
              </Button>
              <RunbookLink id="teams-wizard-runbook-bot-framework" section="botRegistration" label={viewGuideLabel} />
            </div>
            {botValidation ? (
              <Alert variant={botValidation.status === 'ok' ? 'default' : 'destructive'}>
                {botValidation.status === 'ok' ? <CheckCircle2 className="h-4 w-4" /> : <AlertTriangle className="h-4 w-4" />}
                <AlertDescription>
                  {botValidation.status === 'ok'
                    ? t('integrations.teams.settings.wizard.validate.botOk', { defaultValue: 'Bot Framework credentials are valid ({{appId}}).', appId: botValidation.appId })
                    : botValidation.message}
                </AlertDescription>
              </Alert>
            ) : null}
          </div>
        );
      case 'activate':
        return (
          <div className="space-y-2">
            <div className="flex flex-wrap items-center gap-3">
              <Button
                id="teams-wizard-activate"
                onClick={() => void handleSave('active')}
                disabled={saving || !canPersist || !profileValidated}
              >
                <CheckCircle2 className="mr-2 h-4 w-4" />
                {t('integrations.teams.settings.actions.activate', { defaultValue: 'Activate Teams' })}
              </Button>
              <RunbookLink id="teams-wizard-runbook-activate" section="activate" label={viewGuideLabel} />
            </div>
            {!profileValidated ? (
              <p id="teams-wizard-activation-blocked" className="text-xs text-muted-foreground">
                {t('integrations.teams.settings.wizard.activationBlocked', { defaultValue: 'Validate the Microsoft profile above before activating Teams.' })}
              </p>
            ) : null}
          </div>
        );
      case 'package':
        return (
          <div className="flex flex-wrap items-center gap-3">
            <span className="text-xs text-muted-foreground">
              {t('integrations.teams.settings.wizard.step.package.hint', { defaultValue: 'Use the Teams Package card below to generate and download the app package.' })}
            </span>
            <RunbookLink id="teams-wizard-runbook-package" section="package" label={viewGuideLabel} />
          </div>
        );
      case 'sideload':
        return (
          <div className="flex flex-wrap items-center gap-3">
            <span className="text-xs text-muted-foreground">
              {t('integrations.teams.settings.wizard.step.sideload.body', { defaultValue: 'Upload the downloaded package to the Teams admin center (Manage apps → Upload new app) or sideload it from the Teams client.' })}
            </span>
            <RunbookLink id="teams-wizard-runbook-sideload" section="package" label={viewGuideLabel} />
          </div>
        );
      case 'verify':
        return (
          <div className="flex flex-wrap items-center gap-3">
            <span className="text-xs text-muted-foreground">
              {t('integrations.teams.settings.wizard.step.verify.hint', { defaultValue: 'Use the Diagnostics & Test Message card below to verify the setup end-to-end.' })}
            </span>
            <RunbookLink id="teams-wizard-runbook-verify" section="verify" label={viewGuideLabel} />
          </div>
        );
      default:
        return null;
    }
  };

  const renderWizard = () => (
    <Card id="teams-setup-wizard">
      <CardHeader>
        <CardTitle>{t('integrations.teams.settings.wizard.title', { defaultValue: 'Guided Teams setup' })}</CardTitle>
        <CardDescription>
          {t('integrations.teams.settings.wizard.description', { defaultValue: 'Complete each step to get Microsoft Teams working for this tenant.' })}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {wizardSteps.map((step, index) => {
          const key = WIZARD_STEP_I18N_KEY[step.id];
          const isCurrent = step.id === firstIncompleteStepId;
          const statusBadge = step.complete
            ? { label: t('integrations.teams.settings.wizard.status.complete', { defaultValue: 'Complete' }), variant: 'success' as const }
            : isCurrent
              ? { label: t('integrations.teams.settings.wizard.status.current', { defaultValue: 'Current' }), variant: 'warning' as const }
              : { label: t('integrations.teams.settings.wizard.status.incomplete', { defaultValue: 'Incomplete' }), variant: 'secondary' as const };
          return (
            <div
              key={step.id}
              id={`teams-wizard-step-${step.id}`}
              data-current={isCurrent ? 'true' : 'false'}
              className="space-y-2 rounded-md border p-3"
            >
              <div className="flex items-start justify-between gap-4">
                <div className="text-sm font-medium">
                  {index + 1}. {t(`integrations.teams.settings.wizard.step.${key}.title`, { defaultValue: WIZARD_STEP_DEFAULT_TITLE[step.id] })}
                </div>
                <Badge variant={statusBadge.variant}>{statusBadge.label}</Badge>
              </div>
              <p className="text-xs text-muted-foreground">
                {t(`integrations.teams.settings.wizard.step.${key}.description`, { defaultValue: WIZARD_STEP_DEFAULT_TITLE[step.id] })}
              </p>
              {renderWizardStepControls(step.id)}
            </div>
          );
        })}
      </CardContent>
    </Card>
  );

  return (
    <div className="space-y-6">
      {packageStale ? (
        <TeamsStaleManifestWarning
          onRegenerate={() => void handlePackageRefresh()}
          regenerating={packageLoading}
          canRegenerate={hasSavedPackageContext}
        />
      ) : null}

      {showWizard ? renderWizard() : null}

      {isActive && currentIntegration?.botConnectorConfigured === false ? (
        <Alert id="teams-bot-credentials-banner" variant="warning">
          <AlertDescription>
            {currentIntegration?.botCredentialSource === 'env_then_profile'
              ? t('integrations.teams.settings.botCredentialsBanner.profileMessage', {
                  defaultValue:
                    'The Teams bot cannot reply: the Microsoft profile selected for Teams does not supply bot credentials. Select a profile with a client ID, directory (tenant) ID and client secret.',
                })
              : t('integrations.teams.settings.botCredentialsBanner.message', {
                  defaultValue:
                    'The Teams bot cannot reply: bot connector credentials (TEAMS_BOT_APP_ID / TEAMS_BOT_APP_TENANT_ID / TEAMS_BOT_APP_PASSWORD) are not configured on the server.',
                })}{' '}
            {t('integrations.teams.settings.botCredentialsBanner.hint', {
              defaultValue: 'Run diagnostics below for details.',
            })}
          </AlertDescription>
        </Alert>
      ) : null}

      {error ? (
        <Alert variant="destructive">
          <AlertTriangle className="h-4 w-4" />
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}

      {statusMessage ? (
        <Alert>
          <CheckCircle2 className="h-4 w-4" />
          <AlertDescription>{statusMessage}</AlertDescription>
        </Alert>
      ) : null}

      <Card>
        <CardHeader>
          <CardTitle>{t('integrations.teams.settings.title', { defaultValue: 'Microsoft Teams' })}</CardTitle>
          <CardDescription>
            {t('integrations.teams.settings.description', { defaultValue: 'Bind Teams to a Microsoft profile, enable capabilities, and generate the tenant package.' })}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-6">
          <div className="flex items-center gap-3">
            <Badge variant={installStatusBadge.variant}>{installStatusBadge.label}</Badge>
            <span className="text-sm text-muted-foreground">{selectedProfileSummary}</span>
          </div>

          <div className="space-y-3">
            {checklist.map((item) => (
              <ChecklistItem key={item.label} {...item} readyLabel={t('integrations.teams.settings.checklist.ready', { defaultValue: 'Ready' })} needsActionLabel={t('integrations.teams.settings.checklist.needsAction', { defaultValue: 'Needs action' })} />
            ))}
          </div>

          <div className="grid gap-6 lg:grid-cols-2">
            <GuidanceBlock
              title={t('integrations.teams.settings.guidance.requiredScopes', { defaultValue: 'Required scopes' })}
              items={teamsScopes.map((value) => ({ label: value, value }))}
            />
            <GuidanceBlock
              title={t('integrations.teams.settings.guidance.redirectUris', { defaultValue: 'Redirect URIs' })}
              items={[
                { label: t('integrations.teams.settings.guidance.personalTab', { defaultValue: 'Personal tab' }), value: redirectUris?.teamsTab || t('integrations.teams.settings.guidance.unavailable', { defaultValue: 'Unavailable' }) },
                { label: t('integrations.teams.settings.guidance.personalBot', { defaultValue: 'Personal bot' }), value: redirectUris?.teamsBot || t('integrations.teams.settings.guidance.unavailable', { defaultValue: 'Unavailable' }) },
                {
                  label: t('integrations.teams.settings.guidance.messageExtension', { defaultValue: 'Message extension' }),
                  value: redirectUris?.teamsMessageExtension || t('integrations.teams.settings.guidance.unavailable', { defaultValue: 'Unavailable' }),
                },
              ]}
            />
          </div>

          {teamsApplicationIdUri ? (
            <GuidanceBlock
              title={t('integrations.teams.settings.guidance.applicationIdUri', { defaultValue: 'Application ID URI' })}
              items={[{ label: t('integrations.teams.settings.guidance.teamsAppIdUri', { defaultValue: 'Teams app ID URI' }), value: teamsApplicationIdUri }]}
            />
          ) : null}

          <div className="space-y-4">
            <div>
              <Label htmlFor="teams-profile">{t('integrations.teams.settings.profileLabel', { defaultValue: 'Microsoft profile' })}</Label>
              <select
                id="teams-profile"
                className="mt-2 flex h-10 w-full rounded-md border bg-background px-3 py-2 text-sm"
                value={formState.selectedProfileId}
                onChange={(event) => {
                  setFormState((current) => ({
                    ...current,
                    selectedProfileId: event.target.value,
                  }));
                }}
              >
                <option value="">{t('integrations.teams.settings.selectProfile', { defaultValue: 'Select profile' })}</option>
                {eligibleProfiles.map((profile) => (
                  <option key={profile.profileId} value={profile.profileId}>
                    {profile.displayName}
                  </option>
                ))}
              </select>
            </div>

            {!hasEligibleProfiles ? (
              <Alert>
                <AlertTriangle className="h-4 w-4" />
                <AlertDescription>
                  {t('integrations.teams.settings.noEligibleProfiles', { defaultValue: 'No Microsoft profiles are ready for Teams. Finish Microsoft setup first.' })}
                </AlertDescription>
              </Alert>
            ) : null}

            <div className="rounded-md border p-4">
              <div className="space-y-1">
                <div className="text-sm font-medium">
                  {t('integrations.teams.settings.meetings.title', { defaultValue: 'Online meetings and recordings' })}
                </div>
                <p className="text-xs text-muted-foreground">
                  {t('integrations.teams.settings.meetings.description', { defaultValue: 'Use one Microsoft service account to organize Teams meetings and control how recordings are retained.' })}
                </p>
              </div>

              <div className="mt-4 space-y-4">
                <div>
                  <Label htmlFor="teams-default-meeting-organizer-upn">
                    {t('integrations.teams.settings.meetings.organizer.label', { defaultValue: 'Default meeting organizer UPN' })}
                  </Label>
                  <input
                    id="teams-default-meeting-organizer-upn"
                    className="mt-2 flex h-10 w-full rounded-md border bg-background px-3 py-2 text-sm"
                    value={formState.defaultMeetingOrganizerUpn}
                    onChange={(event) => {
                      setFormState((current) => ({
                        ...current,
                        defaultMeetingOrganizerUpn: event.target.value,
                      }));
                    }}
                    placeholder={t('integrations.teams.settings.meetings.organizer.placeholder', { defaultValue: 'scheduler@acme.com' })}
                  />
                  <p className="mt-1 text-xs text-muted-foreground">
                    {currentIntegration?.defaultMeetingOrganizerObjectId
                      ? t('integrations.teams.settings.meetings.organizer.resolved', {
                          defaultValue: 'Resolved object ID: {{objectId}}',
                          objectId: currentIntegration.defaultMeetingOrganizerObjectId,
                        })
                      : t('integrations.teams.settings.meetings.organizer.help', {
                          defaultValue: 'Saving resolves and stores the Microsoft Entra object ID used for Graph meeting calls.',
                        })}
                  </p>
                </div>

                <label className="flex items-start gap-3 rounded-md border p-3">
                  <Switch
                    id="send-meeting-invites-switch"
                    checked={formState.sendMeetingInvites}
                    onCheckedChange={(checked) => {
                      setFormState((current) => ({
                        ...current,
                        sendMeetingInvites: Boolean(checked),
                      }));
                    }}
                  />
                  <div>
                    <div className="text-sm font-medium">
                      {t('integrations.teams.settings.meetings.sendMeetingInvites.label', { defaultValue: 'Send calendar invites to participants' })}
                    </div>
                    <div className="text-xs text-muted-foreground">
                      {t('integrations.teams.settings.meetings.sendMeetingInvites.description', { defaultValue: 'Attendees receive native Outlook/Teams calendar invites for generated meetings.' })}
                    </div>
                  </div>
                </label>

                <label className="flex items-start gap-3 rounded-md border p-3">
                  <Checkbox
                    id="teams-download-recordings"
                    checked={formState.downloadRecordings}
                    onChange={(event) => {
                      setFormState((current) => ({
                        ...current,
                        downloadRecordings: event.target.checked,
                      }));
                    }}
                  />
                  <div>
                    <div className="text-sm font-medium">
                      {t('integrations.teams.settings.meetings.downloadRecordings.label', { defaultValue: 'Download recordings to internal storage' })}
                    </div>
                    <div className="text-xs text-muted-foreground">
                      {t('integrations.teams.settings.meetings.downloadRecordings.description', { defaultValue: 'When enabled, recording blobs are copied into tenant storage in addition to the authenticated Graph proxy.' })}
                    </div>
                  </div>
                </label>

                <label className="flex items-start gap-3 rounded-md border p-3">
                  <Checkbox
                    id="teams-expose-recordings-in-portal"
                    checked={formState.exposeRecordingsInPortal}
                    onChange={(event) => {
                      setFormState((current) => ({
                        ...current,
                        exposeRecordingsInPortal: event.target.checked,
                      }));
                    }}
                  />
                  <div>
                    <div className="text-sm font-medium">
                      {t('integrations.teams.settings.meetings.exposeRecordingsInPortal.label', { defaultValue: 'Show recordings and transcripts in the client portal' })}
                    </div>
                    <div className="text-xs text-muted-foreground">
                      {t('integrations.teams.settings.meetings.exposeRecordingsInPortal.description', { defaultValue: 'Off by default; MSP users can still view artifacts from interaction and appointment details.' })}
                    </div>
                  </div>
                </label>
              </div>
            </div>

            <div className="grid gap-4 md:grid-cols-3">
              <div className="space-y-3">
                <div className="text-sm font-medium">{t('integrations.teams.settings.section.capabilities', { defaultValue: 'Capabilities' })}</div>
                {TEAMS_CAPABILITY_OPTIONS.map((option) => (
                  <label key={option.value} className="flex items-start gap-3 rounded-md border p-3">
                    <Checkbox
                      id={`teams-capability-${option.value}`}
                      checked={formState.enabledCapabilities.includes(option.value)}
                      onChange={(event) =>
                        updateCheckboxGroup('enabledCapabilities', option.value, event.target.checked)
                      }
                    />
                    <div>
                      <div className="text-sm font-medium">{option.label}</div>
                      <div className="text-xs text-muted-foreground">{option.description}</div>
                    </div>
                  </label>
                ))}
              </div>

              <div className="space-y-3">
                <div className="text-sm font-medium">{t('integrations.teams.settings.section.notifications', { defaultValue: 'Notifications' })}</div>
                {TEAMS_NOTIFICATION_OPTIONS.map((option) => (
                  <div key={option.value} className="space-y-2 rounded-md border p-3">
                    <label className="flex items-start gap-3">
                      <Checkbox
                        id={`teams-notification-${option.value}`}
                        checked={formState.notificationCategories.includes(option.value)}
                        onChange={(event) =>
                          updateCheckboxGroup('notificationCategories', option.value, event.target.checked)
                        }
                      />
                      <div>
                        <div className="text-sm font-medium">{option.label}</div>
                        <div className="text-xs text-muted-foreground">{option.description}</div>
                      </div>
                    </label>
                    {formState.notificationCategories.includes(option.value) ? (
                      <div className="pl-7">
                        <div className="mb-1 text-xs text-muted-foreground">
                          {t('integrations.teams.settings.notifications.channel.label', { defaultValue: 'Delivery channel' })}
                        </div>
                        <CustomSelect
                          id={`notification-channel-select-${option.value.replace(/_/g, '-')}`}
                          options={TEAMS_NOTIFICATION_CHANNEL_OPTIONS}
                          value={formState.notificationChannels[option.value] ?? 'activity_feed'}
                          onValueChange={(value) =>
                            updateNotificationChannel(option.value, value as TeamsNotificationChannelValue)
                          }
                          size="sm"
                        />
                      </div>
                    ) : null}
                  </div>
                ))}
              </div>

              <div className="space-y-3">
                <div className="text-sm font-medium">{t('integrations.teams.settings.section.allowedActions', { defaultValue: 'Allowed actions' })}</div>
                {TEAMS_ALLOWED_ACTION_OPTIONS.map((option) => (
                  <label key={option.value} className="flex items-start gap-3 rounded-md border p-3">
                    <Checkbox
                      id={`teams-action-${option.value}`}
                      checked={formState.allowedActions.includes(option.value)}
                      onChange={(event) =>
                        updateCheckboxGroup('allowedActions', option.value, event.target.checked)
                      }
                    />
                    <div>
                      <div className="text-sm font-medium">{option.label}</div>
                      <div className="text-xs text-muted-foreground">{option.description}</div>
                    </div>
                  </label>
                ))}
              </div>
            </div>
          </div>

          <div className="flex flex-wrap gap-3">
            <Button id="teams-save-draft" onClick={() => void handleSave()} disabled={saving || !canPersist}>
              <Save className="mr-2 h-4 w-4" />
              {saving
                ? t('integrations.teams.settings.actions.saving', { defaultValue: 'Saving...' })
                : isActive
                  ? t('integrations.teams.settings.actions.saveChanges', { defaultValue: 'Save changes' })
                  : t('integrations.teams.settings.actions.saveDraft', { defaultValue: 'Save draft' })}
            </Button>
            <Button
              id="teams-activate"
              variant="secondary"
              onClick={() => void handleSave('active')}
              disabled={saving || !canActivate}
            >
              <CheckCircle2 className="mr-2 h-4 w-4" />
              {isActive
                ? t('integrations.teams.settings.actions.teamsActive', { defaultValue: 'Teams active' })
                : t('integrations.teams.settings.actions.activate', { defaultValue: 'Activate Teams' })}
            </Button>
            <Button
              id="teams-deactivate"
              variant="outline"
              onClick={() => void handleSave('not_configured')}
              disabled={saving || !canDeactivate}
            >
              {t('integrations.teams.settings.actions.deactivate', { defaultValue: 'Deactivate' })}
            </Button>
            <Button id="teams-reload" variant="outline" onClick={() => void load()} disabled={loading}>
              <RefreshCw className="mr-2 h-4 w-4" />
              {t('integrations.teams.settings.actions.reload', { defaultValue: 'Reload' })}
            </Button>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>{t('integrations.teams.settings.package.title', { defaultValue: 'Teams Package' })}</CardTitle>
          <CardDescription>
            {t('integrations.teams.settings.package.description', { defaultValue: 'Generate the app manifest and installation links for the selected Microsoft profile.' })}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {packageError ? (
            <Alert variant="destructive">
              <AlertTriangle className="h-4 w-4" />
              <AlertDescription>{packageError}</AlertDescription>
            </Alert>
          ) : null}

          <div className="flex flex-wrap gap-3">
            <Button
              id="teams-generate-package"
              onClick={() => void handlePackageRefresh()}
              disabled={packageLoading || !hasSavedPackageContext}
            >
              <Package className="mr-2 h-4 w-4" />
              {packageLoading
                ? t('integrations.teams.settings.package.generating', { defaultValue: 'Generating...' })
                : t('integrations.teams.settings.package.generate', { defaultValue: 'Generate package' })}
            </Button>
          </div>

          {packageStatus ? (
            <div className="space-y-4 rounded-md border p-4">
              <div className="grid gap-4 md:grid-cols-2">
                <GuidanceBlock
                  title={t('integrations.teams.settings.package.section', { defaultValue: 'Package' })}
                  items={[
                    { label: t('integrations.teams.settings.package.manifestVersion', { defaultValue: 'Manifest version' }), value: packageStatus.manifestVersion },
                    { label: t('integrations.teams.settings.package.packageVersion', { defaultValue: 'Package version' }), value: packageStatus.packageVersion },
                    { label: t('integrations.teams.settings.package.fileName', { defaultValue: 'File name' }), value: packageStatus.fileName },
                  ]}
                />
                <GuidanceBlock
                  title={t('integrations.teams.settings.package.appIds', { defaultValue: 'App IDs' })}
                  items={[
                    { label: t('integrations.teams.settings.package.appId', { defaultValue: 'App ID' }), value: packageStatus.appId },
                    { label: t('integrations.teams.settings.package.botId', { defaultValue: 'Bot ID' }), value: packageStatus.botId },
                    { label: t('integrations.teams.settings.package.webResource', { defaultValue: 'Web application resource' }), value: packageStatus.webApplicationInfo.resource },
                  ]}
                />
              </div>

              <div className="grid gap-4 md:grid-cols-2">
                <GuidanceBlock
                  title={t('integrations.teams.settings.package.validDomains', { defaultValue: 'Valid domains' })}
                  items={packageStatus.validDomains.map((value) => ({ label: value, value }))}
                />
                <GuidanceBlock
                  title={t('integrations.teams.settings.package.deepLinks', { defaultValue: 'Deep links' })}
                  items={[
                    { label: t('integrations.teams.settings.package.myWork', { defaultValue: 'My work' }), value: packageStatus.deepLinks.myWork },
                    { label: t('integrations.teams.settings.package.ticketTemplate', { defaultValue: 'Ticket template' }), value: packageStatus.deepLinks.ticketTemplate },
                    { label: t('integrations.teams.settings.package.projectTaskTemplate', { defaultValue: 'Project task template' }), value: packageStatus.deepLinks.projectTaskTemplate },
                  ]}
                />
              </div>

              <div className="flex flex-wrap gap-3">
                <Button
                  id="teams-download-zip"
                  variant="default"
                  onClick={() => void handleZipDownload()}
                  disabled={downloadLoading}
                >
                  <Download className="mr-2 h-4 w-4" />
                  {downloadLoading
                    ? t('integrations.teams.settings.package.downloading', { defaultValue: 'Downloading...' })
                    : t('integrations.teams.settings.package.downloadZip', { defaultValue: 'Download app package (.zip)' })}
                </Button>
                <Button id="teams-download-manifest" asChild variant="secondary">
                  <a href={`data:application/json;charset=utf-8,${encodeURIComponent(JSON.stringify(packageStatus.manifest, null, 2))}`} download={`${packageStatus.fileName.replace(/\.zip$/, '')}.json`}>
                    <Download className="mr-2 h-4 w-4" />
                    {t('integrations.teams.settings.package.downloadManifest', { defaultValue: 'Download manifest JSON' })}
                  </a>
                </Button>
                <Button id="teams-open-deeplink" asChild variant="outline">
                  <a href={packageStatus.deepLinks.myWork} target="_blank" rel="noreferrer">
                    <MessageSquareShare className="mr-2 h-4 w-4" />
                    {t('integrations.teams.settings.package.openDeeplink', { defaultValue: 'Open Teams deep link' })}
                  </a>
                </Button>
                <Button id="teams-open-base-url" asChild variant="outline">
                  <a href={packageStatus.baseUrl} target="_blank" rel="noreferrer">
                    <ArrowUpRight className="mr-2 h-4 w-4" />
                    {t('integrations.teams.settings.package.openBaseUrl', { defaultValue: 'Open PSA base URL' })}
                  </a>
                </Button>
              </div>
            </div>
          ) : null}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>{t('integrations.teams.settings.diagnostics.title', { defaultValue: 'Diagnostics & Test Message' })}</CardTitle>
          <CardDescription>
            {t('integrations.teams.settings.diagnostics.description', { defaultValue: 'Verify the Teams setup and send a proactive test message to your Teams bot conversation.' })}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {diagnosticsError ? (
            <Alert variant="destructive">
              <AlertTriangle className="h-4 w-4" />
              <AlertDescription>{diagnosticsError}</AlertDescription>
            </Alert>
          ) : null}

          <div className="flex flex-wrap gap-3">
            <Button
              id="teams-run-diagnostics"
              variant="secondary"
              onClick={() => void handleRunDiagnostics()}
              disabled={diagnosticsLoading || diagnosticsDisabled}
            >
              <RefreshCw className="mr-2 h-4 w-4" />
              {diagnosticsLoading
                ? t('integrations.teams.settings.diagnostics.running', { defaultValue: 'Running...' })
                : t('integrations.teams.settings.diagnostics.run', { defaultValue: 'Run diagnostics' })}
            </Button>
            <Button
              id="teams-send-test-message"
              onClick={() => void handleSendTestMessage()}
              disabled={testMessageLoading || diagnosticsDisabled}
            >
              <Send className="mr-2 h-4 w-4" />
              {testMessageLoading
                ? t('integrations.teams.settings.diagnostics.sending', { defaultValue: 'Sending...' })
                : t('integrations.teams.settings.diagnostics.sendTest', { defaultValue: 'Send test message' })}
            </Button>
          </div>

          {diagnosticsDisabled ? (
            <p className="text-sm text-muted-foreground">
              {t('integrations.teams.settings.diagnostics.disabled', { defaultValue: 'Diagnostics and test messages are available after the Teams integration is active.' })}
            </p>
          ) : null}

          {testMessageResult ? (
            <Alert variant={testMessageResult.status === 'failed' ? 'destructive' : 'default'}>
              {testMessageResult.status === 'sent' ? <CheckCircle2 className="h-4 w-4" /> : <AlertTriangle className="h-4 w-4" />}
              <AlertDescription>{getTestMessageResultText(testMessageResult, t)}</AlertDescription>
            </Alert>
          ) : null}

          {diagnosticsReport ? (
            <div className="space-y-4">
              <div className="flex items-center gap-3">
                <Badge variant={getDiagnosticsStatusBadge(diagnosticsReport.overallStatus, t).variant}>
                  {getDiagnosticsStatusBadge(diagnosticsReport.overallStatus, t).label}
                </Badge>
                <span className="text-sm text-muted-foreground">
                  {t('integrations.teams.settings.diagnostics.completedAt', { defaultValue: 'Completed {{time}}', time: formatDiagnosticsTimestamp(diagnosticsReport.createdAt) || diagnosticsReport.createdAt })}
                </span>
              </div>

              <div className="space-y-2">
                {diagnosticsReport.steps.map((step) => {
                  const badge = getDiagnosticsStatusBadge(step.status, t);
                  return (
                    <div key={step.id} className="flex items-start justify-between gap-4 rounded-md border bg-muted/10 p-3">
                      <div>
                        <div className="text-sm font-medium">{getDiagnosticsStepTitle(step, t)}</div>
                        <div className="mt-1 text-xs text-muted-foreground">{step.detail}</div>
                      </div>
                      <Badge variant={badge.variant}>{badge.label}</Badge>
                    </div>
                  );
                })}
              </div>

              {recentDeliveryData ? (
                <div className="grid gap-3 md:grid-cols-2">
                  <div className="rounded-md border bg-muted/10 p-3">
                    <div className="text-sm font-medium">{t('integrations.teams.settings.diagnostics.lastSuccess', { defaultValue: 'Last success' })}</div>
                    <div className="mt-1 text-xs text-muted-foreground">
                      {recentDeliveryData.lastSuccess?.createdAt
                        ? formatDiagnosticsTimestamp(recentDeliveryData.lastSuccess.createdAt) || recentDeliveryData.lastSuccess.createdAt
                        : t('integrations.teams.settings.diagnostics.noneRecorded', { defaultValue: 'None recorded' })}
                    </div>
                  </div>
                  <div className="rounded-md border bg-muted/10 p-3">
                    <div className="text-sm font-medium">{t('integrations.teams.settings.diagnostics.lastFailure', { defaultValue: 'Last failure' })}</div>
                    <div className="mt-1 text-xs text-muted-foreground">
                      {recentDeliveryData.lastFailure?.createdAt
                        ? `${formatDiagnosticsTimestamp(recentDeliveryData.lastFailure.createdAt) || recentDeliveryData.lastFailure.createdAt}${recentDeliveryData.lastFailure.errorMessage ? ` - ${recentDeliveryData.lastFailure.errorMessage}` : ''}`
                        : t('integrations.teams.settings.diagnostics.noneRecorded', { defaultValue: 'None recorded' })}
                    </div>
                  </div>
                </div>
              ) : null}

              {diagnosticsReport.recommendations.length > 0 ? (
                <div className="space-y-2">
                  <div className="text-sm font-medium">{t('integrations.teams.settings.diagnostics.recommendations', { defaultValue: 'Recommendations' })}</div>
                  <ul className="list-disc space-y-1 pl-5 text-sm text-muted-foreground">
                    {diagnosticsReport.recommendations.map((recommendation) => (
                      <li key={recommendation}>{getDiagnosticsRecommendationText(recommendation, t)}</li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </div>
          ) : null}

          <div id="teams-channel-diagnostics" className="space-y-4 border-t pt-4">
            <div className="space-y-1">
              <div className="text-sm font-medium">
                {t('integrations.teams.settings.diagnostics.channelReadiness.title', {
                  defaultValue: 'Channel readiness & test ticket card',
                })}
              </div>
              <p className="text-xs text-muted-foreground">
                {t('integrations.teams.settings.diagnostics.channelReadiness.description', {
                  defaultValue: 'Verify channel-bot configuration and Graph channel-discovery permissions, then send a test interactive ticket card to a Teams channel.',
                })}
              </p>
            </div>

            <div className="flex flex-wrap gap-3">
              <Button
                id="teams-check-channel-readiness"
                variant="secondary"
                onClick={() => void handleCheckChannelReadiness()}
                disabled={channelReadinessLoading || diagnosticsDisabled}
              >
                <ShieldCheck className="mr-2 h-4 w-4" />
                {channelReadinessLoading
                  ? t('integrations.teams.settings.diagnostics.channelReadiness.checking', { defaultValue: 'Checking...' })
                  : t('integrations.teams.settings.diagnostics.channelReadiness.check', { defaultValue: 'Check channel readiness' })}
              </Button>
              <Button
                id="teams-load-channels"
                variant="outline"
                onClick={() => void handleLoadDiagnosticChannels()}
                disabled={channelsLoading || diagnosticsDisabled}
              >
                <RefreshCw className="mr-2 h-4 w-4" />
                {channelsLoading
                  ? t('integrations.teams.settings.diagnostics.channelTest.loadingChannels', { defaultValue: 'Loading channels...' })
                  : channelDiscoveryResult
                    ? t('integrations.teams.settings.diagnostics.channelTest.refreshChannels', { defaultValue: 'Refresh channels' })
                    : t('integrations.teams.settings.diagnostics.channelTest.loadChannels', { defaultValue: 'Load channels' })}
              </Button>
            </div>

            {channelReadinessError ? (
              <Alert variant="destructive">
                <AlertTriangle className="h-4 w-4" />
                <AlertDescription>{channelReadinessError}</AlertDescription>
              </Alert>
            ) : null}

            {channelReadiness ? (
              <div id="teams-channel-readiness-result" className="space-y-3 rounded-md border bg-muted/10 p-3">
                <Alert
                  variant={
                    channelReadiness.status === 'ok'
                      ? 'default'
                      : channelReadiness.status === 'setup_required'
                        ? 'warning'
                        : 'destructive'
                  }
                >
                  {channelReadiness.status === 'ok' ? <CheckCircle2 className="h-4 w-4" /> : <AlertTriangle className="h-4 w-4" />}
                  <AlertDescription>{channelReadiness.message}</AlertDescription>
                </Alert>

                <div id="teams-channel-readiness-summary" className="flex flex-wrap gap-2">
                  <Badge variant={channelReadiness.checks.channelBotEnabled ? 'success' : 'warning'}>
                    {channelReadiness.checks.channelBotEnabled
                      ? t('integrations.teams.settings.diagnostics.channelReadiness.channelBotEnabled', {
                          defaultValue: 'Channel bot enabled',
                        })
                      : t('integrations.teams.settings.diagnostics.channelReadiness.channelBotDisabled', {
                          defaultValue: 'Channel bot disabled',
                        })}
                  </Badge>
                  <Badge variant={channelReadiness.checks.hasInstalledChannels ? 'success' : 'warning'}>
                    {channelReadiness.installedChannelCount > 0
                      ? t('integrations.teams.settings.diagnostics.channelReadiness.installedChannels', {
                          defaultValue: '{{count}} installed channels',
                          count: channelReadiness.installedChannelCount,
                        })
                      : t('integrations.teams.settings.diagnostics.channelReadiness.noInstalledChannels', {
                          defaultValue: 'No installed channels yet',
                        })}
                  </Badge>
                </div>

                {channelReadiness.permissions.length > 0 ? (
                  <div id="teams-channel-discovery-permissions" className="space-y-1.5">
                    <div className="text-xs font-medium text-muted-foreground">
                      {t('integrations.teams.settings.diagnostics.channelReadiness.permissionsTitle', {
                        defaultValue: 'Graph channel-discovery permissions',
                      })}
                    </div>
                    <ul className="space-y-1">
                      {channelReadiness.permissions.map((entry) => (
                        <li
                          key={entry.permission}
                          id={`teams-channel-permission-${permissionSlug(entry.permission)}`}
                          className="flex items-center justify-between gap-3 rounded-md border bg-background px-3 py-1.5"
                        >
                          <span className="font-mono text-xs">{entry.permission}</span>
                          <Badge variant={entry.granted ? 'success' : 'error'}>
                            {entry.granted
                              ? t('integrations.teams.settings.wizard.validate.permissionGranted', { defaultValue: 'Granted' })
                              : t('integrations.teams.settings.wizard.validate.permissionMissing', { defaultValue: 'Missing' })}
                          </Badge>
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}

                {channelReadiness.remediationMessages.length > 0 ? (
                  <div id="teams-channel-readiness-remediation" className="space-y-1">
                    <div className="text-xs font-medium text-muted-foreground">
                      {t('integrations.teams.settings.diagnostics.channelReadiness.remediationTitle', {
                        defaultValue: 'Next steps',
                      })}
                    </div>
                    <ul className="list-disc space-y-1 pl-5 text-xs text-muted-foreground">
                      {channelReadiness.remediationMessages.map((message) => (
                        <li key={message}>{message}</li>
                      ))}
                    </ul>
                  </div>
                ) : null}
              </div>
            ) : null}

            <div id="teams-test-channel-card-section" className="space-y-3 rounded-md border p-3">
              {channelDiscoveryError ? (
                <Alert id="teams-channel-discovery-error" variant="destructive">
                  <AlertTriangle className="h-4 w-4" />
                  <AlertDescription>{channelDiscoveryError}</AlertDescription>
                </Alert>
              ) : null}

              {channelDiscoveryResult?.status === 'missing_permissions' && channelDiscoveryResult.remediation ? (
                <Alert id="teams-channel-discovery-remediation" variant="warning">
                  <AlertTriangle className="h-4 w-4" />
                  <AlertDescription className="space-y-2">
                    <div>{channelDiscoveryResult.remediation.message}</div>
                    {channelDiscoveryResult.remediation.missingPermissions.length > 0 ? (
                      <div className="flex flex-wrap gap-1.5">
                        {channelDiscoveryResult.remediation.missingPermissions.map((permission) => (
                          <Badge key={permission} variant="warning">
                            {permission}
                          </Badge>
                        ))}
                      </div>
                    ) : null}
                  </AlertDescription>
                </Alert>
              ) : null}

              {channelDiscoveryResult && (channelDiscoveryResult.status === 'graph_error' || channelDiscoveryResult.status === 'profile_not_ready') && channelDiscoveryResult.errorMessage ? (
                <Alert id="teams-channel-discovery-error" variant="warning">
                  <AlertTriangle className="h-4 w-4" />
                  <AlertDescription>{channelDiscoveryResult.errorMessage}</AlertDescription>
                </Alert>
              ) : null}

              {channelDiscoveryResult && discoveredChannels.length === 0 ? (
                <p id="teams-test-channel-empty" className="text-xs text-muted-foreground">
                  {t('integrations.teams.settings.diagnostics.channelTest.empty', {
                    defaultValue: 'No Teams channels found yet. Install the AlgaPSA app in a team or grant Team.ReadBasic.All and Channel.ReadBasic.All permissions, then refresh channels.',
                  })}
                </p>
              ) : null}

              <div className="flex flex-wrap items-end gap-3">
                <div className="min-w-[14rem] flex-1 space-y-1.5">
                  <Label htmlFor="teams-test-channel-select">
                    {t('integrations.teams.settings.diagnostics.channelTest.channelLabel', {
                      defaultValue: 'Target Teams channel',
                    })}
                  </Label>
                  <CustomSelect
                    id="teams-test-channel-select"
                    options={testChannelSelectOptions}
                    value={selectedTestChannelId || undefined}
                    onValueChange={(value) => {
                      setSelectedTestChannelId(value);
                      setTestChannelCardResult(null);
                      setTestChannelCardError(null);
                    }}
                    placeholder={t('integrations.teams.settings.diagnostics.channelTest.channelPlaceholder', {
                      defaultValue: 'Select a Teams channel',
                    })}
                    disabled={diagnosticsDisabled || channelsLoading || discoveredChannels.length === 0}
                  />
                </div>
                <Button
                  id="teams-send-test-channel-card"
                  className="shrink-0 whitespace-nowrap"
                  onClick={() => void handleSendTestChannelCard(selectedTestChannel)}
                  disabled={diagnosticsDisabled || testChannelCardLoading || !selectedTestChannel}
                >
                  <Send className="mr-2 h-4 w-4 shrink-0" />
                  {testChannelCardLoading
                    ? t('integrations.teams.settings.diagnostics.channelTest.sending', { defaultValue: 'Sending...' })
                    : t('integrations.teams.settings.diagnostics.channelTest.sendButton', { defaultValue: 'Send test ticket card' })}
                </Button>
              </div>

              {selectedTestChannel ? (
                <div id="teams-test-channel-bot-status" className="flex flex-wrap items-center gap-2 text-xs">
                  {selectedTestChannel.botInstalled ? (
                    <Badge variant="success">
                      {t('integrations.teams.settings.diagnostics.channelTest.botInstalledBadge', {
                        defaultValue: 'Bot installed',
                      })}
                    </Badge>
                  ) : (
                    <div id="teams-test-channel-bot-not-installed" className="flex flex-wrap items-center gap-2 text-muted-foreground">
                      <Badge variant="warning">
                        {t('integrations.teams.settings.diagnostics.channelTest.notInstalledBadge', {
                          defaultValue: 'App not installed',
                        })}
                      </Badge>
                      <span>
                        {t('integrations.teams.settings.diagnostics.channelTest.notInstalledHint', {
                          defaultValue: 'Install the AlgaPSA Teams app in this team before posting proactive ticket cards to this channel.',
                        })}
                      </span>
                    </div>
                  )}
                </div>
              ) : null}

              {testChannelCardError ? (
                <Alert id="teams-test-channel-card-result" variant="destructive">
                  <AlertTriangle className="h-4 w-4" />
                  <AlertDescription>{testChannelCardError}</AlertDescription>
                </Alert>
              ) : null}

              {testChannelCardResult ? (
                <Alert
                  id="teams-test-channel-card-result"
                  variant={
                    testChannelCardResult.result.status === 'failed'
                      ? 'destructive'
                      : testChannelCardResult.result.status === 'skipped'
                        ? 'warning'
                        : 'default'
                  }
                >
                  {testChannelCardResult.result.status === 'sent' ? (
                    <CheckCircle2 className="h-4 w-4" />
                  ) : (
                    <AlertTriangle className="h-4 w-4" />
                  )}
                  <AlertDescription>
                    {getTestChannelCardResultText(testChannelCardResult.result, testChannelCardResult.channelName, t)}
                  </AlertDescription>
                </Alert>
              ) : null}
            </div>
          </div>
        </CardContent>
      </Card>

      {isActive ? (
        <>
          <TeamsDeliveryLogViewer />
          <TeamsAuditLogViewer />
          <TeamsTroubleshootingPanel />
        </>
      ) : null}
    </div>
  );
}
