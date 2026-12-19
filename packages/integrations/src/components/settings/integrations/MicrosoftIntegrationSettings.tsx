'use client';

import React from 'react';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Button } from '@alga-psa/ui/components/Button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { Skeleton } from '@alga-psa/ui/components/Skeleton';
import { useToast } from '@alga-psa/ui/hooks/use-toast';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { CALENDAR_SETUP_ENTRY_PATH, MAILBOX_SETUP_ENTRY_PATH } from '@alga-psa/types';
import { getMicrosoftPlatformAppServedConsumers } from '../../../lib/microsoftPlatformAppServed';
import {
  archiveMicrosoftProfile,
  getMicrosoftIntegrationStatus,
  listMicrosoftConsumerBindings,
  resetMicrosoftProvidersToDisconnected,
  runMicrosoftEmailIssuerBackfill,
  setDefaultMicrosoftProfile,
  setMicrosoftConsumerBinding,
} from '../../../actions/integrations/microsoftActions';
import { isMicrosoftConsumerEnterpriseEdition } from '../../../lib/microsoftConsumerVisibility';
import {
  getCapabilityDescriptors,
  getConsumerDescriptors,
  MicrosoftProfileFormDialog,
} from './MicrosoftProfileFormDialog';
import type { MicrosoftConsumerDescriptor, TranslateFn } from './MicrosoftProfileFormDialog';
import { resolveTeamsAvailability } from '../../../lib/teamsAvailabilityCore';
import { MicrosoftEmailSetupDialog } from './MicrosoftEmailSetupDialog';
import {
  formatMicrosoftEmailSetupFailure,
  useMicrosoftEmailSetupCallback,
  type MicrosoftEmailSetupCallbackResult,
} from './useMicrosoftEmailSetupCallback';
import { getMicrosoftEmailAdminConsentUrl } from '../../../actions/integrations/microsoftEmailSetupActions';
import {
  AlertTriangle,
  Archive,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  Pencil,
  Plus,
  RefreshCw,
  ShieldCheck,
  Star,
  WandSparkles,
} from 'lucide-react';

type MicrosoftIntegrationStatus = Awaited<ReturnType<typeof getMicrosoftIntegrationStatus>>;
type MicrosoftConsumerBindingsResult = Awaited<ReturnType<typeof listMicrosoftConsumerBindings>>;
type MicrosoftProfile = NonNullable<MicrosoftIntegrationStatus['profiles']>[number];
type MicrosoftConsumerBinding = NonNullable<MicrosoftConsumerBindingsResult['bindings']>[number];
type MicrosoftConsumerType = MicrosoftConsumerBinding['consumerType'];
type ProfileDialogMode = 'create' | 'edit';

function getReadinessMessages(profile: MicrosoftProfile, t: TranslateFn): string[] {
  const messages: string[] = [];

  if (profile.isArchived) {
    messages.push(t('integrations.microsoft.settings.readiness.archived', { defaultValue: 'Archived apps cannot be selected for Microsoft services.' }));
  }
  if (!profile.readiness.clientIdConfigured) {
    messages.push(t('integrations.microsoft.settings.readiness.clientIdMissing', { defaultValue: 'Add a client ID.' }));
  }
  if (!profile.readiness.clientSecretConfigured) {
    messages.push(t('integrations.microsoft.settings.readiness.clientSecretMissing', { defaultValue: 'Add a client secret.' }));
  }
  if (!profile.readiness.tenantIdConfigured) {
    messages.push(t('integrations.microsoft.settings.readiness.tenantIdMissing', { defaultValue: 'Add a Microsoft tenant ID.' }));
  }
  if (profile.emailAdminConsentRequired && !profile.emailAdminConsentGrantedAt) {
    messages.push(t('integrations.microsoft.settings.readiness.adminConsentPending', { defaultValue: 'Ask a Microsoft 365 administrator to approve access for Email.' }));
  }

  return messages;
}

function getProfileStatusBadge(profile: MicrosoftProfile, t: TranslateFn): {
  label: string;
  variant: 'success' | 'warning' | 'secondary';
} {
  if (profile.isArchived) {
    return { label: t('integrations.microsoft.settings.statusBadges.archived', { defaultValue: 'Archived' }), variant: 'secondary' };
  }

  if (profile.emailAdminConsentRequired && !profile.emailAdminConsentGrantedAt) {
    return {
      label: t('integrations.microsoft.settings.statusBadges.waitingForAdminApproval', { defaultValue: 'Waiting for admin approval' }),
      variant: 'warning',
    };
  }

  if (profile.readiness.ready) {
    return { label: t('integrations.microsoft.settings.statusBadges.ready', { defaultValue: 'Ready' }), variant: 'success' };
  }

  return { label: t('integrations.microsoft.settings.statusBadges.needsAttention', { defaultValue: 'Needs setup' }), variant: 'warning' };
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

type GuidanceItem = {
  label: string;
  value: string;
  /** Stable kebab-case suffix; when set the row gets a copy button (`microsoft-redirect-uri-<id>-copy`). */
  copyId?: string;
};

function GuidanceBlock({
  title,
  items,
  profileId,
  onCopy,
}: {
  title: string;
  items: GuidanceItem[];
  profileId: string;
  onCopy: (item: GuidanceItem) => void;
}) {
  const { t } = useTranslation('msp/integrations');
  return (
    <div className="space-y-2">
      <div className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{title}</div>
      <div className="space-y-2">
        {items.map((item) => (
          <div key={`${title}-${item.label}`} className="rounded-md border bg-muted/20 p-2">
            <div className="flex items-center justify-between gap-2">
              <div className="text-xs font-medium text-muted-foreground">{item.label}</div>
              {item.copyId && (
                <Button
                  id={`microsoft-redirect-uri-${item.copyId}-copy-${profileId}`}
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => onCopy(item)}
                >
                  {t('integrations.microsoft.settings.guidance.copy', { defaultValue: 'Copy' })}
                </Button>
              )}
            </div>
            <div
              id={item.copyId ? `microsoft-redirect-uri-${item.copyId}-${profileId}` : undefined}
              className="mt-1 break-all font-mono text-xs"
            >
              {item.value}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

function getVisibleProfileConsumers(
  profile: MicrosoftProfile,
  showTeamsUi: boolean,
  descriptors: MicrosoftConsumerDescriptor[]
): string[] {
  const labelByConsumerType = new Map(
    descriptors.map((descriptor) => [descriptor.consumerType, descriptor.consumerLabel])
  );
  const legacyConsumerTypeByLabel: Record<string, MicrosoftConsumerType> = {
    'MSP SSO': 'msp_sso',
    Email: 'email',
    Calendar: 'calendar',
    Teams: 'teams',
  };
  const visibleConsumers = showTeamsUi
    ? profile.consumers
    : profile.consumers.filter((consumer) => consumer !== 'Teams');

  return visibleConsumers.map((consumer) => {
    const consumerType = legacyConsumerTypeByLabel[consumer];
    return consumerType ? labelByConsumerType.get(consumerType) ?? consumer : consumer;
  });
}

function profileSupportsConsumer(
  profile: MicrosoftProfile | undefined,
  consumerType: MicrosoftConsumerType
): boolean {
  return Boolean(profile?.capabilities?.includes(consumerType));
}

function getBindingWarning(
  consumerLabel: string,
  consumerType: MicrosoftConsumerType,
  binding: MicrosoftConsumerBinding | undefined,
  profile: MicrosoftProfile | undefined,
  hasCapableProfiles: boolean,
  hasActiveProfiles: boolean,
  t: TranslateFn
): string | null {
  if (!binding || !binding.profileId) {
    if (!hasActiveProfiles) {
      return t('integrations.microsoft.settings.bindings.warningNoApps', { defaultValue: 'Create a Microsoft app, turn on {{consumer}}, then choose it here.', consumer: consumerLabel });
    }

    if (!hasCapableProfiles) {
      return t('integrations.microsoft.settings.bindings.warningNoCapable', { defaultValue: 'No app can handle {{consumer}} yet. Edit a Microsoft app and turn on {{consumer}}, then choose it here.', consumer: consumerLabel });
    }

    return t('integrations.microsoft.settings.bindings.warningNoBinding', { defaultValue: 'Choose a Microsoft app for {{consumer}}.', consumer: consumerLabel });
  }

  if (!profile) {
    return t('integrations.microsoft.settings.bindings.warningProfileMissing', { defaultValue: 'The selected Microsoft app is no longer available. Choose another app.', consumer: consumerLabel });
  }

  if (profile.isArchived) {
    return t('integrations.microsoft.settings.bindings.warningArchived', { defaultValue: '{{profile}} is archived. Choose an active Microsoft app.', consumer: consumerLabel, profile: profile.displayName });
  }

  if (!profileSupportsConsumer(profile, consumerType)) {
    return t('integrations.microsoft.settings.bindings.warningMissingCapability', {
      defaultValue: '{{profile}} is selected, but it cannot handle {{consumer}} yet. Edit the app and turn on {{consumer}}, or choose another app.',
      consumer: consumerLabel,
      profile: profile.displayName,
    });
  }

  if (!profile.readiness.ready) {
    return t('integrations.microsoft.settings.bindings.warningNotReady', { defaultValue: '{{profile}} is missing required setup. Open the app below and add the missing values before {{consumer}} can use it.', consumer: consumerLabel, profile: profile.displayName });
  }

  return null;
}

function getBindingSummary(
  consumerLabel: string,
  binding: MicrosoftConsumerBinding | undefined,
  profile: MicrosoftProfile | undefined,
  t: TranslateFn
): string {
  if (!binding || !binding.profileId) {
    return t('integrations.microsoft.settings.bindings.summaryNone', { defaultValue: 'No {{consumer}} app selected.', consumer: consumerLabel });
  }

  if (!profile) {
    return t('integrations.microsoft.settings.bindings.summaryUnavailable', { defaultValue: 'Selected app unavailable.', consumer: consumerLabel });
  }

  return t('integrations.microsoft.settings.bindings.summaryBound', { defaultValue: 'Current: {{profile}}.', consumer: consumerLabel, profile: profile.displayName });
}

function getGuidanceBlocks(
  status: MicrosoftIntegrationStatus | null,
  profile: MicrosoftProfile,
  showTeamsUi: boolean,
  t: TranslateFn
) {
  const teamsApplicationIdUri = showTeamsUi
    ? getTeamsApplicationIdUri(status?.baseUrl, profile.clientId)
    : null;
  const unavailable = t('integrations.microsoft.settings.guidance.unavailable', { defaultValue: 'Unavailable' });
  const notConfigured = t('integrations.microsoft.settings.guidance.notConfigured', { defaultValue: 'Not configured' });

  const blocks: Array<{ title: string; items: GuidanceItem[] }> = [
    {
      title: t('integrations.microsoft.settings.guidance.mspSsoTitle', { defaultValue: 'Staff sign-in' }),
      items: [
        { label: t('integrations.microsoft.settings.guidance.redirectUri', { defaultValue: 'Redirect URI' }), value: status?.redirectUris?.sso || unavailable, copyId: 'sso' },
        { label: t('integrations.microsoft.settings.guidance.scopes', { defaultValue: 'Scopes' }), value: (status?.scopes?.sso || []).join(', ') || unavailable },
      ],
    },
  ];

  if (isMicrosoftConsumerEnterpriseEdition()) {
    blocks.push(
      {
        title: t('integrations.microsoft.settings.guidance.emailTitle', { defaultValue: 'Email' }),
        items: [
          { label: t('integrations.microsoft.settings.guidance.emailRedirect', { defaultValue: 'Inbound email redirect URI' }), value: status?.redirectUris?.email || unavailable, copyId: 'email' },
          { label: t('integrations.microsoft.settings.guidance.emailSetupRedirect', { defaultValue: 'Email setup redirect URI' }), value: status?.redirectUris?.emailSetup || unavailable, copyId: 'email-setup' },
          { label: t('integrations.microsoft.settings.guidance.scopes', { defaultValue: 'Scopes' }), value: (status?.scopes?.email || []).join(', ') || unavailable },
        ],
      },
      {
        title: t('integrations.microsoft.settings.guidance.calendarTitle', { defaultValue: 'Calendar' }),
        items: [
          { label: t('integrations.microsoft.settings.guidance.calendarRedirect', { defaultValue: 'Calendar sync redirect URI' }), value: status?.redirectUris?.calendar || unavailable, copyId: 'calendar' },
          { label: t('integrations.microsoft.settings.guidance.scopes', { defaultValue: 'Scopes' }), value: (status?.scopes?.calendar || []).join(', ') || unavailable },
        ],
      }
    );
    blocks.push({
      title: t('integrations.microsoft.settings.guidance.entraTitle', { defaultValue: 'Entra Direct' }),
      items: [
        { label: t('integrations.microsoft.settings.guidance.redirectUri', { defaultValue: 'Redirect URI' }), value: status?.redirectUris?.entra || unavailable, copyId: 'entra' },
        { label: t('integrations.microsoft.settings.guidance.scopes', { defaultValue: 'Scopes' }), value: (status?.scopes?.entra || []).join(', ') || unavailable },
        { label: t('integrations.microsoft.settings.guidance.entraConsent', { defaultValue: 'Requirement' }), value: t('integrations.microsoft.settings.guidance.entraConsentValue', { defaultValue: 'Register this app as multitenant and grant admin consent in your partner Microsoft tenant.' }) },
      ],
    });
  }

  if (showTeamsUi) {
    blocks.push({
      title: t('integrations.microsoft.settings.guidance.teamsTitle', { defaultValue: 'Teams' }),
      items: [
        { label: t('integrations.microsoft.settings.guidance.teamsTabRedirect', { defaultValue: 'Personal tab redirect URI' }), value: status?.redirectUris?.teamsTab || unavailable, copyId: 'teams-tab' },
        { label: t('integrations.microsoft.settings.guidance.teamsBotRedirect', { defaultValue: 'Personal bot redirect URI' }), value: status?.redirectUris?.teamsBot || unavailable, copyId: 'teams-bot' },
        {
          label: t('integrations.microsoft.settings.guidance.teamsMessageRedirect', { defaultValue: 'Message extension redirect URI' }),
          value: status?.redirectUris?.teamsMessageExtension || unavailable,
          copyId: 'teams-message-extension',
        },
        { label: t('integrations.microsoft.settings.guidance.teamsScopes', { defaultValue: 'Teams scopes' }), value: (status?.scopes?.teams || []).join(', ') || unavailable },
        { label: t('integrations.microsoft.settings.guidance.applicationIdUri', { defaultValue: 'Application ID URI' }), value: teamsApplicationIdUri || t('integrations.microsoft.settings.guidance.requiresBaseUrl', { defaultValue: 'Requires base URL and client ID' }) },
      ],
    });
  }

  blocks.push({
    title: t('integrations.microsoft.settings.guidance.currentProfileTitle', { defaultValue: 'Saved app values' }),
    items: [
      { label: t('integrations.microsoft.settings.guidance.clientId', { defaultValue: 'Client ID' }), value: profile.clientId || notConfigured },
      { label: t('integrations.microsoft.settings.guidance.tenantId', { defaultValue: 'Microsoft tenant ID' }), value: profile.tenantId },
    ],
  });

  return blocks;
}

interface MicrosoftIntegrationSettingsProps {
  canUseTeams?: boolean;
  onStatusChange?: (status: MicrosoftIntegrationStatus) => void;
}

export function MicrosoftIntegrationSettings({
  canUseTeams = true,
  onStatusChange,
}: MicrosoftIntegrationSettingsProps) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const { t } = useTranslation('msp/integrations');
  const { toast } = useToast();
  const [loading, setLoading] = React.useState(true);
  const [resetting, setResetting] = React.useState(false);
  const [resetDialogOpen, setResetDialogOpen] = React.useState(false);
  const [settingDefaultId, setSettingDefaultId] = React.useState<string | null>(null);
  const [savingBindingConsumer, setSavingBindingConsumer] = React.useState<MicrosoftConsumerType | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [status, setStatus] = React.useState<MicrosoftIntegrationStatus | null>(null);
  const [bindings, setBindings] = React.useState<MicrosoftConsumerBinding[]>([]);
  const [dialogMode, setDialogMode] = React.useState<ProfileDialogMode | null>(null);
  const [editingProfile, setEditingProfile] = React.useState<MicrosoftProfile | null>(null);
  const [archiveTarget, setArchiveTarget] = React.useState<MicrosoftProfile | null>(null);
  const [isArchiving, setIsArchiving] = React.useState(false);
  const [advancedOpen, setAdvancedOpen] = React.useState(false);
  const advancedChoiceInitializedRef = React.useRef(false);
  const [emailSetupOpen, setEmailSetupOpen] = React.useState(false);
  const [setupFailure, setSetupFailure] = React.useState<string | null>(null);
  const handledSetupOutcomeRef = React.useRef(false);
  // Set only for a URL-driven (full-page) outcome; popup outcomes already show in-place.
  const pendingOutcomeScrollRef = React.useRef<'ok' | 'error' | null>(null);

  const isEnterpriseEdition = isMicrosoftConsumerEnterpriseEdition();
  const profiles = status?.success ? status.profiles ?? [] : [];
  const hasProfiles = profiles.length > 0;
  const activeProfiles = profiles.filter((profile) => !profile.isArchived);
  const emailSetup = status?.success ? status.emailSetup : undefined;
  const platformServesCalendar = getMicrosoftPlatformAppServedConsumers().includes('calendar');
  const profileById = React.useMemo(
    () => new Map(profiles.map((profile) => [profile.profileId, profile])),
    [profiles]
  );
  const bindingByConsumer = React.useMemo(
    () => new Map(bindings.map((binding) => [binding.consumerType, binding])),
    [bindings]
  );
  // The supplied app serves Calendar for this tenant only when the edition serves it AND Calendar is
  // not bound to a tenant-owned profile. emailSetup.profileId is the supplied-app profile whenever
  // emailSetup.source === 'platform' (server-derived; no client-id comparison in the browser). An
  // unbound Calendar counts as supplied: reconcile / consent-time binding attach it (PRD "Existing
  // platform profiles are reconciled").
  const calendarBindingProfileId = bindingByConsumer.get('calendar')?.profileId ?? null;
  const suppliedAppServesCalendar =
    platformServesCalendar &&
    emailSetup?.source === 'platform' &&
    (!calendarBindingProfileId || calendarBindingProfileId === emailSetup.profileId);
  const teamsAvailability = resolveTeamsAvailability({
    isEnterpriseEdition,
    requireTenantContext: false,
  });
  const showTeamsUi = canUseTeams && teamsAvailability.enabled;
  const consumerDescriptors = React.useMemo(
    () => getConsumerDescriptors(showTeamsUi, t),
    [showTeamsUi, t]
  );
  const capabilityDescriptors = React.useMemo(
    () => getCapabilityDescriptors(showTeamsUi, t),
    [showTeamsUi, t]
  );

  const capabilityListFormatter = React.useMemo(
    () => new Intl.ListFormat(undefined, { style: 'long', type: 'conjunction' }),
    []
  );

  const load = React.useCallback(async () => {
    setLoading(true);
    setError(null);

    // Never writes to microsoft_email_provider_config (the Teams settings page
    // shares this status action to build its profile picker); the same-client
    // issuer backfill runs only from the deliberate save/reconnect handler. The
    // status read reconciles a consented supplied-app profile (adds Calendar),
    // so the bindings are read AFTER it, not in parallel, to see that result.
    const statusResult = await getMicrosoftIntegrationStatus();
    const bindingsResult = await listMicrosoftConsumerBindings();

    setStatus(statusResult);
    onStatusChange?.(statusResult);

    if (statusResult.success && !advancedChoiceInitializedRef.current) {
      advancedChoiceInitializedRef.current = true;
      setAdvancedOpen(!isMicrosoftConsumerEnterpriseEdition() || statusResult.emailSetup?.source !== 'platform');
    }

    if (!statusResult.success) {
      setBindings([]);
      setError(statusResult.error || t('integrations.microsoft.settings.errors.loadStatus', { defaultValue: 'Failed to load Microsoft settings' }));
      setLoading(false);
      return;
    }

    if (!bindingsResult.success) {
      setBindings([]);
      setError(bindingsResult.error || t('integrations.microsoft.settings.errors.loadBindings', { defaultValue: 'Failed to load Microsoft bindings' }));
      setLoading(false);
      return;
    }

    setBindings(bindingsResult.bindings ?? []);
    setLoading(false);
  }, [onStatusChange, t]);

  React.useEffect(() => {
    void load();
  }, [load]);

  const getPendingEmailApprovalUrl = React.useCallback(async () => {
    if (!emailSetup?.profileId) {
      setError(t('integrations.microsoft.emailSetup.errors.pendingProfileMissing', {
        defaultValue: 'The pending Microsoft app could not be found.',
      }));
      return null;
    }

    const result = await getMicrosoftEmailAdminConsentUrl({ profileId: emailSetup.profileId });
    if (!result.success || !result.url) {
      setError(result.error || t('integrations.microsoft.emailSetup.errors.approvalLink', {
        defaultValue: 'Could not create the Microsoft approval link.',
      }));
      return null;
    }
    return result.url;
  }, [emailSetup?.profileId, t]);

  const approvePendingEmailSetup = React.useCallback(async () => {
    const url = await getPendingEmailApprovalUrl();
    if (!url) return;
    setSetupFailure(null);
    // Popup first so the outcome returns through postMessage; when it is
    // blocked, the full-page round trip lands back here via query params.
    const popup = window.open(url, 'microsoft-email-admin-consent', 'popup,width=520,height=680');
    if (!popup) {
      window.location.assign(url);
      return;
    }
    popup.focus?.();
  }, [getPendingEmailApprovalUrl]);

  const handleEmailSetupOutcome = React.useCallback((data: MicrosoftEmailSetupCallbackResult) => {
    if (data.success) {
      setSetupFailure(null);
      toast({
        title: t('integrations.microsoft.emailSetup.consent.confirmedTitle', { defaultValue: 'Administrator consent confirmed' }),
        description: t('integrations.microsoft.emailSetup.consent.confirmedDescription', { defaultValue: 'The Microsoft app is ready for mailbox authorization.' }),
      });
    } else {
      setSetupFailure(formatMicrosoftEmailSetupFailure(t, data));
    }
    void load();
  }, [load, t, toast]);
  // The dialog listens while it is open; this covers the Providers-card popup.
  useMicrosoftEmailSetupCallback(handleEmailSetupOutcome, !emailSetupOpen);

  // Full-page return (no opener): read the outcome once, strip it from the URL.
  React.useEffect(() => {
    const outcome = searchParams?.get('microsoft_email_setup');
    if (!outcome || handledSetupOutcomeRef.current) return;
    handledSetupOutcomeRef.current = true;
    pendingOutcomeScrollRef.current = outcome === 'ok' ? 'ok' : 'error';
    handleEmailSetupOutcome(
      outcome === 'ok'
        ? { success: true, stage: 'admin_consent' }
        : {
            success: false,
            errorCode: searchParams?.get('error_code') || undefined,
            // Query params are user-editable; accept only well-formed diagnostics.
            aadsts: /^\d{4,7}$/.test(searchParams?.get('aadsts') ?? '') ? searchParams?.get('aadsts') ?? undefined : undefined,
            correlationId: /^[0-9a-fA-F-]{8,64}$/.test(searchParams?.get('correlation_id') ?? '')
              ? searchParams?.get('correlation_id') ?? undefined
              : undefined,
          },
    );
    const remaining = new URLSearchParams(searchParams?.toString());
    ['microsoft_email_setup', 'error_code', 'aadsts', 'correlation_id'].forEach((key) => remaining.delete(key));
    const query = remaining.toString();
    const base = pathname ?? window.location.pathname;
    router.replace(query ? `${base}?${query}` : base);
  }, [handleEmailSetupOutcome, pathname, router, searchParams]);

  // Bring the URL-driven outcome into view once it has rendered.
  React.useEffect(() => {
    const pending = pendingOutcomeScrollRef.current;
    if (!pending) return;
    const target = document.getElementById(
      pending === 'error' ? 'microsoft-email-setup-failure' : 'microsoft-email-setup-ready',
    );
    if (!target) return;
    pendingOutcomeScrollRef.current = null;
    if (typeof target.scrollIntoView === 'function') {
      target.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }, [setupFailure, emailSetup?.state]);

  const copyGuidanceValue = React.useCallback(async (item: GuidanceItem) => {
    try {
      await navigator.clipboard.writeText(item.value);
      toast({
        title: t('integrations.microsoft.settings.guidance.copied', { defaultValue: 'Copied' }),
        description: item.label,
      });
    } catch {
      toast({
        title: t('integrations.microsoft.settings.guidance.copyFailed', { defaultValue: 'Could not copy' }),
        variant: 'destructive',
      });
    }
  }, [t, toast]);

  const copyPendingEmailApprovalLink = React.useCallback(async () => {
    const url = await getPendingEmailApprovalUrl();
    if (!url) return;
    await navigator.clipboard.writeText(url);
    toast({
      title: t('integrations.microsoft.emailSetup.copied', {
        defaultValue: 'Approval link copied',
        label: t('integrations.microsoft.emailSetup.consent.approvalLink', { defaultValue: 'Approval link' }),
      }),
    });
  }, [getPendingEmailApprovalUrl, t, toast]);

  const closeDialog = React.useCallback(() => {
    setDialogMode(null);
    setEditingProfile(null);
  }, []);

  const openCreateDialog = React.useCallback(() => {
    setDialogMode('create');
    setEditingProfile(null);
  }, []);

  const openEditDialog = React.useCallback((profile: MicrosoftProfile) => {
    setDialogMode('edit');
    setEditingProfile(profile);
  }, []);

  const handleProfileSaved = React.useCallback(async () => {
    setDialogMode(null);
    setEditingProfile(null);
    // Deliberate mutation, not a load side effect: the conservative same-client
    // issuer backfill pins legacy email providers to the app just saved. It is
    // best-effort here — a backfill failure must not fail the profile save.
    try {
      await runMicrosoftEmailIssuerBackfill();
    } catch (backfillErr) {
      console.warn('Microsoft email issuer backfill after profile save failed', backfillErr);
    }
    await load();
  }, [load]);

  const handleArchive = React.useCallback(async () => {
    if (!archiveTarget) {
      return;
    }

    try {
      setIsArchiving(true);

      const result = await archiveMicrosoftProfile(archiveTarget.profileId);
      if (!result.success) {
        const message = t('integrations.microsoft.settings.errors.archive', { defaultValue: 'Failed to archive Microsoft app' });
        setError(message);
        toast({
          title: t('integrations.microsoft.settings.toasts.archiveFailedTitle', { defaultValue: 'Unable to archive Microsoft app' }),
          description: message,
          variant: 'destructive',
        });
        return;
      }

      toast({
        title: t('integrations.microsoft.settings.toasts.archivedTitle', { defaultValue: 'Microsoft app archived' }),
        description: t('integrations.microsoft.settings.toasts.archivedDescription', { defaultValue: '{{name}} was archived successfully.', name: archiveTarget.displayName }),
      });
      setArchiveTarget(null);
      await load();
    } finally {
      setIsArchiving(false);
    }
  }, [archiveTarget, load, toast, t]);

  const handleSetDefault = React.useCallback(
    async (profile: MicrosoftProfile) => {
      try {
        setSettingDefaultId(profile.profileId);
        const result = await setDefaultMicrosoftProfile(profile.profileId);
        if (!result.success) {
          const message = t('integrations.microsoft.settings.errors.setDefault', { defaultValue: 'Failed to set default Microsoft app' });
          setError(message);
          toast({
            title: t('integrations.microsoft.settings.toasts.setDefaultFailedTitle', { defaultValue: 'Unable to set default app' }),
            description: message,
            variant: 'destructive',
          });
          return;
        }

        toast({
          title: t('integrations.microsoft.settings.toasts.defaultUpdatedTitle', { defaultValue: 'Default Microsoft app updated' }),
          description: t('integrations.microsoft.settings.toasts.defaultUpdatedDescription', { defaultValue: '{{name}} is now the default Microsoft app.', name: profile.displayName }),
        });
        await load();
      } finally {
        setSettingDefaultId(null);
      }
    },
    [load, toast, t]
  );

  const handleResetProviders = React.useCallback(async () => {
    try {
      setResetting(true);
      const result = await resetMicrosoftProvidersToDisconnected();
      if (!result.success) {
        const message = t('integrations.microsoft.settings.errors.resetProviders', { defaultValue: 'Failed to reset Microsoft providers' });
        setError(message);
        toast({
          title: t('integrations.microsoft.settings.toasts.resetFailedTitle', { defaultValue: 'Reset failed' }),
          description: message,
          variant: 'destructive',
        });
        return;
      }

      toast({
        title: t('integrations.microsoft.settings.toasts.resetTitle', { defaultValue: 'Microsoft providers reset' }),
        description: t('integrations.microsoft.settings.toasts.resetDescription', { defaultValue: 'Existing Outlook email and calendar connections now require re-authorization.' }),
      });
      setResetDialogOpen(false);
      await load();
    } finally {
      setResetting(false);
    }
  }, [load, toast, t]);

  const handleBindingChange = React.useCallback(
    async (consumer: MicrosoftConsumerDescriptor, profileId: string) => {
      if (!profileId) {
        return;
      }

      const currentBinding = bindingByConsumer.get(consumer.consumerType);
      if (currentBinding?.profileId === profileId) {
        return;
      }

      try {
        setSavingBindingConsumer(consumer.consumerType);
        const result = await setMicrosoftConsumerBinding({
          consumerType: consumer.consumerType,
          profileId,
        });

        if (!result.success) {
          const message = t('integrations.microsoft.settings.errors.updateBinding', { defaultValue: 'Failed to update Microsoft service choice' });
          setError(message);
          toast({
            title: t('integrations.microsoft.settings.toasts.bindingFailedTitle', { defaultValue: 'Unable to update {{consumer}} app choice', consumer: consumer.consumerLabel }),
            description: message,
            variant: 'destructive',
          });
          return;
        }

        const reconnectMessage = consumer.reconnectMessage
          ? ` ${consumer.reconnectMessage}`
          : '';
        const profileLabel = result.binding?.profileDisplayName || t('integrations.microsoft.settings.toasts.selectedProfile', { defaultValue: 'the selected app' });
        toast({
          title: t('integrations.microsoft.settings.toasts.bindingUpdatedTitle', { defaultValue: '{{consumer}} app choice updated', consumer: consumer.consumerLabel }),
          description: `${t('integrations.microsoft.settings.toasts.bindingUpdatedDescription', { defaultValue: '{{consumer}} now uses {{profile}}.', consumer: consumer.consumerLabel, profile: profileLabel })}${reconnectMessage}`,
        });
        await load();
      } finally {
        setSavingBindingConsumer(null);
      }
    },
    [bindingByConsumer, load, toast, t]
  );

  return (
    <>
      <Card id="microsoft-profile-manager">
        <CardHeader>
          <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
            <div className="space-y-2">
              <CardTitle>{t('integrations.microsoft.settings.title', { defaultValue: 'Microsoft' })}</CardTitle>
              <CardDescription>
                {emailSetup?.source === 'platform'
                  ? t('integrations.microsoft.settings.platform.description', { defaultValue: 'Connect Microsoft 365 with the application supplied by AlgaPSA. No Entra app registration is required.' })
                  : isEnterpriseEdition
                    ? t('integrations.microsoft.settings.descriptionEe', { defaultValue: "Manage your company's Microsoft app registrations for staff sign-in, Outlook email, calendar sync, and Teams." })
                  : t('integrations.microsoft.settings.descriptionCe', { defaultValue: "Manage your company's Microsoft app registrations for Outlook email." })}
              </CardDescription>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                id="microsoft-settings-refresh"
                type="button"
                variant="outline"
                onClick={() => void load()}
                disabled={loading}
              >
                <RefreshCw className="mr-2 h-4 w-4" />
                {t('integrations.microsoft.settings.actions.refresh', { defaultValue: 'Refresh' })}
              </Button>
              {emailSetup?.state !== 'ready' && emailSetup?.state !== 'pending_admin_consent' && (
                <Button
                  id="microsoft-settings-email-setup-button"
                  type="button"
                  onClick={() => setEmailSetupOpen(true)}
                  disabled={loading}
                >
                  <WandSparkles className="mr-2 h-4 w-4" />
                  {t('integrations.microsoft.emailSetup.action', { defaultValue: 'Set up Microsoft' })}
                </Button>
              )}
            </div>
          </div>
        </CardHeader>
        <CardContent className="space-y-6">
          {error && (
            <Alert variant="destructive">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}

          {setupFailure && (
            <Alert variant="destructive" id="microsoft-email-setup-failure">
              <AlertDescription>{setupFailure}</AlertDescription>
            </Alert>
          )}

          {emailSetup?.state === 'ready' && emailSetup.source === 'platform' && (
            <Alert variant="success" id="microsoft-email-setup-ready">
              <AlertDescription>
                <div className="font-medium">
                  {t('integrations.microsoft.settings.platform.suppliedTitle', { defaultValue: 'Microsoft is ready to connect' })}
                </div>
                <div className="text-sm text-muted-foreground">
                  {suppliedAppServesCalendar
                    ? t('integrations.microsoft.settings.platform.suppliedReadyDescriptionCalendar', { defaultValue: 'The Microsoft app supplied by AlgaPSA is approved. You can connect Outlook mailboxes and calendars with it.' })
                    : t('integrations.microsoft.settings.platform.readyDescription', { defaultValue: 'The Microsoft app is approved and ready for mailbox sign-in.' })}
                </div>
                <div className="mt-3 flex flex-wrap gap-2">
                  <Button
                    id="microsoft-platform-connect-email"
                    type="button"
                    onClick={() => router.push(MAILBOX_SETUP_ENTRY_PATH)}
                  >
                    {t('integrations.microsoft.settings.platform.connectAction', { defaultValue: 'Connect a mailbox →' })}
                  </Button>
                  {suppliedAppServesCalendar && (
                    <Button
                      id="microsoft-platform-connect-calendar"
                      type="button"
                      onClick={() => router.push(CALENDAR_SETUP_ENTRY_PATH)}
                    >
                      {t('integrations.microsoft.settings.platform.connectCalendarAction', { defaultValue: 'Connect a calendar →' })}
                    </Button>
                  )}
                  {suppliedAppServesCalendar && (
                    <Button
                      id="microsoft-platform-approve-calendar"
                      type="button"
                      variant="outline"
                      onClick={() => void approvePendingEmailSetup()}
                    >
                      <ExternalLink className="mr-2 h-4 w-4" />
                      {t('integrations.microsoft.settings.platform.approveCalendarAction', { defaultValue: 'Approve calendar access' })}
                    </Button>
                  )}
                </div>
                {suppliedAppServesCalendar && (
                  <div className="mt-2 text-xs text-muted-foreground">
                    {t('integrations.microsoft.settings.platform.approveCalendarHint', { defaultValue: 'Use "Approve calendar access" if your Microsoft administrator approved this app before calendar was included.' })}
                  </div>
                )}
              </AlertDescription>
            </Alert>
          )}

          {emailSetup?.state === 'ready' && emailSetup.source !== 'platform' && (
            <Alert variant="success" id="microsoft-email-setup-ready">
              <AlertDescription>
                <div className="font-medium">
                  {t('integrations.microsoft.settings.platform.title', { defaultValue: 'Microsoft email is ready to connect' })}
                </div>
                <div className="text-sm text-muted-foreground">
                  {t('integrations.microsoft.settings.platform.readyDescription', { defaultValue: 'The Microsoft app is approved and ready for mailbox sign-in.' })}
                </div>
                <Button
                  id="microsoft-platform-connect-email"
                  type="button"
                  className="mt-3"
                  onClick={() => router.push(MAILBOX_SETUP_ENTRY_PATH)}
                >
                  {t('integrations.microsoft.settings.platform.connectAction', { defaultValue: 'Connect a mailbox →' })}
                </Button>
              </AlertDescription>
            </Alert>
          )}

          {emailSetup?.state === 'pending_admin_consent' && (
            <Alert variant="warning">
              <AlertDescription>
                <div className="font-medium">
                  {t('integrations.microsoft.emailSetup.complete.waiting', { defaultValue: 'Waiting for admin approval' })}
                </div>
                <div className="text-sm text-muted-foreground">
                  {t('integrations.microsoft.emailSetup.complete.consentPending', { defaultValue: 'A Microsoft 365 administrator for your organization must approve access before mailboxes can connect.' })}
                </div>
                <div className="mt-3 flex flex-wrap gap-2">
                  <Button
                    id="microsoft-pending-approve-button"
                    type="button"
                    onClick={() => void approvePendingEmailSetup()}
                  >
                    <ExternalLink className="mr-2 h-4 w-4" />
                    {t('integrations.microsoft.emailSetup.actions.approve', { defaultValue: 'Approve in Microsoft' })}
                  </Button>
                  <Button
                    id="microsoft-pending-copy-approval-link-button"
                    type="button"
                    variant="outline"
                    onClick={() => void copyPendingEmailApprovalLink()}
                  >
                    {t('integrations.microsoft.emailSetup.actions.copyApprovalLink', { defaultValue: 'Copy approval link for your admin' })}
                  </Button>
                </div>
              </AlertDescription>
            </Alert>
          )}

          {isEnterpriseEdition && status !== null && (
            <Button
              id="microsoft-advanced-app-toggle"
              type="button"
              variant="ghost"
              className="h-auto w-full justify-start px-0 text-left"
              onClick={() => {
                advancedChoiceInitializedRef.current = true;
                setAdvancedOpen((current) => !current);
              }}
            >
              {advancedOpen ? <ChevronDown className="mr-2 h-4 w-4" /> : <ChevronRight className="mr-2 h-4 w-4" />}
              <span>
                <span className="block font-medium">
                  {t('integrations.microsoft.settings.advanced.title', { defaultValue: 'Manual Microsoft apps (advanced)' })}
                </span>
                <span className="block text-xs font-normal text-muted-foreground">
                  {t('integrations.microsoft.settings.advanced.description', { defaultValue: 'Create and manage Entra app registrations maintained by your organization.' })}
                </span>
              </span>
            </Button>
          )}

          {(!isEnterpriseEdition || (status !== null && advancedOpen)) && (
            <div id="microsoft-advanced-app-settings" className="space-y-6">
              {isEnterpriseEdition && emailSetup?.hosted && emailSetup.platformOffered && (
                <Alert variant="warning">
                  <AlertDescription>
                    {t('integrations.microsoft.settings.advanced.warning', { defaultValue: 'A custom Entra app is normally unnecessary on hosted AlgaPSA. Continue only when your organization deliberately requires its own application and credentials.' })}
                  </AlertDescription>
                </Alert>
              )}
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  id="microsoft-entra-console-link"
                  type="button"
                  variant="outline"
                  onClick={() => window.open('https://entra.microsoft.com/', '_blank')}
                >
                  <ExternalLink className="mr-2 h-4 w-4" />
                  {t('integrations.microsoft.settings.actions.entraLink', { defaultValue: 'Microsoft Entra' })}
                </Button>
                <Button id="microsoft-settings-add-profile" type="button" onClick={openCreateDialog} disabled={loading}>
                  <Plus className="mr-2 h-4 w-4" />
                  {t('integrations.microsoft.settings.actions.newProfile', { defaultValue: 'New app registration' })}
                </Button>
              </div>

          {isEnterpriseEdition && (
            <div className="rounded-lg border bg-muted/20 p-4">
              <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
                <div>
                  <div className="text-sm font-medium">{t('integrations.microsoft.settings.providerReconnect.title', { defaultValue: 'Reconnect Microsoft services' })}</div>
                  <div className="text-sm text-muted-foreground">
                    {t('integrations.microsoft.settings.providerReconnect.description', { defaultValue: 'Use after rotating Microsoft credentials or moving Outlook email/calendar to another Microsoft app.' })}
                  </div>
                </div>
                <Button
                  id="microsoft-settings-reset-providers"
                  type="button"
                  variant="destructive"
                  onClick={() => setResetDialogOpen(true)}
                  disabled={resetting}
                >
                  {resetting
                    ? t('integrations.microsoft.settings.actions.resetting', { defaultValue: 'Resetting…' })
                    : t('integrations.microsoft.settings.actions.disconnectProviders', { defaultValue: 'Disconnect Microsoft providers' })}
                </Button>
              </div>
            </div>
          )}

          <div className="overflow-hidden rounded-lg border bg-muted/10">
            <div className="space-y-1 p-4">
              <div className="text-sm font-medium">{t('integrations.microsoft.settings.consumerBindings.title', { defaultValue: 'Which Microsoft app each service uses' })}</div>
              <div className="text-sm text-muted-foreground">
                {isEnterpriseEdition
                  ? t('integrations.microsoft.settings.consumerBindings.descriptionEe', { defaultValue: 'Changing Outlook email will not change staff sign-in, Calendar, or Teams.' })
                  : t('integrations.microsoft.settings.consumerBindings.descriptionCe', { defaultValue: 'This does not affect Google sign-in.' })}
              </div>
            </div>
            <div className="divide-y divide-[rgb(var(--color-border-200))]">
              {consumerDescriptors.map((consumer) => {
                const binding = bindingByConsumer.get(consumer.consumerType);
                const boundProfile = binding?.profileId ? profileById.get(binding.profileId) : undefined;
                const activeBoundProfile =
                  boundProfile && !boundProfile.isArchived ? boundProfile : undefined;
                const capableProfiles = activeProfiles.filter((profile) => {
                  if (!profileSupportsConsumer(profile, consumer.consumerType)) return false;
                  return consumer.consumerType !== 'email' ||
                    !profile.emailAdminConsentRequired ||
                    Boolean(profile.emailAdminConsentGrantedAt);
                });
                const warning = getBindingWarning(
                  consumer.consumerLabel,
                  consumer.consumerType,
                  binding,
                  boundProfile,
                  capableProfiles.length > 0,
                  activeProfiles.length > 0,
                  t
                );
                const options = capableProfiles.map((profile) => ({
                  value: profile.profileId,
                  label: profile.displayName,
                }));

                return (
                  <div
                    key={consumer.consumerType}
                    id={`microsoft-consumer-binding-${consumer.consumerType}`}
                    className="grid gap-3 bg-[rgb(var(--color-card))] p-4 lg:grid-cols-[minmax(12rem,0.9fr)_minmax(16rem,1.1fr)_auto] lg:items-start"
                  >
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <div className="text-sm font-medium">{consumer.consumerLabel}</div>
                      </div>
                      <div className="text-sm text-muted-foreground">{consumer.description}</div>
                      {!warning && (
                        <div className="text-xs text-muted-foreground">
                          {getBindingSummary(consumer.consumerLabel, binding, boundProfile, t)}
                        </div>
                      )}
                    </div>

                    <CustomSelect
                      id={`microsoft-binding-select-${consumer.consumerType}`}
                      label={t('integrations.microsoft.settings.binding.boundProfileLabel', { defaultValue: 'Microsoft app' })}
                      options={options}
                      value={activeBoundProfile?.profileId ?? ''}
                      onValueChange={(profileId) => void handleBindingChange(consumer, profileId)}
                      placeholder={
                        capableProfiles.length > 0
                          ? t('integrations.microsoft.settings.binding.selectProfile', { defaultValue: 'Select an app' })
                          : activeProfiles.length > 0
                            ? t('integrations.microsoft.settings.binding.noCapablePlaceholder', { defaultValue: 'No enabled app' })
                            : t('integrations.microsoft.settings.binding.createFirst', { defaultValue: 'Create an app first' })
                      }
                      disabled={savingBindingConsumer === consumer.consumerType || capableProfiles.length === 0}
                    />

                    <div className="flex items-start lg:justify-end">
                      <Badge
                        variant={
                          warning ? 'warning' : binding?.profileId ? 'success' : 'secondary'
                        }
                      >
                        {savingBindingConsumer === consumer.consumerType
                          ? t('integrations.microsoft.settings.binding.saving', { defaultValue: 'Saving…' })
                          : warning
                            ? t('integrations.microsoft.settings.binding.needsAttention', { defaultValue: 'Needs setup' })
                            : binding?.profileId
                              ? t('integrations.microsoft.settings.binding.bound', { defaultValue: 'Bound' })
                              : t('integrations.microsoft.settings.binding.unbound', { defaultValue: 'Unbound' })}
                      </Badge>
                    </div>

                    {warning && (
                      <div className="lg:col-span-3">
                        <Alert variant="warning">
                          <AlertTriangle className="h-4 w-4" />
                          <AlertDescription>{warning}</AlertDescription>
                        </Alert>
                      </div>
                    )}

                    {consumer.consumerType === 'email' && (
                      <div className="lg:col-span-3">
                        <p className="text-xs text-muted-foreground">
                          {t('integrations.microsoft.settings.consumers.email.perProviderIssuerNote', {
                            defaultValue: 'Existing mailbox connections keep their current Microsoft app until they are reconnected. This choice applies to new mailbox connections.',
                          })}
                        </p>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>

          <div className="space-y-1">
            <div className="text-sm font-medium">
              {t('integrations.microsoft.settings.profileLibrary.title', { defaultValue: 'Microsoft app registrations' })}
            </div>
            <div className="text-sm text-muted-foreground">
              {t('integrations.microsoft.settings.profileLibrary.description', { defaultValue: 'Create or edit the Microsoft apps used by sign-in, Outlook, Calendar, and Teams.' })}
            </div>
          </div>

          {loading ? (
            <div className="space-y-3">
              <Skeleton className="h-28 w-full" />
              <Skeleton className="h-28 w-full" />
            </div>
          ) : !hasProfiles ? (
            <div className="rounded-xl border border-dashed p-8 text-center">
              <div className="text-lg font-semibold">{t('integrations.microsoft.settings.empty.title', { defaultValue: 'No Microsoft apps yet' })}</div>
              <div className="mt-2 text-sm text-muted-foreground">
                {isEnterpriseEdition
                  ? t('integrations.microsoft.settings.empty.descriptionEe', { defaultValue: 'Create a Microsoft app registration, then choose which services can use it.' })
                  : t('integrations.microsoft.settings.empty.descriptionCe', { defaultValue: 'Create a Microsoft app registration for Outlook email.' })}
              </div>
              <Button className="mt-4" id="microsoft-empty-state-create" type="button" onClick={openCreateDialog}>
                <Plus className="mr-2 h-4 w-4" />
                {t('integrations.microsoft.settings.empty.createButton', { defaultValue: 'Create Microsoft app' })}
              </Button>
            </div>
          ) : (
            <div className="space-y-4">
              {profiles.map((profile) => {
                const statusBadge = getProfileStatusBadge(profile, t);
                const readinessMessages = getReadinessMessages(profile, t);
                const visibleConsumers = getVisibleProfileConsumers(profile, showTeamsUi, consumerDescriptors);
                const enabledCapabilityLabels = capabilityDescriptors
                  .filter((capability) => profileSupportsConsumer(profile, capability.consumerType))
                  .map((capability) => capability.consumerLabel);

                return (
                  <div
                    key={profile.profileId}
                    id={`microsoft-profile-${profile.profileId}`}
                    className="rounded-lg border bg-[rgb(var(--color-card))]"
                  >
                    <div className="space-y-4 p-4">
                      <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
                        <div className="space-y-2">
                          <div className="flex flex-wrap items-center gap-2">
                            <div className="text-base font-semibold text-[rgb(var(--color-text-900))]">{profile.displayName}</div>
                            {profile.isDefault && (
                              <Badge variant="info">
                                <Star className="mr-1 h-3 w-3" />
                                {t('integrations.microsoft.settings.profileCard.defaultBadge', { defaultValue: 'Default' })}
                              </Badge>
                            )}
                            <Badge variant={statusBadge.variant}>{statusBadge.label}</Badge>
                          </div>
                          <div className="text-sm text-muted-foreground">
                            {t('integrations.microsoft.settings.profileCard.tenantIdLabel', { defaultValue: 'Microsoft tenant ID:' })} <span className="font-mono text-xs">{profile.tenantId}</span>
                          </div>
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <Button
                            id={`microsoft-profile-edit-${profile.profileId}`}
                            type="button"
                            variant="outline"
                            onClick={() => openEditDialog(profile)}
                          >
                            <Pencil className="mr-2 h-4 w-4" />
                            {t('integrations.microsoft.settings.profileCard.edit', { defaultValue: 'Edit' })}
                          </Button>
                          {!profile.isDefault && !profile.isArchived && (
                            <Button
                              id={`microsoft-profile-default-${profile.profileId}`}
                              type="button"
                              variant="outline"
                              onClick={() => void handleSetDefault(profile)}
                              disabled={settingDefaultId === profile.profileId}
                            >
                              <ShieldCheck className="mr-2 h-4 w-4" />
                              {settingDefaultId === profile.profileId
                                ? t('integrations.microsoft.settings.profileCard.updating', { defaultValue: 'Updating…' })
                                : t('integrations.microsoft.settings.profileCard.setDefault', { defaultValue: 'Set default' })}
                            </Button>
                          )}
                          {!profile.isArchived && (
                            <Button
                              id={`microsoft-profile-archive-${profile.profileId}`}
                              type="button"
                              variant="destructive"
                              onClick={() => setArchiveTarget(profile)}
                            >
                              <Archive className="mr-2 h-4 w-4" />
                              {t('integrations.microsoft.settings.profileCard.archive', { defaultValue: 'Archive' })}
                            </Button>
                          )}
                        </div>
                      </div>
                    </div>
                    <div className="space-y-4 px-4 pb-4">
                      <div
                        className={`grid gap-4 md:grid-cols-2 ${showTeamsUi ? 'xl:grid-cols-4' : 'xl:grid-cols-3'}`}
                      >
                        <div className="rounded-lg border bg-muted/10 p-3">
                          <div className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                            {t('integrations.microsoft.settings.profileCard.clientId', { defaultValue: 'Client ID' })}
                          </div>
                          <div className="mt-2 break-all font-mono text-xs">
                            {profile.clientId || t('integrations.microsoft.settings.guidance.notConfigured', { defaultValue: 'Not configured' })}
                          </div>
                        </div>
                        <div className="rounded-lg border bg-muted/10 p-3">
                          <div className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                            {t('integrations.microsoft.settings.profileCard.storedSecret', { defaultValue: 'Stored secret' })}
                          </div>
                          <div className="mt-2 font-mono text-xs">
                            {profile.clientSecretMasked || t('integrations.microsoft.settings.guidance.notConfigured', { defaultValue: 'Not configured' })}
                          </div>
                        </div>
                        <div className="rounded-lg border bg-muted/10 p-3">
                          <div className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                            {t('integrations.microsoft.settings.profileCard.activeBindings', { defaultValue: 'Used by' })}
                          </div>
                          <div className="mt-2 flex flex-wrap gap-2">
                            {visibleConsumers.length > 0 ? (
                              visibleConsumers.map((consumer) => (
                                <Badge key={`${profile.profileId}-${consumer}`} variant="outline">
                                  {consumer}
                                </Badge>
                              ))
                            ) : (
                              <span className="text-xs text-muted-foreground">{t('integrations.microsoft.settings.profileCard.noVisibleBindings', { defaultValue: 'Not used yet' })}</span>
                            )}
                          </div>
                        </div>
                        {showTeamsUi && (
                          <div className="rounded-lg border bg-muted/10 p-3">
                            <div className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                              {t('integrations.microsoft.settings.profileCard.teamsAppIdUri', { defaultValue: 'Teams application ID URI' })}
                            </div>
                            <div className="mt-2 break-all font-mono text-xs">
                              {getTeamsApplicationIdUri(status?.baseUrl, profile.clientId) ||
                                t('integrations.microsoft.settings.guidance.requiresBaseUrl', { defaultValue: 'Requires base URL and client ID' })}
                            </div>
                          </div>
                        )}
                      </div>

                      {readinessMessages.length > 0 ? (
                        <Alert variant={profile.isArchived ? 'default' : 'warning'}>
                          <AlertTriangle className="h-4 w-4" />
                          <AlertDescription>
                            <div className="font-medium">{t('integrations.microsoft.settings.profileCard.readinessTitle', { defaultValue: 'Setup needed' })}</div>
                            <ul className="mt-2 list-disc space-y-1 pl-5 text-sm">
                              {readinessMessages.map((message) => (
                                <li key={`${profile.profileId}-${message}`}>{message}</li>
                              ))}
                            </ul>
                          </AlertDescription>
                        </Alert>
                      ) : (
                        <Alert>
                          <CheckCircle2 className="h-4 w-4" />
                          <AlertDescription>
                            {enabledCapabilityLabels.length > 0
                              ? t('integrations.microsoft.settings.profileCard.ready', {
                                  defaultValue: 'This app is ready for {{capabilities}}.',
                                  capabilities: capabilityListFormatter.format(enabledCapabilityLabels),
                                })
                              : t('integrations.microsoft.settings.profileCard.readyNoCapabilities', {
                                  defaultValue: 'This app is ready, but no services are turned on for it yet.',
                                })}
                          </AlertDescription>
                        </Alert>
                      )}

                      <div className="rounded-lg border bg-muted/10 p-3">
                        <div className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                          {t('integrations.microsoft.settings.profileCard.enabledCapabilities', { defaultValue: 'Services this app can handle' })}
                        </div>
                        <div className="mt-2 flex flex-wrap gap-2">
                          {capabilityDescriptors
                            .filter((capability) => profileSupportsConsumer(profile, capability.consumerType))
                            .map((capability) => (
                              <Badge key={`${profile.profileId}-capability-${capability.consumerType}`} variant="outline">
                                {capability.consumerLabel}
                              </Badge>
                            ))}
                          {capabilityDescriptors.every((capability) => !profileSupportsConsumer(profile, capability.consumerType)) && (
                            <span className="text-xs text-muted-foreground">
                              {t('integrations.microsoft.settings.profileCard.noEnabledCapabilities', { defaultValue: 'No services turned on' })}
                            </span>
                          )}
                        </div>
                      </div>

                      <details className="rounded-lg border p-4">
                        <summary className="cursor-pointer text-sm font-medium">
                          {t('integrations.microsoft.settings.profileCard.guidanceSummary', { defaultValue: 'Values to copy into Microsoft Entra' })}
                        </summary>
                        <div className="mt-4 grid gap-4 lg:grid-cols-2">
                          {getGuidanceBlocks(status, profile, showTeamsUi, t).map((block) => (
                            <GuidanceBlock
                              key={`${profile.profileId}-${block.title}`}
                              title={block.title}
                              items={block.items}
                              profileId={profile.profileId}
                              onCopy={(item) => void copyGuidanceValue(item)}
                            />
                          ))}
                        </div>
                      </details>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
            </div>
          )}
        </CardContent>
      </Card>

      <MicrosoftProfileFormDialog
        open={dialogMode !== null}
        mode={dialogMode ?? 'create'}
        profile={editingProfile}
        initialTenantId={status?.config?.tenantId || 'common'}
        initialCapabilities={capabilityDescriptors
          .map((descriptor) => descriptor.consumerType)
          // Entra capability is a deliberate opt-in: the Azure app must be
          // configured for the Entra flow, so it is never pre-ticked here.
          .filter((consumerType) => consumerType !== 'entra')}
        initialSetAsDefault={!profiles.some((profile) => profile.isDefault && !profile.isArchived)}
        showTeamsUi={showTeamsUi}
        onOpenChange={(open) => {
          if (!open) closeDialog();
        }}
        onSaved={() => void handleProfileSaved()}
      />

      <MicrosoftEmailSetupDialog
        isOpen={emailSetupOpen}
        onClose={() => setEmailSetupOpen(false)}
        onCompleted={load}
      />

      <ConfirmationDialog
        id="microsoft-provider-disconnect-confirmation"
        isOpen={resetDialogOpen}
        onClose={() => setResetDialogOpen(false)}
        onConfirm={handleResetProviders}
        title={t('integrations.microsoft.settings.disconnectDialog.title', { defaultValue: 'Disconnect Microsoft providers?' })}
        message={t('integrations.microsoft.settings.disconnectDialog.message', {
          defaultValue: 'Existing Outlook email and calendar provider connections will be marked disconnected and must be re-authorized. Microsoft app registrations and service choices stay in place.',
        })}
        confirmLabel={
          resetting
            ? t('integrations.microsoft.settings.actions.resetting', { defaultValue: 'Resetting…' })
            : t('integrations.microsoft.settings.actions.disconnectProviders', { defaultValue: 'Disconnect Microsoft providers' })
        }
        cancelLabel={t('integrations.microsoft.settings.disconnectDialog.cancel', { defaultValue: 'Keep providers connected' })}
        isConfirming={resetting}
      />

      <ConfirmationDialog
        id="microsoft-profile-archive-confirmation"
        isOpen={archiveTarget !== null}
        onClose={() => setArchiveTarget(null)}
        onConfirm={handleArchive}
        title={t('integrations.microsoft.settings.archiveDialog.title', { defaultValue: 'Archive Microsoft app?' })}
        message={
          archiveTarget
            ? t('integrations.microsoft.settings.archiveDialog.message', { defaultValue: 'Archive {{name}}? Existing history stays intact. This app will no longer be available for new service choices.', name: archiveTarget.displayName })
            : ''
        }
        confirmLabel={isArchiving
          ? t('integrations.microsoft.settings.archiveDialog.archiving', { defaultValue: 'Archiving…' })
          : t('integrations.microsoft.settings.archiveDialog.confirm', { defaultValue: 'Archive app' })}
        cancelLabel={t('integrations.microsoft.settings.archiveDialog.cancel', { defaultValue: 'Keep app' })}
        isConfirming={isArchiving}
      />
    </>
  );
}
