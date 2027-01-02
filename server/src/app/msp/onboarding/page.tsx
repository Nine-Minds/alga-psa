'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { OnboardingWizard } from '@alga-psa/onboarding/components';
import { getTenantSettings } from '@alga-psa/tenancy/actions';
import { getOnboardingInitialData, getWorkspaceSetupAccess } from '@alga-psa/onboarding/actions/onboarding-actions/onboardingActions';
import { restoreTeamMemberProgress } from '@alga-psa/onboarding/lib';
import type { WizardData } from '@alga-psa/types';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { useProduct } from '@/context/ProductContext';

export default function OnboardingPage() {
  const { t } = useTranslation('common');
  const { productCode } = useProduct();
  const router = useRouter();
  const [initialData, setInitialData] = useState<Partial<WizardData>>({});
  const [isLoading, setIsLoading] = useState(true);
  const [isRevisit, setIsRevisit] = useState(false);

  useEffect(() => {
    checkOnboardingStatusAndLoadData();
  }, []);

  const checkOnboardingStatusAndLoadData = async () => {
    try {
      // Workspace setup is for administrators; its actions refuse anyone else.
      if (!(await getWorkspaceSetupAccess()).canRun) {
        router.replace('/msp/dashboard');
        return;
      }

      // Load tenant settings
      const settings = await getTenantSettings();

      // Check if this is a revisit (onboarding was previously completed)
      const isReturningUser = settings?.onboarding_completed || false;
      setIsRevisit(isReturningUser);

      // Load any saved progress
      let data: Partial<WizardData> = {};

      if (settings?.onboarding_data) {
        data = settings.onboarding_data;
        // Migrate legacy field: clientName was renamed to tenantName in the saved progress.
        // Old saved data may still have clientName which would incorrectly prefill the Add Client step.
        if ('clientName' in data && !data.tenantName) {
          data.tenantName = data.clientName;
        }
        delete (data as any).clientName;
        // Members saved by addTeamMembers were created; mark them so the wizard does not redo them.
        data = restoreTeamMemberProgress(data);
      }

      // For first-time users, fetch user data to prefill
      // For returning users, only fetch company/tenant data
      if (!isReturningUser) {
        const initialDataResult = await getOnboardingInitialData();

        if (initialDataResult.success && initialDataResult.data) {
          // Merge saved progress with current user data
          // IMPORTANT: User-specific fields (firstName, lastName, email) must always come from
          // the current user's session, NOT from saved tenant-wide data which could contain
          // another user's info if they previously used the wizard
          const { firstName: _f, lastName: _l, email: _e, ...savedNonUserData } = data;
          const { currencyCode: savedDefaultCurrencyCode, ...initialNonCurrencyData } = initialDataResult.data;
          const progressCurrencyCode =
            typeof savedNonUserData.currencyCode === 'string' && savedNonUserData.currencyCode.trim().length > 0
              ? savedNonUserData.currencyCode
              : undefined;
          const resolvedCurrencyCode = progressCurrencyCode ?? savedDefaultCurrencyCode;
          data = {
            ...savedNonUserData,        // Saved progress (client info, team members, etc.)
            ...initialNonCurrencyData,  // Current user's identity always takes precedence
            ...(resolvedCurrencyCode ? { currencyCode: resolvedCurrencyCode } : {}),
          };
        }
      } else {
        // For returning users, prefill company name, address, and saved default currency from tenant data
        const initialDataResult = await getOnboardingInitialData();
        if (initialDataResult.success && initialDataResult.data) {
          const {
            tenantName,
            companyLocationId,
            companyAddressLine1,
            companyAddressLine2,
            companyCity,
            companyStateProvince,
            companyPostalCode,
            companyCountryCode,
            companyCountryName,
            companyAddressPrefilled,
            currencyCode,
          } = initialDataResult.data;
          data = {
            ...data,
            ...(tenantName ? { tenantName } : {}),
            companyLocationId,
            companyAddressLine1,
            companyAddressLine2,
            companyCity,
            companyStateProvince,
            companyPostalCode,
            companyCountryCode,
            companyCountryName,
            companyAddressPrefilled,
            ...(currencyCode ? { currencyCode } : {}),
          };
        }
      }

      setInitialData(data);
    } catch (error) {
      console.error('Error loading onboarding data:', error);
    } finally {
      setIsLoading(false);
    }
  };

  const handleComplete = async () => {
    // After successful completion, redirect to main dashboard
    router.push('/msp');
  };

  if (isLoading) {
    return (
      <div className="flex items-center justify-center min-h-screen bg-gray-50">
        <div className="text-center">
          <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-primary mx-auto"></div>
          <p className="mt-block text-gray-600">{t('pages.loading.onboarding')}</p>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-gray-50">
      <OnboardingWizard
        initialData={initialData}
        onComplete={handleComplete}
        fullPage={true}
        isRevisit={isRevisit}
        productCode={productCode}
      />
    </div>
  );
}
