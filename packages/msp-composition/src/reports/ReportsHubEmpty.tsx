'use client';

import { FileBarChart } from 'lucide-react';
import { Card, CardContent } from '@alga-psa/ui/components/Card';
import { ListPageHeading, ListPage } from '@alga-psa/ui/components/ListToolbar';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

/**
 * What the hub shows a viewer whose role opens no report at all.
 *
 * Deliberately says nothing about which reports exist: naming them would undo the point of hiding them.
 */
export default function ReportsHubEmpty() {
  const { t } = useTranslation('msp/reports');

  return (
    <ListPage>
      <ListPageHeading title={t('page.title', { defaultValue: 'Reports' })} />
      <div className="space-y-block">
        <Card>
          <CardContent className="flex flex-col items-center gap-head p-empty text-center">
            <FileBarChart className="h-8 w-8 text-[rgb(var(--color-text-400))]" />
            <p id="reports-hub-empty" className="text-sm text-[rgb(var(--color-text-600))]">
              {t('reportsPage.empty.noReportsForRole', {
                defaultValue: 'Your role does not include access to any reports. Ask an administrator if you need one.',
              })}
            </p>
          </CardContent>
        </Card>
      </div>
    </ListPage>
  );
}
