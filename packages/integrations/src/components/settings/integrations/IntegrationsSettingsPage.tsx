'use client';

/**
 * Integrations Settings Page
 *
 * Category-based organization of integrations for better navigation
 * as the number of supported integrations grows.
 */

import React, { useState, useMemo, useEffect } from 'react';
import { useSearchParams } from 'next/navigation';
import { Button } from '@alga-psa/ui/components/Button';
import CustomTabs, { TabContent } from '@alga-psa/ui/components/CustomTabs';
import { useTabCrumb } from '@alga-psa/ui/components/RecordCrumb';
import { SettingsPageFrame } from '@alga-psa/ui/components/SettingsPageFrame';
import { SettingsRow, SettingsSection } from '@alga-psa/ui/components/SettingsSection';
import { ADD_ONS, type AddOnKey } from '@alga-psa/types';
import {
  Building2,
  Monitor,
  Mail,
  Calendar,
  CreditCard,
  Cloud,
  Shield,
  Phone,
  BookOpen,
  ShoppingCart,
  Store,
} from 'lucide-react';
import { FeatureUpgradeNotice } from '@alga-psa/ui/components/tier-gating/FeatureUpgradeNotice';
import AccountingIntegrationsSetup from './AccountingIntegrationsSetup';
import RmmIntegrationsSetup from './RmmIntegrationsSetup';
import { EmailProviderConfiguration } from '../../email/EmailProviderConfiguration';
import { ProviderCredentialsWorkbench } from './ProviderCredentialsWorkbench';
import { CalendarEnterpriseIntegrationSettings } from './CalendarEnterpriseIntegrationSettings';
import { TeamsEnterpriseIntegrationSettings } from './TeamsEnterpriseIntegrationSettings';
import dynamic from 'next/dynamic';
import Spinner from '@alga-psa/ui/components/Spinner';
import { useFeatureFlag } from '@alga-psa/ui/hooks';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  getVisibleIntegrationCategoryIds,
  isCalendarEnterpriseEdition,
  MARKETPLACE_SETTINGS_CATEGORY,
  resolveIntegrationSettingsCategory,
} from '../../../lib/calendarAvailability';
import { getAddOnDestination } from '../../../lib/addOnNavigation';

// Loading chrome for the dynamic imports below: the group that is about to appear, under its own
// name. A component, not inline JSX, so the copy can reach useTranslation from module scope.
function IntegrationLoadingCard({ item, i18nKey, defaultValue }: { item: string; i18nKey: string; defaultValue: string }) {
  const { t } = useTranslation('msp/settings');
  return (
    <SettingsSection title={t(`integrations.items.${item}.name`)} description={t(`integrations.items.${item}.description`)}>
      <div className="flex items-center gap-2">
        <Spinner size="sm" />
        <span className="text-sm text-muted-foreground">{t(i18nKey, { defaultValue })}</span>
      </div>
    </SettingsSection>
  );
}

// Dynamic import for StripeConnectionSettings (EE/OSS modular pattern)
// Uses dynamic import with type assertion due to TypeScript bundler mode resolution issues
const StripeConnectionSettings = dynamic(
  () => import('@product/billing/entry').then(mod => (mod as unknown as { StripeConnectionSettings: React.ComponentType }).StripeConnectionSettings),
  {
    loading: () => (
      <IntegrationLoadingCard item="stripe" i18nKey="integrations.loading.payments" defaultValue="Loading payment settings..." />
    ),
    ssr: false,
  }
);

import { EntraIntegrationSummaryCard } from '@alga-psa/integrations/entra/components/entry';
import { useHuduIntegrationEnabled } from './useHuduIntegrationEnabled';

// Dynamic import for Hudu (EE feature) — `@enterprise` resolves to the real EE
// component in EE builds and to the CE placeholder stub in CE builds.
const HuduIntegrationSettings = dynamic(
  () => import('@enterprise/components/settings/integrations/HuduIntegrationSettings'),
  {
    loading: () => (
      <IntegrationLoadingCard item="hudu" i18nKey="integrations.loading.hudu" defaultValue="Loading Hudu integration settings..." />
    ),
    ssr: false,
  }
);

// Salesbuildr (EE feature), loaded through the same edition-swapped alias.
const SalesbuildrIntegrationSettings = dynamic(
  () => import('@enterprise/components/settings/integrations/SalesbuildrIntegrationSettings'),
  {
    loading: () => (
      <IntegrationLoadingCard item="salesbuildr" i18nKey="integrations.loading.salesbuildr" defaultValue="Loading Salesbuildr settings..." />
    ),
    ssr: false,
  }
);

const MarketplaceIntegrationSettings = dynamic(
  () => import('@enterprise/components/settings/integrations/MarketplaceIntegrationSettings'),
  {
    loading: () => (
      <IntegrationLoadingCard
        item="marketplace"
        i18nKey="integrations.loading.marketplace"
        defaultValue="Loading marketplace sync health..."
      />
    ),
    ssr: false,
  }
);

// Dynamic import for Telephony. Every category's content mounts at once
// (CustomTabs renders all Tabs.Content, hiding inactive ones with CSS rather
// than skipping them), so a statically-imported Telephony tree is compiled
// into this page's own chunk on the very first visit to *any* category —
// including ones nothing to do with calls. Splitting it the same way as Hudu
// and Stripe above keeps its growth off that shared path.
const TelephonyEnterpriseIntegrationSettings = dynamic(
  () =>
    import('./telephony/TelephonyEnterpriseIntegrationSettings').then(
      (mod) => mod.TelephonyEnterpriseIntegrationSettings,
    ),
  {
    loading: () => (
      <IntegrationLoadingCard item="telephony" i18nKey="integrations.loading.telephony" defaultValue="Loading telephony settings..." />
    ),
    ssr: false,
  }
);

// Integration category definitions
interface IntegrationCategory {
  id: string;
  label: string;
  description: string;
  icon: React.ComponentType<{ className?: string }>;
  integrations: IntegrationItem[];
  /** Optional second level of navigation inside a crowded category. */
  subSections?: IntegrationSubSection[];
}

interface IntegrationSubSection {
  id: string;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
  integrationIds: string[];
}

interface IntegrationItem {
  id: string;
  name: string;
  description: string;
  // Elements keep stable component types when slot props refresh, preserving
  // panel drafts and server-action confirmations across revalidation.
  content: React.ReactNode;
  isEE?: boolean;
}

function AddOnRequiredNotice({ featureName, addOn, addOnName, description, linkId }: {
  featureName: string;
  addOn: AddOnKey;
  addOnName: string;
  description: string;
  /** Sub-sections stay mounted, so notices sharing an add-on need distinct ids. */
  linkId?: string;
}) {
  const { t } = useTranslation('msp/settings');
  return (
    <SettingsSection
      title={t('integrations.addOnRequired.heading', { defaultValue: '{{featureName}} requires the {{addOnName}} add-on', featureName, addOnName })}
      description={description}
    >
      <Button id={linkId ?? `manage-${addOnName.toLowerCase()}-addon-link`} asChild>
        <a href={getAddOnDestination(addOn)}>
          {t('integrations.addOnRequired.manageAddOns', { defaultValue: 'Manage add-ons' })}
        </a>
      </Button>
    </SettingsSection>
  );
}

interface IntegrationsSettingsPageProps {
  /** Pro access to paid integrations; provider credentials and email remain available. */
  canUseIntegrations?: boolean;
  /** Whether the user can use Entra sync (Enterprise add-on) */
  canUseEntraSync?: boolean;
  /** Whether the user can use CIPP (Pro feature) */
  canUseCipp?: boolean;
  /** Slot for QBO sync health panel (injected from billing to avoid a circular dep) */
  qboSyncHealthSlot?: React.ReactNode;
  xeroSyncHealthSlot?: React.ReactNode;
  /** Slot for QBO onboarding wizard entry (injected from billing to avoid a circular dep) */
  qboOnboardingSlot?: React.ReactNode;
  /** Slot for a notice about all integrations, under the page title (injected from billing) */
  noticeSlot?: React.ReactNode;
}


/**
 * Second-level navigation inside a category. Every sub-section stays mounted and
 * the inactive ones are hidden rather than unmounted, so switching back does not
 * re-run each panel's data fetch (and a deep link into one panel does not throw
 * the others' loaded state away).
 */
function CategorySubSections({ category, renderIntegration }: { category: IntegrationCategory; renderIntegration: (integration: IntegrationItem) => React.ReactNode }) {
  // CE strips the EE-only integrations out of the category, so a sub-section
  // with nothing left in it must not leave an empty tab behind.
  const subSections = (category.subSections ?? []).filter((subSection) =>
    category.integrations.some((integration) => subSection.integrationIds.includes(integration.id)),
  );
  const [activeSubSection, setActiveSubSection] = useState<string>(subSections[0]?.id ?? '');

  return (
    <div className="space-y-head" id={`integration-subnav-${category.id}`}>
      <SettingsRow>
        {subSections.map((subSection) => {
          const isActive = subSection.id === activeSubSection;
          return (
            <Button
              key={subSection.id}
              id={`integration-subnav-${category.id}-${subSection.id}`}
              variant={isActive ? 'soft' : 'ghost'}
              aria-pressed={isActive}
              onClick={() => setActiveSubSection(subSection.id)}
              className="gap-2"
            >
              <subSection.icon className="h-4 w-4" />
              {subSection.label}
            </Button>
          );
        })}
      </SettingsRow>

      {subSections.map((subSection) => (
        <div
          key={subSection.id}
          hidden={subSection.id !== activeSubSection}
          className="space-y-block"
          id={`integration-subsection-${category.id}-${subSection.id}`}
        >
          {category.integrations
            .filter((integration) => subSection.integrationIds.includes(integration.id))
            .map(renderIntegration)}
        </div>
      ))}
    </div>
  );
}

const IntegrationsSettingsPage: React.FC<IntegrationsSettingsPageProps> = ({
  canUseIntegrations = true,
  canUseEntraSync = true,
  canUseCipp = true,
  qboSyncHealthSlot,
  xeroSyncHealthSlot,
  qboOnboardingSlot,
  noticeSlot,
}) => {
  const { t } = useTranslation('msp/settings');
  const isEEAvailable = isCalendarEnterpriseEdition();
  const huduGate = useHuduIntegrationEnabled();
  const isHuduEnabled = huduGate.enabled;
  const marketplaceFlag = useFeatureFlag('marketplace-core', { defaultValue: false });
  const marketplaceCoreEnabled =
    typeof marketplaceFlag === 'boolean'
      ? marketplaceFlag
      : Boolean(marketplaceFlag && !marketplaceFlag.loading && marketplaceFlag.enabled);
  const isMarketplaceEnabled = isEEAvailable && marketplaceCoreEnabled;
  const searchParams = useSearchParams();
  const categoryParam = searchParams?.get('category');
  const visibleCategoryIds = useMemo(
    () => getVisibleIntegrationCategoryIds(isEEAvailable, isMarketplaceEnabled),
    [isEEAvailable, isMarketplaceEnabled]
  );

  // Initialize selected category from URL param or default to 'accounting'
  const [selectedCategory, setSelectedCategory] = useState<string>(
    resolveIntegrationSettingsCategory(categoryParam, isEEAvailable, isMarketplaceEnabled)
  );

  // Update selected category when URL param changes
  useEffect(() => {
    const nextCategory = resolveIntegrationSettingsCategory(
      categoryParam,
      isEEAvailable,
      isMarketplaceEnabled
    );
    setSelectedCategory((currentCategory) => (currentCategory === nextCategory ? currentCategory : nextCategory));
  }, [categoryParam, isEEAvailable, isMarketplaceEnabled]);

  // Define integration categories
  const categories: IntegrationCategory[] = useMemo(() => [
    {
      id: 'accounting',
      label: t('integrations.categories.accounting.label'),
      description: t('integrations.categories.accounting.description'),
      icon: Building2,
      integrations: [
        {
          id: 'accounting-setup',
          name: t('integrations.items.accountingSetup.name'),
          description: t('integrations.items.accountingSetup.description'),
          content: <AccountingIntegrationsSetup canUseLiveIntegrations={canUseIntegrations} qboSyncHealthSlot={qboSyncHealthSlot} xeroSyncHealthSlot={xeroSyncHealthSlot} qboOnboardingSlot={qboOnboardingSlot} />,
        }
      ],
    },
    {
      id: 'rmm',
      label: t('integrations.categories.rmm.label'),
      description: t('integrations.categories.rmm.description'),
      icon: Monitor,
      integrations: [
        {
          id: 'rmm-setup',
          name: t('integrations.items.rmmSetup.name'),
          description: t('integrations.items.rmmSetup.description'),
          content: <RmmIntegrationsSetup />,
        }
      ],
    },
    ...(isHuduEnabled ? [{
      id: 'it-documentation',
      label: t('integrations.categories.itDocumentation.label'),
      description: t('integrations.categories.itDocumentation.description'),
      icon: BookOpen,
      integrations: [
        {
          id: 'hudu',
          name: t('integrations.items.hudu.name'),
          description: t('integrations.items.hudu.description'),
          content: <HuduIntegrationSettings />,
          isEE: true,
        },
      ],
    }] : []),
    {
      id: 'communication',
      label: t('integrations.categories.communication.label'),
      description: t('integrations.categories.communication.description'),
      icon: Mail,
      integrations: [
        {
          id: 'email',
          name: t('integrations.items.email.name'),
          description: t('integrations.items.email.description'),
          content: <EmailProviderConfiguration />,
        },
        ...(isEEAvailable ? [{
          id: 'teams',
          name: t('integrations.items.teams.name'),
          description: t('integrations.items.teams.description'),
          content: <TeamsEnterpriseIntegrationSettings />,
          isEE: true,
        },
        {
          id: 'telephony',
          name: t('integrations.items.telephony.name', { defaultValue: 'Telephony' }),
          description: t('integrations.items.telephony.description', {
            defaultValue: 'Journal calls as interactions, recognise callers, and turn a call into a ticket',
          }),
          content: <TelephonyEnterpriseIntegrationSettings />,
          isEE: true,
        }] : []),
      ],
      // Communication grew past a single scroll: email, Teams and telephony each
      // own a sub-section so a Teams admin is not scrolling past call history.
      subSections: [
        { id: 'email', label: t('integrations.items.email.name'), icon: Mail, integrationIds: ['email'] },
        ...(isEEAvailable ? [{ id: 'microsoft-teams', label: t('integrations.items.teams.name'), icon: Cloud, integrationIds: ['teams'] },
        {
          id: 'telephony',
          label: t('integrations.items.telephony.name', { defaultValue: 'Telephony' }),
          icon: Phone,
          integrationIds: ['telephony'],
        }] : []),
      ],
    },
    ...(isEEAvailable ? [{
      id: 'calendar',
      label: t('integrations.categories.calendar.label'),
      description: t('integrations.categories.calendar.description'),
      icon: Calendar,
      integrations: [
        {
          id: 'calendar-sync',
          name: t('integrations.items.calendarSync.name'),
          description: t('integrations.items.calendarSync.description'),
          content: <CalendarEnterpriseIntegrationSettings />,
        },
      ],
    }] : []),
    ...(isEEAvailable ? [{
      id: 'sales-quoting',
      label: t('integrations.categories.salesQuoting.label'),
      description: t('integrations.categories.salesQuoting.description'),
      icon: ShoppingCart,
      integrations: [
        {
          id: 'salesbuildr',
          name: t('integrations.items.salesbuildr.name'),
          description: t('integrations.items.salesbuildr.description'),
          content: <SalesbuildrIntegrationSettings />,
          isEE: true,
        },
      ],
    }] : []),
    {
      id: 'providers',
      label: t('integrations.categories.providers.label'),
      description: isEEAvailable
        ? t('integrations.categories.providers.description.ee')
        : t('integrations.categories.providers.description.oss'),
      icon: Cloud,
      integrations: [
        {
          id: 'google',
          name: t('integrations.items.google.name'),
          description: isEEAvailable
            ? t('integrations.items.google.description.ee')
            : t('integrations.items.google.description.oss'),
          content: <ProviderCredentialsWorkbench canUseTeams={isEEAvailable} isEnterpriseEdition={isEEAvailable} />,
        },
      ],
    },
    {
      id: 'identity',
      label: t('integrations.categories.identity.label'),
      description: t('integrations.categories.identity.description'),
      icon: Shield,
      integrations: [
        ...(isEEAvailable ? [{
          id: 'entra',
          name: t('integrations.items.entra.name'),
          description: t('integrations.items.entra.description'),
          // Entra owns its own route now; the category keeps a summary and a way in.
          content: canUseEntraSync
            ? <EntraIntegrationSummaryCard />
            : (
                <AddOnRequiredNotice
                  featureName={t('integrations.items.entra.name')}
                  addOn={ADD_ONS.ENTERPRISE}
                  addOnName="Enterprise"
                  description={t('integrations.addOnRequired.entraDescription', { defaultValue: 'Purchase the Enterprise add-on to activate Microsoft Entra sync, including tenant discovery, client mapping, contact sync, and reconciliation workflows.' })}
                />
              ),
          isEE: true,
        }] : []),
      ],
    },
    {
      id: 'payments',
      label: t('integrations.categories.payments.label'),
      description: t('integrations.categories.payments.description'),
      icon: CreditCard,
      integrations: [
        ...(isEEAvailable ? [{
          id: 'stripe',
          name: t('integrations.items.stripe.name'),
          description: t('integrations.items.stripe.description'),
          content: <StripeConnectionSettings />,
          isEE: true,
        }] : []),
      ],
    },
    ...(isMarketplaceEnabled ? [{
      id: MARKETPLACE_SETTINGS_CATEGORY,
      label: t('integrations.categories.marketplace.label', { defaultValue: 'Marketplace' }),
      description: t('integrations.categories.marketplace.description', {
        defaultValue:
          'Connect distributor and consumption readers, monitor source sync health and coverage, and retry failed ingestion runs.',
      }),
      icon: Store,
      integrations: [
        {
          id: 'marketplace-sync-health',
          name: t('integrations.items.marketplace.name', {
            defaultValue: 'Marketplace source sync health',
          }),
          description: t('integrations.items.marketplace.description', {
            defaultValue:
              'Configure marketplace connections, inspect staged page failures and stale scopes, and retry ingestion.',
          }),
          content: <MarketplaceIntegrationSettings />,
          isEE: true,
        },
      ],
    }] : []),
  ], [canUseIntegrations, canUseCipp, canUseEntraSync, isEEAvailable, isHuduEnabled, isMarketplaceEnabled, qboSyncHealthSlot, xeroSyncHealthSlot, qboOnboardingSlot, t]);

  // Filter out empty categories
  const visibleCategories = categories.filter((category) => {
    return category.integrations.length > 0 && visibleCategoryIds.includes(category.id);
  });

  // Get current category
  const currentCategory = visibleCategories.find(cat => cat.id === selectedCategory) || visibleCategories[0];
  useTabCrumb(currentCategory?.label);

  // Shared credentials are prerequisites for email, so they cannot inherit the
  // paid integration gate. Accounting applies its gate only to live connectors.
  const renderIntegration = (integration: IntegrationItem) => {
    const included = ['google', 'email', 'accounting-setup'].includes(integration.id);
    return !canUseIntegrations && !included
      ? <FeatureUpgradeNotice key={integration.id} featureName={integration.name} requiredTier="pro" />
      : <React.Fragment key={integration.id}>{integration.content}</React.Fragment>;
  };

  // Build tab content
  const tabContent: TabContent[] = visibleCategories.map(category => ({
    id: category.id,
    label: category.label,
    icon: <category.icon className="w-4 h-4" />,
    content: category.integrations.length > 0 ? (
      category.subSections ? (
        <CategorySubSections category={category} renderIntegration={renderIntegration} />
      ) : (
        <div className="space-y-block">
          {category.integrations.map(renderIntegration)}
        </div>
      )
    ) : (
      <div className="text-center py-8 text-muted-foreground">
        {t('integrations.emptyCategory')}
        {category.id === 'rmm' && !isEEAvailable && (
          <p className="mt-2 text-sm">
            {t('integrations.rmmEnterpriseNote')}
          </p>
        )}
      </div>
    ),
  }));

  return (
    <SettingsPageFrame
      // The menu names this page "Integrations"; the open tab is the last word of the breadcrumb.
      crumb={false}
      title={t('integrations.heading', { defaultValue: 'Integration settings' })}
      subtitle={currentCategory?.description}
    >
      {noticeSlot}
      {/* Category tabs */}
      <CustomTabs
        tabs={tabContent}
        tabStyles={{
          root: 'min-w-0',
          list: 'max-w-full flex-wrap gap-y-1',
          trigger: 'shrink-0',
          content: 'min-w-0'
        }}
        defaultTab={currentCategory?.id ?? 'accounting'}
        onTabChange={(tabId) => {
          const category = visibleCategories.find(cat => cat.id === tabId);
          if (category) {
            setSelectedCategory(category.id);
            const currentSearchParams = new URLSearchParams(window.location.search);
            currentSearchParams.delete('tab');
            currentSearchParams.set('category', category.id);
            const newUrl = `${window.location.pathname}?${currentSearchParams.toString()}`;
            window.history.pushState({}, '', newUrl);
          }
        }}
      />
    </SettingsPageFrame>
  );
};

export default IntegrationsSettingsPage;
