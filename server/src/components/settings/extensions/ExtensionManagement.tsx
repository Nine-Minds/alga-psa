'use client';

/* global process */

import dynamic from 'next/dynamic';
import React from 'react';
import Link from 'next/link';
import { Button } from '@alga-psa/ui/components/Button';
import { Card } from "@alga-psa/ui/components/Card";
import CustomTabs, { TabContent } from "@alga-psa/ui/components/CustomTabs";
import LoadingIndicator from '@alga-psa/ui/components/LoadingIndicator';
import { SettingsPageFrame } from '@alga-psa/ui/components/SettingsPageFrame';
import { SettingsRow } from '@alga-psa/ui/components/SettingsSection';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

const isEEAvailable = process.env.NEXT_PUBLIC_EDITION === 'enterprise';

function ExtensionsLoadingState() {
  const { t } = useTranslation('msp/extensions');

  return (
    <div className="flex items-center justify-center p-card">
      <LoadingIndicator
        layout="stacked"
        text={t('settings.loading.extensions', { defaultValue: 'Loading extensions...' })}
        spinnerProps={{ size: 'md' }}
      />
    </div>
  );
}

function InstallerLoadingState() {
  const { t } = useTranslation('msp/extensions');

  return (
    <div className="flex items-center justify-center p-card">
      <LoadingIndicator
        layout="stacked"
        text={t('settings.loading.installer', { defaultValue: 'Loading installer...' })}
        spinnerProps={{ size: 'md' }}
      />
    </div>
  );
}

function ExtensionsUnavailableState() {
  const { t } = useTranslation('msp/extensions');

  return (
    <div className="text-center p-card text-muted-foreground">
      {t('communityEdition.listUnavailable', { defaultValue: 'Extensions not available in this edition' })}
    </div>
  );
}

const DynamicExtensionsComponent = isEEAvailable ? dynamic(() =>
  import('@product/settings-extensions/entry').then(mod => mod.DynamicExtensionsComponent),
  {
    loading: ExtensionsLoadingState,
    ssr: false
  }
) : ExtensionsUnavailableState;

const DynamicInstallComponent = isEEAvailable ? dynamic(() =>
  import('@product/settings-extensions/entry').then(mod => mod.DynamicInstallExtensionComponent as unknown as React.ComponentType),
  {
    loading: InstallerLoadingState,
    ssr: false
  }
) : () => null;

export default function ExtensionManagement() {
  const { t } = useTranslation('msp/extensions');
  return (
    <SettingsPageFrame
      title={t('settings.title', { defaultValue: 'Extension management' })}
      subtitle={t('settings.description', {
        defaultValue: 'Install, configure, and manage extensions to extend AlgaPSA functionality.'
      })}
    >
      {isEEAvailable ? (
        <CustomTabs
          tabs={[
            {
              id: 'manage',
              label: t('settings.tabs.manage', { defaultValue: 'Manage' }),
              content: (
                <div className="space-y-block">
                  <DynamicExtensionsComponent />
                  <SettingsRow className="items-center justify-end">
                    <span className="text-sm text-muted-foreground">
                      {t('settings.links.needLogs', { defaultValue: 'Need extension logs?' })}
                    </span>
                    <Button id="extensions-debug-console-link" variant="outline" asChild>
                      <Link href="/msp/extensions/d773f8f7-c46d-4c9d-a79b-b55903dd5074/debug">
                        <span className="mr-2 h-1.5 w-1.5 shrink-0 rounded-full bg-success" />
                        {t('settings.links.debugConsole', { defaultValue: 'Open Service proxy demo debug console' })}
                      </Link>
                    </Button>
                  </SettingsRow>
                </div>
              )
            },
            {
              id: 'install',
              label: t('settings.tabs.install', { defaultValue: 'Install' }),
              content: <DynamicInstallComponent />
            }
          ] as TabContent[]}
          defaultTab="manage"
        />
      ) : (
        <Card className="p-card text-center">
          <div className="text-lg font-medium text-[rgb(var(--color-text-900))]">
            {t('settings.enterpriseOnly.title', { defaultValue: 'Pro feature' })}
          </div>
          <p className="mt-help text-sm text-muted-foreground">
            {t('settings.enterpriseOnly.description', {
              defaultValue: 'Extensions are available in AlgaPSA Pro.'
            })}
          </p>
        </Card>
      )}
    </SettingsPageFrame>
  );
}
