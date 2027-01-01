'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useMemo } from 'react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { ListPage, ListPageHeading } from '@alga-psa/ui/components/ListToolbar';

type SurveyModuleFrameProps = {
  children: React.ReactNode;
};

export default function SurveyModuleFrame({ children }: SurveyModuleFrameProps) {
  const { t } = useTranslation('msp/surveys');
  const pathname = usePathname();

  const menuItems = useMemo(
    () => [
      {
        label: t('moduleFrame.nav.dashboard', { defaultValue: 'Dashboard' }),
        href: '/msp/surveys/dashboard',
      },
      {
        label: t('moduleFrame.nav.responses', { defaultValue: 'Responses' }),
        href: '/msp/surveys/responses',
      },
      {
        label: t('moduleFrame.nav.analytics', { defaultValue: 'Analytics' }),
        href: '/msp/surveys/analytics',
      },
      {
        label: t('moduleFrame.nav.setup', { defaultValue: 'Setup' }),
        href: '/msp/surveys/settings',
      },
    ],
    [t]
  );

  return (
    <ListPage>
      <ListPageHeading title={t('moduleFrame.title', { defaultValue: 'Customer satisfaction surveys' })} />

      <nav className="mb-head flex flex-wrap items-center gap-toolbar">
        {menuItems.map((item) => {
          const isActive =
            pathname === item.href || (item.href !== '/msp/surveys/dashboard' && pathname?.startsWith(item.href));
          return (
            <Link
              key={item.href}
              href={item.href}
              className={`inline-flex h-control items-center rounded-full px-block text-sm font-medium transition-colors ${
                isActive
                  ? 'bg-primary-600 text-white shadow-sm'
                  : 'bg-muted text-muted-foreground hover:text-gray-900'
              }`}
            >
              {item.label}
            </Link>
          );
        })}
      </nav>

      <section>{children}</section>
    </ListPage>
  );
}
