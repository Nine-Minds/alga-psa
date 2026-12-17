'use client';

import { FileBarChart } from 'lucide-react';
import { Card, CardContent } from '@alga-psa/ui/components/Card';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

/**
 * What the hub shows a viewer whose role opens no report at all.
 *
 * Deliberately says nothing about which reports exist: naming them would undo the point of hiding them.
 */
export default function ReportsHubEmpty() {
  const { t } = useTranslation('msp/reports');

  return (
    <div className="min-h-screen bg-[rgb(var(--color-border-50))] p-6">
      <div className="mx-auto max-w-3xl">
        <h1 className="text-2xl font-semibold text-[rgb(var(--color-text-900))]">
          {t('page.title', { defaultValue: 'Reports' })}
        </h1>
        <Card className="mt-4">
          <CardContent className="flex flex-col items-center gap-3 py-12 text-center">
            <FileBarChart className="h-8 w-8 text-[rgb(var(--color-text-400))]" />
            <p id="reports-hub-empty" className="text-sm text-[rgb(var(--color-text-600))]">
              {t('reportsPage.empty.noReportsForRole', {
                defaultValue: 'Your role does not include access to any reports. Ask an administrator if you need one.',
              })}
            </p>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
