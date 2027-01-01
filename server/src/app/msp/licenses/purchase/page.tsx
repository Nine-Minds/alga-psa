import LicensePurchaseForm from '@enterprise/components/licensing/LicensePurchaseForm';
import BackNav from '@alga-psa/ui/components/BackNav';
import { ListPageHeading, ListPage } from '@alga-psa/ui/components/ListToolbar';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';

export const dynamic = 'force-dynamic';

export default async function LicensePurchasePage() {
  const { t } = await getServerTranslation(undefined, 'msp/licensing');

  return (
    <ListPage>
      <ListPageHeading
        back={<BackNav id="back-button" backTo="previous" />}
        title={t('purchasePage.title', { defaultValue: 'Purchase licenses' })}
        subtitle={t('purchasePage.description', {
          defaultValue: 'Add more user licenses to your AlgaPSA account',
        })}
      />
      <div className="space-y-block">
        {/* Purchase Form */}
        <LicensePurchaseForm />
      </div>
    </ListPage>
  );
}
