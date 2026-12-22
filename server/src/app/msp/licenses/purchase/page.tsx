import LicensePurchaseForm from '@enterprise/components/licensing/LicensePurchaseForm';
import BackNav from '@alga-psa/ui/components/BackNav';
import { PageHeader } from '@alga-psa/ui/components/PageHeader';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';

export const dynamic = 'force-dynamic';

export default async function LicensePurchasePage() {
  const { t } = await getServerTranslation(undefined, 'msp/licensing');

  return (
    <div className="container mx-auto p-4 max-w-4xl">
      <PageHeader
        className="mb-6"
        back={<BackNav id="back-button" backTo="previous" />}
        title={t('purchasePage.title', { defaultValue: 'Purchase Licenses' })}
        subtitle={t('purchasePage.description', {
          defaultValue: 'Add more user licenses to your AlgaPSA account',
        })}
      />

      {/* Purchase Form */}
      <LicensePurchaseForm />
    </div>
  );
}
