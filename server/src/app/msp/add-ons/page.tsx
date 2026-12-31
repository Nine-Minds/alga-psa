import React from 'react';
import AccountManagement from '@/empty/components/settings/account/AccountManagement';
import { ADD_ONS, type AddOnKey } from '@alga-psa/types';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';
import { SettingsPageFrame } from '@alga-psa/ui/components/SettingsPageFrame';

type AddOnsPageProps = {
  searchParams: Promise<{ addon?: string | string[] }>;
};

const ADD_ON_KEYS = new Set<string>(Object.values(ADD_ONS));

function parseSelectedAddOn(addon: string | string[] | undefined): AddOnKey | undefined {
  return typeof addon === 'string' && ADD_ON_KEYS.has(addon) ? (addon as AddOnKey) : undefined;
}

export default async function AddOnsPage({ searchParams }: AddOnsPageProps) {
  const [{ addon }, { t }, { t: tCommon }] = await Promise.all([
    searchParams,
    getServerTranslation(undefined, 'msp/account'),
    getServerTranslation(undefined, 'common'),
  ]);
  const selectedAddOn = parseSelectedAddOn(addon);

  return (
    // The same groups as Account management, so the same sentence.
    <SettingsPageFrame
      edge="bottom"
      title={t('addOns.title')}
      subtitle={tCommon('pages.descriptions.accountManagement')}
    >
      <AccountManagement selectedAddOn={selectedAddOn} />
    </SettingsPageFrame>
  );
}
