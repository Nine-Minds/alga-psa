'use client';

import React from 'react';
import { Card, CardContent } from '@alga-psa/ui/components/Card';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

const EnterpriseOnlyNotice = () => {
    const { t } = useTranslation('msp/integrations');

    return (
        <Card>
            <CardContent className="py-8 text-center text-muted-foreground">
                {t('integrations.entra.proFeature.notice')}
            </CardContent>
        </Card>
    );
};

export const EntraIntegrationPage = ({ back }: { canUseCipp?: boolean; back?: React.ReactNode }) => (
    <div className="flex items-start gap-3">
        {back}
        <div className="min-w-0 flex-1"><EnterpriseOnlyNotice /></div>
    </div>
);

export const EntraIntegrationSummaryCard = () => <EnterpriseOnlyNotice />;
