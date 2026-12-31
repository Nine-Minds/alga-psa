import BackNav from '@alga-psa/ui/components/BackNav';
import { Button } from '@alga-psa/ui/components/Button';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { Input } from '@alga-psa/ui/components/Input';
import {
  ListFilterPanel,
  ListFilterRow,
  ListPageHeading,
  ListToolbarResetButton,
  ListToolbarRow,
  ListToolbarSearchInput,
} from '@alga-psa/ui/components/ListToolbar';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import { DropdownMenuItem } from '@alga-psa/ui/components/DropdownMenu';
import { NumericInput } from '@alga-psa/ui/components/NumericInput';
import { PageHeader } from '@alga-psa/ui/components/PageHeader';
import SearchableSelect from '@alga-psa/ui/components/SearchableSelect';
import { SearchInput } from '@alga-psa/ui/components/SearchInput';
import ViewSwitcher from '@alga-psa/ui/components/ViewSwitcher';
import { cn } from '@alga-psa/ui/lib/utils';
import { SettingsPart, SettingsSection, SettingsSections } from '@alga-psa/ui/components/SettingsSection';
import { ArrowLeft, ChevronLeft, ListFilter, Plus, UserPlus } from 'lucide-react';

const columns = [
  { title: 'Client', dataIndex: 'client_name', kind: 'name' },
  { title: 'Paid', dataIndex: 'paid', 'kind': 'number', keep: 1, render: (value) => <b style={{ width: '40%' }}>{value}</b> },
];
const chart = { title: 'Revenue', width: '50%', minWidth: '200px' };

export function Clean({ t, dateNavigator, density, rows, row, id, setHours, setName, setOpen }) {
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
      <ListToolbarRow>
        <ListToolbarSearchInput placeholder={t('tickets.searchPlaceholder')} />
        <ListToolbarResetButton id="reset-filters" active label="Reset filters" />
      </ListToolbarRow>
      <ListFilterPanel>
        <ListFilterRow density={density}>
          <SearchInput placeholder="Search tags" />
        </ListFilterRow>
      </ListFilterPanel>
      <DataTable data={rows} columns={columns} />
      <Input placeholder={t('clients.namePlaceholder', { defaultValue: 'Client name' })} />
      <Button id="reset-password">Reset password</Button>
      <Button id="reset-layout">Reset to default</Button>
      <Button id="open-rules"><ListFilter /> Rules</Button>
      <SearchableSelect placeholder="Search clients" />
      <NumericInput id="hours" min={0} step={0.5} value={Number(row.total)} onChange={setHours} />
      <Input id="name" type="text" value={parseInt(id, 10)} onChange={(event) => setName(event.target.value)} />
      <Input id="code" inputMode="numeric" type={row.hidden ? 'password' : 'text'} onChange={(event) => setName(event.target.value)} />
      <input type="range" onChange={(event) => setHours(event.target.valueAsNumber / 100)} />
      <PolarAngleAxis type="number" />
      <Input id="open" type="checkbox" onChange={(event) => setOpen(Number(event.target.checked))} />
      <CreateButton id="new-ticket" label={t('newTicket')} />
      <Button id="invite-user"><UserPlus /> {t('invite')}</Button>
      <DropdownMenuItem><Plus /> {t('newTicket')}</DropdownMenuItem>
      <Button id="more">{t('more', { defaultValue: '+1 more' })}</Button>
      <p>+ {t('atGeneration')}</p>
      <ViewSwitcher size="sm" className="ml-auto w-fit self-end text-center" />
      <ViewSwitcher className={cn('sm:ml-auto', 'max-w-full')} options={[{ value: 'h-7', label: 'text-xs' }]} />
      <div className="bg-white h-6" />
      <div className={cn('p-card sm:p-card-header !p-tile', 'pt-card-y gap-tile-x mb-card-head')} />
      <SettingsSections>
        <SettingsSection title="Currency" description={t('currency.description')}>
          <SettingsPart title="Rounding" />
        </SettingsSection>
      </SettingsSections>
    </>
  );
}
