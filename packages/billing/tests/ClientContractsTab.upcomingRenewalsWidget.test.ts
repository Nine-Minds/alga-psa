import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const source = readFileSync(
  new URL('../src/components/billing-dashboard/contracts/ClientContractsTab.tsx', import.meta.url),
  'utf8'
);

describe('ClientContractsTab upcoming renewals widget', () => {
  it('renders standard tabs for Contracts and Upcoming Renewals', () => {
    expect(source).toContain("import { Tabs, TabsContent, TabsList, TabsTrigger } from '@alga-psa/ui/components/Tabs';");
    expect(source).toContain('data-testid="client-contracts-upcoming-renewals-tabs"');
    expect(source).toContain('data-testid="client-contracts-tab-trigger"');
    expect(source).toContain('data-testid="upcoming-renewals-tab-trigger"');
    expect(source).toContain("defaultValue: 'Upcoming Renewals ({{count}})',");
    expect(source).toContain('count: totalUpcomingRenewals,');
  });

  it('renders an Upcoming Renewals summary widget in the upcoming renewals tab', () => {
    expect(source).toContain("data-testid=\"upcoming-renewals-widget\"");
    expect(source).toContain('Upcoming Renewals');
    expect(source).toContain('Contracts with renewal decisions due within the selected window.');
    expect(source).toContain("import CustomSelect, { SelectOption } from '@alga-psa/ui/components/CustomSelect';");
    expect(source).toContain('const renewalBucketOptions: SelectOption[] = [');
    expect(source).toContain("{ value: '30', label: t('clientContracts.upcoming.window.next30', { defaultValue: 'Next 30 days' }) }");
    expect(source).toContain("{ value: '60', label: t('clientContracts.upcoming.window.next60', { defaultValue: 'Next 60 days' }) }");
    expect(source).toContain("{ value: '90', label: t('clientContracts.upcoming.window.next90', { defaultValue: 'Next 90 days' }) }");
    expect(source).toContain('data-testid="upcoming-renewals-bucket-filter-dropdown"');
    expect(source).toContain('id="upcoming-renewals-bucket-filter-select"');
  });

  it('loads renewal queue summary data for the widget', () => {
    expect(source).toContain("from '@alga-psa/billing/actions/renewalsQueueActions';");
    expect(source).toContain('markRenewalQueueItemRenewing');
    expect(source).toContain('markRenewalQueueItemNonRenewing');
    expect(source).toContain('const [renewalRows, setRenewalRows] = useState<RenewalQueueRow[]>([]);');
    expect(source).toContain('const syncRenewalRows = (rows: RenewalQueueRow[]) => {');
    expect(source).toContain('const refreshRenewalRows = async () => {');
    expect(source).toContain('const [fetchedAssignments, renewalsView] = await Promise.all([');
    expect(source).toContain('listRenewalQueueRows(),');
    expect(source).toContain('syncRenewalRows(renewalsView.rows);');
    expect(source).toContain('setLapsedAutoRenewRows(renewalsView.lapsed_auto_renewals);');
  });

  it('filters upcoming renewals list by 30, 60, and 90 day windows with list filtering', () => {
    expect(source).toContain("const [renewalsWindow, setRenewalsWindow] = useState<UpcomingRenewalWindow>('30');");
    expect(source).toContain("const [renewalsSearchTerm, setRenewalsSearchTerm] = useState('');");
    expect(source).toContain("type UpcomingRenewalWindow = '30' | '60' | '90' | 'all';");
    // An overdue decision stays visible while the term runs, so an upcoming auto-renewal
    // can still be marked non-renewing in time.
    expect(source).toContain("if (renewalsWindow !== 'all' && daysUntilDue > Number(renewalsWindow)) {");
    expect(source).toContain('data-testid="upcoming-renewals-overdue-badge"');
    expect(source).toContain("defaultValue: '{{count}} days overdue'");
    expect(source).toContain('data-testid="upcoming-renewals-list-filter"');
    expect(source).toContain('No upcoming renewals for the selected window.');
  });

  it('supports renewal decision actions directly in upcoming renewals rows', () => {
    expect(source).toContain('data-testid="upcoming-renewals-row-actions-trigger"');
    expect(source).toContain('data-testid="upcoming-renewals-action-mark-renewing"');
    expect(source).toContain('data-testid="upcoming-renewals-action-mark-non-renewing"');
    expect(source).toContain('const handleMarkRenewalRowRenewing = async (row: RenewalQueueRow) => {');
    expect(source).toContain('const handleMarkRenewalRowNonRenewing = async (row: RenewalQueueRow) => {');
    expect(source).toContain('await markRenewalQueueItemRenewing(rowId);');
    expect(source).toContain('await markRenewalQueueItemNonRenewing(rowId);');
  });

  it('shows the upcoming auto-renewal date and term in a Renewal column', () => {
    expect(source).toContain("title: t('clientContracts.upcoming.columns.renewal', { defaultValue: 'Renewal' }),");
    expect(source).toContain('const renderRenewalModeCell = (row: RenewalQueueRow) => {');
    expect(source).toContain("row.effective_renewal_mode === 'auto' && row.contract_type === 'fixed-term' && row.auto_renews_on");
    expect(source).toContain("defaultValue: 'Auto-renews {{date}}',");
    expect(source).toContain("defaultValue: '{{count}} mo',");
    expect(source).toContain('row.auto_renews_until');
    expect(source).toContain('date: formatDateValue(row.auto_renews_until)');
    expect(source).toContain("defaultValue: 'until {{date}}',");
    expect(source).toContain("if (row.status === 'non_renewing')");
    expect(source).toContain("if (row.status === 'completed')");
    expect(source).toContain("defaultValue: 'Manual'");
    expect(source).toContain("defaultValue: 'None'");
  });

  it('creates and opens a renewal draft from a queue row, and links an existing one', () => {
    expect(source).toContain('createRenewalDraftForQueueItem,');
    expect(source).toContain('replaceRenewalDraftForQueueItem,');
    expect(source).toContain('const handleCreateRenewalDraft = async (');
    expect(source).toContain('await createRenewalDraftForQueueItem(rowId)');
    expect(source).toContain('await replaceRenewalDraftForQueueItem(rowId)');
    expect(source).toContain('navigateToContract(result.created_draft_contract_id, result.draft_client_contract_id);');
    expect(source).toContain('data-testid="upcoming-renewals-action-create-renewal-draft"');
    expect(source).toContain('data-testid="upcoming-renewals-action-replace-renewal-draft"');
    // A row with a live linked draft links to it instead of offering a second create.
    expect(source).toContain('data-testid="upcoming-renewals-linked-draft-link"');
    expect(source).toContain("title: t('clientContracts.upcoming.columns.renewalDraft', { defaultValue: 'Renewal draft' }),");
    expect(source).toContain('id="client-contracts-tab-replace-renewal-draft-confirmation"');
    expect(source).toContain('draftName: renewalDraftToReplace.draftName,');
    expect(source).toContain('draftDates: renewalDraftToReplace.draftDates,');
  });

  // A successor of a term that has already lapsed cannot open the day after an end date in
  // the past (that would back-bill the gap), so it opens today. The action says so instead
  // of leaving the operator to notice the dates on the draft that opens.
  it('says when a lapsed term makes the draft start today', () => {
    expect(source).toContain('if (result.starts_after_lapse && result.start_date) {');
    expect(source).toContain("t('clientContracts.toasts.renewalDraftStartsToday', {");
    expect(source).toContain("'This term had already ended, so the renewal draft starts today ({{date}}), not the day after the old end date. Review its dates before activating it.',");
    expect(source).toContain('date: formatDateValue(result.start_date),');
  });

  it('lists lapsed auto-renew contracts read-only with a renewal-draft action', () => {
    expect(source).toContain('const [lapsedAutoRenewRows, setLapsedAutoRenewRows] = useState<LapsedAutoRenewRow[]>([]);');
    expect(source).toContain('data-testid="lapsed-auto-renewals-section"');
    expect(source).toContain('data-testid="lapsed-auto-renew-action-create-renewal-draft"');
    expect(source).toContain("defaultValue: 'Lapsed auto-renew contracts'");
    expect(source).toContain('id="client-contract-lapsed-auto-renewals-table"');
  });

  it('shows pagination without advertising an age cutoff', () => {
    expect(source).toContain('const [lapsedAutoRenewBounds, setLapsedAutoRenewBounds] = useState<{ lookbackDays: number | null; truncated: boolean }>({');
    expect(source).toContain('lookbackDays: renewalsView.lapsed_auto_renewals_lookback_days,');
    expect(source).toContain('truncated: renewalsView.lapsed_auto_renewals_truncated,');
    expect(source).not.toContain("defaultValue: 'Terms that ended in the last {{days}} days.',");
    expect(source).toContain('data-testid="lapsed-auto-renewals-truncated"');
    expect(source).toContain("defaultValue: 'Only the most recent {{shown}} are listed.',");
  });
});
