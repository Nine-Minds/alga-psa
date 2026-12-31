'use client';

import React, { useCallback, useMemo, type ReactNode } from 'react';
import { useDrawer, ClientDrawerContext, type ClientDrawerOptions } from '@alga-psa/ui';
import { loadClientQuickView } from './loadClientQuickView';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

export function MspClientDrawerProvider({ children }: { children: ReactNode }) {
  const { t } = useTranslation('msp/clients');
  const { openDrawer, replaceDrawer } = useDrawer();

  const openClientDrawer = useCallback(async (clientId: string, options?: ClientDrawerOptions) => {
    if (!clientId) return;

    openDrawer(
      <div className="p-4 text-sm text-gray-600">{t('clientDrawer.loading', { defaultValue: 'Loading...' })}</div>,
      undefined,
      undefined,
      '900px'
    );

    try {
      const [data, { default: ClientQuickViewContent }] = await Promise.all([
        loadClientQuickView(clientId),
        import('./MspClientDrawerContent'),
      ]);
      if (!data) {
        replaceDrawer(
          <div className="p-4 text-sm text-gray-600">{t('clientDrawer.notFound', { defaultValue: 'Client not found.' })}</div>,
          undefined,
          '900px'
        );
        return;
      }
      replaceDrawer(
        <ClientQuickViewContent client={data.client} fields={data.fields} initialPanel={options?.initialPanel} />,
        undefined,
        '900px'
      );
    } catch (err) {
      console.error('Error fetching client details:', err);
      replaceDrawer(
        <div className="p-4 text-sm text-red-600">{t('clientDrawer.loadFailed', { defaultValue: 'Failed to load client details.' })}</div>,
        undefined,
        '900px'
      );
    }
  }, [openDrawer, replaceDrawer, t]);

  const contextValue = useMemo(() => ({ openClientDrawer }), [openClientDrawer]);

  return (
    <ClientDrawerContext value={contextValue}>
      {children}
    </ClientDrawerContext>
  );
}
