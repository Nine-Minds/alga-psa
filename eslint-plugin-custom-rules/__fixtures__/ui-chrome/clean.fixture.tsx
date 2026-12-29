import BackNav from '@alga-psa/ui/components/BackNav';
import { Button } from '@alga-psa/ui/components/Button';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import { DropdownMenuItem } from '@alga-psa/ui/components/DropdownMenu';
import { ListPageHeading } from '@alga-psa/ui/components/ListToolbar';
import { PageHeader } from '@alga-psa/ui/components/PageHeader';
import ViewSwitcher from '@alga-psa/ui/components/ViewSwitcher';
import { cn } from '@alga-psa/ui/lib/utils';
import { SettingsPart, SettingsSection, SettingsSections } from '@alga-psa/ui/components/SettingsSection';
import { ArrowLeft, ChevronLeft, Plus, UserPlus } from 'lucide-react';

export function Clean({ t, dateNavigator }) {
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
      <CreateButton id="new-ticket" label={t('newTicket')} />
      <Button id="invite-user"><UserPlus /> {t('invite')}</Button>
      <DropdownMenuItem><Plus /> {t('newTicket')}</DropdownMenuItem>
      <Button id="more">{t('more', { defaultValue: '+1 more' })}</Button>
      <p>+ {t('atGeneration')}</p>
      <ViewSwitcher size="sm" className="ml-auto w-fit self-end text-center" />
      <ViewSwitcher className={cn('sm:ml-auto', 'max-w-full')} options={[{ value: 'h-7', label: 'text-xs' }]} />
      <div className="bg-white h-6" />
      <SettingsSections>
        <SettingsSection title="Currency" description={t('currency.description')}>
          <SettingsPart title="Rounding" />
        </SettingsSection>
      </SettingsSections>
    </>
  );
}
