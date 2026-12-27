"use client";

/**
 * Appliance-facing AI add-on section (plan §8, §5.3).
 *
 * Rendered inside the self-host License management page for Enterprise
 * installs. Two cards:
 *
 *  1. Data-sharing consent — explains that AI features send ticket/email/chat
 *     content to Nine Minds cloud and onward to model providers, shows the
 *     recorded consent status, and drives grant/revoke through the gateway
 *     consent actions.
 *  2. AI credits balance — the gateway account summary (included/top-up split,
 *     grace + low-balance indicators, subscription status). Purchases happen in
 *     the nm-store portal, not in-app: the subscribe and top-up controls link
 *     OUT to that portal.
 *
 * Consent and balance are fetched independently so that a gateway problem in
 * one surface degrades to a caught error state without taking down the other
 * card or the rest of the licenses page.
 */

import React, { useCallback, useEffect, useState } from "react";
import {
  CheckCircle2,
  ExternalLink,
  RefreshCw,
  ShieldCheck,
  ShieldOff,
} from "lucide-react";
import { Button } from "@alga-psa/ui/components/Button";
import { Alert, AlertDescription } from "@alga-psa/ui/components/Alert";
import { Badge, type BadgeVariant } from "@alga-psa/ui/components/Badge";
import {
  SettingsFact,
  SettingsFacts,
  SettingsPart,
  SettingsRow,
  SettingsSection,
  SettingsSections,
} from "@alga-psa/ui/components/SettingsSection";
import { ConfirmationDialog } from "@alga-psa/ui/components/ConfirmationDialog";
import { useTranslation } from "@alga-psa/ui/lib/i18n/client";
import {
  getAiConsentStatus,
  grantAiConsent,
  revokeAiConsent,
} from "@ee/lib/actions/aiConsentActions";
import { getAiAccountSummary } from "@ee/lib/actions/aiUsageActions";
import type {
  AiAccountSummary,
  AiSubscriptionStatus,
} from "@ee/lib/aiGateway/types";

type ConsentStatus = Awaited<ReturnType<typeof getAiConsentStatus>>;

/**
 * Version string for the data-sharing terms the appliance operator accepts.
 * TODO: source this from a central, gateway-shared config (the same value the
 * gateway records against consent) instead of hard-coding it in the UI.
 */
const AI_DATA_SHARING_TERMS_VERSION = "2026-07-01";

/**
 * nm-store portal path for the AI add-on (subscribe / top-up / manage).
 * TODO: confirm the final portal path once the nm-store portal PR lands
 * (plan §8); the base host is deployment config.
 */
const NM_STORE_PORTAL_PATH = "/portal/ai";

/** Build a link OUT to the nm-store portal — appliances never check out in-app. */
function buildNmStorePortalUrl(path: string = NM_STORE_PORTAL_PATH): string {
  const base = (
    process.env.NEXT_PUBLIC_NM_STORE_URL || "https://store.nineminds.com"
  ).replace(/\/+$/, "");
  return `${base}${path}`;
}

const fullNumberFormatter = new Intl.NumberFormat();

function formatFull(value: number): string {
  return fullNumberFormatter.format(value);
}

function formatDateTime(value: string | null): string | null {
  if (!value) return null;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

function subscriptionBadge(status: AiSubscriptionStatus): BadgeVariant {
  switch (status) {
    case "active":
    case "trialing":
      return "success";
    case "past_due":
      return "warning";
    case "canceled":
    case "unpaid":
      return "error";
    case "none":
    default:
      return "default-muted";
  }
}

export default function ApplianceAiSection(): React.JSX.Element {
  const { t } = useTranslation("msp/licensing");

  const [consent, setConsent] = useState<ConsentStatus | null>(null);
  const [consentError, setConsentError] = useState(false);
  const [summary, setSummary] = useState<AiAccountSummary | null>(null);
  const [summaryError, setSummaryError] = useState(false);
  const [loading, setLoading] = useState(true);

  const [showAcceptDialog, setShowAcceptDialog] = useState(false);
  const [showRevokeDialog, setShowRevokeDialog] = useState(false);
  const [mutating, setMutating] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    // Two independent gateway reads: a failure in one must not blank the other.
    const [consentResult, summaryResult] = await Promise.allSettled([
      getAiConsentStatus(),
      getAiAccountSummary(),
    ]);

    if (consentResult.status === "fulfilled") {
      setConsent(consentResult.value);
      setConsentError(false);
    } else {
      setConsentError(true);
    }

    if (summaryResult.status === "fulfilled") {
      // Unavailable (gateway not configured) is treated like a failed read so
      // the existing "balance unavailable" state renders instead of a balance.
      const result = summaryResult.value;
      setSummary(result.status === "ok" ? result.data : null);
      setSummaryError(result.status !== "ok");
    } else {
      setSummaryError(true);
    }

    setLoading(false);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const handleGrant = useCallback(async () => {
    setMutating(true);
    try {
      await grantAiConsent(AI_DATA_SHARING_TERMS_VERSION);
      setShowAcceptDialog(false);
      await load();
    } finally {
      setMutating(false);
    }
  }, [load]);

  const handleRevoke = useCallback(async () => {
    setMutating(true);
    try {
      await revokeAiConsent();
      setShowRevokeDialog(false);
      await load();
    } finally {
      setMutating(false);
    }
  }, [load]);

  if (loading) {
    return (
      <SettingsSection
        id="appliance-ai-section"
        title={t("aiConsent.title", { defaultValue: "AI data sharing" })}
        description={t("aiConsent.subtitle")}
      >
        <div className="h-8 w-72 max-w-full animate-pulse rounded skeleton-fill" />
        <div className="h-4 w-full animate-pulse rounded skeleton-fill" />
      </SettingsSection>
    );
  }

  const status = consent?.status ?? "missing";
  const hasConsent = status === "granted";
  const grantedAt = formatDateTime(consent?.grantedAt ?? null);

  return (
    <div id="appliance-ai-section">
      <SettingsSections>
        {/* ---- Data-sharing consent card ------------------------------------ */}
        <SettingsSection
          id="appliance-ai-consent-card"
          title={(
            <span className="flex flex-wrap items-center gap-2">
              {t("aiConsent.title", { defaultValue: "AI data sharing" })}
              <Badge
                id="appliance-ai-consent-status"
                variant={hasConsent ? "success" : status === "revoked" ? "error" : "default-muted"}
                className="gap-1.5"
              >
                {hasConsent ? (
                  <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                ) : (
                  <ShieldOff className="h-3.5 w-3.5" aria-hidden="true" />
                )}
                {hasConsent
                  ? t("aiConsent.status.granted", { defaultValue: "Consent granted" })
                  : status === "revoked"
                    ? t("aiConsent.status.revoked", { defaultValue: "Consent revoked" })
                    : t("aiConsent.status.missing", { defaultValue: "Not granted" })}
              </Badge>
            </span>
          )}
          description={t("aiConsent.subtitle", {
            defaultValue:
              "Required for AI features on this appliance. Review what leaves your network before turning AI on.",
          })}
        >
          {consentError ? (
            <Alert id="appliance-ai-consent-error" variant="warning">
              <AlertDescription>
                {t("aiConsent.unreachable", {
                  defaultValue:
                    "Could not reach the AI service to load the current consent status. Try again shortly.",
                })}
              </AlertDescription>
            </Alert>
          ) : (
            <>
              <p className="max-w-3xl text-sm text-[rgb(var(--color-text-600))]">
                {t("aiConsent.explainer", {
                  defaultValue:
                    "When AI is enabled, the content AI works on — including ticket text, email bodies, and chat messages — is sent from this appliance to the Nine Minds cloud AI service, and from there to third-party model providers to generate responses. Nothing is sent until you grant consent below.",
                })}
              </p>

              {(hasConsent || consent?.termsVersion || grantedAt) && (
                <SettingsFacts>
                  {consent?.termsVersion ? (
                    <SettingsFact label={t("aiConsent.termsVersion", { defaultValue: "Terms version" })}>
                      <span id="appliance-ai-consent-terms-version" className="font-mono">
                        {consent.termsVersion}
                      </span>
                    </SettingsFact>
                  ) : null}
                  {grantedAt ? (
                    <SettingsFact label={t("aiConsent.grantedAt", { defaultValue: "Granted" })}>
                      <span id="appliance-ai-consent-granted-at">{grantedAt}</span>
                    </SettingsFact>
                  ) : null}
                </SettingsFacts>
              )}

              <SettingsRow>
                {hasConsent ? (
                  <Button
                    id="appliance-ai-consent-revoke"
                    variant="outline"
                    onClick={() => setShowRevokeDialog(true)}
                    disabled={mutating}
                    className="gap-2"
                  >
                    <ShieldOff className="h-4 w-4" aria-hidden="true" />
                    {t("aiConsent.revoke", { defaultValue: "Revoke consent" })}
                  </Button>
                ) : (
                  <Button
                    id="appliance-ai-consent-accept"
                    onClick={() => setShowAcceptDialog(true)}
                    disabled={mutating}
                    className="gap-2"
                  >
                    <ShieldCheck className="h-4 w-4" aria-hidden="true" />
                    {t("aiConsent.accept", { defaultValue: "Accept and enable AI" })}
                  </Button>
                )}
              </SettingsRow>
            </>
          )}
        </SettingsSection>

        {/* ---- AI credits balance card -------------------------------------- */}
        <BalanceCard
          summary={summary}
          summaryError={summaryError}
          hasConsent={hasConsent}
          onRefresh={() => void load()}
        />
      </SettingsSections>

      {/* ---- Confirmation dialogs ----------------------------------------- */}
      <ConfirmationDialog
        id="appliance-ai-consent-accept-confirm"
        isOpen={showAcceptDialog}
        onClose={() => setShowAcceptDialog(false)}
        onConfirm={handleGrant}
        isConfirming={mutating}
        title={t("aiConsent.acceptDialog.title", {
          defaultValue: "Enable AI data sharing?",
        })}
        confirmLabel={
          mutating
            ? t("aiConsent.acceptDialog.confirming", { defaultValue: "Enabling…" })
            : t("aiConsent.acceptDialog.confirm", { defaultValue: "I agree, enable AI" })
        }
        message={
          <div className="space-y-3 text-sm text-[rgb(var(--color-text-700))]">
            <p>
              {t("aiConsent.acceptDialog.body", {
                defaultValue:
                  "By continuing you agree that AI features may transmit ticket, email, and chat content from this appliance to the Nine Minds cloud AI service and onward to third-party model providers for processing.",
              })}
            </p>
            <p className="text-[rgb(var(--color-text-500))]">
              {t("aiConsent.acceptDialog.termsVersion", {
                defaultValue: "Data-sharing terms version: {{version}}",
                version: AI_DATA_SHARING_TERMS_VERSION,
              })}
            </p>
          </div>
        }
      />

      <ConfirmationDialog
        id="appliance-ai-consent-revoke-confirm"
        isOpen={showRevokeDialog}
        onClose={() => setShowRevokeDialog(false)}
        onConfirm={handleRevoke}
        isConfirming={mutating}
        title={t("aiConsent.revokeDialog.title", {
          defaultValue: "Revoke AI data sharing?",
        })}
        confirmLabel={
          mutating
            ? t("aiConsent.revokeDialog.confirming", { defaultValue: "Revoking…" })
            : t("aiConsent.revokeDialog.confirm", { defaultValue: "Revoke consent" })
        }
        message={
          <div className="space-y-2 text-sm text-[rgb(var(--color-text-700))]">
            <p>
              {t("aiConsent.revokeDialog.body", {
                defaultValue:
                  "AI features stop working immediately across this appliance. No further content will be sent to the cloud AI service until consent is granted again.",
              })}
            </p>
          </div>
        }
      />
    </div>
  );
}

interface BalanceCardProps {
  summary: AiAccountSummary | null;
  summaryError: boolean;
  hasConsent: boolean;
  onRefresh: () => void;
}

function BalanceCard({
  summary,
  summaryError,
  hasConsent,
  onRefresh,
}: BalanceCardProps): React.JSX.Element {
  const { t } = useTranslation("msp/licensing");
  const portalUrl = buildNmStorePortalUrl();

  const subscribed = !!summary && summary.subscriptionStatus !== "none";
  const total = summary?.totalBalanceCredits ?? 0;
  const inGrace = subscribed && total <= 0;
  const lowBalance = subscribed && !!summary?.lowBalance && !inGrace;

  return (
    <SettingsSection
      id="appliance-ai-balance-card"
      title={(
        <span className="flex flex-wrap items-center gap-2">
          {t("aiBalance.title", { defaultValue: "AI credits" })}
          {summary ? (
            <Badge id="appliance-ai-balance-status" variant={subscriptionBadge(summary.subscriptionStatus)}>
              {t(`aiBalance.status.${summary.subscriptionStatus}`, {
                defaultValue: summary.subscriptionStatus,
              })}
            </Badge>
          ) : null}
        </span>
      )}
      description={t("aiBalance.subtitle", {
        defaultValue:
          "Prepaid credits fund AI features on this appliance. Purchases are made in the Nine Minds store.",
      })}
      actions={(
        <Button
          id="appliance-ai-balance-refresh"
          variant="ghost"
          onClick={onRefresh}
          aria-label={t("aiBalance.refresh", { defaultValue: "Refresh" })}
          title={t("aiBalance.refresh", { defaultValue: "Refresh" })}
        >
          <RefreshCw className="h-4 w-4" aria-hidden="true" />
        </Button>
      )}
    >
      {summaryError ? (
        <Alert id="appliance-ai-balance-error" variant="warning">
          <AlertDescription>
            {t("aiBalance.unreachable", {
              defaultValue:
                "Could not reach the AI service to load your credit balance. Try again shortly.",
            })}
          </AlertDescription>
        </Alert>
      ) : (
        <>
          {/* AI blocked until consent is granted (balance still shown). */}
          {!hasConsent ? (
            <Alert id="appliance-ai-balance-blocked" variant="warning" role="status">
              <AlertDescription>
                {t("aiBalance.blockedPendingConsent", {
                  defaultValue:
                    "AI is blocked until data-sharing consent is granted above. Credits are not consumed while AI is off.",
                })}
              </AlertDescription>
            </Alert>
          ) : null}

          {!subscribed ? (
            /* --- Subscribe upsell: link OUT to the nm-store portal --- */
            <SettingsPart
              title={t("aiBalance.upsell.heading", {
                defaultValue: "Subscribe to the AI add-on",
              })}
              help={t("aiBalance.upsell.body", {
                defaultValue:
                  "There is no active AI subscription for this appliance. Subscribe in the Nine Minds store to receive a monthly credit allotment; the store manages payment and top-ups.",
              })}
            >
              <SettingsRow>
                <Button
                  id="appliance-ai-portal-link"
                  asChild
                >
                  <a href={portalUrl} target="_blank" rel="noopener noreferrer" className="gap-2">
                    <ExternalLink className="h-4 w-4" aria-hidden="true" />
                    {t("aiBalance.upsell.subscribe", {
                      defaultValue: "Subscribe in the store",
                    })}
                  </a>
                </Button>
              </SettingsRow>
            </SettingsPart>
          ) : (
            /* --- Subscribed: balance split + grace/low indicators --- */
            <>
              {inGrace ? (
                <Alert id="appliance-ai-balance-grace" variant="warning" role="status">
                  <AlertDescription>
                    {t("aiBalance.grace", {
                      defaultValue:
                        "Credits are exhausted. AI keeps working within a small grace buffer of {{grace}} credits before it hard-stops — top up to avoid interruption.",
                      grace: formatFull(summary?.graceLimitCredits ?? 0),
                    })}
                  </AlertDescription>
                </Alert>
              ) : null}

              {lowBalance ? (
                <Alert id="appliance-ai-balance-low" variant="warning" role="status">
                  <AlertDescription>
                    {t("aiBalance.low", {
                      defaultValue:
                        "Credit balance is running low. Top up in the store to avoid interruptions.",
                    })}
                  </AlertDescription>
                </Alert>
              ) : null}

              <div className="grid grid-cols-1 gap-field sm:grid-cols-3">
                <div
                  className={`rounded-lg border p-tile ${
                    inGrace || lowBalance
                      ? "border-amber-300 bg-amber-50/60 dark:border-amber-700/60 dark:bg-amber-950/20"
                      : "border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-background))]"
                  }`}
                >
                  <p className="text-sm text-[rgb(var(--color-text-500))]">
                    {t("aiBalance.total", { defaultValue: "Total balance" })}
                  </p>
                  <p
                    id="appliance-ai-balance-total"
                    className={`text-2xl font-bold ${
                      total <= 0
                        ? "text-red-600 dark:text-red-400"
                        : "text-[rgb(var(--color-text-900))]"
                    }`}
                  >
                    {formatFull(total)}
                  </p>
                  <p className="text-xs text-[rgb(var(--color-text-400))]">
                    {t("aiBalance.creditsUnit", { defaultValue: "credits" })}
                  </p>
                </div>
                <div className="rounded-lg border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-background))] p-tile">
                  <p className="text-sm text-[rgb(var(--color-text-500))]">
                    {t("aiBalance.included", { defaultValue: "Included (monthly)" })}
                  </p>
                  <p
                    id="appliance-ai-balance-included"
                    className="text-2xl font-bold text-[rgb(var(--color-text-900))]"
                  >
                    {formatFull(summary?.includedBalanceCredits ?? 0)}
                  </p>
                  <p className="text-xs text-[rgb(var(--color-text-400))]">
                    {t("aiBalance.resetsMonthly", { defaultValue: "resets each cycle" })}
                  </p>
                </div>
                <div className="rounded-lg border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-background))] p-tile">
                  <p className="text-sm text-[rgb(var(--color-text-500))]">
                    {t("aiBalance.topup", { defaultValue: "Top-up (persists)" })}
                  </p>
                  <p
                    id="appliance-ai-balance-topup"
                    className="text-2xl font-bold text-[rgb(var(--color-text-900))]"
                  >
                    {formatFull(summary?.topupBalanceCredits ?? 0)}
                  </p>
                  <p className="text-xs text-[rgb(var(--color-text-400))]">
                    {t("aiBalance.carriesOver", { defaultValue: "carries over" })}
                  </p>
                </div>
              </div>

              <SettingsPart
                title={t("aiBalance.manage.heading", {
                  defaultValue: "Buy credits or manage the subscription",
                })}
                help={t("aiBalance.manage.body", {
                  defaultValue:
                    "Top-ups, auto-top-up, and subscription changes are handled in the Nine Minds store.",
                })}
              >
                <SettingsRow>
                  <Button
                    id="appliance-ai-topup-link"
                    variant="outline"
                    asChild
                  >
                    <a href={portalUrl} target="_blank" rel="noopener noreferrer" className="gap-2">
                      <ExternalLink className="h-4 w-4" aria-hidden="true" />
                      {t("aiBalance.manage.openStore", {
                        defaultValue: "Open the store",
                      })}
                    </a>
                  </Button>
                </SettingsRow>
              </SettingsPart>
            </>
          )}
        </>
      )}
    </SettingsSection>
  );
}
