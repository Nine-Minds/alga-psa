import { Alert, AlertTitle } from '@alga-psa/ui/components/Alert';
import BackNav from '@alga-psa/ui/components/BackNav';
import { Button } from '@alga-psa/ui/components/Button';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { Input } from '@alga-psa/ui/components/Input';
import { Label } from '@alga-psa/ui/components/Label';
import {
  ListFilterPanel,
  ListFilterRow,
  ListPageHeading,
  ListToolbarResetButton,
  ListToolbarRow,
  ListToolbarSearchInput,
} from '@alga-psa/ui/components/ListToolbar';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import { Code, CodeBlock } from '@alga-psa/ui/components/Code';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import { DatePicker } from '@alga-psa/ui/components/DatePicker';
import { Dialog } from '@alga-psa/ui/components/Dialog';
import { DropdownMenu, DropdownMenuItem, DropdownMenuTrigger } from '@alga-psa/ui/components/DropdownMenu';
import { NumericInput } from '@alga-psa/ui/components/NumericInput';
import { PageHeader } from '@alga-psa/ui/components/PageHeader';
import { Radio, RadioGroup } from '@alga-psa/ui/components/RadioGroup';
import SearchableSelect from '@alga-psa/ui/components/SearchableSelect';
import { SearchInput } from '@alga-psa/ui/components/SearchInput';
import ViewSwitcher from '@alga-psa/ui/components/ViewSwitcher';
import { TextEditor } from '@alga-psa/ui/editor';
import { ListViewMenu } from '@alga-psa/list-views/components';
import { cn } from '@alga-psa/ui/lib/utils';
import { SettingsPart, SettingsSection, SettingsSections } from '@alga-psa/ui/components/SettingsSection';
import { ArrowLeft, ChevronLeft, ListFilter, Plus, UserPlus } from 'lucide-react';

const columns = [
  { title: 'Client', dataIndex: 'client_name', kind: 'name' },
  { title: 'Paid', dataIndex: 'paid', 'kind': 'number', keep: 1, render: (value) => <b style={{ width: '40%' }}>{value}</b> },
];
const chart = { title: 'Revenue', width: '50%', minWidth: '200px' };

export function Clean({ t, dateNavigator, density, rows, row, id, errors, start, setHours, setName, setOpen, setStart, onClose }) {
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
      <Checkbox id="open" onChange={(event) => setOpen(Number(event.target.checked))} />
      <RadioGroup name="plan" options={[{ value: 'radio', label: 'checkbox' }]} />
      <td><Radio name="default" /></td>
      <Code boxed>{row.path}</Code>
      <CodeBlock>{JSON.stringify(row)}</CodeBlock>
      <td className="font-identifier">{row.sku}</td>
      <Input id="expression" className={cn('font-code', 'font-medium font-[600] font-sans')} style={{ fontFamily: 'inherit' }} />
      <input type={`text`} className={`font-code${row.hidden ? ' hidden' : ''}`} style={{ fontFamily: `inherit` }} />
      <p style={{ '--font-mono': 'var(--font-mono)' }}>font-mono</p>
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
      {row.isOverdue && <span className="text-red-600">{t('overdue')}</span>}
      {errors.name && <p className="text-sm">{errors.name}</p>}
      {errors.name && <Badge className="text-red-600">{errors.name}</Badge>}
      <Input label={t('name')} required error={errors.name} />
      <Label htmlFor="client" required>{t('client')}</Label>
      <p>{Number(row.rate) * Number(row.quantity)} {'**'} {t('hint', { defaultValue: '*' })}</p>
      <Dialog title={t('client')} footer={<FormActions id="client" mode="create" onCancel={onClose} />}>
        <DatePicker id="start" value={start} onChange={setStart} />
        <TextEditor className="w-full" />
        <div className="flex justify-end"><Button id="add-line">{t('addLine')}</Button></div>
        <Alert><AlertTitle>{t('attention')}</AlertTitle></Alert>
      </Dialog>
      <div className="flex justify-end"><Button id="cancel-import">{t('actions.cancel')}</Button></div>
      <XAxis type="time" />
      <ListViewMenu id="tickets-view-picker" controller={row.views} columns={row.columns} density={density} />
      <DropdownMenu><DropdownMenuTrigger asChild><Button id="row-menu">{t('projectList.columns.actions', 'Actions')}</Button></DropdownMenuTrigger></DropdownMenu>
      <DropdownMenu><DropdownMenuTrigger asChild><Button aria-label="View background jobs" /></DropdownMenuTrigger></DropdownMenu>
      <Button id="add-column">{t('addColumn', 'Add column')}</Button>
      <Button id="copy" size="icon" className="ml-auto w-full max-w-xs mt-field [&_svg]:h-3 [&>span]:p-fact rounded-none" />
      <Input id="secret" trailingAdornment={<Button id="show" size="icon-bare" />} className="max-h-40 w-24" style={{ width: 90 }} />
      <TextArea id="note" minLines="few" style={{ maxHeight: 200 }} />
      <Card className="p-card"><CardContent flush className="space-y-field" /></Card>
      <Card className={row.compact ? 'p-tile' : 'p-empty'} />
      <FolderInput className="h-4 w-4" />
      <Input id="kind" type={row.type === 'date' ? 'text' : 'email'} />
    </>
  );
}
