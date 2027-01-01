'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowUpRight,
  Building2,
  CheckCircle2,
  CreditCard,
  ExternalLink,
  RefreshCw,
  ShieldCheck,
  Unplug,
} from 'lucide-react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import { Button } from '@alga-psa/ui/components/Button';
import { Badge, type BadgeVariant } from '@alga-psa/ui/components/Badge';
import { Alert, AlertDescription, AlertTitle } from '@alga-psa/ui/components/Alert';
import { CustomTabs, type TabContent } from '@alga-psa/ui/components/CustomTabs';
import { isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { ListPage } from '@alga-psa/ui/components/ListToolbar';
import {
  getAlgaPayConnectionStatusAction,
  initiateAlgaPayTransferAction,
  listAlgaPayMerchantMappingsAction,
  pollAlgaPayConnectionAction,
  reauthorizeAlgaPayConnectionAction,
  reconcileAlgaPayTransferAction,
  refreshAlgaPayConnectionAction,
  retryAlgaPayRemoteRevokeAction,
  revokeAlgaPayConnectionAction,
  setDefaultAlgaPayMerchantAction,
  startAlgaPayConnectionAction,
} from '../../../actions/algapayConnectionActions';
import {
  getAlgaPayOperationsOverviewAction,
  type AlgaPayStaffPermissionsSummary,
} from '../../../actions/algapayOperationsActions';
import type {
  AlgaPayApproval,
  AlgaPayConnectionView,
  AlgaPayMerchantMappingView,
} from '../../../services/algapay/connectionService';
import type { AlgaPayOperationsOverview } from '../../../services/algapay/operationsReadModel';
import {
  formatAlgaPayTimestamp,
  getKnownDegradedReasonKey,
  getKnownRequirementKey,
  getRemoteRevokeDetailKey,
  isAlgaPayActionFailure,
  isSafeExternalUrl,
  resolveAlgaPayActionError,
} from './algaPayFormatting';
import { AlgaPayOnboardingReviewCard } from './AlgaPayOnboardingReviewCard';
import { AlgaPayFeeScheduleCard } from './AlgaPayFeeScheduleCard';
import { AlgaPayMerchantSelectorCard } from './AlgaPayMerchantSelectorCard';
import { AlgaPayDisconnectDialog } from './AlgaPayDisconnectDialog';
import { AlgaPaySyncHealthBanner } from './AlgaPaySyncHealthBanner';
import { AlgaPayPaymentRefreshError } from './AlgaPayPaymentRefreshError';
import { AlgaPayCollectionsPanel } from './AlgaPayCollectionsPanel';
import { AlgaPayPayoutsPanel } from './AlgaPayPayoutsPanel';
import { AlgaPayReviewQueuePanel } from './AlgaPayReviewQueuePanel';

const POLL_INTERVAL_MS = 3000;
const MAX_AUTO_POLLS = 20;

const CAPABILITY_KEYS = [
  'ach_debit',
  'card',
  'autopay',
  'delegated_delivery',
  'pdf_transfer',
  'refunds',
] as const;

type CapabilityKey = (typeof CAPABILITY_KEYS)[number];

type ApprovalKind = 'onboarding' | 'reauthorize' | 'transfer';

interface ActiveApprovalState {
  approval: AlgaPayApproval;
  kind: ApprovalKind;
}

export type AlgaPayPaymentsSection = 'collections' | 'payouts' | 'review-queue' | 'connection';

export interface AlgaPayPaymentsTabProps {
  canManageConnection?: boolean;
  canRefund?: boolean;
  canWithdraw?: boolean;
  canResolveDiscrepancy?: boolean;
  initialSection?: AlgaPayPaymentsSection;
}

export function AlgaPayAccessDenied(): React.JSX.Element {
  const { t } = useTranslation('msp/billing');

  return (
    <Card id="algapay-payments-access-denied" role="alert">
      <CardHeader className="p-card">
        <CardTitle className="text-sm font-semibold text-[rgb(var(--color-text-800))]">
          {t('payments.states.accessDeniedTitle', { defaultValue: 'Access denied' })}
        </CardTitle>
        <CardDescription className="text-xs text-[rgb(var(--color-text-500))]">
          {t('payments.states.accessDeniedDescription', {
            defaultValue: 'You do not have permission to access AlgaPay payments.',
          })}
        </CardDescription>
      </CardHeader>
    </Card>
  );
}

function getStatusBadgeVariant(status: AlgaPayConnectionView['status']): BadgeVariant {
  switch (status) {
    case 'ready':
      return 'success';
    case 'pending_authorization':
    case 'pending_requirements':
      return 'warning';
    case 'restricted':
    case 'offline':
      return 'error';
    case 'disconnected':
      return 'default-muted';
  }
}

export default function AlgaPayPaymentsTab({
  canManageConnection = true,
  canRefund: propCanRefund,
  canWithdraw: propCanWithdraw,
  canResolveDiscrepancy: propCanResolveDiscrepancy,
  initialSection,
}: AlgaPayPaymentsTabProps = {}): React.JSX.Element {
  const { t, i18n } = useTranslation(['msp/billing', 'msp/billing-settings']);
  const locale = i18n?.resolvedLanguage || i18n?.language || undefined;
  const tRef = useRef(t);
  tRef.current = t;

  const [loading, setLoading] = useState(true);
  const [accessDenied, setAccessDenied] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [connection, setConnection] = useState<AlgaPayConnectionView | null>(null);
  const [mappings, setMappings] = useState<AlgaPayMerchantMappingView[]>([]);
  const [overview, setOverview] = useState<AlgaPayOperationsOverview | null>(null);
  const [serverPerms, setServerPerms] = useState<AlgaPayStaffPermissionsSummary | null>(null);
  const [operationsRefreshFailed, setOperationsRefreshFailed] = useState(false);
  const [operationsRefreshing, setOperationsRefreshing] = useState(false);
  const [activeSection, setActiveSection] = useState<AlgaPayPaymentsSection>(
    initialSection ?? (canManageConnection ? 'connection' : 'collections'),
  );
  const [actionErrorText, setActionErrorText] = useState<string | null>(null);
  const [noticeText, setNoticeText] = useState<string | null>(null);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [activeApproval, setActiveApproval] = useState<ActiveApprovalState | null>(null);
  const [isPolling, setIsPolling] = useState(false);
  const [disconnectOpen, setDisconnectOpen] = useState(false);

  const pollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pollAttemptsRef = useRef(0);
  const mountedRef = useRef(true);
  const operationsRequest = useRef(0);
  const operationsScope = useRef(0);

  const stopAutoPolling = useCallback(() => {
    if (pollTimerRef.current !== null) {
      clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
    pollAttemptsRef.current = 0;
    if (mountedRef.current) {
      setIsPolling(false);
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      operationsRequest.current++;
      operationsScope.current++;
      if (pollTimerRef.current !== null) {
        clearTimeout(pollTimerRef.current);
        pollTimerRef.current = null;
      }
    };
  }, []);

  const formatActionError = useCallback(
    (err: unknown): string =>
      resolveAlgaPayActionError(
        err,
        (key, options) => tRef.current(key, options),
        tRef.current('payments.errors.generic', {
          defaultValue: 'The AlgaPay action could not be completed. Please try again.',
        }),
      ),
    [],
  );

  const loadMappings = useCallback(async () => {
    try {
      const result = await listAlgaPayMerchantMappingsAction();
      if (!mountedRef.current) return;
      if (isActionPermissionError(result)) {
        setAccessDenied(true);
        return;
      }
      if (!isAlgaPayActionFailure(result)) {
        setMappings(result);
      }
    } catch {
      // Keep existing mapping snapshot if reload fails.
    }
  }, []);

  const loadOperations = useCallback(async (refreshPayouts = false) => {
    const request = ++operationsRequest.current;
    const scope = operationsScope.current;
    const current = () => mountedRef.current && operationsRequest.current === request;
    setOperationsRefreshing(true);
    try {
      const result = await getAlgaPayOperationsOverviewAction(
        refreshPayouts ? { refreshPayouts: true } : undefined,
      );
      if (!mountedRef.current || scope !== operationsScope.current) return null;
      if (isAlgaPayActionFailure(result)) {
        operationsRequest.current++;
        setOperationsRefreshing(false);
        setOperationsRefreshFailed(false);
        setOverview(null);
        setServerPerms(null);
        if (!canManageConnection && isActionPermissionError(result)) {
          setAccessDenied(true);
        } else if (!canManageConnection) {
          setActionErrorText(formatActionError(result));
        }
        return null;
      }
      if (!current()) return null;
      setOperationsRefreshFailed(false);
      setOverview(result.overview);
      setServerPerms(result.permissions);
      return result.overview;
    } catch {
      if (current()) setOperationsRefreshFailed(true);
      return null;
    } finally {
      if (current()) setOperationsRefreshing(false);
    }
  }, [canManageConnection, formatActionError]);

  const loadInitialState = useCallback(async () => {
    setLoading(true);
    setActionErrorText(null);
    setRefreshFailed(false);
    try {
      if (!canManageConnection) {
        const loadedOverview = await loadOperations(false);
        if (mountedRef.current && loadedOverview && !initialSection) {
          setActiveSection('collections');
        }
        return;
      }

      const [statusRes, mappingsRes, opsRes] = await Promise.all([
        getAlgaPayConnectionStatusAction(),
        listAlgaPayMerchantMappingsAction(),
        loadOperations(false),
      ]);
      if (!mountedRef.current) return;
      if (isActionPermissionError(statusRes) || isActionPermissionError(mappingsRes)) {
        setAccessDenied(true);
        return;
      }
      let loadedConn: AlgaPayConnectionView | null = null;
      if (isAlgaPayActionFailure(statusRes)) {
        setActionErrorText(formatActionError(statusRes));
      } else {
        loadedConn = statusRes;
        setConnection(statusRes);
      }
      if (!isAlgaPayActionFailure(mappingsRes)) {
        setMappings(mappingsRes);
      }
      if (opsRes) {
        if (
          !initialSection &&
          loadedConn?.status === 'ready' &&
          (opsRes.collections.length > 0 ||
            opsRes.payouts.length > 0 ||
            opsRes.reviewQueue.length > 0 ||
            opsRes.alerts.length > 0)
        ) {
          setActiveSection('collections');
        }
      }
    } catch (err) {
      if (mountedRef.current) {
        setActionErrorText(formatActionError(err));
      }
    } finally {
      if (mountedRef.current) {
        setLoading(false);
      }
    }
  }, [canManageConnection, formatActionError, initialSection, loadOperations]);

  useEffect(() => {
    void loadInitialState();
  }, [loadInitialState]);

  const executePollOnce = useCallback(
    async (connectionId?: string): Promise<AlgaPayConnectionView | null> => {
      const input = connectionId ? { connectionId } : {};
      const result = await pollAlgaPayConnectionAction(input);
      if (!mountedRef.current) return null;
      if (isActionPermissionError(result)) {
        stopAutoPolling();
        setAccessDenied(true);
        return null;
      }
      if (isAlgaPayActionFailure(result)) {
        stopAutoPolling();
        setActionErrorText(formatActionError(result));
        return null;
      }
      setConnection(result);
      setActionErrorText(null);
      setRefreshFailed(false);

      const stillWaitingForApproval =
        result.flow.state === 'awaiting_approval' || result.transferState === 'awaiting_approval';
      if (!stillWaitingForApproval) {
        stopAutoPolling();
        setActiveApproval(null);
        await loadMappings();
      }
      return result;
    },
    [formatActionError, loadMappings, stopAutoPolling],
  );

  const startAutoPolling = useCallback(
    (connectionId?: string) => {
      stopAutoPolling();
      pollAttemptsRef.current = 0;
      setIsPolling(true);

      const scheduleNext = () => {
        pollTimerRef.current = setTimeout(async () => {
          if (!mountedRef.current) return;
          pollAttemptsRef.current += 1;
          try {
            const view = await executePollOnce(connectionId);
            if (!mountedRef.current || !view) return;
            const stillWaiting =
              view.flow.state === 'awaiting_approval' || view.transferState === 'awaiting_approval';
            if (stillWaiting && pollAttemptsRef.current < MAX_AUTO_POLLS) {
              scheduleNext();
            } else {
              stopAutoPolling();
            }
          } catch (err) {
            if (mountedRef.current) {
              stopAutoPolling();
              setActionErrorText(formatActionError(err));
            }
          }
        }, POLL_INTERVAL_MS);
      };

      scheduleNext();
    },
    [executePollOnce, formatActionError, stopAutoPolling],
  );

  const handleStartOnboarding = useCallback(async () => {
    setBusyAction('start');
    setActionErrorText(null);
    setNoticeText(null);
    try {
      const result = await startAlgaPayConnectionAction();
      if (!mountedRef.current) return;
      if (isActionPermissionError(result)) {
        setAccessDenied(true);
        return;
      }
      if (isAlgaPayActionFailure(result)) {
        setActionErrorText(formatActionError(result));
        return;
      }

      const statusRes = await getAlgaPayConnectionStatusAction();
      if (!mountedRef.current) return;
      const updatedView = !isAlgaPayActionFailure(statusRes) ? statusRes : null;
      if (updatedView) {
        setConnection(updatedView);
      }
      await loadMappings();

      if (result.approval) {
        setActiveApproval({ approval: result.approval, kind: 'onboarding' });
        startAutoPolling(updatedView?.connectionId);
      } else {
        setActiveApproval(null);
        stopAutoPolling();
      }
    } catch (err) {
      if (mountedRef.current) {
        setActionErrorText(formatActionError(err));
      }
    } finally {
      if (mountedRef.current) {
        setBusyAction(null);
      }
    }
  }, [formatActionError, loadMappings, startAutoPolling, stopAutoPolling]);

  const handleManualPoll = useCallback(async () => {
    setBusyAction('poll');
    setActionErrorText(null);
    setNoticeText(null);
    try {
      await executePollOnce(connection?.connectionId);
    } catch (err) {
      if (mountedRef.current) {
        setActionErrorText(formatActionError(err));
      }
    } finally {
      if (mountedRef.current) {
        setBusyAction(null);
      }
    }
  }, [connection?.connectionId, executePollOnce, formatActionError]);

  const handleRefresh = useCallback(async () => {
    if (!connection) return;
    setBusyAction('refresh');
    setActionErrorText(null);
    setNoticeText(null);
    try {
      const result = await refreshAlgaPayConnectionAction({ connectionId: connection.connectionId });
      if (!mountedRef.current) return;
      if (isActionPermissionError(result)) {
        setAccessDenied(true);
        return;
      }
      if (isAlgaPayActionFailure(result)) {
        setRefreshFailed(true);
        setActionErrorText(formatActionError(result));
        return;
      }
      setRefreshFailed(false);
      setConnection(result);
      await loadMappings();
      setNoticeText(
        t('payments.notices.refreshed', { defaultValue: 'Connection status refreshed.' }),
      );
    } catch (err) {
      if (mountedRef.current) {
        setRefreshFailed(true);
        setActionErrorText(formatActionError(err));
      }
    } finally {
      if (mountedRef.current) {
        setBusyAction(null);
      }
    }
  }, [connection, formatActionError, loadMappings, t]);

  const handleReauthorize = useCallback(async () => {
    if (!connection) return;
    setBusyAction('reauthorize');
    setActionErrorText(null);
    setNoticeText(null);
    try {
      const result = await reauthorizeAlgaPayConnectionAction({
        connectionId: connection.connectionId,
      });
      if (!mountedRef.current) return;
      if (isActionPermissionError(result)) {
        setAccessDenied(true);
        return;
      }
      if (isAlgaPayActionFailure(result)) {
        setActionErrorText(formatActionError(result));
        return;
      }
      setActiveApproval({ approval: result.approval, kind: 'reauthorize' });
      const statusRes = await getAlgaPayConnectionStatusAction({
        connectionId: connection.connectionId,
      });
      if (mountedRef.current && !isAlgaPayActionFailure(statusRes) && statusRes) {
        setConnection(statusRes);
      }
      startAutoPolling(connection.connectionId);
    } catch (err) {
      if (mountedRef.current) {
        setActionErrorText(formatActionError(err));
      }
    } finally {
      if (mountedRef.current) {
        setBusyAction(null);
      }
    }
  }, [connection, formatActionError, startAutoPolling]);

  const handleInitiateTransfer = useCallback(
    async (reason: 'transfer' | 'writer_rotation') => {
      if (!connection) return;
      setBusyAction('transfer');
      setActionErrorText(null);
      setNoticeText(null);
      try {
        const result = await initiateAlgaPayTransferAction({
          connectionId: connection.connectionId,
          reason,
        });
        if (!mountedRef.current) return;
        if (isActionPermissionError(result)) {
          setAccessDenied(true);
          return;
        }
        if (isAlgaPayActionFailure(result)) {
          setActionErrorText(formatActionError(result));
          return;
        }
        setActiveApproval({ approval: result.approval, kind: 'transfer' });
        const statusRes = await getAlgaPayConnectionStatusAction({
          connectionId: connection.connectionId,
        });
        if (mountedRef.current && !isAlgaPayActionFailure(statusRes) && statusRes) {
          setConnection(statusRes);
        }
        startAutoPolling(connection.connectionId);
      } catch (err) {
        if (mountedRef.current) {
          setActionErrorText(formatActionError(err));
        }
      } finally {
        if (mountedRef.current) {
          setBusyAction(null);
        }
      }
    },
    [connection, formatActionError, startAutoPolling],
  );

  const handleReconcileTransfer = useCallback(async () => {
    if (!connection) return;
    setBusyAction('reconcile');
    setActionErrorText(null);
    setNoticeText(null);
    try {
      const result = await reconcileAlgaPayTransferAction({
        connectionId: connection.connectionId,
      });
      if (!mountedRef.current) return;
      if (isActionPermissionError(result)) {
        setAccessDenied(true);
        return;
      }
      if (isAlgaPayActionFailure(result)) {
        setActionErrorText(formatActionError(result));
        return;
      }
      stopAutoPolling();
      setActiveApproval(null);
      setRefreshFailed(false);
      setConnection(result.view);
      await loadMappings();
      setNoticeText(
        t('payments.notices.transferReconciled', {
          count: result.reconciledDelegationCount,
          defaultValue: 'Installation transfer reconciled. Outbound collection is unblocked.',
        }),
      );
    } catch (err) {
      if (mountedRef.current) {
        setActionErrorText(formatActionError(err));
      }
    } finally {
      if (mountedRef.current) {
        setBusyAction(null);
      }
    }
  }, [connection, formatActionError, loadMappings, stopAutoPolling, t]);

  const handleConfirmDisconnect = useCallback(async () => {
    if (!connection) return;
    setBusyAction('disconnect');
    setActionErrorText(null);
    setNoticeText(null);
    try {
      const result = await revokeAlgaPayConnectionAction({
        connectionId: connection.connectionId,
        confirm: true,
      });
      if (!mountedRef.current) return;
      if (isActionPermissionError(result)) {
        setDisconnectOpen(false);
        setAccessDenied(true);
        return;
      }
      if (isAlgaPayActionFailure(result)) {
        setDisconnectOpen(false);
        setActionErrorText(formatActionError(result));
        return;
      }
      stopAutoPolling();
      setActiveApproval(null);
      setDisconnectOpen(false);
      setConnection(result);
      await loadMappings();
    } catch (err) {
      if (mountedRef.current) {
        setDisconnectOpen(false);
        setActionErrorText(formatActionError(err));
      }
    } finally {
      if (mountedRef.current) {
        setBusyAction(null);
      }
    }
  }, [connection, formatActionError, loadMappings, stopAutoPolling]);

  const handleRetryRemoteRevoke = useCallback(async () => {
    if (!connection) return;
    setBusyAction('retry-revoke');
    setActionErrorText(null);
    setNoticeText(null);
    try {
      const result = await retryAlgaPayRemoteRevokeAction({
        connectionId: connection.connectionId,
      });
      if (!mountedRef.current) return;
      if (isActionPermissionError(result)) {
        setAccessDenied(true);
        return;
      }
      if (isAlgaPayActionFailure(result)) {
        setActionErrorText(formatActionError(result));
        return;
      }
      setConnection(result);
      await loadMappings();
      if (!result.remoteRevokePending) {
        setNoticeText(
          t('payments.notices.disconnectCompleted', {
            defaultValue: 'Disconnect confirmed and local credentials cleaned up.',
          }),
        );
      }
    } catch (err) {
      if (mountedRef.current) {
        setActionErrorText(formatActionError(err));
      }
    } finally {
      if (mountedRef.current) {
        setBusyAction(null);
      }
    }
  }, [connection, formatActionError, loadMappings, t]);

  const handleSelectDefaultMerchant = useCallback(
    async (mappingId: string) => {
      setBusyAction('set-default');
      setActionErrorText(null);
      setNoticeText(null);
      try {
        const result = await setDefaultAlgaPayMerchantAction({ mappingId });
        if (!mountedRef.current) return;
        if (isActionPermissionError(result)) {
          setAccessDenied(true);
          return;
        }
        if (isAlgaPayActionFailure(result)) {
          setActionErrorText(formatActionError(result));
          return;
        }
        await loadMappings();
        setNoticeText(
          t('payments.notices.defaultMerchantUpdated', {
            defaultValue: 'Default merchant updated for future obligations.',
          }),
        );
      } catch (err) {
        if (mountedRef.current) {
          setActionErrorText(formatActionError(err));
        }
      } finally {
        if (mountedRef.current) {
          setBusyAction(null);
        }
      }
    },
    [formatActionError, loadMappings, t],
  );

  const translateStatus = (status: AlgaPayConnectionView['status']): string => {
    switch (status) {
      case 'ready':
        return t('payments.status.ready', { defaultValue: 'Ready' });
      case 'pending_authorization':
        return t('payments.status.pendingAuthorization', { defaultValue: 'Pending authorization' });
      case 'pending_requirements':
        return t('payments.status.pendingRequirements', { defaultValue: 'Pending requirements' });
      case 'restricted':
        return t('payments.status.restricted', { defaultValue: 'Restricted' });
      case 'offline':
        return t('payments.status.offline', { defaultValue: 'Offline' });
      case 'disconnected':
        return t('payments.status.disconnected', { defaultValue: 'Disconnected' });
    }
  };

  const translateVerificationState = (state: string): string => {
    switch (state) {
      case 'unverified':
        return t('payments.verificationState.unverified', { defaultValue: 'Unverified' });
      case 'pending':
        return t('payments.verificationState.pending', { defaultValue: 'Pending verification' });
      case 'verified':
        return t('payments.verificationState.verified', { defaultValue: 'Verified' });
      case 'restricted':
        return t('payments.verificationState.restricted', { defaultValue: 'Restricted' });
      case 'rejected':
        return t('payments.verificationState.rejected', { defaultValue: 'Rejected' });
      default:
        return state;
    }
  };

  const translateCapability = (key: CapabilityKey): string => {
    switch (key) {
      case 'ach_debit':
        return t('payments.capabilities.achDebit', { defaultValue: 'Online ACH debit' });
      case 'card':
        return t('payments.capabilities.card', { defaultValue: 'Card payments' });
      case 'autopay':
        return t('payments.capabilities.autopay', { defaultValue: 'Autopay' });
      case 'delegated_delivery':
        return t('payments.capabilities.delegatedDelivery', { defaultValue: 'Delegated invoice delivery' });
      case 'pdf_transfer':
        return t('payments.capabilities.pdfTransfer', { defaultValue: 'Invoice PDF transfer' });
      case 'refunds':
        return t('payments.capabilities.refunds', { defaultValue: 'Refunds' });
    }
  };

  const translateDegradedReason = (reason: string | null): string | null => {
    if (!reason) return null;
    const knownKey = getKnownDegradedReasonKey(reason);
    if (!knownKey) return reason;
    switch (knownKey) {
      case 'stale_writer_generation':
        return t('payments.degradedReasons.stale_writer_generation', {
          defaultValue: 'This installation was superseded by a newer authorized writer.',
        });
      case 'credentials_rejected':
        return t('payments.degradedReasons.credentials_rejected', {
          defaultValue: 'AlgaPay rejected the stored credentials. Reauthorize the connection.',
        });
      case 'connection_revoked':
        return t('payments.degradedReasons.connection_revoked', {
          defaultValue: 'This connection was revoked at AlgaPay.',
        });
      case 'verification_required':
        return t('payments.degradedReasons.verification_required', {
          defaultValue: 'Additional merchant verification is required.',
        });
      case 'account_restricted':
        return t('payments.degradedReasons.account_restricted', {
          defaultValue: 'The merchant account is currently restricted.',
        });
      case 'compliance_hold':
        return t('payments.degradedReasons.compliance_hold', {
          defaultValue: 'The merchant account is under compliance review.',
        });
      case 'service_unavailable':
        return t('payments.degradedReasons.service_unavailable', {
          defaultValue: 'AlgaPay is temporarily unavailable.',
        });
      case 'network_error':
        return t('payments.degradedReasons.network_error', {
          defaultValue: 'Could not reach AlgaPay over the network.',
        });
      default:
        return reason;
    }
  };

  const translateRequirement = (req: string): string => {
    const knownKey = getKnownRequirementKey(req);
    if (!knownKey) return req;
    switch (knownKey) {
      case 'bank_account':
        return t('payments.requirements.bank_account', { defaultValue: 'Connect a settlement bank account' });
      case 'business_verification':
        return t('payments.requirements.business_verification', { defaultValue: 'Complete business verification' });
      case 'tax_id':
        return t('payments.requirements.tax_id', { defaultValue: 'Verify tax identification details' });
      case 'beneficial_owners':
        return t('payments.requirements.beneficial_owners', { defaultValue: 'Confirm beneficial owners' });
      case 'identity_document':
        return t('payments.requirements.identity_document', { defaultValue: 'Provide identity verification' });
      case 'terms_acceptance':
        return t('payments.requirements.terms_acceptance', { defaultValue: 'Accept updated merchant terms' });
      default:
        return req;
    }
  };

  const translateRevokeDetail = (detail: string | null): string => {
    const key = getRemoteRevokeDetailKey(detail);
    switch (key) {
      case 'remote_not_found':
        return t('payments.revokeDetails.remote_not_found', {
          defaultValue: 'AlgaPay did not recognize the connection identifier during disconnect verification.',
        });
      case 'remote_refused_connection_revoked':
        return t('payments.revokeDetails.remote_refused_connection_revoked', {
          defaultValue: 'AlgaPay refused access because the connection appears revoked, but did not return a signed confirmation.',
        });
      case 'credentials_missing':
        return t('payments.revokeDetails.credentials_missing', {
          defaultValue: 'Local credentials are missing, so this installation cannot verify remote revocation automatically.',
        });
      case 'refresh_failed':
      case 'refresh_unavailable':
        return t('payments.revokeDetails.refresh_failed', {
          defaultValue: 'Stored credentials could not be refreshed to confirm disconnect with AlgaPay.',
        });
      case 'transport_failure':
      case 'remote_unavailable':
        return t('payments.revokeDetails.transport_failure', {
          defaultValue: 'AlgaPay could not be reached while confirming the disconnect.',
        });
      case 'malformed_response':
        return t('payments.revokeDetails.malformed_response', {
          defaultValue: 'AlgaPay returned an unexpected response while verifying disconnect.',
        });
      case 'environment_mismatch':
      case 'connection_id_mismatch':
      case 'identity_mismatch':
        return t('payments.revokeDetails.identity_mismatch', {
          defaultValue: 'The remote disconnect response did not match this installation and tenant identity.',
        });
      case 'not_revoked':
      case 'invalid_revoked_at':
        return t('payments.revokeDetails.not_revoked', {
          defaultValue: 'AlgaPay did not confirm a revoked state with a valid revocation timestamp.',
        });
      case 'remote_conflict':
      case 'remote_rejected':
        return t('payments.revokeDetails.remote_rejected', {
          defaultValue: 'AlgaPay rejected the disconnect confirmation request.',
        });
      default:
        return t('payments.revokeDetails.unknown', {
          defaultValue: 'Remote disconnect could not be confirmed automatically. Reconcile directly in the Merchant Console before retrying.',
        });
    }
  };

  if (accessDenied) {
    return <AlgaPayAccessDenied />;
  }

  if (loading) {
    return (
      <div id="algapay-payments-loading" className="space-y-block" role="status" aria-busy="true">
        <div className="h-24 animate-pulse rounded-lg bg-[rgb(var(--color-border-100))]" />
        <div className="grid gap-block md:grid-cols-2">
          <div className="h-40 animate-pulse rounded-lg bg-[rgb(var(--color-border-100))]" />
          <div className="h-40 animate-pulse rounded-lg bg-[rgb(var(--color-border-100))]" />
        </div>
      </div>
    );
  }

  const busy = busyAction !== null;
  const isStale =
    refreshFailed ||
    connection?.status === 'offline' ||
    connection?.health === 'degraded' ||
    connection?.health === 'disconnected';
  const verificationUnderReview = connection?.status === 'pending_requirements'
    && connection.verificationState === 'pending' && connection.pendingRequirements.length === 0;
  const safeConsoleUrl = isSafeExternalUrl(connection?.consoleUrl) ? connection.consoleUrl : null;
  const formattedLastSync = formatAlgaPayTimestamp(connection?.lastSyncAt, locale);
  const formattedRevokedAt = formatAlgaPayTimestamp(connection?.revokedAt, locale);
  const formattedTermsAccepted = formatAlgaPayTimestamp(connection?.terms?.acceptedAt, locale);
  const showActiveApproval =
    activeApproval !== null && isSafeExternalUrl(activeApproval.approval.approvalUrl);

  const renderConsoleLink = (variant: 'button' | 'inline' = 'button') => {
    if (!safeConsoleUrl) return null;
    if (variant === 'inline') {
      return (
        <a
          id="algapay-open-console-link"
          href={safeConsoleUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-label text-xs font-medium text-[rgb(var(--color-primary-600))] hover:underline"
        >
          <span>{t('payments.actions.openMerchantConsole', { defaultValue: 'Open Merchant Console' })}</span>
          <ExternalLink className="h-3 w-3" />
        </a>
      );
    }
    return (
      <Button id="algapay-open-console-link" variant="outline" size="sm" asChild>
        <a href={safeConsoleUrl} target="_blank" rel="noopener noreferrer">
          <span>{t('payments.actions.openMerchantConsole', { defaultValue: 'Open Merchant Console' })}</span>
          <ExternalLink className="ms-label h-3.5 w-3.5" />
        </a>
      </Button>
    );
  };

  const effectiveCanRefund = serverPerms?.canRefund ?? propCanRefund ?? false;
  const effectiveCanWithdraw = serverPerms?.canWithdraw ?? propCanWithdraw ?? false;
  const effectiveCanResolveDiscrepancy =
    serverPerms?.canResolveDiscrepancy ?? propCanResolveDiscrepancy ?? canManageConnection;

  const connectionContent = canManageConnection ? (
    <div id="algapay-connection-section" className="space-y-block">
      {showActiveApproval && (
        <Alert id="algapay-approval-banner" variant="info">
          <AlertTitle>
            {activeApproval.kind === 'transfer'
              ? t('payments.approval.transferTitle', { defaultValue: 'Approve installation transfer in AlgaPay' })
              : activeApproval.kind === 'reauthorize'
                ? t('payments.approval.reauthorizeTitle', { defaultValue: 'Complete authorization in AlgaPay' })
                : t('payments.approval.onboardingTitle', { defaultValue: 'Complete hosted onboarding in AlgaPay' })}
          </AlertTitle>
          <AlertDescription className="mt-head space-y-head">
            <p className="text-sm text-[rgb(var(--color-text-700))]">
              {t('payments.approval.description', {
                defaultValue:
                  'Open the single-use AlgaPay approval link in a new tab to approve this connection. This screen checks for updates automatically.',
              })}
            </p>
            {formatAlgaPayTimestamp(activeApproval.approval.expiresAt, locale) && (
              <p className="text-xs text-[rgb(var(--color-text-500))]">
                {t('payments.approval.expiresAt', {
                  date: formatAlgaPayTimestamp(activeApproval.approval.expiresAt, locale),
                  defaultValue: 'Link expires {{date}}',
                })}
              </p>
            )}
            <div className="flex flex-wrap items-center gap-toolbar pt-label">
              <Button id="algapay-open-approval-link" size="sm" asChild>
                <a
                  href={activeApproval.approval.approvalUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  <span>
                    {t('payments.approval.openLink', { defaultValue: 'Open AlgaPay approval' })}
                  </span>
                  <ArrowUpRight className="ms-label h-3.5 w-3.5" />
                </a>
              </Button>
              <Button
                id="algapay-approval-check-status-btn"
                variant="outline"
                size="sm"
                onClick={() => void handleManualPoll()}
                disabled={busy}
              >
                <RefreshCw className={`me-label h-3.5 w-3.5 ${busyAction === 'poll' || isPolling ? 'animate-spin' : ''}`} />
                {activeApproval.kind === 'transfer'
                  ? t('payments.actions.checkTransferStatus', { defaultValue: 'Check transfer status' })
                  : t('payments.actions.checkStatus', { defaultValue: 'Check status' })}
              </Button>
            </div>
          </AlertDescription>
        </Alert>
      )}

      {/* Unconnected */}
      {connection === null && (
        <AlgaPayOnboardingReviewCard
          busy={busy}
          onStartOnboarding={() => void handleStartOnboarding()}
        />
      )}

      {/* Disconnected */}
      {connection?.status === 'disconnected' && (
        <div className="space-y-block">
          <Card id="algapay-connection-status-card">
            <CardHeader className="p-card pb-head">
              <div className="flex flex-wrap items-start justify-between gap-block">
                <div className="min-w-0 space-y-label">
                  <div className="flex flex-wrap items-center gap-toolbar">
                    <CardTitle className="flex items-center gap-toolbar text-sm font-semibold text-[rgb(var(--color-text-800))]">
                      <Unplug className="h-4 w-4 flex-shrink-0 text-[rgb(var(--color-primary-500))]" />
                      <span>
                        {connection.merchant?.displayName ||
                          t('payments.disconnected.title', { defaultValue: 'AlgaPay connection' })}
                      </span>
                    </CardTitle>
                    <Badge id="algapay-status-badge" variant={getStatusBadgeVariant('disconnected')} size="sm">
                      {translateStatus('disconnected')}
                    </Badge>
                  </div>
                  <CardDescription className="text-xs text-[rgb(var(--color-text-500))]">
                    {t('payments.disconnected.historyPreserved', {
                      defaultValue:
                        'New AlgaPay collection attempts are blocked. Existing financial history, invoices, and allocations are preserved.',
                    })}
                  </CardDescription>
                </div>
                {renderConsoleLink('button')}
              </div>
            </CardHeader>

            <CardContent className="p-card pt-0 space-y-head">
              <div className="flex flex-wrap items-center gap-x-toolbar gap-y-label text-xs text-[rgb(var(--color-text-500))]">
                {formattedRevokedAt && (
                  <span id="algapay-revoked-at">
                    {t('payments.meta.revokedAt', {
                      date: formattedRevokedAt,
                      defaultValue: 'Disconnected {{date}}',
                    })}
                  </span>
                )}
                {formattedRevokedAt && formattedLastSync && <span aria-hidden="true">&middot;</span>}
                <span id="algapay-last-sync-at">
                  {formattedLastSync
                    ? t('payments.meta.lastSync', {
                        date: formattedLastSync,
                        defaultValue: 'Last synced {{date}}',
                      })
                    : t('payments.meta.neverSynced', { defaultValue: 'Not synced yet' })}
                </span>
              </div>

              {connection.remoteRevokePending && (
                <Alert
                  id="algapay-remote-revoke-pending-alert"
                  variant={connection.remoteRevokeReason === 'needs_reconciliation' ? 'destructive' : 'warning'}
                >
                  <AlertTitle>
                    {connection.remoteRevokeReason === 'cleanup_pending'
                      ? t('payments.remoteRevoke.cleanupTitle', {
                          defaultValue: 'Disconnect confirmed — credential cleanup pending',
                        })
                      : connection.remoteRevokeReason === 'needs_reconciliation'
                        ? t('payments.remoteRevoke.reconciliationTitle', {
                            defaultValue: 'Remote disconnect needs reconciliation',
                          })
                        : t('payments.remoteRevoke.pendingTitle', {
                            defaultValue: 'Remote disconnect pending confirmation',
                          })}
                  </AlertTitle>
                  <AlertDescription className="mt-head space-y-head">
                    {connection.remoteRevokeReason === 'cleanup_pending' ? (
                      <p className="text-sm text-[rgb(var(--color-text-700))]">
                        {t('payments.remoteRevoke.cleanupBody', {
                          defaultValue:
                            'AlgaPay confirmed this connection is revoked. Finish removing the local credentials before reconnecting.',
                        })}
                      </p>
                    ) : connection.remoteRevokeReason === 'needs_reconciliation' ? (
                      <div className="space-y-label text-sm text-[rgb(var(--color-text-700))]">
                        <p>
                          {t('payments.remoteRevoke.reconciliationBody', {
                            defaultValue:
                              'Local access is blocked, but remote revocation at AlgaPay is unconfirmed. Reconnecting is blocked until disconnect is reconciled.',
                          })}
                        </p>
                        <p id="algapay-revoke-detail-copy" className="text-xs text-[rgb(var(--color-text-500))]">
                          {translateRevokeDetail(connection.remoteRevokeDetail)}
                        </p>
                        <p className="text-xs text-[rgb(var(--color-text-500))]">
                          {t('payments.remoteRevoke.reconciliationGuidance', {
                            defaultValue:
                              'Verify the connection status in the AlgaPay Merchant Console as an authorized administrator, then retry verification.',
                          })}
                        </p>
                      </div>
                    ) : (
                      <p className="text-sm text-[rgb(var(--color-text-700))]">
                        {t('payments.remoteRevoke.pendingBody', {
                          defaultValue:
                            'Local access is blocked while waiting for AlgaPay to confirm revocation. Reconnecting is blocked until disconnect completes.',
                        })}
                      </p>
                    )}

                    <div className="flex flex-wrap items-center gap-toolbar pt-label">
                      <Button
                        id="algapay-retry-revoke-btn"
                        size="sm"
                        onClick={() => void handleRetryRemoteRevoke()}
                        disabled={busy}
                      >
                        <RefreshCw className={`me-label h-3.5 w-3.5 ${busyAction === 'retry-revoke' ? 'animate-spin' : ''}`} />
                        {connection.remoteRevokeReason === 'cleanup_pending'
                          ? t('payments.remoteRevoke.finishCleanup', { defaultValue: 'Finish cleanup' })
                          : connection.remoteRevokeReason === 'needs_reconciliation'
                            ? t('payments.remoteRevoke.retryVerification', { defaultValue: 'Retry verification' })
                            : t('payments.remoteRevoke.retryDisconnect', { defaultValue: 'Retry disconnect' })}
                      </Button>
                    </div>
                  </AlertDescription>
                </Alert>
              )}

              {safeConsoleUrl && (
                <p className="text-xs text-[rgb(var(--color-text-400))]">
                  {t('payments.console.independentNote', {
                    defaultValue: 'The independent Merchant Console uses its own sign-in and access checks.',
                  })}
                </p>
              )}
            </CardContent>
          </Card>

          {!connection.remoteRevokePending && (
            <AlgaPayOnboardingReviewCard
              busy={busy}
              isReconnect
              onStartOnboarding={() => void handleStartOnboarding()}
            />
          )}
        </div>
      )}

      {/* Pending authorization */}
      {connection?.status === 'pending_authorization' && (
        <div className="space-y-block">
          <Card id="algapay-connection-status-card">
            <CardHeader className="p-card pb-head">
              <div className="flex flex-wrap items-start justify-between gap-block">
                <div className="min-w-0 space-y-label">
                  <div className="flex flex-wrap items-center gap-toolbar">
                    <CardTitle className="flex items-center gap-toolbar text-sm font-semibold text-[rgb(var(--color-text-800))]">
                      <CreditCard className="h-4 w-4 flex-shrink-0 text-[rgb(var(--color-primary-500))]" />
                      <span>
                        {t('payments.pendingAuthorization.title', { defaultValue: 'AlgaPay onboarding' })}
                      </span>
                    </CardTitle>
                    <Badge id="algapay-status-badge" variant={getStatusBadgeVariant('pending_authorization')} size="sm">
                      {translateStatus('pending_authorization')}
                    </Badge>
                  </div>
                  <CardDescription id="algapay-last-sync-at" className="text-xs text-[rgb(var(--color-text-500))]">
                    {formattedLastSync
                      ? t('payments.meta.lastSync', {
                          date: formattedLastSync,
                          defaultValue: 'Last synced {{date}}',
                        })
                      : t('payments.meta.neverSynced', { defaultValue: 'Not synced yet' })}
                  </CardDescription>
                </div>

                <div className="flex flex-wrap items-center gap-toolbar">
                  {connection.flow.state === 'awaiting_approval' && !showActiveApproval && (
                    <Button
                      id="algapay-check-status-btn"
                      variant="outline"
                      size="sm"
                      onClick={() => void handleManualPoll()}
                      disabled={busy}
                    >
                      <RefreshCw className={`me-label h-3.5 w-3.5 ${busyAction === 'poll' || isPolling ? 'animate-spin' : ''}`} />
                      {t('payments.actions.checkStatus', { defaultValue: 'Check status' })}
                    </Button>
                  )}
                  <Button
                    id="algapay-restart-onboarding-btn"
                    size="sm"
                    onClick={() => void handleStartOnboarding()}
                    disabled={busy}
                  >
                    {connection.flow.state === 'expired' || connection.flow.state === 'abandoned'
                      ? t('payments.actions.restartOnboarding', { defaultValue: 'Restart onboarding' })
                      : t('payments.actions.startNewOnboardingLink', { defaultValue: 'Generate new approval link' })}
                  </Button>
                </div>
              </div>
            </CardHeader>

            <CardContent className="p-card pt-0">
              {connection.flow.state === 'expired' ? (
                <Alert id="algapay-flow-expired-alert" variant="warning">
                  <AlertTitle>
                    {t('payments.pendingAuthorization.expiredTitle', { defaultValue: 'Onboarding link expired' })}
                  </AlertTitle>
                  <AlertDescription>
                    {t('payments.pendingAuthorization.expiredBody', {
                      defaultValue:
                        'The previous AlgaPay approval link expired before authorization completed. Restart onboarding to generate a fresh single-use link.',
                    })}
                  </AlertDescription>
                </Alert>
              ) : connection.flow.state === 'abandoned' ? (
                <Alert id="algapay-flow-abandoned-alert" variant="warning">
                  <AlertTitle>
                    {t('payments.pendingAuthorization.abandonedTitle', { defaultValue: 'Onboarding was cancelled' })}
                  </AlertTitle>
                  <AlertDescription>
                    {t('payments.pendingAuthorization.abandonedBody', {
                      defaultValue:
                        'The previous onboarding session was abandoned before approval. Restart onboarding whenever you are ready to connect.',
                    })}
                  </AlertDescription>
                </Alert>
              ) : (
                <Alert id="algapay-flow-awaiting-alert" variant="info">
                  <AlertTitle>
                    {t('payments.pendingAuthorization.awaitingTitle', { defaultValue: 'Awaiting merchant approval' })}
                  </AlertTitle>
                  <AlertDescription>
                    {t('payments.pendingAuthorization.awaitingBody', {
                      defaultValue:
                        'Finish approving the connection in AlgaPay, then select Check status to complete setup.',
                    })}
                    {formatAlgaPayTimestamp(connection.flow.expiresAt, locale) && (
                      <span className="mt-label block text-xs text-[rgb(var(--color-text-500))]">
                        {t('payments.approval.expiresAt', {
                          date: formatAlgaPayTimestamp(connection.flow.expiresAt, locale),
                          defaultValue: 'Link expires {{date}}',
                        })}
                      </span>
                    )}
                  </AlertDescription>
                </Alert>
              )}
            </CardContent>
          </Card>

          <AlgaPayOnboardingReviewCard
            busy={busy}
            onStartOnboarding={() => void handleStartOnboarding()}
          />
        </div>
      )}

      {/* Connected lifecycle states: pending_requirements, ready, restricted, offline */}
      {connection &&
        connection.status !== 'disconnected' &&
        connection.status !== 'pending_authorization' && (
          <div className="space-y-block">
            <Card id="algapay-connection-status-card">
              <CardHeader className="p-card pb-head">
                <div className="flex flex-wrap items-start justify-between gap-block">
                  <div className="min-w-0 space-y-label">
                    <div className="flex flex-wrap items-center gap-toolbar">
                      <CardTitle className="flex items-center gap-toolbar text-sm font-semibold text-[rgb(var(--color-text-800))] min-w-0">
                        <Building2 className="h-4 w-4 flex-shrink-0 text-[rgb(var(--color-primary-500))]" />
                        <span className="min-w-0 break-words">
                          {connection.merchant?.displayName ||
                            t('payments.merchants.unnamedMerchant', { defaultValue: 'Connected merchant' })}
                        </span>
                      </CardTitle>
                      <Badge id="algapay-status-badge" variant={getStatusBadgeVariant(connection.status)} size="sm">
                        {translateStatus(connection.status)}
                      </Badge>
                      {connection.verificationState && connection.status === 'pending_requirements' && (
                        <Badge id="algapay-verification-badge" variant="secondary" size="sm">
                          {translateVerificationState(connection.verificationState)}
                        </Badge>
                      )}
                      {isStale && (
                        <Badge id="algapay-connection-stale-badge" variant="warning" size="sm">
                          {t('payments.badges.stale', { defaultValue: 'Stale' })}
                        </Badge>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-x-toolbar gap-y-label text-xs text-[rgb(var(--color-text-500))]">
                      {connection.merchant?.country && (
                        <span id="algapay-merchant-country">{connection.merchant.country}</span>
                      )}
                      {connection.merchant && connection.merchant.supportedCurrencies.length > 0 && (
                        <>
                          {connection.merchant.country && <span aria-hidden="true">&middot;</span>}
                          <span id="algapay-merchant-currencies">
                            {t('payments.meta.supportedCurrencies', {
                              currencies: connection.merchant.supportedCurrencies.join(', '),
                              defaultValue: 'Currencies: {{currencies}}',
                            })}
                          </span>
                        </>
                      )}
                      <span aria-hidden="true">&middot;</span>
                      <span id="algapay-last-sync-at">
                        {formattedLastSync
                          ? t('payments.meta.lastSync', {
                              date: formattedLastSync,
                              defaultValue: 'Last synced {{date}}',
                            })
                          : t('payments.meta.neverSynced', { defaultValue: 'Not synced yet' })}
                      </span>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-toolbar">
                    <Button
                      id="algapay-refresh-status-btn"
                      variant="outline"
                      size="sm"
                      onClick={() => void handleRefresh()}
                      disabled={busy}
                    >
                      <RefreshCw className={`me-label h-3.5 w-3.5 ${busyAction === 'refresh' ? 'animate-spin' : ''}`} />
                      {t('payments.actions.refreshStatus', { defaultValue: 'Refresh status' })}
                    </Button>
                    {renderConsoleLink('button')}
                    <Button
                      id="algapay-disconnect-btn"
                      variant="outline"
                      size="sm"
                      onClick={() => setDisconnectOpen(true)}
                      disabled={busy}
                    >
                      <Unplug className="me-label h-3.5 w-3.5" />
                      {t('payments.actions.disconnect', { defaultValue: 'Disconnect' })}
                    </Button>
                  </div>
                </div>
              </CardHeader>

              <CardContent className="p-card pt-0 space-y-head">
                {/* Pending requirements alert */}
                {connection.status === 'pending_requirements' && (
                  <Alert id="algapay-pending-requirements-alert" variant="warning">
                    <AlertTitle>
                      {verificationUnderReview
                        ? t('payments.pendingRequirements.reviewTitle', { defaultValue: 'Verification under review' })
                        : t('payments.pendingRequirements.title', { defaultValue: 'Additional verification required' })}
                    </AlertTitle>
                    <AlertDescription className="mt-head space-y-head">
                      <p className="text-sm text-[rgb(var(--color-text-700))]">
                        {verificationUnderReview
                          ? t('payments.pendingRequirements.reviewDescription', {
                              defaultValue: 'AlgaPay is reviewing the verification submission. Refresh status to check for an update.',
                            })
                          : t('payments.pendingRequirements.description', {
                              defaultValue: 'Complete the remaining verification requirements in AlgaPay before payment collection can begin.',
                            })}
                      </p>
                      {connection.pendingRequirements.length > 0 && (
                        <ul
                          id="algapay-pending-requirements-list"
                          className="list-disc space-y-label pl-5 text-sm text-[rgb(var(--color-text-800))]"
                        >
                          {connection.pendingRequirements.map((requirement, index) => (
                            <li key={`req-${index}`}>{translateRequirement(requirement)}</li>
                          ))}
                        </ul>
                      )}
                      {!verificationUnderReview && (
                        <div className="flex flex-wrap items-center gap-toolbar pt-label">
                          <Button
                            id="algapay-resume-verification-btn"
                            size="sm"
                            onClick={() => void handleReauthorize()}
                            disabled={busy}
                          >
                            {t('payments.actions.resumeVerification', { defaultValue: 'Resume verification' })}
                            <ArrowUpRight className="ms-label h-3.5 w-3.5" />
                          </Button>
                        </div>
                      )}
                    </AlertDescription>
                  </Alert>
                )}

                {/* Restricted alert */}
                {connection.status === 'restricted' && (
                  <Alert id="algapay-restricted-alert" variant="destructive">
                    <AlertTitle>
                      {t('payments.restricted.title', { defaultValue: 'Merchant account restricted' })}
                    </AlertTitle>
                    <AlertDescription className="mt-head space-y-head">
                      <p className="text-sm text-[rgb(var(--color-text-700))]">
                        {translateDegradedReason(connection.degradedReason) ||
                          t('payments.restricted.description', {
                            defaultValue:
                              'New payment collection attempts are paused while this merchant connection is restricted.',
                          })}
                      </p>
                      {connection.pendingRequirements.length > 0 && (
                        <ul
                          id="algapay-restricted-requirements-list"
                          className="list-disc space-y-label pl-5 text-sm text-[rgb(var(--color-text-800))]"
                        >
                          {connection.pendingRequirements.map((requirement, index) => (
                            <li key={`restricted-req-${index}`}>{translateRequirement(requirement)}</li>
                          ))}
                        </ul>
                      )}
                      <div className="flex flex-wrap items-center gap-toolbar pt-label">
                        <Button
                          id="algapay-resolve-requirements-btn"
                          size="sm"
                          onClick={() => void handleReauthorize()}
                          disabled={busy}
                        >
                          {t('payments.actions.resolveRequirements', {
                            defaultValue: 'Reauthorize and resolve requirements',
                          })}
                          <ArrowUpRight className="ms-label h-3.5 w-3.5" />
                        </Button>
                      </div>
                    </AlertDescription>
                  </Alert>
                )}

                {/* Transfer / Fencing / Offline alerts */}
                {connection.transferState === 'reconciliation_pending' ? (
                  <Alert id="algapay-transfer-reconcile-alert" variant="warning">
                    <AlertTitle>
                      {t('payments.transfer.reconciliationPendingTitle', {
                        defaultValue: 'Transfer reconciliation required',
                      })}
                    </AlertTitle>
                    <AlertDescription className="mt-head space-y-head">
                      <p className="text-sm text-[rgb(var(--color-text-700))]">
                        {t('payments.transfer.reconciliationPendingBody', {
                          defaultValue:
                            'Installation transfer approval is complete. Reconcile existing payment requests from AlgaPay before allowing outbound writes.',
                        })}
                      </p>
                      <div className="pt-label">
                        <Button
                          id="algapay-reconcile-transfer-btn"
                          size="sm"
                          onClick={() => void handleReconcileTransfer()}
                          disabled={busy}
                        >
                          <CheckCircle2 className="me-label h-3.5 w-3.5" />
                          {busyAction === 'reconcile'
                            ? t('payments.actions.reconciling', { defaultValue: 'Reconciling...' })
                            : t('payments.actions.reconcileTransfer', { defaultValue: 'Reconcile transfer' })}
                        </Button>
                      </div>
                    </AlertDescription>
                  </Alert>
                ) : connection.transferState === 'awaiting_approval' ? (
                  <Alert id="algapay-transfer-awaiting-alert" variant="warning">
                    <AlertTitle>
                      {t('payments.transfer.awaitingApprovalTitle', {
                        defaultValue: 'Installation transfer awaiting approval',
                      })}
                    </AlertTitle>
                    <AlertDescription className="mt-head space-y-head">
                      <p className="text-sm text-[rgb(var(--color-text-700))]">
                        {t('payments.transfer.awaitingApprovalBody', {
                          defaultValue:
                            'Approve the installation transfer in AlgaPay, then check transfer status to proceed to reconciliation.',
                        })}
                      </p>
                      <div className="flex flex-wrap items-center gap-toolbar pt-label">
                        <Button
                          id="algapay-check-transfer-status-btn"
                          variant="outline"
                          size="sm"
                          onClick={() => void handleManualPoll()}
                          disabled={busy}
                        >
                          <RefreshCw className={`me-label h-3.5 w-3.5 ${busyAction === 'poll' || isPolling ? 'animate-spin' : ''}`} />
                          {t('payments.actions.checkTransferStatus', { defaultValue: 'Check transfer status' })}
                        </Button>
                        <Button
                          id="algapay-restart-transfer-btn"
                          size="sm"
                          onClick={() => void handleInitiateTransfer('transfer')}
                          disabled={busy}
                        >
                          {t('payments.actions.restartTransfer', { defaultValue: 'Restart transfer' })}
                        </Button>
                      </div>
                    </AlertDescription>
                  </Alert>
                ) : connection.writerFenced ? (
                  <Alert id="algapay-writer-fenced-alert" variant="destructive">
                    <AlertTitle>
                      {t('payments.offline.writerFencedTitle', {
                        defaultValue: 'Installation superseded by a newer writer',
                      })}
                    </AlertTitle>
                    <AlertDescription className="mt-head space-y-head">
                      <p className="text-sm text-[rgb(var(--color-text-700))]">
                        {t('payments.offline.writerFencedBody', {
                          defaultValue:
                            'This installation was fenced because a newer authorized writer is active for this merchant. Start writer rotation and reconcile existing references before publishing new requests.',
                        })}
                      </p>
                      <div className="pt-label">
                        <Button
                          id="algapay-initiate-transfer-btn"
                          size="sm"
                          onClick={() => void handleInitiateTransfer('writer_rotation')}
                          disabled={busy}
                        >
                          {t('payments.actions.startWriterRotation', {
                            defaultValue: 'Start transfer / writer rotation',
                          })}
                          <ArrowUpRight className="ms-label h-3.5 w-3.5" />
                        </Button>
                      </div>
                    </AlertDescription>
                  </Alert>
                ) : connection.status === 'offline' ? (
                  <Alert id="algapay-offline-alert" variant="destructive">
                    <AlertTitle>
                      {t('payments.offline.title', { defaultValue: 'AlgaPay connection is offline' })}
                    </AlertTitle>
                    <AlertDescription className="mt-head space-y-head">
                      <p className="text-sm text-[rgb(var(--color-text-700))]">
                        {translateDegradedReason(connection.degradedReason) ||
                          t('payments.offline.description', {
                            defaultValue:
                              'This installation cannot currently reach AlgaPay or its credentials need reauthorization. Displayed capabilities and fees are stale.',
                          })}
                      </p>
                      <div className="flex flex-wrap items-center gap-toolbar pt-label">
                        <Button
                          id="algapay-reauthorize-btn"
                          size="sm"
                          onClick={() => void handleReauthorize()}
                          disabled={busy}
                        >
                          {t('payments.actions.reauthorize', { defaultValue: 'Reauthorize connection' })}
                          <ArrowUpRight className="ms-label h-3.5 w-3.5" />
                        </Button>
                      </div>
                    </AlertDescription>
                  </Alert>
                ) : null}

                {refreshFailed && (
                  <Alert id="algapay-stale-snapshot-alert" variant="warning">
                    <AlertDescription className="flex items-center gap-toolbar text-xs">
                      <AlertTriangle className="h-4 w-4 flex-shrink-0" />
                      <span>
                        {t('payments.notices.staleSnapshot', {
                          defaultValue:
                            'The latest refresh failed. Showing the last synced capabilities and fee schedule as stale.',
                        })}
                      </span>
                    </AlertDescription>
                  </Alert>
                )}

                {safeConsoleUrl && (
                  <p className="text-xs text-[rgb(var(--color-text-400))]">
                    {t('payments.console.independentNote', {
                      defaultValue: 'The independent Merchant Console uses its own sign-in and access checks.',
                    })}
                  </p>
                )}
              </CardContent>
            </Card>

            {/* Details grid: Capabilities + Terms & Fee schedule */}
            <div className="grid grid-cols-1 gap-block md:grid-cols-2">
              <Card id="algapay-capabilities-card">
                <CardHeader className="p-card pb-head">
                  <div className="flex items-center justify-between gap-toolbar">
                    <CardTitle className="flex items-center gap-toolbar text-sm font-semibold text-[rgb(var(--color-text-800))] min-w-0">
                      <ShieldCheck className="h-4 w-4 flex-shrink-0 text-[rgb(var(--color-primary-500))]" />
                      <span className="break-words">
                        {t('payments.capabilities.title', { defaultValue: 'Enabled capabilities and terms' })}
                      </span>
                    </CardTitle>
                    {isStale && (
                      <Badge id="algapay-capabilities-stale-badge" variant="warning" size="sm">
                        {t('payments.badges.stale', { defaultValue: 'Stale' })}
                      </Badge>
                    )}
                  </div>
                </CardHeader>

                <CardContent className="p-card pt-label space-y-head">
                  <div className="space-y-label text-sm">
                    {CAPABILITY_KEYS.map((key) => {
                      const enabled = Boolean(connection.enabledCapabilities[key]);
                      return (
                        <div key={key} className="flex items-center justify-between gap-toolbar">
                          <span className="min-w-0 break-words text-[rgb(var(--color-text-700))]">
                            {translateCapability(key)}
                          </span>
                          <Badge
                            variant={enabled ? 'success' : 'default-muted'}
                            size="sm"
                            className="flex-shrink-0"
                          >
                            {enabled
                              ? t('payments.capabilities.enabled', { defaultValue: 'Enabled' })
                              : t('payments.capabilities.disabled', { defaultValue: 'Disabled' })}
                          </Badge>
                        </div>
                      );
                    })}
                  </div>

                  {connection.terms && (
                    <div className="border-t border-[rgb(var(--color-border-100))] pt-head text-xs text-[rgb(var(--color-text-500))] flex flex-wrap items-center gap-x-toolbar gap-y-label">
                      <span id="algapay-terms-version">
                        {t('payments.terms.version', {
                          version: connection.terms.version,
                          defaultValue: 'Terms {{version}}',
                        })}
                      </span>
                      {formattedTermsAccepted && (
                        <>
                          <span aria-hidden="true">&middot;</span>
                          <span id="algapay-terms-accepted-at">
                            {t('payments.terms.acceptedAt', {
                              date: formattedTermsAccepted,
                              defaultValue: 'Accepted {{date}}',
                            })}
                          </span>
                        </>
                      )}
                    </div>
                  )}
                </CardContent>
              </Card>

              <AlgaPayFeeScheduleCard
                feeSchedule={connection.feeSchedule}
                isStale={isStale}
                locale={locale}
              />
            </div>

            {/* Default merchant selector */}
            <AlgaPayMerchantSelectorCard
              mappings={mappings}
              busy={busy}
              onSelectDefault={(mappingId) => void handleSelectDefaultMerchant(mappingId)}
            />
          </div>
        )}

      <AlgaPayDisconnectDialog
        isOpen={disconnectOpen}
        merchantName={connection?.merchant?.displayName ?? null}
        busy={busyAction === 'disconnect'}
        onClose={() => setDisconnectOpen(false)}
        onConfirm={() => void handleConfirmDisconnect()}
      />
    </div>
  ) : null;

  const showOperationsTabs = overview !== null || !canManageConnection;
  const showSyncHealthBanner =
    overview !== null &&
    (overview.hasConnection ||
      overview.collections.length > 0 ||
      overview.payouts.length > 0 ||
      overview.reviewQueue.length > 0 ||
      overview.alerts.length > 0);

  const subTabs: TabContent[] = [];
  if (overview) {
    subTabs.push({
      id: 'collections',
      label: t('payments.tabs.collections', { defaultValue: 'Collections' }),
      content: (
        <AlgaPayCollectionsPanel
          collections={overview.collections}
          feeSummary={overview.feeSummary}
          summaryCounts={overview.summaryCounts}
          canRefund={effectiveCanRefund}
          canWithdraw={effectiveCanWithdraw}
          locale={locale}
          paymentRefreshFailed={operationsRefreshFailed}
          paymentRefreshing={operationsRefreshing}
          onActionCompleted={() => void loadOperations(false)}
        />
      ),
    });
    subTabs.push({
      id: 'payouts',
      label: t('payments.tabs.payouts', { defaultValue: 'Payouts' }),
      content: (
        <AlgaPayPayoutsPanel
          payouts={overview.payouts}
          locale={locale}
          refreshing={operationsRefreshing}
          onRefreshPayouts={() => void loadOperations(true)}
        />
      ),
    });
    subTabs.push({
      id: 'review-queue',
      label: (
        <span className="inline-flex items-center gap-label">
          <span>{t('payments.tabs.reviewQueue', { defaultValue: 'Review queue' })}</span>
          {overview.summaryCounts.openDiscrepancies > 0 ? (
            <Badge variant="error" size="sm">
              {overview.summaryCounts.openDiscrepancies}
            </Badge>
          ) : null}
        </span>
      ),
      content: (
        <AlgaPayReviewQueuePanel
          items={overview.reviewQueue}
          canResolveDiscrepancy={effectiveCanResolveDiscrepancy}
          locale={locale}
          onResolved={() => void loadOperations(false)}
        />
      ),
    });
  }
  if (canManageConnection && connectionContent) {
    subTabs.push({
      id: 'connection',
      label: t('payments.tabs.connection', { defaultValue: 'Connection' }),
      content: connectionContent,
    });
  }

  return (
    <ListPage edge="shell" id="algapay-payments-tab" className="space-y-block">
      {operationsRefreshFailed && !overview && (
        <AlgaPayPaymentRefreshError refreshing={operationsRefreshing} onRetry={() => void loadOperations(false)} />
      )}
      {actionErrorText && (
        <Alert id="algapay-action-error" variant="destructive">
          <AlertTitle>
            {t('payments.errors.title', { defaultValue: 'Action could not be completed' })}
          </AlertTitle>
          <AlertDescription>{actionErrorText}</AlertDescription>
        </Alert>
      )}

      {noticeText && (
        <Alert id="algapay-action-notice" variant="success">
          <AlertDescription>{noticeText}</AlertDescription>
        </Alert>
      )}

      {showSyncHealthBanner && overview ? (
        <AlgaPaySyncHealthBanner
          syncHealth={overview.syncHealth}
          alerts={overview.alerts}
          canManageConnection={canManageConnection}
          locale={locale}
          refreshing={operationsRefreshing}
          onRefresh={() => void loadOperations(false)}
          onNavigateTab={(tab) => setActiveSection(tab)}
        />
      ) : null}

      {showOperationsTabs && subTabs.length > 1 ? (
        <CustomTabs
          idPrefix="algapay-payments-subtabs"
          value={subTabs.some((tab) => tab.id === activeSection) ? activeSection : subTabs[0]?.id}
          onTabChange={(next) => setActiveSection(next as AlgaPayPaymentsSection)}
          tabs={subTabs}
        />
      ) : (
        subTabs[0]?.content ?? connectionContent
      )}
    </ListPage>
  );
}
