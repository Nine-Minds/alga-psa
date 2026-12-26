'use client';

import React, { useState, useEffect, useRef } from 'react';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@alga-psa/ui/components/Card';
import { Button } from '@alga-psa/ui/components/Button';
import { Label } from '@alga-psa/ui/components/Label';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { toast } from 'react-hot-toast';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { CreditCard, User, Rocket, MinusCircle, Info, ChevronDown, ChevronUp, DollarSign, Calendar, CheckCircle, Shield, ArrowRightLeft, Clock, Zap } from 'lucide-react';
import type { Stripe } from '@stripe/stripe-js';
import { loadStripe } from '@stripe/stripe-js/pure';
import { EmbeddedCheckoutProvider, EmbeddedCheckout } from '@stripe/react-stripe-js';
import { Dialog } from '@alga-psa/ui/components/Dialog';
import {
  getLicenseUsageAction,
  getLicensePricingAction,
  getSubscriptionInfoAction,
  getPaymentMethodInfoAction,
  getRecentInvoicesAction,
  createCustomerPortalSessionAction,
  cancelSubscriptionAction,
  getScheduledLicenseChangesAction,
  sendCancellationFeedbackAction,
  upgradeTierAction,
  purchaseAddOnAction,
  cancelAddOnAction,
  getUpgradePreviewAction,
  downgradeTierAction,
  switchBillingIntervalAction,
  getIntervalSwitchPreviewAction,
  startSoloProTrialAction,
  getIapBillingContextAction,
  startIapUpgradeAction,
  cancelIapTransitionAction,
  type IapBillingContext,
} from '@ee/lib/actions/license-actions';
import {
  previewProductUpgradeAction,
  startProductUpgradeAction,
  getProductUpgradeStatusAction,
  type ProductUpgradePreview,
  type ProductUpgradeStatus,
} from '@ee/lib/actions/product-upgrade-actions';
import { checkAccountManagementPermission } from '@alga-psa/auth/actions';
import { useRouter } from 'next/navigation';
import { ILicenseInfo, IPaymentMethod, ISubscriptionInfo, IInvoiceInfo, IScheduledLicenseChange } from 'server/src/interfaces/subscription.interfaces';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import ReduceLicensesModal from '@ee/components/licensing/ReduceLicensesModal';
import CancellationFeedbackModal from './CancellationFeedbackModal';
import AiUsageSection from './AiUsageSection';
import { subscriptionStatusLabel } from './subscriptionStatusLabel';
import CoManagedPoolEditor from '@/components/co-managed/CoManagedPoolEditor';
import { useSession } from 'next-auth/react';
import { useTier } from 'server/src/context/TierContext';
import { ServicePrincipalUsageRow } from '../../service-principals/ServicePrincipalUsageRow';
import { useProduct } from 'server/src/context/ProductContext';
import { ADD_ONS, ADD_ON_LABELS, TIER_LABELS, TIER_FEATURE_MAP, TIER_FEATURES, tierHasFeature, type AddOnKey } from '@alga-psa/types';
import { useFeatureFlag } from '@alga-psa/ui/hooks';
import { useFormatAddOnDescription } from '@alga-psa/ui/hooks/useAddOnEnumOptions';
import type { CancellationReasonCategory } from '../../../lib/cancellationFeedbackValidation';
import { isBillingCustomerUnverified } from '../../../lib/billingErrorCodes';
import BillingCustomerUnverifiedNotice, { toastBillingCustomerUnverified } from '@ee/components/licensing/BillingCustomerUnverifiedNotice';

// Keys into msp/account:features — used to look up translated display names
const FEATURE_TRANSLATION_KEYS: Record<TIER_FEATURES, string> = {
  [TIER_FEATURES.CLIENT_SERVICE_SUMMARY]: 'features.clientServiceSummary',
  [TIER_FEATURES.INTEGRATIONS]: 'features.integrations',
  [TIER_FEATURES.EXTENSIONS]: 'features.extensions',
  [TIER_FEATURES.SSO]: 'features.sso',
  [TIER_FEATURES.ADVANCED_ASSETS]: 'features.advancedAssets',
  [TIER_FEATURES.CLIENT_PORTAL_ADMIN]: 'features.clientPortalAdmin',
  [TIER_FEATURES.WORKFLOW_DESIGNER]: 'features.workflowDesigner',
  [TIER_FEATURES.MOBILE_ACCESS]: 'features.mobileAccess',
  [TIER_FEATURES.ENTRA_SYNC]: 'features.entraSync',
  [TIER_FEATURES.CIPP]: 'features.cipp',
  [TIER_FEATURES.TEAMS_INTEGRATION]: 'features.teamsIntegration',
  [TIER_FEATURES.SCIM_PROVISIONING]: 'features.scimProvisioning',
  [TIER_FEATURES.ADVANCED_AUTHORIZATION_BUNDLES]: 'features.advancedAuthorizationBundles',
  [TIER_FEATURES.PBX_TELEPHONY]: 'features.pbxTelephony',
};

// Tier features left off the "features included" list. Ticket conversations is still dark:
// the slice that ships its first Pro screen removes this entry and adds a translation key.
const UNLISTED_TIER_FEATURES: ReadonlySet<TIER_FEATURES> = new Set([TIER_FEATURES.TICKET_CONVERSATIONS_PRO]);

type AccountManagementProps = {
  selectedAddOn?: AddOnKey;
};

export default function AccountManagement({ selectedAddOn }: AccountManagementProps) {
  const { t } = useTranslation('msp/account');
  const { t: tLicensing } = useTranslation('msp/licensing');
  // Keyed by Stripe's invoice statuses.
  const invoiceStatusLabels: Record<string, string> = {
    draft: t('invoices.statuses.draft'),
    open: t('invoices.statuses.open'),
    paid: t('invoices.statuses.paid'),
    uncollectible: t('invoices.statuses.uncollectible'),
    void: t('invoices.statuses.void'),
  };
  // Keyed by the upgrade workflows' step names.
  const productUpgradeStepLabels: Record<string, string> = {
    product_upgrade_preflight: t('productUpgrade.steps.preflight'),
    product_upgrade_backfill_seeds: t('productUpgrade.steps.backfillSeeds'),
    product_upgrade_rbac_delta: t('productUpgrade.steps.rbacDelta'),
    product_upgrade_client_backfill: t('productUpgrade.steps.clientBackfill'),
    product_upgrade_sla_parity: t('productUpgrade.steps.slaParity'),
    product_upgrade_co_managed: t('productUpgrade.steps.coManaged'),
    product_upgrade_stripe_swap: t('productUpgrade.steps.stripeSwap'),
    product_upgrade_flip: t('productUpgrade.steps.flip'),
    product_upgrade_verify: t('productUpgrade.steps.verify'),
  };
  const formatAddOnDescription = useFormatAddOnDescription();
  const [loading, setLoading] = useState(true);
  const [licenseInfo, setLicenseInfo] = useState<ILicenseInfo | null>(null);
  const [paymentInfo, setPaymentInfo] = useState<IPaymentMethod | null>(null);
  const [subscriptionInfo, setSubscriptionInfo] = useState<ISubscriptionInfo | null>(null);
  const [invoices, setInvoices] = useState<IInvoiceInfo[]>([]);
  const [canManageAccount, setCanManageAccount] = useState<boolean>(false);
  const [showReduceModal, setShowReduceModal] = useState(false);
  const [showCancellationFeedback, setShowCancellationFeedback] = useState(false);
  const [scheduledChanges, setScheduledChanges] = useState<IScheduledLicenseChange | null>(null);
  const [billingCustomerUnverified, setBillingCustomerUnverified] = useState(false);

  // A refused Stripe customer is named and points at support; any other failure keeps its message.
  const toastBillingError = (result: { error?: string }, fallback: string) => {
    if (isBillingCustomerUnverified(result)) {
      setBillingCustomerUnverified(true);
      toastBillingCustomerUnverified(tLicensing);
      return;
    }
    toast.error(result.error || fallback);
  };
  const {
    tier,
    isMisconfigured,
    isSolo,
    isPro,
    hasAddOn,
    refreshTier,
    isTrialing,
    trialDaysLeft,
    trialEndDate,
    isSoloProTrial,
    soloProTrialEndDate,
    soloProTrialDaysLeft,
    isPaymentFailed,
    subscriptionStatus
  } = useTier();
  const upgradeFlowFlag = useFeatureFlag('tier-upgrade-flow');
  const tierUpgradeFlowEnabled = typeof upgradeFlowFlag === 'boolean'
    ? upgradeFlowFlag
    : upgradeFlowFlag?.enabled ?? false;
  const aiUsageBillingFlag = useFeatureFlag('ai-usage-billing');
  const aiUsageBillingEnabled = typeof aiUsageBillingFlag === 'boolean'
    ? aiUsageBillingFlag
    : aiUsageBillingFlag?.enabled ?? false;
  const { isAlgaDesk } = useProduct();
  const { update: updateSession } = useSession();
  const focusedAddOnRef = useRef<AddOnKey | null>(null);

  // Collapsible sections state
  const [expandedSections, setExpandedSections] = useState({
    tierInfo: true,
    licenseDetails: true,
    paymentInfo: true,
    subscriptionDetails: true,
    invoices: true,
  });

  // Apple IAP → Stripe transition state
  const [iapContext, setIapContext] = useState<IapBillingContext | null>(null);
  const [showIapAutoRenewModal, setShowIapAutoRenewModal] = useState(false);
  const [iapAutoRenewExpiresAt, setIapAutoRenewExpiresAt] = useState<string | null>(null);
  const [iapUpgradeTargetTier, setIapUpgradeTargetTier] = useState<'pro'>('pro');
  const [startingIapUpgrade, setStartingIapUpgrade] = useState(false);
  const [iapCheckoutClientSecret, setIapCheckoutClientSecret] = useState<string | null>(null);
  const [iapStripePromise, setIapStripePromise] = useState<Promise<Stripe | null> | null>(null);
  const [showIapCheckout, setShowIapCheckout] = useState(false);
  const [cancelingIapTransition, setCancelingIapTransition] = useState(false);
  const [showCancelIapTransitionConfirm, setShowCancelIapTransitionConfirm] = useState(false);

  const isIapTenant = iapContext?.billingSource === 'apple_iap';
  const hasPendingIapTransition = Boolean(iapContext?.iap?.hasPendingTransition);

  const router = useRouter();

  useEffect(() => {
    if (loading || !selectedAddOn || focusedAddOnRef.current === selectedAddOn) {
      return;
    }

    const addOnSlug = selectedAddOn.replace(/_/g, '-');
    const selectedCard = document.getElementById(`account-addon-${addOnSlug}`);
    if (!selectedCard) {
      return;
    }

    focusedAddOnRef.current = selectedAddOn;
    selectedCard.scrollIntoView({ block: 'center' });
    selectedCard.focus({ preventScroll: true });
  }, [loading, selectedAddOn]);

  const formatDate = (value?: string | Date | null) => {
    if (!value) return t('common.notAvailable');
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? t('common.notAvailable') : date.toLocaleDateString();
  };

  const toggleSection = (section: keyof typeof expandedSections) => {
    setExpandedSections(prev => ({
      ...prev,
      [section]: !prev[section]
    }));
  };

  useEffect(() => {
    const init = async () => {
      try {
        setLoading(true);

        // Check permission first
        const hasPermission = await checkAccountManagementPermission();
        setCanManageAccount(hasPermission);

        if (!hasPermission) {
          toast.error(t('messages.noPermissionAccount'));
          router.push('/msp');
          return;
        }

        // Fetch license usage, pricing, subscription, payment, invoices, scheduled changes,
        // and Apple IAP billing context in parallel
        const [licenseResult, pricingResult, subscriptionResult, paymentResult, invoicesResult, scheduledChangesResult, iapContextResult] = await Promise.all([
          getLicenseUsageAction(),
          getLicensePricingAction(),
          getSubscriptionInfoAction(),
          getPaymentMethodInfoAction(),
          getRecentInvoicesAction(5),
          getScheduledLicenseChangesAction(),
          getIapBillingContextAction(),
        ]);

        if (iapContextResult.success && iapContextResult.data) {
          setIapContext(iapContextResult.data);
        }

        // Set license info with pricing
        if (licenseResult.success && licenseResult.data && pricingResult.success && pricingResult.data) {
          const usage = licenseResult.data;
          const pricing = pricingResult.data;

          setLicenseInfo({
            total_licenses: usage.limit,
            active_licenses: usage.used,
            available_licenses: usage.remaining,
            plan_name: TIER_LABELS[tier] || 'Pro',
            price_per_license: pricing.unitAmount / 100, // Convert cents to dollars
          });
        }

        // Set subscription info
        if (subscriptionResult.success && subscriptionResult.data) {
          setSubscriptionInfo(subscriptionResult.data);
        }

        // Set payment info
        if (paymentResult.success && paymentResult.data) {
          setPaymentInfo(paymentResult.data);
        }

        // Set invoices
        if (invoicesResult.success && invoicesResult.data) {
          setInvoices(invoicesResult.data);
        }

        // Set scheduled changes
        if (scheduledChangesResult.success && scheduledChangesResult.data) {
          setScheduledChanges(scheduledChangesResult.data);
        }
        if (isBillingCustomerUnverified(scheduledChangesResult)) {
          setBillingCustomerUnverified(true);
        }

      } catch (err) {
        console.error('Error loading account info:', err);
        toast.error(t('messages.loadAccountFailed'));
      } finally {
        setLoading(false);
      }
    };

    init();
  }, []);

  const handleBuyMoreLicenses = () => {
    window.location.href = '/msp/licenses/purchase';
  };

  const handleUpdatePaymentMethod = async () => {
    if (!canManageAccount) {
      toast.error(t('messages.noPermissionPayment'));
      return;
    }

    try {
      const result = await createCustomerPortalSessionAction();
      if (result.success && result.data?.portal_url) {
        // Open Stripe Customer Portal in new tab
        window.open(result.data.portal_url, '_blank', 'noopener,noreferrer');
      } else {
        toast.error(result.error || t('messages.openPaymentPortalFailed'));
      }
    } catch (error) {
      console.error('Error opening payment portal:', error);
      toast.error(t('messages.updatePaymentFailed'));
    }
  };

  const handleCancelSubscription = () => {
    if (!canManageAccount) {
      toast.error(t('messages.noPermissionCancel'));
      return;
    }

    // Open feedback modal instead of window.confirm
    setShowCancellationFeedback(true);
  };

  const handleConfirmCancellation = async (
    reasonText: string,
    reasonCategory?: CancellationReasonCategory
  ) => {
    try {
      const cancelResult = await cancelSubscriptionAction();
      if (!cancelResult.success) {
        throw new Error(cancelResult.error || t('messages.cancelSubscriptionFailed'));
      }

      const cancelAt = cancelResult.data?.cancel_at;
      if (cancelAt) {
        setSubscriptionInfo((current) => current
          ? { ...current, cancel_at: cancelAt }
          : current
        );
      }

      if (reasonCategory || reasonText.trim()) {
        void sendCancellationFeedbackAction(reasonText, reasonCategory)
          .then((feedbackResult) => {
            if (!feedbackResult.success) {
              console.warn('Subscription canceled, but feedback could not be sent:', feedbackResult.error);
            }
          })
          .catch((error) => {
            console.warn('Subscription canceled, but feedback could not be sent:', error);
          });
      }
    } catch (error) {
      console.error('Error canceling subscription:', error);
      throw error; // Re-throw to let modal handle the error
    }
  };

  const handleReduceLicenses = () => {
    if (!canManageAccount) {
      toast.error(t('messages.noPermissionLicenses'));
      return;
    }

    setShowReduceModal(true);
  };

  const handleReduceSuccess = async () => {
    // Refresh license info and scheduled changes after successful removal
    try {
      const [licenseResult, pricingResult, scheduledChangesResult] = await Promise.all([
        getLicenseUsageAction(),
        getLicensePricingAction(),
        getScheduledLicenseChangesAction(),
      ]);

      if (licenseResult.success && licenseResult.data && pricingResult.success && pricingResult.data) {
        const usage = licenseResult.data;
        const pricing = pricingResult.data;

        setLicenseInfo({
          total_licenses: usage.limit,
          active_licenses: usage.used,
          available_licenses: usage.remaining,
          plan_name: TIER_LABELS[tier] || 'Pro',
          price_per_license: pricing.unitAmount / 100,
        });
      }

      if (scheduledChangesResult.success && scheduledChangesResult.data) {
        setScheduledChanges(scheduledChangesResult.data);
      }
    } catch (error) {
      console.error('Error refreshing license info:', error);
    }
  };

  const [upgrading, setUpgrading] = useState(false);
  const [showUpgradeConfirm, setShowUpgradeConfirm] = useState(false);
  const [upgradeTargetTier, setUpgradeTargetTier] = useState<'pro'>('pro');
  const [upgradePreview, setUpgradePreview] = useState<{
    currentMonthly?: number;
    newMonthly?: number;
    newUserPrice?: number;
    userCount?: number;
    currency?: string;
    prorationAmount?: number;
  } | null>(null);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [showDowngradeConfirm, setShowDowngradeConfirm] = useState(false);
  const [downgrading, setDowngrading] = useState(false);
  const [checkoutAddOn, setCheckoutAddOn] = useState<AddOnKey | null>(null);
  const [addOnCheckoutClientSecret, setAddOnCheckoutClientSecret] = useState<string | null>(null);
  const [addOnStripePromise, setAddOnStripePromise] = useState<Promise<Stripe | null> | null>(null);
  const [purchasingAddOn, setPurchasingAddOn] = useState<AddOnKey | null>(null);
  const [cancelAddOnConfirm, setCancelAddOnConfirm] = useState<AddOnKey | null>(null);
  const [cancelingAddOn, setCancelingAddOn] = useState<AddOnKey | null>(null);

  // Billing interval switch state
  const [showIntervalSwitch, setShowIntervalSwitch] = useState(false);
  const [switchingInterval, setSwitchingInterval] = useState(false);
  const [intervalPreview, setIntervalPreview] = useState<{
    currentInterval?: 'month' | 'year';
    currentTotal?: number;
    newTotal?: number;
    newUserPrice?: number;
    userCount?: number;
    effectiveDate?: string;
    savingsPercent?: number;
  } | null>(null);
  const [loadingIntervalPreview, setLoadingIntervalPreview] = useState(false);

  // Product upgrade (AlgaDesk → AlgaPSA) state
  const [showProductUpgradeDialog, setShowProductUpgradeDialog] = useState(false);
  const [productUpgradePreview, setProductUpgradePreview] = useState<ProductUpgradePreview | null>(null);
  const [loadingProductUpgradePreview, setLoadingProductUpgradePreview] = useState(false);
  const [productUpgradePreviewFailed, setProductUpgradePreviewFailed] = useState(false);
  const [startingProductUpgrade, setStartingProductUpgrade] = useState(false);
  const [productUpgradeStatus, setProductUpgradeStatus] = useState<ProductUpgradeStatus>({ state: 'idle' });

  // Poll the upgrade workflow status every 2s while it is running
  useEffect(() => {
    if (productUpgradeStatus.state !== 'running') return;
    let cancelled = false;
    const poll = async () => {
      try {
        const status = await getProductUpgradeStatusAction();
        if (!cancelled) setProductUpgradeStatus(status);
      } catch (error) {
        console.error('Error polling product upgrade status:', error);
      }
    };
    const interval = setInterval(poll, 2000);
    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, [productUpgradeStatus.state]);

  // On completion, refresh the session (flips product_code to psa) and the route
  useEffect(() => {
    if (productUpgradeStatus.state !== 'completed') return;
    (async () => {
      await updateSession();
      router.refresh();
    })();
  }, [productUpgradeStatus.state]);

  const handleOpenProductUpgrade = async () => {
    if (!canManageAccount) {
      toast.error(t('messages.noPermissionSubscription'));
      return;
    }
    setShowProductUpgradeDialog(true);
    // Reopening mid-run or after completion keeps the current state visible
    if (productUpgradeStatus.state === 'running' || productUpgradeStatus.state === 'completed') {
      return;
    }
    setProductUpgradeStatus({ state: 'idle' });
    await loadProductUpgradePreview();
  };

  const loadProductUpgradePreview = async () => {
    setLoadingProductUpgradePreview(true);
    setProductUpgradePreviewFailed(false);
    try {
      const preview = await previewProductUpgradeAction();
      setProductUpgradePreview(preview);
    } catch (error) {
      console.error('Error fetching product upgrade preview:', error);
      setProductUpgradePreviewFailed(true);
      toast.error(t('productUpgrade.previewFailed'));
    } finally {
      setLoadingProductUpgradePreview(false);
    }
  };

  // Confirm + retry share the same call — the workflow is idempotent server-side
  const handleStartProductUpgrade = async () => {
    setStartingProductUpgrade(true);
    try {
      const result = await startProductUpgradeAction();
      setProductUpgradeStatus({ state: 'running', workflowId: result.workflowId, currentStep: null, completedSteps: [] });
    } catch (error) {
      console.error('Error starting product upgrade:', error);
      toast.error(t('productUpgrade.startFailed'));
    } finally {
      setStartingProductUpgrade(false);
    }
  };

  const handleCloseProductUpgrade = () => {
    setShowProductUpgradeDialog(false);
  };

  const handleIntervalSwitchClick = async () => {
    if (!canManageAccount || !subscriptionInfo) return;

    const currentInterval = subscriptionInfo.billing_interval || 'month';
    const targetInterval = currentInterval === 'month' ? 'year' : 'month';

    setLoadingIntervalPreview(true);
    try {
      const preview = await getIntervalSwitchPreviewAction(targetInterval);
      if (!preview.success) {
        toastBillingError(preview, t('messages.pricingPreviewFailed'));
        return;
      }
      setIntervalPreview(preview);
      setShowIntervalSwitch(true);
    } catch (error) {
      console.error('Error fetching interval switch preview:', error);
      toast.error(t('messages.pricingPreviewFailed'));
    } finally {
      setLoadingIntervalPreview(false);
    }
  };

  const handleConfirmIntervalSwitch = async () => {
    if (!subscriptionInfo) return;
    const currentInterval = subscriptionInfo.billing_interval || 'month';
    const targetInterval = currentInterval === 'month' ? 'year' : 'month';

    setSwitchingInterval(true);
    try {
      const result = await switchBillingIntervalAction(targetInterval);
      if (result.success) {
        toast.success(targetInterval === 'year'
          ? t('messages.intervalSwitchAnnual')
          : t('messages.intervalSwitchMonthly'));
        setShowIntervalSwitch(false);
        // Refresh subscription info
        const subResult = await getSubscriptionInfoAction();
        if (subResult.success && subResult.data) {
          setSubscriptionInfo(subResult.data);
        }
      } else {
        toastBillingError(result, t('messages.intervalSwitchFailed'));
      }
    } catch (error) {
      console.error('Error switching billing interval:', error);
      toast.error(t('messages.intervalSwitchFailed'));
    } finally {
      setSwitchingInterval(false);
    }
  };

  const [startingSoloProTrial, setStartingSoloProTrial] = useState(false);
  const [showSoloProTrialConfirm, setShowSoloProTrialConfirm] = useState(false);

  const handleStartSoloProTrial = async () => {
    setStartingSoloProTrial(true);
    try {
      const result = await startSoloProTrialAction();
      if (result.success) {
        const trialEndLabel = result.trialEnd ? new Date(result.trialEnd).toLocaleDateString() : t('messages.soloProTrialDefaultEnd');
        toast.success(t('messages.soloProTrialStarted', { end: trialEndLabel }));
        setShowSoloProTrialConfirm(false);
        await refreshTier();
      } else {
        toastBillingError(result, t('messages.soloProTrialStartFailed'));
      }
    } catch (error) {
      console.error('Error starting Solo -> Pro trial:', error);
      toast.error(t('messages.soloProTrialStartFailed'));
    } finally {
      setStartingSoloProTrial(false);
    }
  };

  const handleUpgradeClick = async (targetTier: 'pro') => {
    if (!canManageAccount) {
      toast.error(t('messages.noPermissionSubscription'));
      return;
    }

    // Apple IAP tenants follow a different upgrade path: we don't modify an
    // existing Stripe sub, we stand up a brand new Stripe sub with trial_end
    // pinned to Apple's expiry date so Stripe only starts charging after
    // Apple stops.
    if (isIapTenant) {
      await handleStartIapUpgrade(targetTier);
      return;
    }

    setLoadingPreview(true);
    try {
      const preview = await getUpgradePreviewAction(targetTier);
      if (!preview.success) {
        toastBillingError(preview, t('messages.upgradePricingFailed'));
        return;
      }
      setUpgradeTargetTier(targetTier);
      setUpgradePreview(preview);
      setShowUpgradeConfirm(true);
    } catch (error) {
      console.error('Error fetching upgrade preview:', error);
      toast.error(t('messages.upgradePricingFailed'));
    } finally {
      setLoadingPreview(false);
    }
  };

  /**
   * Start an Apple IAP → Stripe transition. First call gates on auto-renew
   * being off; if it still is on, we show a modal with iOS Settings deep link
   * and the user returns and tries again. Second call (after auto-renew off)
   * returns an embedded Stripe Checkout session which we render in a Dialog.
   */
  const handleStartIapUpgrade = async (targetTier: 'pro') => {
    if (hasPendingIapTransition) {
      toast.error(t('messages.iapUpgradePending'));
      return;
    }
    setIapUpgradeTargetTier(targetTier);
    setStartingIapUpgrade(true);
    try {
      const result = await startIapUpgradeAction(targetTier);

      if (!result.success) {
        toastBillingError(result, t('messages.iapUpgradeStartFailed'));
        return;
      }

      if (result.alreadyPending) {
        toast.error(t('messages.iapUpgradeAlreadyPending'));
        // Refresh state so the banner appears.
        const ctx = await getIapBillingContextAction();
        if (ctx.success && ctx.data) setIapContext(ctx.data);
        return;
      }

      if (result.needsAutoRenewOff) {
        setIapAutoRenewExpiresAt(result.expiresAt ?? null);
        setShowIapAutoRenewModal(true);
        return;
      }

      if (result.checkout) {
        const stripe = await loadStripe(result.checkout.publishableKey);
        setIapStripePromise(Promise.resolve(stripe));
        setIapCheckoutClientSecret(result.checkout.clientSecret);
        setShowIapCheckout(true);
      }
    } catch (error) {
      console.error('Error starting IAP upgrade:', error);
      toast.error(t('messages.iapUpgradeStartFailed'));
    } finally {
      setStartingIapUpgrade(false);
    }
  };

  /**
   * User clicks "I've disabled auto-renew, continue" in the modal. Close the
   * modal and retry the upgrade — the server will re-verify with Apple and
   * either proceed to checkout or come back with needsAutoRenewOff=true again
   * if Apple hasn't registered the change yet.
   */
  const handleRetryIapUpgradeAfterAutoRenewOff = async () => {
    setShowIapAutoRenewModal(false);
    setIapAutoRenewExpiresAt(null);
    await handleStartIapUpgrade(iapUpgradeTargetTier);
  };

  const handleCancelIapTransition = async () => {
    setCancelingIapTransition(true);
    try {
      const result = await cancelIapTransitionAction();
      if (result.success) {
        toast.success(t('messages.iapUpgradeCancelled'));
        setShowCancelIapTransitionConfirm(false);
        const ctx = await getIapBillingContextAction();
        if (ctx.success && ctx.data) setIapContext(ctx.data);
        await refreshTier();
      } else {
        toast.error(result.error || t('messages.iapUpgradeCancelFailed'));
      }
    } catch (error) {
      console.error('Error cancelling IAP transition:', error);
      toast.error(t('messages.iapUpgradeCancelFailed'));
    } finally {
      setCancelingIapTransition(false);
    }
  };

  const handleConfirmUpgrade = async () => {
    setUpgrading(true);
    try {
      const result = await upgradeTierAction(upgradeTargetTier);
      if (result.success) {
        toast.success(t('messages.upgradeSuccess', { tier: TIER_LABELS[upgradeTargetTier] }));
        setShowUpgradeConfirm(false);
        await refreshTier();
      } else {
        toastBillingError(result, t('messages.upgradeFailed'));
      }
    } catch (error) {
      console.error('Error upgrading plan:', error);
      toast.error(t('messages.upgradeFailed'));
    } finally {
      setUpgrading(false);
    }
  };

  const handleConfirmDowngrade = async () => {
    setDowngrading(true);
    try {
      const result = await downgradeTierAction('month');
      if (result.success) {
        toast.success(t('messages.downgradeSuccess'));
        setShowDowngradeConfirm(false);
        await refreshTier();
      } else {
        toastBillingError(result, t('messages.downgradeFailed'));
      }
    } catch (error) {
      console.error('Error downgrading plan:', error);
      toast.error(t('messages.downgradeFailed'));
    } finally {
      setDowngrading(false);
    }
  };
  const handlePurchaseAddOn = async (addOn: AddOnKey) => {
    setPurchasingAddOn(addOn);
    try {
      const result = await purchaseAddOnAction(addOn);
      if (!result.success || !result.data) {
        toastBillingError(result, t('addOns.startCheckoutFailed', {
          name: ADD_ON_LABELS[addOn],
          defaultValue: 'Failed to start {{name}} checkout',
        }));
        return;
      }

      const stripe = await loadStripe(result.data.publishableKey);
      setAddOnStripePromise(Promise.resolve(stripe));
      setAddOnCheckoutClientSecret(result.data.clientSecret);
      setCheckoutAddOn(addOn);
    } catch (error) {
      console.error(`Error purchasing ${ADD_ON_LABELS[addOn]} add-on:`, error);
      toast.error(t('addOns.startCheckoutFailed', {
        name: ADD_ON_LABELS[addOn],
        defaultValue: 'Failed to start {{name}} checkout',
      }));
    } finally {
      setPurchasingAddOn(null);
    }
  };

  const handleCancelAddOn = async (addOn: AddOnKey) => {
    setCancelingAddOn(addOn);
    try {
      const result = await cancelAddOnAction(addOn);
      if (result.success) {
        toast.success(t('addOns.removed', {
          name: ADD_ON_LABELS[addOn],
          defaultValue: '{{name}} add-on removed',
        }));
        setCancelAddOnConfirm(null);
        await refreshTier();
      } else {
        toast.error(result.error || t('addOns.cancelFailed', {
          name: ADD_ON_LABELS[addOn],
          defaultValue: 'Failed to cancel {{name}} add-on',
        }));
      }
    } catch (error) {
      console.error(`Error cancelling ${ADD_ON_LABELS[addOn]} add-on:`, error);
      toast.error(t('addOns.cancelFailed', {
        name: ADD_ON_LABELS[addOn],
        defaultValue: 'Failed to cancel {{name}} add-on',
      }));
    } finally {
      setCancelingAddOn(null);
    }
  };

  if (loading) {
    return (
      <Card className="p-6">
        <div>{t('common.loadingAccountInfo')}</div>
      </Card>
    );
  }

  const monthlyTotal = licenseInfo?.total_licenses !== null
    ? ((licenseInfo?.total_licenses || 0) * (licenseInfo?.price_per_license || 0))
    : 0;
  const canDowngradeToSolo = isPro && tierUpgradeFlowEnabled;
  const hasExtraUsersForDowngrade = (licenseInfo?.active_licenses ?? 0) > 1;
  const canStartSoloProTrial = isSolo && tierUpgradeFlowEnabled && subscriptionStatus === 'active' && !isSoloProTrial;
  const displayedTierFeatures = (isSoloProTrial ? TIER_FEATURE_MAP.pro : TIER_FEATURE_MAP[tier])
    .filter((feature) => !UNLISTED_TIER_FEATURES.has(feature));
  const addOnCards: Array<{
    addOn: AddOnKey;
    description: string;
    addTitle: string;
    addBody: string;
    activeTitle: string;
    activeBody: string;
  }> = [
    {
      addOn: ADD_ONS.AI_ASSISTANT,
      description: t('aiAssistant.description'),
      addTitle: t('aiAssistant.addTitle'),
      addBody: t('aiAssistant.addBody'),
      activeTitle: t('aiAssistant.activeTitle'),
      activeBody: t('aiAssistant.activeBody'),
    },
    {
      addOn: ADD_ONS.ENTERPRISE,
      description: t('addOns.enterprise.description', {
        defaultValue: 'Activate Microsoft Entra sync for tenant discovery, client mapping, contact synchronization, field sync, and reconciliation workflows.',
      }),
      addTitle: t('addOns.enterprise.addTitle', { defaultValue: 'Add Enterprise' }),
      addBody: t('addOns.enterprise.addBody', {
        defaultValue: 'Purchase the Enterprise add-on to activate Microsoft Entra sync for this tenant.',
      }),
      activeTitle: t('addOns.enterprise.activeTitle', { defaultValue: 'Enterprise add-on active' }),
      activeBody: t('addOns.enterprise.activeBody', {
        defaultValue: 'Microsoft Entra sync is available for this tenant.',
      }),
    },
  ].filter((card) => card.addOn !== ADD_ONS.ENTERPRISE || hasAddOn(ADD_ONS.ENTERPRISE));

  return (
    <div className="space-y-6">
      {billingCustomerUnverified && <BillingCustomerUnverifiedNotice />}
      {/* Apple IAP → Stripe transition banner */}
      {hasPendingIapTransition && iapContext?.iap?.expiresAt && (
        <Alert variant="info">
          <AlertDescription>
            <div className="flex items-start justify-between gap-4">
              <div className="space-y-1">
                <p className="font-semibold">{t('iapBanner.upgradePendingTitle')}</p>
                <p className="text-sm">
                  {t('iapBanner.upgradePendingBody', { date: formatDate(iapContext.iap.expiresAt) })}
                  {iapContext.iap.autoRenewStatus && (
                    <>
                      {' '}
                      <strong>{t('iapBanner.autoRenewWarningStrong')}</strong> —
                      {' '}{t('iapBanner.autoRenewWarningBody')}
                    </>
                  )}
                </p>
              </div>
              <Button
                id="cancel-iap-transition-btn"
                variant="outline"
                size="sm"
                onClick={() => setShowCancelIapTransitionConfirm(true)}
                disabled={cancelingIapTransition}
              >
                {t('iapBanner.cancelUpgrade')}
              </Button>
            </div>
          </AlertDescription>
        </Alert>
      )}

      {/* Apple-managed subscription banner (no pending transition) */}
      {isIapTenant && !hasPendingIapTransition && iapContext?.iap?.expiresAt && (
        <Alert variant="info">
          <AlertDescription>
            <p className="text-sm">
              {t('iapBanner.appleManagedBody', { date: formatDate(iapContext.iap.expiresAt) })}
            </p>
          </AlertDescription>
        </Alert>
      )}

      {/* Summary Metrics Cards */}
      <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
        {/* Licenses Used Card */}
        <Card className="p-4">
          <div className="flex items-center justify-between mb-2">
            <User className="h-5 w-5 text-muted-foreground" />
          </div>
          <div className="space-y-1">
            <p className="text-2xl font-bold">
              {licenseInfo?.active_licenses}/{licenseInfo?.total_licenses ?? '∞'}
            </p>
            <p className="text-sm text-muted-foreground">{t('summary.licensesUsed')}</p>
          </div>
        </Card>

        {/* Monthly Cost Card */}
        <Card className="p-4">
          <div className="flex items-center justify-between mb-2">
            <DollarSign className="h-5 w-5 text-muted-foreground" />
          </div>
          <div className="space-y-1">
            <p className="text-2xl font-bold">${monthlyTotal.toFixed(2)}</p>
            <p className="text-sm text-muted-foreground">
              {subscriptionInfo?.billing_interval === 'year' ? t('summary.perYear') : t('summary.perMonth')}
            </p>
          </div>
        </Card>

        {/* Status Card */}
        <Card className="p-4">
          <div className="flex items-center justify-between mb-2">
            <CheckCircle className="h-5 w-5 text-muted-foreground" />
          </div>
          <div className="space-y-1">
            <p className="text-2xl font-bold">{subscriptionInfo?.status ? subscriptionStatusLabel(t, subscriptionInfo.status) : t('common.unknown')}</p>
            <p className="text-sm text-muted-foreground">{t('summary.status')}</p>
          </div>
        </Card>

        {/* Next Billing Card */}
        <Card className="p-4">
          <div className="flex items-center justify-between mb-2">
            <Calendar className="h-5 w-5 text-muted-foreground" />
          </div>
          <div className="space-y-1">
            <p className="text-2xl font-bold">
              {subscriptionInfo?.next_billing_date
                ? new Date(subscriptionInfo.next_billing_date).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
                : t('common.notAvailable')}
            </p>
            <p className="text-sm text-muted-foreground">{t('summary.nextBilling')}</p>
          </div>
        </Card>
      </div>

      {/* Payment Failure Alert */}
      {isPaymentFailed && (
        <Alert variant="destructive">
          <AlertDescription className="flex items-center justify-between">
            <div>
              <p className="font-semibold">{t('paymentFailure.title')}</p>
              <p className="text-sm">
                {t('paymentFailure.body')}
              </p>
            </div>
            <Button
              id="update-payment-failure-btn"
              variant="destructive"
              size="sm"
              onClick={handleUpdatePaymentMethod}
            >
              {t('paymentFailure.updatePaymentMethod')}
            </Button>
          </AlertDescription>
        </Alert>
      )}

      {isSoloProTrial && soloProTrialEndDate && (
        <Card className="border-blue-200 dark:border-blue-800">
          <CardHeader>
            <div className="flex items-center justify-between">
              <div className="flex items-center space-x-2">
                <Clock className="h-5 w-5 text-blue-600" />
                <CardTitle>{t('soloProTrial.title')}</CardTitle>
              </div>
              <Badge variant={soloProTrialDaysLeft <= 3 ? 'error' : 'default'}>
                {t('common.daysRemaining', {
                  count: soloProTrialDaysLeft,
                  unit: soloProTrialDaysLeft === 1 ? t('common.dayOne') : t('common.dayOther'),
                })}
              </Badge>
            </div>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="space-y-2">
              <div className="flex justify-between text-sm text-muted-foreground">
                <span>{t('soloProTrial.trialActive')}</span>
                <span>{t('soloProTrial.trialEnds', { date: new Date(soloProTrialEndDate).toLocaleDateString() })}</span>
              </div>
              <div className="w-full bg-muted rounded-full h-2">
                <div
                  className={`h-2 rounded-full transition-all ${
                    soloProTrialDaysLeft <= 3 ? 'bg-red-500' : 'bg-blue-500'
                  }`}
                  style={{ width: `${Math.max(5, 100 - (soloProTrialDaysLeft / 30) * 100)}%` }}
                />
              </div>
            </div>

            <div className="rounded-lg border p-3 bg-muted/50 space-y-3">
              <div>
                <p className="text-sm font-medium">{t('soloProTrial.proFeaturesActive')}</p>
                <p className="text-sm text-muted-foreground">
                  {t('soloProTrial.billingBody', { date: new Date(soloProTrialEndDate).toLocaleDateString() })}
                </p>
              </div>
              <div className="flex gap-2">
                <Button id="convert-solo-trial-to-pro-btn" size="sm" onClick={() => handleUpgradeClick('pro')} disabled={upgrading || loadingPreview}>
                  {loadingPreview ? t('common.loadingPricing') : t('soloProTrial.switchToPaidPro')}
                </Button>
              </div>
            </div>
          </CardContent>
        </Card>
      )}

      {/* Stripe Trial Status Card (7-day Pro trial etc.) */}
      {isTrialing && trialEndDate && (
        <Card className="border-blue-200 dark:border-blue-800">
          <CardHeader>
            <div className="flex items-center justify-between">
              <div className="flex items-center space-x-2">
                <Clock className="h-5 w-5 text-blue-600" />
                <CardTitle>{t('trialStatus.title')}</CardTitle>
              </div>
              <Badge variant={trialDaysLeft <= 3 ? 'error' : 'default'}>
                {t('common.daysRemaining', {
                  count: trialDaysLeft,
                  unit: trialDaysLeft === 1 ? t('common.dayOne') : t('common.dayOther'),
                })}
              </Badge>
            </div>
          </CardHeader>
          <CardContent className="space-y-4">
            {/* Progress bar */}
            <div className="space-y-2">
              <div className="flex justify-between text-sm text-muted-foreground">
                <span>{t('trialStatus.trialStarted')}</span>
                <span>{t('trialStatus.trialEnds', { date: new Date(trialEndDate).toLocaleDateString() })}</span>
              </div>
              <div className="w-full bg-muted rounded-full h-2">
                <div
                  className={`h-2 rounded-full transition-all ${
                    trialDaysLeft <= 3 ? 'bg-red-500' : 'bg-blue-500'
                  }`}
                  style={{ width: `${Math.max(5, 100 - (trialDaysLeft / 30) * 100)}%` }}
                />
              </div>
            </div>

            {/* Trial CTA */}
            <div className="rounded-lg border p-3 bg-muted/50">
              <div>
                <p className="text-sm font-medium">{t('trialStatus.proTrial')}</p>
                <p className="text-sm text-muted-foreground">
                  {t('trialStatus.cardChargeBody', { date: new Date(trialEndDate).toLocaleDateString() })}
                </p>
              </div>
            </div>
          </CardContent>
        </Card>
      )}

      {/* Plan & Tier Information */}
      <Card>
        <CardHeader
          className="cursor-pointer hover:bg-muted/50 transition-colors"
          onClick={() => toggleSection('tierInfo')}
        >
          <div className="flex items-center justify-between">
            <div className="flex items-center space-x-2">
              <Shield className="h-5 w-5" />
              <CardTitle>{t('planTier.sectionTitle')}</CardTitle>
            </div>
            {expandedSections.tierInfo ? (
              <ChevronUp className="h-5 w-5 text-muted-foreground" />
            ) : (
              <ChevronDown className="h-5 w-5 text-muted-foreground" />
            )}
          </div>
        </CardHeader>
        {expandedSections.tierInfo && (
          <CardContent className="space-y-4">
            {/* Current Tier Badge */}
            <div className="rounded-lg border p-4 bg-muted/50">
              <div className="flex items-center justify-between mb-4">
                <div>
                  <h3 className="text-lg font-semibold">{t('planTier.currentTier')}</h3>
                  <p className="text-sm text-muted-foreground">
                    {t('planTier.tierDescription')}
                  </p>
                </div>
                <Badge variant="default" className="text-lg px-4 py-1">
                  {TIER_LABELS[tier]}
                </Badge>
              </div>

              {isSolo && (
                <div className="mb-4 rounded-lg border border-blue-200 dark:border-blue-800 bg-blue-50 dark:bg-blue-900/20 p-3">
                  <p className="text-sm text-blue-900 dark:text-blue-200">
                    {t('planTier.soloNotice')}
                  </p>
                </div>
              )}

              {isMisconfigured && (
                <Alert variant="destructive" className="mb-4">
                  <AlertDescription>
                    {t('planTier.misconfigured')}
                  </AlertDescription>
                </Alert>
              )}

              {/* Features available in current tier */}
              <div className="space-y-2">
                <Label className="text-sm font-medium">{t('planTier.featuresIncluded')}</Label>
                <ul className="grid grid-cols-2 gap-2">
                  {displayedTierFeatures.map((feature) => (
                    <li key={feature} className="flex items-center space-x-2 text-sm">
                      <CheckCircle className="h-4 w-4 text-green-500" />
                      <span>{t(FEATURE_TRANSLATION_KEYS[feature], {
                        defaultValue: feature === TIER_FEATURES.SCIM_PROVISIONING
                          ? 'SCIM user provisioning'
                          : FEATURE_TRANSLATION_KEYS[feature],
                      })}</span>
                    </li>
                  ))}
                </ul>
                {displayedTierFeatures.length === 0 && (
                  <p className="text-sm text-muted-foreground">
                    {isSolo
                      ? t('planTier.emptyFeaturesSolo')
                      : t('planTier.emptyFeaturesPro')}
                  </p>
                )}
              </div>

              {/* Upgrade options for Solo */}
              {isSolo && tierUpgradeFlowEnabled && !isSoloProTrial && (
                <div className="mt-4">
                  {/* Pro card */}
                  <div className="rounded-lg border border-primary/30 bg-primary/5 p-4 flex flex-col">
                    <div className="flex items-center gap-2 mb-2">
                      <Zap className="h-5 w-5 text-primary" />
                      <h4 className="font-semibold text-lg">{t('planTier.proCardTitle')}</h4>
                    </div>
                    <p className="text-sm text-muted-foreground mb-3">
                      {t('planTier.proCardDescription')}
                    </p>
                    <ul className="space-y-1.5 text-sm mb-4 flex-1">
                      <li className="flex items-start gap-2"><CheckCircle className="h-4 w-4 text-green-500 mt-0.5 shrink-0" /><span>{t('planTier.proFeatureMultiUser')}</span></li>
                      <li className="flex items-start gap-2"><CheckCircle className="h-4 w-4 text-green-500 mt-0.5 shrink-0" /><span>{t('planTier.proFeatureCalendarSync')}</span></li>
                      <li className="flex items-start gap-2"><CheckCircle className="h-4 w-4 text-green-500 mt-0.5 shrink-0" /><span>{t('planTier.proFeatureExtensions')}</span></li>
                      <li className="flex items-start gap-2"><CheckCircle className="h-4 w-4 text-green-500 mt-0.5 shrink-0" /><span>{t('planTier.proFeatureSso')}</span></li>
                      <li className="flex items-start gap-2"><CheckCircle className="h-4 w-4 text-green-500 mt-0.5 shrink-0" /><span>{t('planTier.proFeatureRmm')}</span></li>
                      <li className="flex items-start gap-2"><CheckCircle className="h-4 w-4 text-green-500 mt-0.5 shrink-0" /><span>{t('planTier.proFeatureMobile')}</span></li>
                    </ul>
                    <Button id="upgrade-to-pro-btn" onClick={() => handleUpgradeClick('pro')} disabled={upgrading || loadingPreview} className="w-full">
                      <Rocket className="mr-2 h-4 w-4" />
                      {loadingPreview ? t('common.loading') : t('planTier.upgradeToPro')}
                    </Button>
                  </div>

                </div>
              )}

              {canStartSoloProTrial && (
                <div className="mt-4 rounded-lg border border-blue-200 dark:border-blue-800 bg-blue-50 dark:bg-blue-900/20 p-4">
                  <h4 className="font-semibold mb-1">{t('planTier.tryProFreeTitle')}</h4>
                  <p className="text-sm text-muted-foreground mb-3">
                    {t('planTier.tryProFreeBody')}
                  </p>
                  <Button
                    id="start-solo-pro-trial-btn"
                    size="sm"
                    onClick={() => setShowSoloProTrialConfirm(true)}
                  >
                    {t('planTier.tryProFreeButton')}
                  </Button>
                </div>
              )}

              {!isAlgaDesk && canDowngradeToSolo && (
                <div className="mt-4 rounded-lg border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-900/20 p-4">
                  <div className="flex items-center justify-between gap-4">
                    <div>
                      <h4 className="font-semibold">{t('planTier.downgradeToSoloTitle')}</h4>
                      {hasExtraUsersForDowngrade ? (
                        <p className="text-sm text-muted-foreground">
                          {t('planTier.downgradeToSoloAltLimitedBody', { count: licenseInfo?.active_licenses ?? 0 })}
                        </p>
                      ) : (
                        <p className="text-sm text-muted-foreground">
                          {t('planTier.downgradeToSoloAltBody')}
                        </p>
                      )}
                    </div>
                    <Button
                      id="downgrade-to-solo-btn"
                      variant="outline"
                      onClick={() => setShowDowngradeConfirm(true)}
                      disabled={downgrading || hasExtraUsersForDowngrade}
                    >
                      {downgrading ? t('planTier.downgrading') : t('planTier.downgrade')}
                    </Button>
                  </div>
                </div>
              )}

            </div>
          </CardContent>
        )}
      </Card>

      {/* AlgaDesk → AlgaPSA product upgrade */}
      {isAlgaDesk && (
        <Card id="product-upgrade-card" className="border-primary/30 bg-primary/5">
          <CardHeader>
            <div className="flex items-center space-x-2">
              <Rocket className="h-5 w-5 text-primary" />
              <CardTitle>{t('productUpgrade.cardTitle')}</CardTitle>
            </div>
            <CardDescription>{t('productUpgrade.cardDescription')}</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="rounded-lg border p-4 bg-muted/50 space-y-2">
              <div className="flex justify-between text-sm">
                <span className="text-muted-foreground">{t('productUpgrade.currentPlanLabel')}</span>
                <span className="font-medium">{t('productUpgrade.algadeskPlanName')}</span>
              </div>
              {productUpgradePreview && (
                <div className="flex justify-between text-sm">
                  <span className="text-muted-foreground">{t('productUpgrade.currentPerSeatLabel')}</span>
                  <span>{t('productUpgrade.perSeatValue', { amount: productUpgradePreview.currentPerSeat.toFixed(2) })}</span>
                </div>
              )}
            </div>
            <div className="flex items-center justify-between gap-4">
              <p className="text-sm text-muted-foreground">{t('productUpgrade.cardCta')}</p>
              <Button
                id="product-upgrade-open-button"
                onClick={handleOpenProductUpgrade}
                disabled={loadingProductUpgradePreview || productUpgradeStatus.state === 'running'}
              >
                <Rocket className="mr-2 h-4 w-4" />
                {loadingProductUpgradePreview ? t('common.loading') : t('productUpgrade.openButton')}
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      {(tierUpgradeFlowEnabled || selectedAddOn) && (
        <section id="account-add-ons" aria-labelledby="account-add-ons-heading" className="space-y-4">
          <h2 id="account-add-ons-heading" className="text-2xl font-semibold">
            {t('addOns.title')}
          </h2>
          {addOnCards.map((card) => {
            const isActive = hasAddOn(card.addOn);
            const isPurchasing = purchasingAddOn === card.addOn;
            const isCanceling = cancelingAddOn === card.addOn;
            const addOnSlug = card.addOn.replace(/_/g, '-');
            const isSelected = selectedAddOn === card.addOn;

            return (
              <Card
                key={card.addOn}
                id={`account-addon-${addOnSlug}`}
                aria-labelledby={`account-addon-${addOnSlug}-heading`}
                tabIndex={isSelected ? -1 : undefined}
                className={isSelected ? 'scroll-mt-6 border-primary ring-2 ring-primary/30 focus:outline-none' : undefined}
              >
                <CardHeader>
                  <div className="flex items-center justify-between gap-4">
                    <div>
                      <CardTitle id={`account-addon-${addOnSlug}-heading`}>{ADD_ON_LABELS[card.addOn]}</CardTitle>
                      <CardDescription>{formatAddOnDescription(card.addOn)}</CardDescription>
                    </div>
                    <Badge variant={isActive ? 'success' : 'default-muted'}>
                      {isActive ? t('aiAssistant.statusActive') : t('aiAssistant.statusAvailable')}
                    </Badge>
                  </div>
                </CardHeader>
                <CardContent className="space-y-4">
                  <p className="text-sm text-muted-foreground">{card.description}</p>
                  {isActive ? (
                    <div className="rounded-lg border border-green-200 dark:border-green-800 bg-green-50 dark:bg-green-900/20 p-4">
                      <div className="flex items-center justify-between gap-4">
                        <div>
                          <h4 className="font-semibold">{card.activeTitle}</h4>
                          <p className="text-sm text-muted-foreground">{card.activeBody}</p>
                        </div>
                        <Button
                          id={`cancel-${addOnSlug}-addon-btn`}
                          variant="outline"
                          onClick={() => setCancelAddOnConfirm(card.addOn)}
                          disabled={isCanceling}
                        >
                          {isCanceling ? t('aiAssistant.cancelling') : t('aiAssistant.cancel')}
                        </Button>
                      </div>
                    </div>
                  ) : isIapTenant ? (
                    <div className="rounded-lg border border-muted bg-muted/30 p-4">
                      <h4 className="font-semibold">{t('aiAssistant.iapUnavailableTitle')}</h4>
                      <p className="text-sm text-muted-foreground mt-1">
                        {t('aiAssistant.iapUnavailableBody')}
                      </p>
                    </div>
                  ) : (
                    <div className="rounded-lg border border-primary/20 bg-primary/5 p-4">
                      <div className="flex items-center justify-between gap-4">
                        <div>
                          <h4 className="font-semibold">{card.addTitle}</h4>
                          <p className="text-sm text-muted-foreground">{card.addBody}</p>
                        </div>
                        <Button
                          id={`purchase-${addOnSlug}-addon-btn`}
                          onClick={() => handlePurchaseAddOn(card.addOn)}
                          disabled={isPurchasing}
                        >
                          {isPurchasing ? t('aiAssistant.startingCheckout') : t('aiAssistant.addButton')}
                        </Button>
                      </div>
                    </div>
                  )}
                </CardContent>
              </Card>
            );
          })}
        </section>
      )}

      {/* Co-managed IT sponsor pool. The editor asks the server whether the purchase surface is open
          (kill switch, configured offer) and renders nothing when it is not, so ordinary
          account/subscription controls are unchanged. Not behind `admits`: a purchase is how the
          first entitlement comes to exist. */}
      <section id="account-co-managed" className="space-y-4 empty:hidden">
        <CoManagedPoolEditor showTotals />
      </section>

      {/* Scheduled License Changes Alert */}
      {scheduledChanges && (
        <Alert variant="info">
          <AlertDescription>
            <p className="font-semibold mb-2">
              {t('scheduledChanges.title')}
            </p>
            <p className="text-sm mb-2">
              <span dangerouslySetInnerHTML={{
                __html: t('scheduledChanges.body', {
                  current: scheduledChanges.current_quantity,
                  scheduled: scheduledChanges.scheduled_quantity,
                  date: new Date(scheduledChanges.effective_date).toLocaleDateString(),
                }),
              }} />
            </p>
            <div className="text-sm space-y-1">
              <div className="flex justify-between">
                <span>{t('scheduledChanges.currentMonthlyCost')}</span>
                <span className="font-medium">${scheduledChanges.current_monthly_cost.toFixed(2)}</span>
              </div>
              <div className="flex justify-between">
                <span>{t('scheduledChanges.newMonthlyCost')}</span>
                <span className="font-medium">
                  ${scheduledChanges.scheduled_monthly_cost.toFixed(2)}
                </span>
              </div>
              <div className="flex justify-between pt-1 border-t border-border">
                <span className="font-semibold">{t('scheduledChanges.monthlySavings')}</span>
                <span className="font-semibold">
                  ${scheduledChanges.monthly_savings.toFixed(2)}
                </span>
              </div>
            </div>
          </AlertDescription>
        </Alert>
      )}

      {/* Primary Actions — Solo users can only upgrade, not manage licenses */}
      {isSolo ? (
        <div className="rounded-lg border border-primary/20 bg-primary/5 p-4">
          <div className="flex items-center justify-between gap-4">
            <div>
              <h4 className="font-semibold">{t('primaryActions.needMoreUsersTitle')}</h4>
              <p className="text-sm text-muted-foreground">
                {t('primaryActions.needMoreUsersBody')}
              </p>
            </div>
            <Button id="upgrade-to-pro-licenses-btn" onClick={() => handleUpgradeClick('pro')} disabled={upgrading || loadingPreview}>
              <Rocket className="mr-2 h-4 w-4" />
              {loadingPreview ? t('common.loading') : t('planTier.upgradeToPro')}
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex space-x-2">
          <Button id="buy-more-licenses-btn" onClick={handleBuyMoreLicenses}>
            <Rocket className="mr-2 h-4 w-4" />
            {t('primaryActions.addLicenses')}
          </Button>
          <Button
            id="reduce-licenses-btn"
            variant="outline"
            onClick={handleReduceLicenses}
          >
            <MinusCircle className="mr-2 h-4 w-4" />
            {t('primaryActions.removeLicenses')}
          </Button>
        </div>
      )}

      {/* Collapsible License Details Section */}
      <Card>
        <CardHeader
          className="cursor-pointer hover:bg-muted/50 transition-colors"
          onClick={() => toggleSection('licenseDetails')}
        >
          <div className="flex items-center justify-between">
            <div className="flex items-center space-x-2">
              <User className="h-5 w-5" />
              <CardTitle>{t('licenseDetails.sectionTitle')}</CardTitle>
            </div>
            {expandedSections.licenseDetails ? (
              <ChevronUp className="h-5 w-5 text-muted-foreground" />
            ) : (
              <ChevronDown className="h-5 w-5 text-muted-foreground" />
            )}
          </div>
        </CardHeader>
        {expandedSections.licenseDetails && (
          <CardContent className="space-y-4">
          {/* Current Plan */}
          <div className="rounded-lg border p-4 bg-muted/50">
            <div className="flex items-center justify-between mb-4">
              <div>
                <h3 className="text-lg font-semibold">{t('licenseDetails.currentPlan')}</h3>
                <p className="text-sm text-muted-foreground">
                  {t('licenseDetails.planLabel', { plan: licenseInfo?.plan_name })}
                </p>
              </div>
              <Badge variant="success">
                {t('common.active')}
              </Badge>
            </div>

            <div className="grid grid-cols-3 gap-4">
              <div>
                <Label className="text-sm text-muted-foreground">{t('licenseDetails.totalLicenses')}</Label>
                <p className="text-2xl font-bold">{licenseInfo?.total_licenses ?? t('licenseDetails.unlimited')}</p>
              </div>
              <div>
                <Label className="text-sm text-muted-foreground">{t('licenseDetails.activeUsers')}</Label>
                <p className="text-2xl font-bold text-green-600">{licenseInfo?.active_licenses}</p>
              </div>
              <div>
                <Label className="text-sm text-muted-foreground">{t('licenseDetails.available')}</Label>
                <p className="text-2xl font-bold text-blue-600">{licenseInfo?.available_licenses ?? t('licenseDetails.unlimited')}</p>
              </div>
            </div>
            <ServicePrincipalUsageRow
              hasPro={tier ? tierHasFeature(tier, TIER_FEATURES.SERVICE_PRINCIPALS) : false}
              className="flex items-center justify-between border-t pt-3 text-sm"
            />
          </div>

          {/* Pricing Info */}
          <div className="space-y-2">
            <div className="flex justify-between items-center">
              <Label>{t('licenseDetails.pricePerLicense')}</Label>
              <span className="font-semibold">{t('licenseDetails.pricePerMonth', { amount: licenseInfo?.price_per_license?.toFixed(2) ?? '0.00' })}</span>
            </div>
            <div className="flex justify-between items-center pt-2 border-t">
              <Label className="font-semibold">{t('licenseDetails.currentMonthlyTotal')}</Label>
              <span className="text-xl font-bold">
                {licenseInfo?.total_licenses !== null
                  ? `$${((licenseInfo?.total_licenses || 0) * (licenseInfo?.price_per_license || 0)).toFixed(2)}`
                  : t('licenseDetails.contactSales')
                }
              </span>
            </div>
          </div>
          </CardContent>
        )}
      </Card>

      {/* Payment Information Section */}
      <Card>
        <CardHeader
          className="cursor-pointer hover:bg-muted/50 transition-colors"
          onClick={() => toggleSection('paymentInfo')}
        >
          <div className="flex items-center justify-between">
            <div className="flex items-center space-x-2">
              <CreditCard className="h-5 w-5" />
              <CardTitle>{t('paymentInfo.sectionTitle')}</CardTitle>
            </div>
            {expandedSections.paymentInfo ? (
              <ChevronUp className="h-5 w-5 text-muted-foreground" />
            ) : (
              <ChevronDown className="h-5 w-5 text-muted-foreground" />
            )}
          </div>
        </CardHeader>
        {expandedSections.paymentInfo && (
          <CardContent className="space-y-6">
          {/* Current Payment Method */}
          <div className="rounded-lg border p-4">
            <h3 className="text-sm font-semibold mb-4">{t('paymentInfo.currentPaymentMethod')}</h3>

            <div className="flex items-center justify-between mb-4">
              <div className="flex items-center space-x-4">
                <div className="h-12 w-16 rounded border flex items-center justify-center bg-muted">
                  <CreditCard className="h-6 w-6" />
                </div>
                <div>
                  <p className="font-semibold">
                    {paymentInfo?.card_brand} •••• {paymentInfo?.card_last4}
                  </p>
                  <p className="text-sm text-muted-foreground">
                    {t('paymentInfo.expires', { month: paymentInfo?.card_exp_month, year: paymentInfo?.card_exp_year })}
                  </p>
                </div>
              </div>
            </div>

            <div className="space-y-2">
              <div className="flex justify-between">
                <Label>{t('paymentInfo.billingEmail')}</Label>
                <span className="text-sm">{paymentInfo?.billing_email}</span>
              </div>
            </div>
          </div>

          {/* Actions */}
          <div className="flex space-x-2">
            <Button id="update-payment-method-btn" onClick={handleUpdatePaymentMethod}>
              {t('paymentInfo.updatePaymentMethod')}
            </Button>
          </div>
          </CardContent>
        )}
      </Card>

      {/* Subscription Details Section */}
      <Card>
        <CardHeader
          className="cursor-pointer hover:bg-muted/50 transition-colors"
          onClick={() => toggleSection('subscriptionDetails')}
        >
          <div className="flex items-center justify-between">
            <div className="flex items-center space-x-2">
              <Calendar className="h-5 w-5" />
              <CardTitle>{t('subscriptionDetails.sectionTitle')}</CardTitle>
            </div>
            {expandedSections.subscriptionDetails ? (
              <ChevronUp className="h-5 w-5 text-muted-foreground" />
            ) : (
              <ChevronDown className="h-5 w-5 text-muted-foreground" />
            )}
          </div>
        </CardHeader>
        {expandedSections.subscriptionDetails && (
          <CardContent className="space-y-6">
          {/* Subscription Status */}
          <div className="rounded-lg border p-4 bg-muted/50">
            <div className="flex items-center justify-between mb-4">
              <h3 className="text-lg font-semibold">{t('subscriptionDetails.subscriptionStatus')}</h3>
              <Badge variant={subscriptionInfo?.status === 'active' ? 'success' : 'default-muted'}>
                {subscriptionInfo?.status ? subscriptionStatusLabel(t, subscriptionInfo.status) : t('common.unknown')}
              </Badge>
            </div>

            <div className="space-y-3">
              <div className="flex justify-between">
                <Label className="text-muted-foreground">{t('subscriptionDetails.billingCycle')}</Label>
                <div className="flex items-center gap-2">
                  <Badge variant="outline">
                    {subscriptionInfo?.billing_interval === 'year' ? t('subscriptionDetails.annual') : t('subscriptionDetails.monthly')}
                  </Badge>
                  <Button
                    id="switch-billing-interval-btn"
                    variant="ghost"
                    size="sm"
                    className="h-7 text-xs"
                    onClick={handleIntervalSwitchClick}
                    disabled={loadingIntervalPreview}
                  >
                    <ArrowRightLeft className="mr-1 h-3 w-3" />
                    {loadingIntervalPreview
                      ? t('common.loading')
                      : subscriptionInfo?.billing_interval === 'year'
                        ? t('subscriptionDetails.switchToMonthly')
                        : t('subscriptionDetails.switchToAnnual')}
                  </Button>
                </div>
              </div>
              <div className="flex justify-between">
                <Label className="text-muted-foreground">{t('subscriptionDetails.currentPeriod')}</Label>
                <span className="text-sm font-medium">
                  {subscriptionInfo?.current_period_start && subscriptionInfo?.current_period_end
                    ? `${formatDate(subscriptionInfo.current_period_start)} - ${formatDate(subscriptionInfo.current_period_end)}`
                    : t('common.notAvailable')}
                </span>
              </div>
              <div className="flex justify-between">
                <Label className="text-muted-foreground">{t('subscriptionDetails.nextBillingDate')}</Label>
                <span className="text-sm font-medium">
                  {formatDate(subscriptionInfo?.next_billing_date)}
                </span>
              </div>
              <div className="flex justify-between pt-2 border-t">
                <Label className="font-semibold">
                  {subscriptionInfo?.billing_interval === 'year' ? t('subscriptionDetails.annualAmount') : t('subscriptionDetails.monthlyAmount')}
                </Label>
                <span className="text-lg font-bold">
                  {typeof subscriptionInfo?.monthly_amount === 'number'
                    ? `$${subscriptionInfo.monthly_amount.toFixed(2)}`
                    : t('common.notAvailable')}
                </span>
              </div>
            </div>
          </div>
          </CardContent>
        )}
      </Card>

      {/* Recent Invoices Section */}
      <Card>
        <CardHeader
          className="cursor-pointer hover:bg-muted/50 transition-colors"
          onClick={() => toggleSection('invoices')}
        >
          <div className="flex items-center justify-between">
            <div className="flex items-center space-x-2">
              <CreditCard className="h-5 w-5" />
              <CardTitle>{t('invoices.sectionTitle')}</CardTitle>
            </div>
            {expandedSections.invoices ? (
              <ChevronUp className="h-5 w-5 text-muted-foreground" />
            ) : (
              <ChevronDown className="h-5 w-5 text-muted-foreground" />
            )}
          </div>
        </CardHeader>
        {expandedSections.invoices && (
          <CardContent>
            {invoices.length > 0 ? (
              <div className="space-y-2 text-sm">
                {invoices.map((invoice) => (
                  <div key={invoice.invoice_id} className="flex justify-between items-center py-3 border-b last:border-b-0">
                    <div>
                      <p className="font-medium">{invoice.period_label}</p>
                      <p className="text-xs text-muted-foreground">
                        {invoice.paid_at
                          ? t('invoices.paidOn', { date: new Date(invoice.paid_at).toLocaleDateString() })
                          : t('invoices.statusLine', { status: invoiceStatusLabels[invoice.status] ?? invoice.status })}
                      </p>
                    </div>
                    <div className="text-right">
                      <p className="font-semibold">${invoice.amount.toFixed(2)}</p>
                      {invoice.invoice_pdf_url && (
                        <Button
                          id={`view-invoice-${invoice.invoice_id}`}
                          variant="link"
                          size="sm"
                          className="h-auto p-0 text-xs"
                          onClick={() => window.open(invoice.invoice_pdf_url!, '_blank')}
                        >
                          {t('invoices.viewPdf')}
                        </Button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <p className="text-sm text-muted-foreground">{t('invoices.noInvoices')}</p>
            )}
          </CardContent>
        )}
      </Card>

      {/* AI Usage billing (add-on) — gated by the ai-usage-billing rollout flag */}
      {aiUsageBillingEnabled && <AiUsageSection />}

      {/* Danger Zone */}
      <Card className="border-destructive/50">
        <CardHeader>
          <CardTitle className="text-destructive">{t('dangerZone.title')}</CardTitle>
        </CardHeader>
        <CardContent>
          {subscriptionInfo?.cancel_at ? (
            <Alert variant="warning" id="cancellation-scheduled-alert">
              <AlertDescription>
                {t('dangerZone.scheduledBody', {
                  date: formatDate(subscriptionInfo.cancel_at),
                })}
              </AlertDescription>
            </Alert>
          ) : (
            <>
              <p className="text-sm text-muted-foreground mb-4">
                {t('dangerZone.body')}
              </p>
              <Button id="cancel-subscription-btn" variant="destructive" onClick={handleCancelSubscription}>
                {t('dangerZone.cancelSubscription')}
              </Button>
            </>
          )}
        </CardContent>
      </Card>

      {/* Reduce Licenses Modal */}
      <ReduceLicensesModal
        isOpen={showReduceModal}
        onClose={() => setShowReduceModal(false)}
        currentLicenseCount={licenseInfo?.total_licenses || 0}
        activeUserCount={licenseInfo?.active_licenses || 0}
        onSuccess={handleReduceSuccess}
      />

      {/* Cancellation Feedback Modal */}
      <CancellationFeedbackModal
        isOpen={showCancellationFeedback}
        onClose={() => setShowCancellationFeedback(false)}
        onConfirm={handleConfirmCancellation}
        subscriptionEndDate={subscriptionInfo?.current_period_end}
        hasScheduledLicenseChange={Boolean(scheduledChanges)}
      />

      <Dialog
        isOpen={checkoutAddOn !== null}
        onClose={() => {
          setCheckoutAddOn(null);
          setAddOnCheckoutClientSecret(null);
          setAddOnStripePromise(null);
        }}
        title={checkoutAddOn ? t('addOns.checkoutTitle', {
          name: ADD_ON_LABELS[checkoutAddOn],
          defaultValue: '{{name}} checkout',
        }) : t('aiCheckoutDialog.title')}
      >
        {addOnCheckoutClientSecret && addOnStripePromise ? (
          <div className="space-y-4">
            <p className="text-sm text-muted-foreground">
              {t('addOns.checkoutBody', {
                defaultValue: 'Complete checkout to activate this add-on for your tenant.',
              })}
            </p>
            <EmbeddedCheckoutProvider stripe={addOnStripePromise} options={{ clientSecret: addOnCheckoutClientSecret }}>
              <EmbeddedCheckout />
            </EmbeddedCheckoutProvider>
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">{t('common.preparingCheckout')}</p>
        )}
      </Dialog>

      {/* Apple IAP: cancel-auto-renew-first modal */}
      <Dialog
        isOpen={showIapAutoRenewModal}
        onClose={() => {
          setShowIapAutoRenewModal(false);
          setIapAutoRenewExpiresAt(null);
        }}
        title={t('iapAutoRenewDialog.title')}
      >
        <div className="space-y-4">
          <p className="text-sm">
            {t('iapAutoRenewDialog.body', { tier: TIER_LABELS[iapUpgradeTargetTier] })}
          </p>
          <div className="rounded-lg bg-muted p-4 text-sm space-y-2">
            <p className="font-semibold">{t('iapAutoRenewDialog.howToTitle')}</p>
            <ol className="list-decimal list-inside space-y-1 text-muted-foreground">
              <li><span dangerouslySetInnerHTML={{ __html: t('iapAutoRenewDialog.step1') }} /></li>
              <li><span dangerouslySetInnerHTML={{ __html: t('iapAutoRenewDialog.step2') }} /></li>
              <li><span dangerouslySetInnerHTML={{ __html: t('iapAutoRenewDialog.step3') }} /></li>
              <li><span dangerouslySetInnerHTML={{ __html: t('iapAutoRenewDialog.step4', { date: iapAutoRenewExpiresAt ? formatDate(iapAutoRenewExpiresAt) : t('iapAutoRenewDialog.currentPeriodFallback') }) }} /></li>
              <li>{t('iapAutoRenewDialog.step5')}</li>
            </ol>
          </div>
          <p className="text-sm text-muted-foreground">
            {t('iapAutoRenewDialog.reassurance', { tier: TIER_LABELS[iapUpgradeTargetTier] })}
          </p>
          <div className="flex justify-end gap-2 pt-2">
            <Button
              id="iap-autorenew-cancel-btn"
              variant="outline"
              onClick={() => {
                setShowIapAutoRenewModal(false);
                setIapAutoRenewExpiresAt(null);
              }}
            >
              {t('iapAutoRenewDialog.notNow')}
            </Button>
            <Button
              id="iap-autorenew-continue-btn"
              onClick={handleRetryIapUpgradeAfterAutoRenewOff}
              disabled={startingIapUpgrade}
            >
              {startingIapUpgrade ? t('iapAutoRenewDialog.checking') : t('iapAutoRenewDialog.continueButton')}
            </Button>
          </div>
        </div>
      </Dialog>

      {/* Apple IAP: embedded Stripe checkout for the transition sub */}
      <Dialog
        isOpen={showIapCheckout}
        onClose={() => {
          setShowIapCheckout(false);
          setIapCheckoutClientSecret(null);
        }}
        title={t('iapCheckoutDialog.title', { tier: TIER_LABELS[iapUpgradeTargetTier] })}
      >
        {iapCheckoutClientSecret && iapStripePromise ? (
          <div className="space-y-4">
            <p className="text-sm text-muted-foreground">
              <span dangerouslySetInnerHTML={{ __html: t('iapCheckoutDialog.body', { tier: TIER_LABELS[iapUpgradeTargetTier] }) }} />
            </p>
            <EmbeddedCheckoutProvider
              stripe={iapStripePromise}
              options={{ clientSecret: iapCheckoutClientSecret }}
            >
              <EmbeddedCheckout />
            </EmbeddedCheckoutProvider>
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">{t('common.preparingCheckout')}</p>
        )}
      </Dialog>

      {/* Apple IAP: confirm cancel pending transition */}
      <ConfirmationDialog
        id="cancel-iap-transition-confirm"
        isOpen={showCancelIapTransitionConfirm}
        onClose={() => setShowCancelIapTransitionConfirm(false)}
        onConfirm={handleCancelIapTransition}
        title={t('cancelIapTransitionDialog.title')}
        confirmLabel={cancelingIapTransition ? t('cancelIapTransitionDialog.cancelling') : t('cancelIapTransitionDialog.confirmLabel')}
        isConfirming={cancelingIapTransition}
        message={
          <div className="space-y-2 text-sm">
            <p>{t('cancelIapTransitionDialog.body1')}</p>
            <p className="text-muted-foreground">{t('cancelIapTransitionDialog.body2')}</p>
          </div>
        }
      />

      {/* Billing Interval Switch Dialog */}
      <ConfirmationDialog
        id="switch-interval-confirm"
        isOpen={showIntervalSwitch}
        onClose={() => setShowIntervalSwitch(false)}
        onConfirm={handleConfirmIntervalSwitch}
        title={intervalPreview?.currentInterval === 'month' ? t('intervalSwitchDialog.titleAnnual') : t('intervalSwitchDialog.titleMonthly')}
        confirmLabel={switchingInterval ? t('intervalSwitchDialog.switching') : t('intervalSwitchDialog.confirm')}
        isConfirming={switchingInterval}
        message={
          intervalPreview ? (
            <div className="space-y-4">
              {intervalPreview.currentInterval === 'month' ? (
                <>
                  <p>{t('intervalSwitchDialog.toAnnualIntro')}</p>
                  <div className="rounded-lg border p-4 space-y-2">
                    <div className="flex justify-between text-sm">
                      <span className="text-muted-foreground">{t('intervalSwitchDialog.currentMonthlyTotal')}</span>
                      <span>${intervalPreview.currentTotal?.toFixed(2)}{t('intervalSwitchDialog.perMonthSuffix')}</span>
                    </div>
                    <div className="flex justify-between text-sm">
                      <span className="text-muted-foreground">{t('intervalSwitchDialog.annualTotal')}</span>
                      <span>${intervalPreview.newTotal?.toFixed(2)}{t('intervalSwitchDialog.perYearSuffix')}</span>
                    </div>
                    <div className="flex justify-between text-sm">
                      <span className="text-muted-foreground">{t('intervalSwitchDialog.equivalentMonthly')}</span>
                      <span>${((intervalPreview.newTotal || 0) / 12).toFixed(2)}{t('intervalSwitchDialog.perMonthSuffix')}</span>
                    </div>
                    {intervalPreview.savingsPercent !== undefined && intervalPreview.savingsPercent > 0 && (
                      <div className="flex justify-between font-semibold pt-2 border-t text-green-600">
                        <span>{t('intervalSwitchDialog.youSave')}</span>
                        <span>{t('intervalSwitchDialog.savingsPercent', { percent: intervalPreview.savingsPercent })}</span>
                      </div>
                    )}
                  </div>
                </>
              ) : (
                <>
                  <p>{t('intervalSwitchDialog.toMonthlyIntro')}</p>
                  <div className="rounded-lg border p-4 space-y-2">
                    <div className="flex justify-between text-sm">
                      <span className="text-muted-foreground">{t('intervalSwitchDialog.currentAnnualTotal')}</span>
                      <span>${intervalPreview.currentTotal?.toFixed(2)}{t('intervalSwitchDialog.perYearSuffix')}</span>
                    </div>
                    <div className="flex justify-between text-sm">
                      <span className="text-muted-foreground">{t('intervalSwitchDialog.newMonthlyTotal')}</span>
                      <span>${intervalPreview.newTotal?.toFixed(2)}{t('intervalSwitchDialog.perMonthSuffix')}</span>
                    </div>
                  </div>
                </>
              )}
              <p className="text-sm text-muted-foreground">
                {t('intervalSwitchDialog.effectiveNote')}
                {intervalPreview.effectiveDate
                  ? t('intervalSwitchDialog.effectiveDateSuffix', { date: new Date(intervalPreview.effectiveDate).toLocaleDateString() })
                  : ''}.
              </p>
            </div>
          ) : (
            t('common.loadingPricingDetails')
          )
        }
      />

      <ConfirmationDialog
        id="cancel-addon-confirm"
        isOpen={cancelAddOnConfirm !== null}
        onClose={() => setCancelAddOnConfirm(null)}
        onConfirm={() => cancelAddOnConfirm && handleCancelAddOn(cancelAddOnConfirm)}
        title={cancelAddOnConfirm ? t('addOns.cancelTitle', {
          name: ADD_ON_LABELS[cancelAddOnConfirm],
          defaultValue: 'Cancel {{name}} add-on?',
        }) : t('cancelAiDialog.title')}
        confirmLabel={cancelingAddOn ? t('cancelAiDialog.cancelling') : t('cancelAiDialog.confirm')}
        isConfirming={cancelingAddOn !== null}
        message={
          <div className="space-y-3">
            <p>
              {cancelAddOnConfirm && t('addOns.cancelBody', {
                name: ADD_ON_LABELS[cancelAddOnConfirm],
                defaultValue: 'This will cancel the {{name}} add-on subscription for this tenant.',
              })}
            </p>
            <p className="text-sm text-muted-foreground">
              {t('addOns.cancelAccessNote', {
                defaultValue: 'Access remains controlled by the active add-on row and may end when Stripe confirms cancellation.',
              })}
            </p>
          </div>
        }
      />

      <ConfirmationDialog
        id="upgrade-tier-confirm"
        isOpen={showUpgradeConfirm}
        onClose={() => setShowUpgradeConfirm(false)}
        onConfirm={handleConfirmUpgrade}
        title={t('upgradeDialog.title', { tier: TIER_LABELS[upgradeTargetTier] })}
        confirmLabel={upgrading ? t('upgradeDialog.upgrading') : t('upgradeDialog.confirm')}
        isConfirming={upgrading}
        message={
          upgradePreview ? (
            <div className="space-y-4">
              <p>
                <span dangerouslySetInnerHTML={{ __html: t('upgradeDialog.intro', { tier: TIER_LABELS[upgradeTargetTier] }) }} />
              </p>

              <div className="rounded-lg border p-4 space-y-2">
                {(upgradePreview.currentMonthly ?? 0) > 0 && (
                  <div className="flex justify-between text-sm">
                    <span className="text-muted-foreground">{t('upgradeDialog.currentMonthlyTotal')}</span>
                    <span>${upgradePreview.currentMonthly?.toFixed(2)}</span>
                  </div>
                )}
                <div className="flex justify-between text-sm">
                  <span className="text-muted-foreground">{t('upgradeDialog.perUserFee', { count: upgradePreview.userCount })}</span>
                  <span>{t('upgradeDialog.perUserFeeValue', {
                    unit: upgradePreview.newUserPrice?.toFixed(2),
                    count: upgradePreview.userCount,
                    total: ((upgradePreview.newUserPrice || 0) * (upgradePreview.userCount || 0)).toFixed(2),
                  })}</span>
                </div>
                <div className="flex justify-between font-semibold pt-2 border-t">
                  <span>{t('upgradeDialog.newMonthlyTotal')}</span>
                  <span>${upgradePreview.newMonthly?.toFixed(2)}{t('upgradeDialog.perMonthSuffix')}</span>
                </div>
              </div>

              {upgradePreview.prorationAmount !== undefined && upgradePreview.prorationAmount > 0 && (
                <div className="rounded-lg border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-900/20 p-3">
                  <p className="text-sm text-amber-800 dark:text-amber-200">
                    <span dangerouslySetInnerHTML={{ __html: t('upgradeDialog.prorationNotice', { amount: upgradePreview.prorationAmount.toFixed(2) }) }} />
                  </p>
                </div>
              )}

              <p className="text-sm text-muted-foreground">
                {(upgradePreview.currentMonthly ?? 0) > 0
                  ? t('upgradeDialog.updateNote')
                  : t('upgradeDialog.newSubNote')}
              </p>
            </div>
          ) : (
            t('common.loadingPricingDetails')
          )
        }
      />

      <ConfirmationDialog
        id="downgrade-tier-confirm"
        isOpen={showDowngradeConfirm}
        onClose={() => setShowDowngradeConfirm(false)}
        onConfirm={handleConfirmDowngrade}
        title={t('downgradeDialog.title')}
        confirmLabel={downgrading ? t('downgradeDialog.downgrading') : t('downgradeDialog.confirm')}
        isConfirming={downgrading}
        message={
          <div className="space-y-4">
            <p><span dangerouslySetInnerHTML={{ __html: t('downgradeDialog.intro') }} /></p>
            <div className="rounded-lg border p-4 space-y-2">
              <div className="flex justify-between text-sm">
                <span className="text-muted-foreground">{t('downgradeDialog.currentActiveUsers')}</span>
                <span>{licenseInfo?.active_licenses ?? 0}</span>
              </div>
              <div className="flex justify-between text-sm">
                <span className="text-muted-foreground">{t('downgradeDialog.targetTier')}</span>
                <span>{t('downgradeDialog.targetSolo')}</span>
              </div>
              <div className="flex justify-between text-sm pt-2 border-t">
                <span className="text-muted-foreground">{t('downgradeDialog.whatChanges')}</span>
                <span>{t('downgradeDialog.flatRate')}</span>
              </div>
            </div>
            <p className="text-sm text-muted-foreground">
              {t('downgradeDialog.footer')}
            </p>
          </div>
        }
      />

      <ConfirmationDialog
        id="start-solo-pro-trial-confirm"
        isOpen={showSoloProTrialConfirm}
        onClose={() => setShowSoloProTrialConfirm(false)}
        onConfirm={handleStartSoloProTrial}
        title={t('soloProTrialDialog.title')}
        confirmLabel={startingSoloProTrial ? t('soloProTrialDialog.starting') : t('soloProTrialDialog.confirm')}
        isConfirming={startingSoloProTrial}
        message={
          <div className="space-y-4">
            <p><span dangerouslySetInnerHTML={{ __html: t('soloProTrialDialog.intro') }} /></p>

            <div className="rounded-lg border p-4 space-y-2">
              <div className="flex justify-between text-sm">
                <span className="text-muted-foreground">{t('soloProTrialDialog.trialPeriod')}</span>
                <span>{t('soloProTrialDialog.thirtyDays')}</span>
              </div>
              <div className="flex justify-between text-sm pt-2 border-t">
                <span className="text-muted-foreground">{t('soloProTrialDialog.billingDuringTrial')}</span>
                <span>{t('soloProTrialDialog.billingDuringTrialValue')}</span>
              </div>
              <div className="flex justify-between text-sm pt-2 border-t">
                <span className="text-muted-foreground">{t('soloProTrialDialog.afterTrialEnds')}</span>
                <span>{t('soloProTrialDialog.afterTrialEndsValue')}</span>
              </div>
            </div>

            <div className="rounded-lg border border-blue-200 bg-blue-50 dark:border-blue-800 dark:bg-blue-900/20 p-3">
              <p className="text-sm text-blue-800 dark:text-blue-200">
                {t('soloProTrialDialog.infoBox')}
              </p>
            </div>
          </div>
        }
      />

      {/* AlgaDesk → AlgaPSA product upgrade dialog */}
      <Dialog
        id="product-upgrade-dialog"
        isOpen={showProductUpgradeDialog}
        onClose={handleCloseProductUpgrade}
        title={t('productUpgrade.dialogTitle')}
      >
        {productUpgradeStatus.state === 'running' ? (
          <div className="space-y-4">
            <div className="flex items-center gap-2">
              <Rocket className="h-5 w-5 text-primary animate-pulse" />
              <p className="font-semibold">{t('productUpgrade.inProgressTitle')}</p>
            </div>
            <p className="text-sm text-muted-foreground">{t('productUpgrade.inProgressBody')}</p>
            <div className="rounded-lg border p-4 space-y-2 text-sm">
              <div className="flex justify-between">
                <span className="text-muted-foreground">{t('productUpgrade.currentStepLabel')}</span>
                <span className="font-medium">
                  {productUpgradeStatus.currentStep
                    ? productUpgradeStepLabels[productUpgradeStatus.currentStep] ?? t('productUpgrade.preparingStep')
                    : t('productUpgrade.preparingStep')}
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-muted-foreground">{t('productUpgrade.completedStepsLabel')}</span>
                <span className="font-medium">{productUpgradeStatus.completedSteps.length}</span>
              </div>
            </div>
          </div>
        ) : productUpgradeStatus.state === 'completed' ? (
          <div className="space-y-4">
            <div className="flex items-center gap-2">
              <CheckCircle className="h-5 w-5 text-green-600" />
              <p className="font-semibold">{t('productUpgrade.successTitle')}</p>
            </div>
            <p className="text-sm text-muted-foreground">{t('productUpgrade.successBody')}</p>
            <div className="rounded-lg border border-blue-200 bg-blue-50 dark:border-blue-800 dark:bg-blue-900/20 p-3">
              <p className="text-sm text-blue-800 dark:text-blue-200">{t('productUpgrade.successReloginNotice')}</p>
            </div>
            <div className="flex justify-end pt-2">
              <Button id="product-upgrade-done-button" onClick={handleCloseProductUpgrade}>
                {t('productUpgrade.successDone')}
              </Button>
            </div>
          </div>
        ) : productUpgradeStatus.state === 'failed' ? (
          <div className="space-y-4">
            <Alert variant="destructive">
              <AlertDescription>
                <p className="font-semibold">{t('productUpgrade.failedTitle')}</p>
                <p className="text-sm">{t('productUpgrade.failedBody')}</p>
                {productUpgradeStatus.error && (
                  <p className="text-sm mt-2 font-mono break-words">{productUpgradeStatus.error}</p>
                )}
              </AlertDescription>
            </Alert>
            <div className="flex justify-end gap-2 pt-2">
              <Button
                id="product-upgrade-close-button"
                variant="outline"
                onClick={handleCloseProductUpgrade}
                disabled={startingProductUpgrade}
              >
                {t('productUpgrade.close')}
              </Button>
              <Button
                id="product-upgrade-retry-button"
                onClick={handleStartProductUpgrade}
                disabled={startingProductUpgrade}
              >
                {startingProductUpgrade ? t('productUpgrade.retrying') : t('productUpgrade.retry')}
              </Button>
            </div>
          </div>
        ) : (
          <div className="space-y-4">
            {loadingProductUpgradePreview ? (
              <p className="text-sm text-muted-foreground">{t('common.loadingPricingDetails')}</p>
            ) : productUpgradePreviewFailed || !productUpgradePreview ? (
              <>
                <Alert variant="destructive">
                  <AlertDescription>{t('productUpgrade.previewFailed')}</AlertDescription>
                </Alert>
                <div className="flex justify-end gap-2 pt-2">
                  <Button
                    id="product-upgrade-cancel-button"
                    variant="outline"
                    onClick={handleCloseProductUpgrade}
                  >
                    {t('productUpgrade.cancel')}
                  </Button>
                  <Button
                    id="product-upgrade-preview-retry-button"
                    onClick={loadProductUpgradePreview}
                  >
                    {t('productUpgrade.retry')}
                  </Button>
                </div>
              </>
            ) : (
              <>
                <p>
                  <span dangerouslySetInnerHTML={{ __html: t('productUpgrade.intro') }} />
                </p>
                <div className="rounded-lg border p-4 space-y-2 text-sm">
                  <div className="flex justify-between">
                    <span className="text-muted-foreground">{t('productUpgrade.targetPerSeatLabel')}</span>
                    <span>{t('productUpgrade.perSeatValue', { amount: productUpgradePreview.targetPerSeat.toFixed(2) })}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-muted-foreground">{t('productUpgrade.seatCountLabel')}</span>
                    <span>{productUpgradePreview.seatCount}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-muted-foreground">{t('productUpgrade.billingIntervalLabel')}</span>
                    <span>
                      {productUpgradePreview.billingInterval === 'year'
                        ? t('productUpgrade.intervalYear')
                        : t('productUpgrade.intervalMonth')}
                    </span>
                  </div>
                  <div className="flex justify-between font-semibold pt-2 border-t">
                    <span>{t('productUpgrade.dueTodayLabel')}</span>
                    <span>
                      {productUpgradePreview.prorationAmount !== null
                        ? `$${productUpgradePreview.prorationAmount.toFixed(2)}`
                        : t('productUpgrade.dueTodayUnknown')}
                    </span>
                  </div>
                </div>
                {productUpgradePreview.prorationAmount === null && (
                  <div className="rounded-lg border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-900/20 p-3">
                    <p className="text-sm text-amber-800 dark:text-amber-200">
                      {t('productUpgrade.prorationFallback')}
                    </p>
                  </div>
                )}
                <div className="flex justify-end gap-2 pt-2">
                  <Button
                    id="product-upgrade-cancel-button"
                    variant="outline"
                    onClick={handleCloseProductUpgrade}
                    disabled={startingProductUpgrade}
                  >
                    {t('productUpgrade.cancel')}
                  </Button>
                  <Button
                    id="product-upgrade-confirm-button"
                    onClick={handleStartProductUpgrade}
                    disabled={startingProductUpgrade}
                  >
                    {startingProductUpgrade ? t('productUpgrade.confirming') : t('productUpgrade.confirm')}
                  </Button>
                </div>
              </>
            )}
          </div>
        )}
      </Dialog>
    </div>
  );
}
