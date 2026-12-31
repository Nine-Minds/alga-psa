'use client';

import React from 'react';
import { Card, CardContent } from '@alga-psa/ui/components/Card';
import { SettingsPageFrame } from '@alga-psa/ui/components/SettingsPageFrame';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

const EnterpriseOnlyNotice = () => {
    const { t } = useTranslation('msp/integrations');

    return (
        <Card>
            <CardContent className="p-empty text-center text-muted-foreground">
                {t('integrations.entra.proFeature.notice')}
            </CardContent>
        </Card>
    );
};

export const EntraIntegrationPage = ({ back }: { canUseCipp?: boolean; back?: React.ReactNode }) => {
    const { t } = useTranslation('msp/integrations');

    return (
        <SettingsPageFrame back={back} title={t('integrations.entra.summary.title')}>
            <EnterpriseOnlyNotice />
        </SettingsPageFrame>
    );
};

export const EntraIntegrationSummaryCard = () => <EnterpriseOnlyNotice />;
