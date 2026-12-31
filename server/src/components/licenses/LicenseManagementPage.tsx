"use client";

import React, { useEffect, useState, useTransition } from "react";
import { useSession } from "next-auth/react";
import { useRouter } from "next/navigation";
import type { TFunction } from "i18next";
import { Crown, ExternalLink, RefreshCw, Sparkles } from "lucide-react";
import { Button } from "@alga-psa/ui/components/Button";
import { Alert, AlertDescription } from "@alga-psa/ui/components/Alert";
import { Badge, type BadgeVariant } from "@alga-psa/ui/components/Badge";
import { Input } from "@alga-psa/ui/components/Input";
import { TextArea } from "@alga-psa/ui/components/TextArea";
import { SettingsPageFrame } from "@alga-psa/ui/components/SettingsPageFrame";
import {
  SettingsFact,
  SettingsFacts,
  SettingsPart,
  SettingsRow,
  SettingsSection,
  SettingsSections,
} from "@alga-psa/ui/components/SettingsSection";
import SettingsTabSkeleton from "@alga-psa/ui/components/skeletons/SettingsTabSkeleton";
import {
  getLicenseStatus,
  submitLicense,
  startTrial,
  connectAppliance,
  refreshLicenseNow,
} from "@/lib/actions/licenseManagementActions";
import type { LicenseStatus } from "@/lib/actions/licenseManagementActions";
import { notifyLicenseStatusChanged } from "./LicenseBanner";
import {
  getErrorMessage,
  isActionPermissionError,
} from "@alga-psa/ui/lib/errorHandling";
import { isEnterpriseEdition } from "@/lib/features";
import ApplianceAiSection from "@/components/licenses/ApplianceAiSection";
import { ServicePrincipalUsageRow } from "@enterprise/components/service-principals/ServicePrincipalUsageRow";
import { TIER_FEATURES, tierHasFeature, type TenantTier } from "@alga-psa/types";
import { useFormatters, useTranslation } from "@alga-psa/ui/lib/i18n/client";

type Tone = "neutral" | "success" | "warning" | "danger" | "premium";

/**
 * The Nine Minds customer licensing portal: buying Pro, changing seats, and
 * reissuing activation codes all happen there (sign-in is a link emailed to the
 * registered address). Overridable for non-production environments.
 */
const PORTAL_URL =
  process.env.NEXT_PUBLIC_NINEMINDS_PORTAL_URL ||
  "https://www.nineminds.com/portal";

function formatDate(value: string | null) {
  if (!value) return null;
  return new Date(value).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

function formatDateTime(value: string | null) {
  if (!value) return null;
  return new Date(value).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

function tierLabel(tier: string | null, t: TFunction) {
  if (!tier) {
    return t("managementPage.tiers.unknown", { defaultValue: "Unknown tier" });
  }
  return t(`managementPage.tiers.${tier}`, {
    defaultValue: `${tier.charAt(0).toUpperCase()}${tier.slice(1)}`,
  });
}

/**
 * Localized text for a failed "Refresh license now". The two check-in failures
 * that need their own wording are keyed by `code`; anything else falls back to
 * the action's English `error`.
 */
function refreshErrorMessage(
  result: { error?: string; code?: string; status?: LicenseStatus },
  t: TFunction,
  formatLocaleDate: ReturnType<typeof useFormatters>["formatDate"],
): string | undefined {
  if (result.code === "credential_revoked") {
    return t("managementPage.errors.credentialRevoked", {
      defaultValue:
        "This appliance’s license credential was revoked. Connect it again with a new claim code from the licensing portal.",
    });
  }
  if (result.code === "subscription_lapsed" && result.status?.storedLicenseWrongTenant) {
    // What ended is the other registration's subscription, not this appliance's.
    const { state, expiresAt } = result.status;
    const head = t("managementPage.errors.otherRegistrationEnded", {
      defaultValue:
        "The Pro subscription that ended belongs to a different registration, not to this appliance.",
    });
    return state === "trial" && expiresAt
      ? `${head} ${t("managementPage.errors.trialNotAffected", {
          date: formatLocaleDate(expiresAt, { month: "short", day: "numeric", year: "numeric" }),
          defaultValue: "Your Pro trial is not affected and keeps running until {{date}}.",
        })}`
      : `${head} ${t("managementPage.errors.activateCorrectLicense", {
          defaultValue: "Activate the correct license to unlock paid features.",
        })}`;
  }
  if (result.code === "subscription_lapsed") {
    const sub = result.status?.subscription;
    const date = formatDate(sub?.endsAt ?? result.status?.expiresAt ?? null);
    const stillPro = sub?.phase === "ending";
    const paymentFailed = sub?.cause === "payment_failed";
    const head = paymentFailed
      ? stillPro
        ? date
          ? t("managementPage.errors.subscriptionEndingPaymentFailed", {
              date,
              defaultValue: "Your Pro subscription ended — payment failed. Pro ends on {{date}}.",
            })
          : t("managementPage.errors.subscriptionEndingPaymentFailedNoDate", {
              defaultValue: "Your Pro subscription ended — payment failed.",
            })
        : t("managementPage.errors.subscriptionEndedPaymentFailed", {
            defaultValue: "Pro ended — payment failed. Your appliance runs Essentials.",
          })
      : stillPro
      ? date
        ? t("managementPage.errors.subscriptionEnding", {
            date,
            defaultValue: "Your Pro subscription has been cancelled. Pro ends on {{date}}.",
          })
        : t("managementPage.errors.subscriptionEndingNoDate", {
            defaultValue: "Your Pro subscription has been cancelled.",
          })
      : t("managementPage.errors.subscriptionEnded", {
          defaultValue: "Your Pro subscription has ended. This appliance is on the free edition.",
        });
    return sub?.resubscribeUrl
      ? `${head} ${t("managementPage.errors.resubscribeAt", {
          url: sub.resubscribeUrl,
          defaultValue: "Resubscribe at {{url}}.",
        })}`
      : `${head} ${t("managementPage.errors.resubscribeToRestore", {
          defaultValue: "Resubscribe to restore Pro.",
        })}`;
  }
  return result.error;
}

/**
 * Localized text for a refused claim code, keyed by `code`; anything else falls
 * back to the action's English `error`.
 */
function claimCodeErrorMessage(
  result: { error?: string; code?: string },
  t: TFunction,
): string | undefined {
  switch (result.code) {
    case "tenant_mismatch":
      return t("managementPage.errors.claimCodeTenantMismatch", {
        defaultValue:
          "This activation code belongs to a different registration, so nothing was changed on this appliance. In the licensing portal, open the registration for this appliance and issue an activation code there. If Pro was bought under the other registration, contact Nine Minds support to move it.",
      });
    case "install_code_not_activation":
      return t("managementPage.errors.installCodeNotActivation", {
        defaultValue:
          "This is an install code, not an activation code, so nothing was activated. After buying Pro, get an activation code from the licensing portal and enter it here.",
      });
    case "superseded_claim_code":
      return t("managementPage.errors.claimCodeSuperseded", {
        defaultValue:
          "This claim code was replaced by a newer one. Use the newest code from the licensing portal.",
      });
    case "invalid_claim_code":
      return t("managementPage.errors.claimCodeInvalid", {
        defaultValue: "Invalid claim code. Check the code and try again.",
      });
    case "expired_claim_code":
      return t("managementPage.errors.claimCodeExpired", {
        defaultValue:
          "This claim code has expired. Request a new one from the licensing portal.",
      });
    case "consumed_claim_code":
      return t("managementPage.errors.claimCodeConsumed", {
        defaultValue: "This claim code has already been used.",
      });
    case "invalid_license_response":
      return t("managementPage.errors.claimCodeLicenseUnusable", {
        defaultValue:
          "The license service returned a license that cannot be used on this appliance, so nothing was changed. Contact Nine Minds support.",
      });
    case "server_error":
      return t("managementPage.errors.licenseServiceUnavailable", {
        defaultValue: "The license service is not available right now. Try again shortly.",
      });
    case "license_service_unreachable":
      return t("managementPage.errors.licenseServiceUnreachable", {
        defaultValue:
          "This appliance could not reach the license service. Check the appliance’s internet connection and try again.",
      });
    case "registration_rejected":
      return t("managementPage.errors.claimCodeRejected", {
        defaultValue: "Registration failed. Check the claim code and try again.",
      });
    default:
      return result.error;
  }
}

function statusPresentation(
  status: LicenseStatus,
  t: TFunction,
): {
  title: string;
  description: string;
  badge: string;
  tone: Tone;
} {
  switch (status.state) {
    case "trial":
      return {
        title: t("managementPage.status.trial.title", {
          defaultValue: "Your Pro trial is active",
        }),
        description:
          status.daysRemaining !== null
            ? t("managementPage.status.trial.description", {
                count: status.daysRemaining,
                defaultValue:
                  "You have {{count}} days left to use all Pro features.",
              })
            : t("managementPage.status.trial.descriptionNoDays", {
                defaultValue:
                  "You can use all Pro features during the trial period.",
              }),
        badge: t("managementPage.status.trial.badge", {
          defaultValue: "Trial active",
        }),
        tone: "premium",
      };
    case "licensed":
      return {
        title: t("managementPage.status.licensed.title", {
          tier: tierLabel(status.tier, t),
          defaultValue: "{{tier}} is active",
        }),
        description: status.subscription?.phase === "payment_failed"
          ? t("managementPage.status.licensed.descriptionPaymentFailed", {
              defaultValue: "Pro is active, but the last renewal payment failed. Update your payment method to keep Pro.",
            })
          : status.subscription?.phase === "ending" && status.subscription.cause === "term"
          ? t("managementPage.status.licensed.descriptionTermEnds", {
              date: formatDate(status.subscription.endsAt ?? status.expiresAt),
              defaultValue: "Pro is active through {{date}}, when its fixed term ends.",
            })
          : status.subscription?.phase === "ending" && status.subscription.cause === "payment_failed"
          ? t("managementPage.status.licensed.descriptionPaymentFailedEnded", {
              date: formatDate(status.subscription.endsAt ?? status.expiresAt),
              defaultValue:
                "Your Pro subscription ended — payment failed. Pro stays active through {{date}}.",
            })
          : status.subscription?.phase === "ending"
          ? t("managementPage.status.licensed.descriptionEnding", {
              date: formatDate(status.subscription.endsAt ?? status.expiresAt),
              defaultValue:
                "Your subscription has been cancelled. Pro stays active through {{date}}.",
            })
          : status.expiresAt
          ? t("managementPage.status.licensed.descriptionWithExpiry", {
              date: formatDate(status.expiresAt),
              defaultValue: "Your license is active through {{date}}.",
            })
          : t("managementPage.status.licensed.description", {
              defaultValue: "Your paid license is active on this appliance.",
            }),
        badge: t("managementPage.status.licensed.badge", {
          defaultValue: "Licensed",
        }),
        tone: "success",
      };
    case "license_expired":
      if (status.subscription?.phase === "lapsed") {
        return {
          title: t("managementPage.status.subscriptionLapsed.title", {
            defaultValue: "You’re now on the free edition",
          }),
          description: t("managementPage.status.subscriptionLapsed.description", {
            defaultValue:
              "Your Pro subscription has ended. Your data is kept, and Pro features turn back on when you resubscribe.",
          }),
          badge: t("managementPage.status.subscriptionLapsed.badge", {
            defaultValue: "Free edition",
          }),
          tone: "warning",
        };
      }
      return {
        title: t("managementPage.status.licenseExpired.title", {
          defaultValue: "Your license has expired",
        }),
        description: t("managementPage.status.licenseExpired.description", {
          defaultValue:
            "The appliance is running Essentials features until you activate a new license key or claim code.",
        }),
        badge: t("managementPage.status.licenseExpired.badge", {
          defaultValue: "Expired",
        }),
        tone: "danger",
      };
    case "license_wrong_tenant":
      return {
        title: t("managementPage.status.licenseWrongTenant.title", {
          defaultValue: "This license is not valid here",
        }),
        description: t("managementPage.status.licenseWrongTenant.description", {
          defaultValue:
            "The stored license was issued for a different appliance tenant. Activate the correct license to unlock paid features.",
        }),
        badge: t("managementPage.status.licenseWrongTenant.badge", {
          defaultValue: "Wrong install",
        }),
        tone: "danger",
      };
    case "trial_expired":
      return {
        title: t("managementPage.status.trialExpired.title", {
          defaultValue: "You’re running Essentials",
        }),
        description: t("managementPage.status.trialExpired.description", {
          defaultValue:
            "Your Pro trial has ended. Essentials remains active for the core PSA feature set.",
        }),
        badge: t("managementPage.status.trialExpired.badge", {
          defaultValue: "Essentials active",
        }),
        tone: "warning",
      };
    case "ce":
    case "trial_available":
    default:
      return {
        title: t("managementPage.status.essentials.title", {
          defaultValue: "You’re running Essentials",
        }),
        description: t("managementPage.status.essentials.description", {
          defaultValue:
            "Essentials is active on this appliance. Keep using the core feature set, or start a one-time 15-day Pro trial.",
        }),
        badge: t("managementPage.status.essentials.badge", {
          defaultValue: "Essentials active",
        }),
        tone: "neutral",
      };
  }
}

const TONE_BADGE: Record<Tone, BadgeVariant> = {
  neutral: "default-muted",
  success: "success",
  warning: "warning",
  danger: "error",
  premium: "primary",
};

/**
 * In-app License management page.
 *
 * Gated by admin RBAC only — NOT by eeRuntimeEnabled — so an expired install
 * can always navigate here to renew or start a trial.
 */
export default function LicenseManagementPage() {
  const { t } = useTranslation("msp/licensing");
  const { formatDate: formatLocaleDate } = useFormatters();
  const [status, setStatus] = useState<LicenseStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [licenseKey, setLicenseKey] = useState("");
  const [claimCode, setClaimCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);
  // Null until somebody folds the code group by hand; it opens itself when the license needs attention.
  const [codeOpen, setCodeOpen] = useState<boolean | null>(null);
  const [isPending, startTransition] = useTransition();
  const router = useRouter();
  const { update: updateSession } = useSession();

  useEffect(() => {
    getLicenseStatus()
      .then((s) => {
        if (isActionPermissionError(s)) {
          setError(getErrorMessage(s));
          return;
        }
        setStatus(s);
      })
      .catch(() => {
        setError(
          t("managementPage.errors.loadStatus", {
            defaultValue: "Failed to load license status.",
          }),
        );
      })
      .finally(() => {
        setLoading(false);
      });
  }, []);

  async function refresh(newStatus: LicenseStatus) {
    setError(null);
    // The session JWT caches effectiveTier and only re-resolves it every
    // 5 minutes (PLAN_CHECK_INTERVAL). Wait for the forced refresh before
    // showing success so users cannot navigate into tier-gated settings with
    // the old Essentials session still in memory.
    try {
      await updateSession();
      router.refresh();
    } catch (error) {
      console.error("Failed to refresh session after license change:", error);
    }
    setStatus(newStatus);
    notifyLicenseStatusChanged();
  }

  function handleSubmitLicense() {
    setError(null);
    setSuccessMsg(null);
    startTransition(async () => {
      const result = await submitLicense(licenseKey.trim());
      if (result.success && result.status) {
        await refresh(result.status);
        setLicenseKey("");
        setSuccessMsg(
          t("managementPage.success.licenseKeyActivated", {
            defaultValue:
              "License key activated. Paid features are now available on this appliance.",
          }),
        );
      } else {
        setError(
          result.error ??
            t("managementPage.errors.activateLicenseKey", {
              defaultValue: "Failed to activate license key.",
            }),
        );
      }
    });
  }

  function handleConnectAppliance() {
    setError(null);
    setSuccessMsg(null);
    startTransition(async () => {
      const result = await connectAppliance(claimCode.trim());
      if (result.success && result.status) {
        await refresh(result.status);
        setClaimCode("");
        setSuccessMsg(
          t("managementPage.success.claimCodeActivated", {
            defaultValue:
              "Claim code activated. Automatic license refresh is now configured.",
          }),
        );
      } else {
        setError(
          claimCodeErrorMessage(result, t) ??
            t("managementPage.errors.activateClaimCode", {
              defaultValue: "Failed to activate claim code.",
            }),
        );
      }
    });
  }

  function handleStartTrial() {
    setError(null);
    setSuccessMsg(null);
    startTransition(async () => {
      const result = await startTrial();
      if (result.success && result.status) {
        await refresh(result.status);
        setSuccessMsg(
          t("managementPage.success.trialStarted", {
            defaultValue: "15-day Pro trial started.",
          }),
        );
      } else {
        setError(
          result.error ??
            t("managementPage.errors.startTrial", {
              defaultValue: "Failed to start trial.",
            }),
        );
      }
    });
  }

  function handleRefreshLicense() {
    setError(null);
    setSuccessMsg(null);
    startTransition(async () => {
      const result = await refreshLicenseNow();
      if (result.success && result.status) {
        await refresh(result.status);
        setSuccessMsg(
          t("managementPage.success.licenseRefreshed", {
            defaultValue:
              "License refreshed. Seat or plan changes from the portal are now active.",
          }),
        );
      } else {
        // A soft lapse still stored new subscription context — show it.
        if (result.status) await refresh(result.status);
        setError(refreshErrorMessage(result, t, formatLocaleDate) ??
            t("managementPage.errors.refreshLicense", {
              defaultValue: "Failed to refresh the license.",
            }),
        );
      }
    });
  }

  const frame = (children: React.ReactNode) => (
    <SettingsPageFrame
      edge="bottom"
      title={t("managementPage.title", { defaultValue: "License" })}
      subtitle={t("managementPage.subtitle", {
        defaultValue: "Manage the feature tier for this self-hosted appliance.",
      })}
    >
      <SettingsSections>{children}</SettingsSections>
    </SettingsPageFrame>
  );

  if (loading) {
    return frame(<SettingsTabSkeleton />);
  }

  if (!status?.selfHostMode) {
    return frame(
      <SettingsSection
        title={t("managementPage.notSelfHost.title", { defaultValue: "License" })}
        description={t("managementPage.notSelfHost.sectionDescription")}
      >
        <p className="text-sm text-muted-foreground">
          {t("managementPage.notSelfHost.description", {
            defaultValue:
              "License management is only available for self-hosted installations.",
          })}
        </p>
      </SettingsSection>,
    );
  }

  const presentation = statusPresentation(status, t);
  const canStartTrial = !status.trialUsed && status.state !== "licensed";
  const needsLicenseAttention =
    status.state === "license_expired" ||
    status.state === "license_wrong_tenant" ||
    status.storedLicenseWrongTenant === true;
  const showCode = codeOpen ?? needsLicenseAttention;
  const showLicenseRefresh = status.connected;
  const lastCheckIn = formatDateTime(status.lastCheckinAt);
  const expiresAt = formatDate(status.expiresAt);
  const subscriptionEndDate = formatDate(
    status.subscription?.endsAt ?? null,
  );
  const paymentFailed = status.subscription?.phase === "payment_failed";
  const paymentRetryDate = status.subscription?.nextRetryAt
    ? formatLocaleDate(status.subscription.nextRetryAt, { month: "short", day: "numeric", year: "numeric" })
    : null;

  return frame(
    <>
      {error ? (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}

      {successMsg ? (
        <Alert variant="success" role="status">
          <AlertDescription>{successMsg}</AlertDescription>
        </Alert>
      ) : null}

      {canStartTrial ? (
        <section className="flex flex-col gap-toolbar rounded-lg border border-[rgb(var(--color-primary-300))] bg-[rgb(var(--color-primary-50))] p-card dark:border-[rgb(var(--color-primary-400)/0.35)] dark:bg-[rgb(var(--color-primary-400)/0.12)] md:flex-row md:items-center md:justify-between">
          <div className="space-y-title">
            <h2 className="flex items-center gap-2 font-semibold text-[rgb(var(--color-text-900))]">
              <Crown className="h-4 w-4 text-[rgb(var(--color-primary-600))]" aria-hidden="true" />
              {t("managementPage.trialCta.title", {
                defaultValue: "Try Pro for 15 days",
              })}
            </h2>
            <p className="max-w-prose text-sm text-[rgb(var(--color-text-600))]">
              {t("managementPage.trialCta.description", {
                defaultValue:
                  "Unlock automation, advanced integrations, and the full Pro feature set. No credit card required; the appliance returns to Essentials when the trial ends.",
              })}
            </p>
          </div>
          <Button
            id="license-start-enterprise-trial"
            onClick={handleStartTrial}
            disabled={isPending}
            className="gap-2"
          >
            <Sparkles className="h-4 w-4" aria-hidden="true" />
            {isPending
              ? t("managementPage.actions.startingTrial", {
                  defaultValue: "Starting…",
                })
              : t("managementPage.actions.startTrial", {
                  defaultValue: "Start 15-day Pro trial",
                })}
          </Button>
        </section>
      ) : null}

      <SettingsSection
        title={(
          <span className="flex flex-wrap items-center gap-2">
            {presentation.title}
            <Badge variant={TONE_BADGE[presentation.tone]}>{presentation.badge}</Badge>
          </span>
        )}
        description={presentation.description}
      >
        {status.state === "trial" && status.storedLicenseWrongTenant ? (
          <Alert id="license-stored-wrong-tenant-alert" variant="warning">
            <AlertDescription>
              <p className="font-medium text-[rgb(var(--color-text-900))]">
                {t("managementPage.status.storedLicenseWrongTenant.title", {
                  defaultValue: "The stored license belongs to a different registration",
                })}
              </p>
              <p>
                {t("managementPage.status.storedLicenseWrongTenant.description", {
                  date: status.expiresAt
                    ? formatLocaleDate(status.expiresAt, { month: "short", day: "numeric", year: "numeric" })
                    : "",
                  defaultValue:
                    "Your Pro trial keeps running until {{date}}, but the stored license will not take over after that. Activate the correct license before the trial ends to keep Pro.",
                })}
              </p>
            </AlertDescription>
          </Alert>
        ) : null}

        {status.subscription ? (
          <section id="license-subscription-lapse-section">
            <Alert
              id="license-subscription-lapse-alert"
              variant={status.subscription.phase === "lapsed" || paymentFailed || status.subscription.cause === "payment_failed" ? "destructive" : "warning"}
            >
              <AlertDescription className="space-y-3">
                <p className="font-medium text-[rgb(var(--color-text-900))]">
                  {paymentFailed
                    ? paymentRetryDate
                      ? t("managementPage.lapse.paymentFailedTitle", {
                          date: paymentRetryDate,
                          defaultValue: "Payment failed — we’ll retry on {{date}}. Update your payment method to keep Pro.",
                        })
                      : t("managementPage.lapse.paymentFailedTitleNoRetry", {
                          defaultValue: "Payment failed. Update your payment method to keep Pro.",
                        })
                    : status.subscription.phase === "lapsed" && status.subscription.cause === "payment_failed"
                    ? t("managementPage.lapse.paymentFailedEndedTitle", {
                        defaultValue: "Pro ended — payment failed. Your appliance runs Essentials.",
                      })
                    : status.subscription.phase === "lapsed"
                    ? t("managementPage.lapse.lapsedTitle", {
                        defaultValue: "You’re now on the free edition. Resubscribe to restore Pro.",
                      })
                    : status.subscription.cause === "payment_failed"
                      ? t("managementPage.lapse.paymentFailedEndingTitle", {
                          defaultValue: "Your Pro subscription ended — payment failed.",
                        })
                    : status.subscription.cause === "term"
                      ? t("managementPage.lapse.termEndsTitle", {
                          defaultValue: "Your Pro term is ending.",
                        })
                      : t("managementPage.lapse.endingTitle", {
                          defaultValue: "Your Pro subscription has been cancelled.",
                        })}
                </p>
                {subscriptionEndDate ? (
                  <p>
                    {paymentFailed
                      ? t("managementPage.lapse.paymentFailedEndsOn", {
                          date: subscriptionEndDate,
                          defaultValue: "Pro ends on {{date}} if payment keeps failing.",
                        })
                      : status.subscription.phase === "lapsed"
                      ? t("managementPage.lapse.endedOn", {
                          date: subscriptionEndDate,
                          defaultValue: "Pro ended on {{date}}.",
                        })
                      : t("managementPage.lapse.endsOn", {
                          date: subscriptionEndDate,
                          defaultValue: "Pro ends on {{date}}.",
                        })}
                  </p>
                ) : null}
                {paymentFailed ? null : (
                <p>
                  {t("managementPage.lapse.dataKept", {
                    defaultValue:
                      "Nothing is deleted. Your data stays in place and Pro features turn back on after you resubscribe and refresh the license.",
                  })}
                </p>
                )}
                <div className="flex flex-wrap items-center gap-toolbar">
                  {paymentFailed && status.subscription.updatePaymentUrl ? (
                    <Button id="license-update-payment-link" asChild>
                      <a
                        href={status.subscription.updatePaymentUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="gap-2"
                      >
                        <ExternalLink className="h-4 w-4" aria-hidden="true" />
                        {t("managementPage.lapse.updatePaymentMethod", {
                          defaultValue: "Update payment method",
                        })}
                      </a>
                    </Button>
                  ) : null}
                  {/* Fall back to the licensing portal when the server sent no URL. */}
                  {!paymentFailed && (status.subscription.resubscribeUrl || PORTAL_URL) ? (
                    <Button id="license-lapse-resubscribe-link" asChild>
                      <a
                        href={status.subscription.resubscribeUrl ?? PORTAL_URL}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="gap-2"
                      >
                        <ExternalLink className="h-4 w-4" aria-hidden="true" />
                        {t("managementPage.lapse.resubscribe", {
                          defaultValue: "Resubscribe",
                        })}
                      </a>
                    </Button>
                  ) : null}
                  {showLicenseRefresh ? (
                    <Button
                      id="license-lapse-refresh-now"
                      variant="outline"
                      onClick={handleRefreshLicense}
                      disabled={isPending}
                      className="gap-2"
                    >
                      <RefreshCw className="h-4 w-4" aria-hidden="true" />
                      {isPending
                        ? t("managementPage.actions.refreshing", {
                            defaultValue: "Refreshing…",
                          })
                        : t("managementPage.actions.refreshNow", {
                            defaultValue: "Refresh license now",
                          })}
                    </Button>
                  ) : null}
                </div>
              </AlertDescription>
            </Alert>
          </section>
        ) : null}

        <SettingsFacts>
          <SettingsFact
            label={t("managementPage.details.currentTier", {
              defaultValue: "Current tier",
            })}
          >
            {tierLabel(status.tier, t)}
          </SettingsFact>
          {expiresAt ? (
            <SettingsFact
              label={t("managementPage.details.expires", {
                defaultValue: "Expires",
              })}
            >
              {expiresAt}
              {status.daysRemaining !== null ? (
                <span className="block text-muted-foreground">
                  {t("managementPage.details.daysRemaining", {
                    count: status.daysRemaining,
                    defaultValue: "{{count}} days remaining",
                  })}
                </span>
              ) : null}
            </SettingsFact>
          ) : null}
          {status.customer ? (
            <SettingsFact
              label={t("managementPage.details.licensedTo", {
                defaultValue: "Licensed to",
              })}
            >
              {status.customer}
            </SettingsFact>
          ) : null}
          {showLicenseRefresh ? (
            <SettingsFact
              label={t("managementPage.details.refreshLabel", {
                defaultValue: "License refresh",
              })}
            >
              {t("managementPage.details.connected", {
                defaultValue: "Connected",
              })}
              {lastCheckIn ? (
                <span className="block text-muted-foreground">
                  {t("managementPage.details.lastCheckIn", {
                    timestamp: lastCheckIn,
                    defaultValue: "Last check-in: {{timestamp}}",
                  })}
                </span>
              ) : null}
            </SettingsFact>
          ) : null}
        </SettingsFacts>

        <ServicePrincipalUsageRow
          hasPro={status.tier ? tierHasFeature(status.tier as TenantTier, TIER_FEATURES.SERVICE_PRINCIPALS) : false}
          className="flex items-center justify-between rounded-lg border border-border p-tile text-sm"
        />

        {showLicenseRefresh ? (
          <div>
            <SettingsRow>
              <Button
                id="license-refresh-now"
                variant="outline"
                onClick={handleRefreshLicense}
                disabled={isPending}
                className="gap-2"
              >
                <RefreshCw className="h-4 w-4" aria-hidden="true" />
                {isPending
                  ? t("managementPage.actions.refreshing", {
                      defaultValue: "Refreshing…",
                    })
                  : t("managementPage.actions.refreshNow", {
                      defaultValue: "Refresh license now",
                    })}
              </Button>
            </SettingsRow>
            <p className="mt-help text-sm text-muted-foreground">
              {t("managementPage.details.refreshHelp", {
                defaultValue:
                  "Applies seat or plan changes made in the portal immediately.",
              })}
            </p>
          </div>
        ) : null}
      </SettingsSection>

      {status.state === "licensed" ? (
        <SettingsSection
          title={t("managementPage.portal.manageTitle", {
            defaultValue: "Seats, billing, and activation codes",
          })}
          description={t("managementPage.portal.manageDescription", {
            defaultValue:
              "Add or remove seats, update billing, or reissue an activation code in the licensing portal. Sign in with your registered email — no password needed.",
          })}
        >
          <SettingsRow>
            <Button
              id="license-manage-in-portal"
              variant="outline"
              asChild
            >
              <a href={PORTAL_URL} target="_blank" rel="noopener noreferrer" className="gap-2">
                <ExternalLink className="h-4 w-4" aria-hidden="true" />
                {t("managementPage.actions.manageInPortal", {
                  defaultValue: "Manage license in portal",
                })}
              </a>
            </Button>
          </SettingsRow>
        </SettingsSection>
      ) : (
        <SettingsSection
          title={t("managementPage.portal.buyTitle", {
            defaultValue: "Ready to buy AlgaPSA Pro?",
          })}
          description={t("managementPage.portal.buyDescription", {
            defaultValue:
              "Purchase in the licensing portal — sign in with your registered email, pick your seat count, and you'll get a one-time activation code to enter below. Your appliance upgrades in place.",
          })}
        >
          <SettingsRow>
            <Button
              id="license-buy-pro-in-portal"
              asChild
            >
              <a href={PORTAL_URL} target="_blank" rel="noopener noreferrer" className="gap-2">
                <ExternalLink className="h-4 w-4" aria-hidden="true" />
                {t("managementPage.actions.buyInPortal", {
                  defaultValue: "Buy Pro in the portal",
                })}
              </a>
            </Button>
          </SettingsRow>
        </SettingsSection>
      )}

      {/* Appliance AI add-on: data-sharing consent + credits balance.
          Enterprise-only surface; the section itself self-manages loading and
          gateway-unreachable states so a gateway problem never breaks this
          page. Renders on this self-host page by construction. */}
      {isEnterpriseEdition() ? <ApplianceAiSection /> : null}

      <SettingsSection
        title={t("managementPage.advanced.summary", {
          defaultValue: "Have a license code or key?",
        })}
        description={t("managementPage.advanced.description")}
        collapse={{
          id: "license-code-toggle",
          collapsed: !showCode,
          onToggle: () => setCodeOpen(!showCode),
        }}
      >
        <p className="max-w-prose text-sm text-muted-foreground">
          {t("managementPage.advanced.introPrefix", {
            defaultValue:
              "Enter the activation code or offline key you received from the",
          })}{" "}
          <a
            href={PORTAL_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="font-medium text-[rgb(var(--color-primary-600))] underline underline-offset-2 dark:text-[rgb(var(--color-primary-300))]"
          >
            {t("managementPage.advanced.introLink", {
              defaultValue: "licensing portal",
            })}
          </a>{" "}
          {t("managementPage.advanced.introSuffix", {
            defaultValue: "or from Nine Minds support.",
          })}
        </p>

        <SettingsPart
          title={t("managementPage.advanced.claimCode.title", {
            defaultValue: "Activate with claim code",
          })}
          help={t("managementPage.advanced.claimCode.description", {
            defaultValue:
              "Use the 8-character code from the licensing portal or a paid-license email. This also enables automatic license refresh.",
          })}
        >
          <SettingsRow>
            <Input
              id="license-claim-code"
              type="text"
              value={claimCode}
              onChange={(e) => setClaimCode(e.target.value.toUpperCase().replace(/[\s-]/g, ""))}
              placeholder="XXXXXXXX"
              maxLength={8}
              className="font-mono uppercase"
            />
            <Button
              id="license-activate-claim-code"
              variant="outline"
              onClick={handleConnectAppliance}
              disabled={isPending || claimCode.length < 8}
            >
              {isPending
                ? t("managementPage.actions.activating", {
                    defaultValue: "Activating…",
                  })
                : t("managementPage.actions.applyClaimCode", {
                    defaultValue: "Apply claim code",
                  })}
            </Button>
          </SettingsRow>
        </SettingsPart>

        <SettingsPart
          title={t("managementPage.advanced.licenseKey.title", {
            defaultValue: "Paste a license key",
          })}
          help={t("managementPage.advanced.licenseKey.description", {
            defaultValue:
              "Use this for offline keys downloaded from the licensing portal (air-gapped installs) or issued by support.",
          })}
        >
          <TextArea
            id="license-manual-key"
            value={licenseKey}
            onChange={(e) => setLicenseKey(e.target.value)}
            rows={4}
            placeholder="eyJhbGci…"
            className="font-mono"
            wrapperClassName="mb-0 px-0"
          />
          <SettingsRow>
            <Button
              id="license-activate-manual-key"
              variant="outline"
              onClick={handleSubmitLicense}
              disabled={isPending || !licenseKey.trim()}
            >
              {isPending
                ? t("managementPage.actions.activating", {
                    defaultValue: "Activating…",
                  })
                : t("managementPage.actions.activateLicenseKey", {
                    defaultValue: "Activate license key",
                  })}
            </Button>
          </SettingsRow>
        </SettingsPart>

        {status.tenantId ? (
          <SettingsPart
            title={t("managementPage.advanced.installationId.title", {
              defaultValue: "Installation ID",
            })}
            help={t("managementPage.advanced.installationId.description", {
              defaultValue:
                "Support may ask for this ID when issuing a manual license key.",
            })}
          >
            <code className="block break-all rounded bg-[rgb(var(--color-border-50))] px-2 py-1 font-mono text-xs text-[rgb(var(--color-text-700))] dark:bg-[rgb(var(--color-border-100))]/40">
              {status.tenantId}
            </code>
          </SettingsPart>
        ) : null}
      </SettingsSection>
    </>,
  );
}
