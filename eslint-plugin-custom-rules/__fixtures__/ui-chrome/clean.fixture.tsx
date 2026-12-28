import BackNav from '@alga-psa/ui/components/BackNav';
import { Button } from '@alga-psa/ui/components/Button';
import { ListPageHeading } from '@alga-psa/ui/components/ListToolbar';
import { Input } from '@alga-psa/ui/components/Input';
import { NumericInput } from '@alga-psa/ui/components/NumericInput';
import { PageHeader } from '@alga-psa/ui/components/PageHeader';
import { SettingsPart, SettingsSection, SettingsSections } from '@alga-psa/ui/components/SettingsSection';
import { ArrowLeft, ChevronLeft } from 'lucide-react';

export function Clean({ t, dateNavigator, row, id, setHours, setName, setOpen }) {
  return (
    <>
      <BackNav href="/msp/tickets">
        <ArrowLeft className="h-4 w-4" /> ← {t('backToTickets')}
      </BackNav>
      <ArrowLeft />
      <p>{t('common:backTo.exports')}</p>
      <ListPageHeading title="Tickets" />
      <PageHeader back={<BackNav href="/msp/tickets" backTo="tickets" />} title="Tickets" />
      <Button id="previous-page" aria-label="Previous page"><ChevronLeft /></Button>
      <Button id="background-picker"><ChevronLeft /></Button>
      <Button id="previous-period" onClick={dateNavigator.goBack} disabled={!dateNavigator.canGoBack}>
        <ChevronLeft />
      </Button>
      <NumericInput id="hours" min={0} step={0.5} value={Number(row.total)} onChange={setHours} />
      <Input id="name" type="text" value={parseInt(id, 10)} onChange={(event) => setName(event.target.value)} />
      <Input id="open" type="checkbox" onChange={(event) => setOpen(Number(event.target.checked))} />
      <SettingsSections>
        <SettingsSection title="Currency" description={t('currency.description')}>
          <SettingsPart title="Rounding" />
        </SettingsSection>
      </SettingsSections>
    </>
  );
}
