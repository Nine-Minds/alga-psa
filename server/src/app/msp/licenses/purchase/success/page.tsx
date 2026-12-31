'use client';

import React, { useEffect, useState } from 'react';
import SeatTrialReturn from '@/components/co-managed/SeatTrialReturn';
import { useSearchParams } from 'next/navigation';
import { Card, CardContent } from '@alga-psa/ui/components/Card';
import { Button } from '@alga-psa/ui/components/Button';
import { CheckCircle, ArrowRight, Loader2, Calendar, Users } from 'lucide-react';
import Link from 'next/link';
import { getLicenseUsageAction } from '@/lib/actions/licensingActions';
import { getSubscriptionInfoAction } from '@enterprise/lib/actions/license-actions';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';

export default function LicensePurchaseSuccessPage() {
  const searchParams = useSearchParams();
  const sessionId = searchParams?.get('session_id') ?? null;
  const isScheduled = searchParams?.get('scheduled') === 'true';
  const { t } = useTranslation('msp/licensing');
  const { t: tCommon } = useTranslation('common');
  const { formatDate } = useFormatters();
  const [loading, setLoading] = useState(true);
  const [licenseCount, setLicenseCount] = useState<number | null | undefined>(undefined);
  const [scheduledDate, setScheduledDate] = useState<string | null>(null);

  useEffect(() => {
    // Fetch updated license count and subscription info
    const fetchData = async () => {
      try {
        const result = await getLicenseUsageAction();
        if (result.success && result.data) {
          // Use limit (total licenses) not total
          setLicenseCount(result.data.limit);
        }

        // If scheduled change, get subscription end date
        if (isScheduled) {
          const subResult = await getSubscriptionInfoAction();
          if (subResult?.success && subResult.data) {
            setScheduledDate(subResult.data.current_period_end);
          }
        }
      } catch (error) {
        console.error('Error fetching license data:', error);
      } finally {
        setLoading(false);
      }
    };

    // Add a small delay to allow webhook processing
    const timer = setTimeout(fetchData, 2000);
    return () => clearTimeout(timer);
  }, [isScheduled]);

  return (
    <div className="max-w-2xl pb-page-edge">
      <SeatTrialReturn afterPurchase />
      <Card className="mt-block">
        <CardContent className="pt-card-y space-y-block">
          {/* Success Icon and Title */}
          <div className="text-center space-y-block">
            <div className="flex justify-center">
              <div className="rounded-full bg-primary-100 dark:bg-primary-900/20 p-card">
                {isScheduled ? (
                  <Calendar className="h-12 w-12 text-primary-500" />
                ) : (
                  <CheckCircle className="h-12 w-12 text-primary-500" />
                )}
              </div>
            </div>
            <div>
              <h1 className="text-3xl font-bold mb-title">
                {isScheduled
                  ? t('purchaseSuccess.scheduledTitle', { defaultValue: 'Change scheduled successfully!' })
                  : t('purchaseSuccess.updatedTitle', { defaultValue: 'Update successful!' })}
              </h1>
              <p className="text-muted-foreground text-lg">
                {isScheduled
                  ? t('purchaseSuccess.scheduledDescription', {
                      defaultValue: 'Your license change has been scheduled and will take effect at the end of your current billing period.',
                    })
                  : t('purchaseSuccess.updatedDescription', {
                      defaultValue: 'Your license update has been processed successfully!',
                    })
                }
              </p>
            </div>
          </div>

          {/* License Count Display */}
          {loading ? (
            <div className="flex items-center justify-center gap-toolbar text-muted-foreground py-empty">
              <Loader2 className="h-5 w-5 animate-spin" />
              <span>
                {isScheduled
                  ? t('purchaseSuccess.loadingSubscriptionDetails', {
                      defaultValue: 'Loading subscription details...',
                    })
                  : t('purchaseSuccess.updatingLicenseCount', {
                      defaultValue: 'Updating license count...',
                    })}
              </span>
            </div>
          ) : (
            <div className="rounded-lg border bg-gradient-to-br from-primary-100 via-primary-50 to-blue-50 dark:from-primary-900/30 dark:via-primary-950/20 dark:to-blue-950/10 p-tile">
              <div className="flex items-center justify-center gap-toolbar mb-head">
                <Users className="h-6 w-6 text-primary-500" />
                <h2 className="text-lg font-semibold">
                  {t('purchaseSuccess.licenseInformation', { defaultValue: 'License information' })}
                </h2>
              </div>
              <div className="text-center space-y-2">
                {licenseCount !== undefined && (
                  <div>
                    <p className="text-sm text-muted-foreground mb-label">
                      {t('purchaseSuccess.youNowHave', { defaultValue: 'You now have' })}
                    </p>
                    <p className="text-5xl font-bold text-primary-500">
                      {licenseCount === null
                        ? t('purchaseSuccess.unlimitedLicenses', { defaultValue: 'Unlimited' })
                        : licenseCount}
                    </p>
                    {licenseCount !== null && (
                      <p className="text-lg text-muted-foreground mt-title">
                        {t('purchaseSuccess.totalLicenses', { defaultValue: 'total licenses' })}
                      </p>
                    )}
                  </div>
                )}
                {isScheduled && scheduledDate && (
                  <div className="mt-block pt-block border-t border-primary-200 dark:border-primary-800">
                    <p className="text-sm text-muted-foreground mb-label">
                      {t('purchaseSuccess.changeEffective', { defaultValue: 'Change effective' })}
                    </p>
                    <p className="text-xl font-semibold text-orange-600 dark:text-orange-400">
                      {formatDate(scheduledDate, { dateStyle: 'long' })}
                    </p>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* Next Steps */}
          <div className="rounded-lg border p-tile space-y-block">
            <h3 className="text-lg font-semibold">
              {t('purchaseSuccess.whatsNext', { defaultValue: "What's next?" })}
            </h3>
            {isScheduled ? (
              <ul className="space-y-block">
                <li className="flex items-start gap-toolbar">
                  <CheckCircle className="h-5 w-5 text-green-600 mt-0.5 flex-shrink-0" />
                  <span className="text-sm text-muted-foreground">
                    {t('purchaseSuccess.scheduledSteps.currentLicenses', {
                      defaultValue: 'Your current licenses remain active until the end of the billing period',
                    })}
                  </span>
                </li>
                <li className="flex items-start gap-toolbar">
                  <CheckCircle className="h-5 w-5 text-green-600 mt-0.5 flex-shrink-0" />
                  <span className="text-sm text-muted-foreground">
                    {t('purchaseSuccess.scheduledSteps.autoUpdate', {
                      defaultValue: 'The license count will automatically update on the scheduled date',
                    })}
                  </span>
                </li>
                <li className="flex items-start gap-toolbar">
                  <CheckCircle className="h-5 w-5 text-green-600 mt-0.5 flex-shrink-0" />
                  <span className="text-sm text-muted-foreground">
                    {t('purchaseSuccess.scheduledSteps.emailConfirmation', {
                      defaultValue: "You'll receive an email confirmation when the change takes effect",
                    })}
                  </span>
                </li>
              </ul>
            ) : (
              <ul className="space-y-block">
                <li className="flex items-start gap-toolbar">
                  <CheckCircle className="h-5 w-5 text-green-600 mt-0.5 flex-shrink-0" />
                  <span className="text-sm text-muted-foreground">
                    {t('purchaseSuccess.updatedSteps.activeReady', {
                      defaultValue: 'Your licenses are now active and ready to use',
                    })}
                  </span>
                </li>
                <li className="flex items-start gap-toolbar">
                  <CheckCircle className="h-5 w-5 text-green-600 mt-0.5 flex-shrink-0" />
                  <span className="text-sm text-muted-foreground">
                    {t('purchaseSuccess.updatedSteps.createUsers', {
                      defaultValue: 'You can create new users immediately from User management',
                    })}
                  </span>
                </li>
                <li className="flex items-start gap-toolbar">
                  <CheckCircle className="h-5 w-5 text-green-600 mt-0.5 flex-shrink-0" />
                  <span className="text-sm text-muted-foreground">
                    {t('purchaseSuccess.updatedSteps.invoiceProrated', {
                      defaultValue: 'Your next invoice will include the prorated charges',
                    })}
                  </span>
                </li>
              </ul>
            )}
          </div>

          {/* Session ID (for debugging/support) */}
          {sessionId && (
            <details className="rounded-lg border p-tile">
              <summary className="text-sm font-medium cursor-pointer hover:text-primary-500">
                {t('purchaseSuccess.sessionDetails', { defaultValue: 'Session details (for support)' })}
              </summary>
              <div className="mt-block pt-block border-t">
                <p className="text-xs text-muted-foreground mb-label">
                  {t('purchaseSuccess.sessionId', { defaultValue: 'Session ID:' })}
                </p>
                <p className="text-xs font-identifier bg-muted p-2 rounded break-all">
                  {sessionId}
                </p>
              </div>
            </details>
          )}

          {/* Action Buttons */}
          <div className="flex flex-col sm:flex-row gap-toolbar pt-2">
            <Link href="/msp/settings/users" className="flex-1">
              <Button id="go-to-users-btn" variant="default" className="w-full gap-toolbar">
                {t('purchaseSuccess.backToUsers', { defaultValue: 'Back to Users' })}
                <ArrowRight className="h-4 w-4" />
              </Button>
            </Link>
            <Link href="/msp/account" className="flex-1">
              <Button id="go-to-account-btn" variant="outline" className="w-full gap-toolbar">
                {t('purchaseSuccess.goToAccountManagement', { defaultValue: 'Go to Account management' })}
                <ArrowRight className="h-4 w-4" />
              </Button>
            </Link>
            <Link href="/msp/dashboard" className="flex-1 sm:flex-initial">
              <Button id="go-to-dashboard-btn" variant="outline" className="w-full sm:w-auto">
                {tCommon('nav.dashboard', { defaultValue: 'Dashboard' })}
              </Button>
            </Link>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
