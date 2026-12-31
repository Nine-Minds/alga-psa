import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const source = readFileSync(new URL('./ContractBasicsStep.tsx', import.meta.url), 'utf8');

describe('ContractBasicsStep renewal card rendering', () => {
  it('renders the fixed-term Renewal Settings card when end date is present', () => {
    expect(source).toContain('{data.end_date && (');
    expect(source).toContain('data-automation-id="renewal-settings-fixed-term-card"');
    expect(source).toContain('Renewal settings');
  });

  it('renders the evergreen review card when end date is absent', () => {
    expect(source).toContain('{!data.end_date && (');
    expect(source).toContain('data-automation-id="renewal-settings-evergreen-card"');
    expect(source).toContain('Evergreen review settings');
  });

  it('defines renewal mode selector options for none/manual/auto', () => {
    expect(source).toContain("const renewalModeOptions = [");
    // Labels are translated with English defaults since the i18n sweep.
    expect(source).toContain("t('wizardBasics.renewal.modeOptions.none', { defaultValue: 'No renewal' })");
    expect(source).toContain("t('wizardBasics.renewal.modeOptions.manual', { defaultValue: 'Manual renewal' })");
    expect(source).toContain("t('wizardBasics.renewal.modeOptions.auto', { defaultValue: 'Auto renew' })");
    expect(source).toContain('renewal_mode: value as NonNullable<ContractWizardData');
  });

  it('shows notice period input only for renewal-enabled modes', () => {
    expect(source).toContain("const isRenewalEnabled = effectiveRenewalMode !== 'none';");
    expect(source).toContain('{isRenewalEnabled && (');
    expect(source).toContain('id="notice-period-fixed"');
    expect(source).toContain('id="notice-period-evergreen"');
    expect(source).toContain('onChange={setNoticePeriod}');
    expect(source).toContain('overrideRenewalDefaults(data, { notice_period_days: days })');
  });

  it('shows renewal term input wiring for auto-renew mode', () => {
    expect(source).toContain('id="renewal-term-fixed"');
    expect(source).toContain('id="renewal-term-evergreen"');
    expect(source).toContain('updateData({ renewal_term_months: months || undefined })');
  });

  it('hides auto-renew term controls when mode is not auto', () => {
    expect(source).toContain("const isAutoRenew = effectiveRenewalMode === 'auto';");
    expect(source).toContain('{isAutoRenew && (');
  });

  it('includes renewal fields in the contract summary preview', () => {
    expect(source).toContain("<strong>{t('wizardBasics.summary.labels.renewalMode', { defaultValue: 'Renewal mode:' })}</strong>");
    expect(source).toContain("<strong>{t('wizardBasics.summary.labels.noticePeriod', { defaultValue: 'Notice period:' })}</strong>");
    expect(source).toContain("<strong>{t('wizardBasics.summary.labels.renewalTerm', { defaultValue: 'Renewal term:' })}</strong>");
  });

  it('includes use-tenant-defaults toggle wiring for renewal settings', () => {
    expect(source).toContain('Use tenant renewal defaults');
    expect(source).toContain('onCheckedChange={setUseTenantRenewalDefaults}');
    expect(source).toContain('id="use-tenant-renewal-defaults-fixed"');
    expect(source).toContain('id="use-tenant-renewal-defaults-evergreen"');
  });
});
