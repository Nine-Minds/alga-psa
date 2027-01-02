'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';

import { Alert, AlertDescription, AlertTitle } from '@alga-psa/ui/components/Alert';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Button } from '@alga-psa/ui/components/Button';
import CustomTabs, { TabContent } from '@alga-psa/ui/components/CustomTabs';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { AccountingMappingContext, AccountingMappingModule } from './types';
import { AccountingMappingModuleView } from './AccountingMappingModuleView';
import { findUnmappedActiveTaxRegions } from '../xero/xeroTaxMappingGaps';

type AccountingMappingManagerProps = {
  modules: AccountingMappingModule[];
  context: AccountingMappingContext;
  realmLabel?: string;
  tabStyles?: {
    list?: string;
    trigger?: string;
  };
  defaultTabId?: string;
  urlParamKey?: string;
};

export function AccountingMappingManager({
  modules,
  context,
  realmLabel,
  tabStyles,
  defaultTabId,
  urlParamKey
}: AccountingMappingManagerProps) {
  const { t } = useTranslation('msp/integrations');
  const router = useRouter();
  const searchParams = useSearchParams();
  const paramKey = urlParamKey ?? 'tab';
  const tabParam = searchParams?.get(paramKey);
  const moduleIds = useMemo(() => modules.map((module) => module.id), [modules]);
  const requestedDefaultTab = defaultTabId ?? modules[0]?.id ?? '';
  const defaultTab = moduleIds.includes(requestedDefaultTab) ? requestedDefaultTab : modules[0]?.id ?? '';
  const urlTab = tabParam?.toLowerCase() ?? '';

  const [activeTab, setActiveTab] = useState<string>(() => {
    return moduleIds.includes(urlTab) ? urlTab : defaultTab;
  });
  const [unmappedCountsByModule, setUnmappedCountsByModule] = useState<Record<string, number>>({});

  useEffect(() => {
    setActiveTab(moduleIds.includes(urlTab) ? urlTab : defaultTab);
  }, [defaultTab, urlTab, moduleIds]);

  const handleUnmappedActiveCountChange = useCallback((moduleId: string, count: number) => {
    setUnmappedCountsByModule((previous) =>
      previous[moduleId] === count ? previous : { ...previous, [moduleId]: count }
    );
  }, []);

  const summaryContext = useMemo<AccountingMappingContext>(
    () => ({
      realmId: context.realmId,
      connectionId: context.connectionId,
      realmDisplayValue: context.realmDisplayValue
    }),
    [context.realmId, context.connectionId, context.realmDisplayValue]
  );

  // CustomTabs renders inactive Radix Tabs.Content unmounted, so modules with
  // an opt-in unmappedActiveWarning can provide a lightweight DB-only summary
  // loader to surface cross-tab badges and alerts without calling external APIs.
  useEffect(() => {
    const summaryModules = modules.filter((module) => Boolean(module.unmappedActiveWarning?.loadSummary));
    if (summaryModules.length === 0) return;

    let cancelled = false;
    void Promise.all(
      summaryModules.map(async (module) => {
        const loadSummary = module.unmappedActiveWarning?.loadSummary;
        if (!loadSummary) return;
        try {
          const summary = await loadSummary(summaryContext);
          if (cancelled || !summary) return;
          const count = findUnmappedActiveTaxRegions(summary.algaEntities, summary.mappings).length;
          setUnmappedCountsByModule((previous) =>
            previous[module.id] === count ? previous : { ...previous, [module.id]: count }
          );
        } catch {
          // Non-fatal: the module's own view will still report the exact count when opened.
        }
      })
    );

    return () => {
      cancelled = true;
    };
  }, [modules, summaryContext]);

  const updateURL = (tabId: string) => {
    // Build new URL with tab parameter
    const currentSearchParams = new URLSearchParams(window.location.search);

    if (tabId && tabId !== defaultTab) {
      currentSearchParams.set(paramKey, tabId);
    } else {
      currentSearchParams.delete(paramKey);
    }

    const newUrl = currentSearchParams.toString()
      ? `${window.location.pathname}?${currentSearchParams.toString()}`
      : window.location.pathname;

    router.replace(newUrl, { scroll: false });
  };

  if (!modules.length) {
    return <div>{t('integrations.accounting.manager.noModules', { defaultValue: 'No mapping modules configured.' })}</div>;
  }

  const inactiveSummaryAlerts = modules.filter((module) => {
    if (module.id === activeTab) return false;
    if (!module.unmappedActiveWarning) return false;
    return (unmappedCountsByModule[module.id] ?? 0) > 0;
  });

  const tabs: TabContent[] = modules.map((module) => {
    const unmappedCount = unmappedCountsByModule[module.id] ?? 0;
    const warningConfig = module.unmappedActiveWarning;
    const badgeLabel =
      warningConfig && unmappedCount > 0
        ? warningConfig.tabBadge
          ? warningConfig.tabBadge(unmappedCount)
          : String(unmappedCount)
        : null;

    return {
      id: module.id,
      label: badgeLabel ? (
        <span className="inline-flex items-center gap-fact">
          <span>{module.labels.tab}</span>
          <Badge id={`${module.id}-unmapped-tab-badge`} variant="warning" size="sm">
            {badgeLabel}
          </Badge>
        </span>
      ) : (
        module.labels.tab
      ),
      content: (
        <AccountingMappingModuleView
          key={module.id}
          module={module}
          context={context}
          realmLabel={realmLabel}
          onUnmappedActiveCountChange={handleUnmappedActiveCountChange}
        />
      )
    };
  });

  return (
    <div className="space-y-block">
      {inactiveSummaryAlerts.map((module) => {
        const warningConfig = module.unmappedActiveWarning!;
        const count = unmappedCountsByModule[module.id] ?? 0;
        const summaryId = warningConfig.summaryAlertId ?? `${module.id}-unmapped-summary`;
        return (
          <Alert key={module.id} id={summaryId} variant="warning">
            <AlertTitle>{warningConfig.title(count)}</AlertTitle>
            <AlertDescription className="flex flex-wrap items-center justify-between gap-toolbar">
              <span>
                {warningConfig.summaryDescription
                  ? warningConfig.summaryDescription(count)
                  : warningConfig.title(count)}
              </span>
              <Button
                id={`${summaryId}-action`}
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  setActiveTab(module.id);
                  updateURL(module.id);
                }}
              >
                {warningConfig.summaryActionLabel ?? warningConfig.actionLabel ?? module.labels.tab}
              </Button>
            </AlertDescription>
          </Alert>
        );
      })}
      <CustomTabs
        tabs={tabs}
        value={activeTab}
        tabStyles={tabStyles}
        onTabChange={(tabId) => {
          setActiveTab(tabId);
          updateURL(tabId);
        }}
        data-automation-type="accounting-mapping-tabs"
      />
    </div>
  );
}
