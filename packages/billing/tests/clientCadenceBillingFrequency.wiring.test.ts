import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';

const read = (relative: string) => readFileSync(path.resolve(__dirname, relative), 'utf8').replace(/\r\n/g, '\n');

/**
 * Every place a recurring billing frequency is authored has to go through the
 * one rule, or the defect comes back through that door. These assertions pin
 * the wiring, not the behaviour (behaviour lives in the domain test).
 */
describe('client-cadence frequency: every write path is wired', () => {
  it('the contract wizard reads the client cycle and persists the resolved frequency', () => {
    const source = read('../src/actions/contractWizardActions.ts');
    expect(source).toContain("const clientBillingCycle = await readScopedLineBillingCycle(");
    expect(source).toContain('clientBillingCycle,');
    expect(source).toContain('billing_frequency: fixedLinePolicy.billingFrequency ?? \'monthly\'');
    // Every line kind resolves its own frequency by owner. In particular, a
    // cleared client frequency must not inherit a contract-wide quarterly one.
    expect(source.match(/billing_frequency: groupPolicy\.billingFrequency \?\? 'monthly'/g)?.length).toBe(4);
    expect(source).toContain('cadenceOwner: entry.cadence_owner ?? arrearsOnlyLinePolicy.cadenceOwner,');
    for (const line of ['fixedLine', 'productServices[0]', 'hourlyServices[0]', 'usageServices[0]', 'entry']) {
      const frequencyResolution = source.split(`billingFrequency: wizardLineBillingFrequency(${line}, {`)[1]?.split('}),')[0];
      expect(frequencyResolution, line).toBeDefined();
      expect(frequencyResolution, line).toContain('cadenceOwner:');
      expect(frequencyResolution, line).toContain('clientBillingCycle,');
      expect(frequencyResolution, line).toContain('contractFrequency: contractWideBillingFrequency,');
    }
    // The contract header records the cadence that bills, so a template default
    // never lands as a frequency no screen offers and the engine ignores.
    expect(source).toContain('billing_frequency: headerBillingFrequency,');
    expect(source).toContain(
      'followsClientSchedule && clientBillingCycle\n        ? clientBillingCycle\n        : submission.billing_frequency',
    );
    // In template mode every line carries its own frequency and its own answer,
    // so the contract-wide value authors nothing and cannot be refused.
    expect(source).toContain(
      'const contractWideBillingFrequency = templateId ? undefined : submission.billing_frequency;',
    );
    // A resumed template draft carries an answer only for the lines that were
    // created on the contract's own schedule; a client-cadence line is left
    // unanswered so the step asks rather than pre-answering for the user.
    expect(source).toContain(
      "...(cadenceOwnerByLineId.get(line.contract_line_id) === 'contract'\n            ? { divergent_frequency_resolution: 'contract-cadence' as const }\n            : {}),",
    );
  });

  it('the wizard submits the client cycle as the frequency it states', () => {
    const source = read('../src/components/billing-dashboard/contracts/ContractWizard.tsx');
    expect(source).toContain(
      '(wizardData.cadence_owner ?? "client") === "client" && wizardData.client_billing_cycle\n            ? wizardData.client_billing_cycle',
    );
    // A template's default frequency never overwrites that cycle.
    expect(source).toContain('billing_frequency: followsClientSchedule');
  });

  it('a resumed draft is asked about, not refused, and the cycle comes back with it', () => {
    const basics = read('../src/components/billing-dashboard/contracts/wizard-steps/ContractBasicsStep.tsx');
    // The question sits next to the cadence control that answers it.
    expect(basics).toContain('draftFrequencyDivergence ? (\n          <DraftFrequencyChoice');
    expect(basics).toContain("? updateData(keepDraftLineFrequenciesOnContractCadence(data))");
    expect(basics).toContain(': updateData(clearedLineFrequencies)');
    const wizard = read('../src/components/billing-dashboard/contracts/ContractWizard.tsx');
    expect(wizard).toContain('const draftFrequency = draftFrequencyUnansweredMessage();');
    const actions = read('../src/actions/contractWizardActions.ts');
    expect(actions).toContain(
      'const resumedClientCycle = await readScopedLineBillingCycle(',
    );
    // The cycle comes from a scoped read: a client the caller may not read
    // reads as not found rather than handing its cadence to the wizard.
    expect(actions).toContain("createClientScopeContext(knex, tenant, user)).narrowing('client', 'c')");
  });

  it('the template step learns the client cycle through the same scoped read', () => {
    const actions = read('../src/actions/contractWizardActions.ts');
    // `getContractTemplateLinesForClientWizard` takes the client id from the
    // caller, so an unscoped read would hand any client's billing schedule to a
    // user restricted to other clients. (The static guarantee that this action
    // reaches an authorization entry point is the read-coverage contract.)
    expect(actions).toContain(
      'const clientBillingCycle = await readScopedLineBillingCycle(knex, tenant, user, clientId, billingProfileId);',
    );
  });

  it('the central line update resolves the frequency against the owning client cycle', () => {
    const source = read('../src/lib/billing/contractLineUpdate.ts');
    expect(source).toContain('getContractLineBillingCycle(');
    expect(source).toContain('billingFrequency: safeUpdateData.billing_frequency');
    expect(source).toContain('fallbackBillingFrequency: existingPlan.billing_frequency');
    // An unchanged value is never written back.
    expect(source).toContain('delete safeUpdateData.billing_frequency;');
  });

  it('the line editor can send a frequency, and a frequency change reshapes periods', () => {
    const source = read('../src/actions/contractLineSaveAction.ts');
    expect(source).toMatch(/'billing_timing',\s*'cadence_owner',\s*'billing_frequency',\s*'cadence_anchor'/);
    expect(source).toContain('before.billing_frequency !== after.billing_frequency');
  });

  it('preset and custom-line copies go through the copy rule', () => {
    const source = read('../src/actions/contractLinePresetActions.ts');
    const copy = read('../src/services/contractLinePresetCopyService.ts');
    expect(source).toContain('copyPresetToContractLineInTransaction(');
    expect(copy).toContain('resolveCopiedClientCadenceFrequency({');
    expect(copy).toContain('resolution: overrides?.divergent_frequency_resolution');
    expect(source).toContain('billingFrequency: input.billing_frequency');
    expect(read('../src/actions/contractLinePresetActionErrors.ts')).toContain('isClientCadenceFrequencyNotAllowedError');
  });

  it('the template clone takes the destination client cycle and a per-line resolution', () => {
    const source = read('../src/repositories/contractLineRepository.ts');
    expect(source).toContain('resolveCopiedClientCadenceFrequency({');
    expect(source).toContain('sourceCadenceOwner: templateLine.cadence_owner');
    expect(source).toContain('resolution: edits.divergent_frequency_resolution ?? options.divergentFrequencyResolution');
    // The REST from-template path supplies the client cycle itself.
    expect(source).toContain('clientBillingCycle: await getContractLineBillingCycle(trx, tenant, contractId');
    // A contract-owned source is honoured only for a frequency the contract
    // schedule can materialize; the copy rule refuses the rest rather than
    // inserting a live line with no service periods (behaviour: domain test).
    const rule = read('../../../shared/billingClients/clientCadenceFrequencyRule.ts');
    expect(rule).toContain('if (destinationCycle !== null && authored !== null && !isSupportedContractCadenceFrequency(authored)) {');
  });

  it('a template frequency approval is dropped when the destination changes', () => {
    const wizard = read('../src/components/billing-dashboard/contracts/ContractWizard.tsx');
    expect(wizard).toContain('templateFrequencyApprovalsStillApply(');
    expect(wizard).toContain('templateLineEditsWithoutFrequencyApprovals(');
    // Dropped during render: an effect would leave one render — and a submit —
    // holding a previous client's answer.
    expect(wizard).toContain('setApprovedFrequencyDestination(frequencyDestination);');
  });

  // Behaviour (both paths, same rows): the divergent-frequency parity case in
  // server/src/test/infrastructure/billing/quotes/quoteConversion.test.ts.
  it('both quote-conversion implementations call the one shared decision', () => {
    for (const source of [
      read('../src/services/quoteConversionService.ts'),
      read('../../../shared/workflow/runtime/actions/businessOperations/crmWorkerDal.ts'),
    ]) {
      expect(source).toContain('resolveConvertedRecurringLineCadence({');
      expect(source).toContain('quotedBillingFrequency: item.billing_frequency || billingFrequency');
      expect(source).not.toContain('pricedPerPeriod');
      expect(source).toContain('await insertQuoteContractLines(knexOrTrx, tenant, {');
      expect(source).toContain('    clientBillingCycle,\n    nowIso,');
      expect(source).not.toContain("table('contract_lines').insert(");
      expect(source).toContain('billing_frequency: convertedCadences[0].billing_frequency');
    }
    const builder = read('../../../shared/billingClients/quoteToContractLines.ts');
    expect(builder).toContain('resolveConvertedRecurringLineCadence({');
    expect(builder).toContain('...convertedCadences[index]');
  });

  it('a client cycle change refreshes only the lines that agreed with the old cycle', () => {
    const apply = read('../../../shared/billingClients/applyClientCadenceChange.ts');
    expect(apply).toContain("first('billing_cycle')");
    expect(apply).toContain('refreshClientCadenceLineFrequencies');
    const rule = read('../../../shared/billingClients/clientCadenceLineFrequency.ts');
    expect(rule).toContain('canonicalCadenceName(line.billing_frequency) === previous');
  });

  it('the monthly valuation normalizes by the cadence the engine bills on', () => {
    const source = read('../../../shared/billingClients/contractMonthlyValue.ts');
    expect(source).toContain("cln.cadence_owner");
    expect(source).toContain("owner_client_billing_cycle: 'cl_owner.billing_cycle'");
    expect(source).toContain('normalizeToMonthlyCents(periodGross, effectiveFrequency(line))');
    // The stored frequency is never what a line is normalized by: a
    // client-cadence line bills once per client period whatever it says.
    expect(source).not.toMatch(/normalizeToMonthlyCents\([^)]*\.billing_frequency/);
  });

  // Behaviour: server/src/test/unit/billing/bucketUsageService.periods.test.ts
  // drives a weekly, bi-weekly and semi-annually client through the fallback.
  it('the bucket-period fallback covers every client billing cycle', () => {
    const source = read('../../../shared/billingClients/bucketUsageService.ts');
    for (const cycle of ["case 'weekly':", "case 'bi-weekly':", "case 'semi-annually':"]) {
      expect(source).toContain(cycle);
    }
  });

  // Behaviour: the same suite's "reuses the recorded quarterly usage window"
  // and "keeps recording a monthly-stored line on its established month".
  it('keeps a bucket on the usage window its minutes are already recorded on', () => {
    const source = read('../../../shared/billingClients/bucketUsageService.ts');
    expect(source).toContain('resolveRecordedUsageWindow(');
    expect(source).toContain('storedFrequencyWindow');
  });

  it('the REST contract-line API resolves and reports the frequency rule', () => {
    const service = read('../../../server/src/lib/api/services/ContractLineService.ts');
    expect(service).toContain('resolveLineBillingCycle');
    expect(service).toContain('applyResolvedBillingFrequency');
    expect(service).toContain('divergentFrequencyResolution');
    const schema = read('../../../server/src/lib/api/schemas/contractLineSchemas.ts');
    expect(schema).toContain('divergent_frequency_resolution: divergentFrequencyResolutionSchema.optional()');
  });

  it('every other writer of a new line goes through the rule too', () => {
    const service = read('../../../server/src/lib/api/services/ContractLineService.ts');
    // The copy endpoint authors the frequency again, so the copy rule applies.
    expect(service).toContain('sourceCadenceOwner: sourcePlan.cadence_owner');
    expect(service).toContain('resolution: data.divergent_frequency_resolution');
    // The generic create and bulk create author a line that belongs to no
    // contract, so there is no owning client's cycle to diverge from and no
    // destination to authorize. Keeping `contract_id` out of that schema is
    // what holds the rule's edges to the routes that do have a destination.
    const schemas = read('../../../server/src/lib/api/schemas/contractLineSchemas.ts');
    expect(schemas).toContain('export const createContractLineSchema = baseContractLineSchema.refine(');
    const clientActions = read('../../clients/src/actions/clientContractLineActions.ts');
    expect(clientActions).toContain('resolveCopiedClientCadenceFrequency({');
    expect(clientActions).toContain('resolveStoredLineCadenceColumns');
    // The appliance licence bills on the cadence its term describes.
    const appliance = read('../../../ee/temporal-workflows/src/activities/appliance-license-activities.ts');
    expect(appliance).toContain("cadence_owner: 'contract',");
  });

  it('readers show and simulate the cadence the engine bills on', () => {
    const rule = read('../../../shared/billingClients/clientCadenceFrequencyRule.ts');
    expect(rule).toContain('export function effectiveBillingCadence(');
    // Client portal: the customer is told the period they are charged on.
    const portalAction = read('../../client-portal/src/actions/account.ts');
    expect(portalAction).toContain('cycleOverrides.get(service.contract_line_id) ?? clientBillingCycle');
    const portalQuery = read('../../client-portal/src/actions/client-portal-actions/client-billing.ts');
    expect(portalQuery).toContain("'cli.billing_cycle as client_billing_cycle'");
    for (const component of [
      read('../../client-portal/src/components/billing/BillingOverviewTab.tsx'),
      read('../../client-portal/src/components/billing/ContractLineDetailsDialog.tsx'),
    ]) {
      expect(component).toContain('effectiveBillingCadence(contractLine ?? {}, contractLine?.client_billing_cycle)');
    }
    // Valuation normalises by the same rule (behaviour: the monthly-value
    // agreement case in billingFrequencyClientCadence.db.test.ts).
    expect(read('../../../shared/billingClients/contractMonthlyValue.ts'))
      .toContain('effectiveBillingCadence(line, cycleOverrides.get(line.contract_line_id) ?? line.owner_client_billing_cycle)');
  });

  it('the audit lists mismatched lines and never rewrites them', () => {
    const source = read('../src/actions/contractCadenceFrequencyAudit.ts');
    expect(source).toContain('listClientCadenceFrequencyMismatches');
    expect(source).toContain('billedMonthlyCents');
    expect(source).not.toMatch(/\.update\(/);
  });

  // The engine bills through an ACTIVE client assignment whose dates cover the
  // invoice window, and neither deactivating an assignment nor dating one in the
  // future touches the contract or line flags, so the mismatch query's own flags
  // cannot tell a dormant configuration from a current charge. The row stays
  // listed; the amount and the "bills once per ..." wording do not.
  // Behaviour: contractCadenceFrequencyAudit.authorization.test.ts.
  it('the audit separates dormant configuration from current billing', () => {
    const source = read('../src/actions/contractCadenceFrequencyAudit.ts');
    expect(source).toContain('listLiveClientCadenceLineIds(knex, {');
    expect(source).toContain("asOfDate: new Date().toISOString().slice(0, 10)");
    expect(source).toContain('isCurrentlyBilling: billsToday(row)');
    const rule = read('../../../shared/billingClients/clientCadenceLineFrequency.ts');
    expect(rule).toContain('export async function listLiveClientCadenceLineIds(');
    expect(rule).toContain('whereLiveClientCadenceRecurringLine(query);\n  whereRecurringLineWindowCovers(query, params.asOfDate);');
    expect(read('../../../shared/billingClients/liveClientCadenceRecurringLine.ts'))
      .toContain('export function whereRecurringLineWindowCovers<');
    const panel = read('../src/components/billing-dashboard/contracts/ContractCadenceFrequencyAuditPanel.tsx');
    expect(panel).toContain("t(row.isCurrentlyBilling ? 'cadenceFrequencyAudit.row' : 'cadenceFrequencyAudit.rowDormant'");
    expect(panel).toContain("t('cadenceFrequencyAudit.amountDormant'");
  });

  // A tenant full of mismatches must not ship the whole list, client names
  // included, on every dashboard load: the rows are capped and the total is a
  // count. Behaviour: clientCadenceFrequencyAudit.query.test.ts.
  it('the audit is capped and reports the total separately', () => {
    const source = read('../src/actions/contractCadenceFrequencyAudit.ts');
    expect(source).toContain('listClientCadenceFrequencyMismatches(knex, { ...scope, limit, offset })');
    expect(source).toContain('countClientCadenceFrequencyMismatches(knex, scope)');
    expect(source).toContain('return { mismatches, totalCount };');
    const rule = read('../../../shared/billingClients/clientCadenceLineFrequency.ts');
    expect(rule).toContain('export async function countClientCadenceFrequencyMismatches(');
    expect(rule).toContain("query.orderBy('cl.contract_line_id')");
    expect(rule).toContain("query.limit(params.limit)");
    expect(rule).toContain("query.offset(params.offset)");
  });

  it('the billing dashboard is the entry point to that list', () => {
    const overview = read('../src/components/billing-dashboard/Overview.tsx');
    expect(overview).toContain('<ContractCadenceFrequencyAuditPanel />');
    const panel = read('../src/components/billing-dashboard/contracts/ContractCadenceFrequencyAuditPanel.tsx');
    expect(panel).toContain('listContractCadenceFrequencyMismatches({ limit: PREVIEW_ROWS })');
    expect(panel).toContain("t('cadenceFrequencyAudit.description'");
    expect(panel).toContain('count: totalCount');
  });

  // The contract list and the contract header answer "what is this billed on"
  // with the same value, from the same rule: the lines' effective schedules,
  // never the stored contract frequency.
  it('the contract list states the cycle the header states', () => {
    const model = read('../src/models/contract.ts');
    expect(model).toContain("'owner.billing_cycle as owner_client_billing_cycle'");
    // Only the lines that can bill: an inactive line charges nothing, so its
    // frequency must not make a monthly contract read as "Mixed".
    expect(model).toContain(".whereIn('contract_id', listedContractIds)\n          .where('is_active', true)");
    expect(model).toContain('contract_cadence_line_count: contractCadenceLineCounts.get(row.contract_id) ?? 0');
    expect(model).toContain('client_cadence_line_count: clientCadenceLineCounts.get(row.contract_id) ?? 0');
    expect(model).toContain('contract_cadence_billing_frequencies: contractCadenceFrequencies.get(row.contract_id) ?? []');
    const tab = read('../src/components/billing-dashboard/contracts/ClientContractsTab.tsx');
    expect(tab).toContain('resolveEffectiveContractCadence({');
    expect(tab).toContain('formatClientBillingCycleLabel(cadence.cadence)');
    expect(tab).toContain("hasClientCadenceLines: (record.client_cadence_line_count ?? 0) > 0");
    expect(tab).toContain("t('clientContracts.values.mixedFrequency'");
    // An empty contract still names the cycle its first line will bill on.
    expect(tab).toContain("(record.contract_cadence_line_count ?? 0) === 0 && record.owner_client_billing_cycle");
  });
});

describe('client-cadence frequency: the authoring screens', () => {
  it('the wizard replaces the frequency select with the cycle and the pointer', () => {
    const notice = read('../src/components/billing-dashboard/contracts/ClientCadenceFrequencyNotice.tsx');
    expect(notice).toContain("Lines follow the client's billing schedule ({{cycle}}).");
    expect(notice).toContain('To bill on a different frequency');
    const basics = read('../src/components/billing-dashboard/contracts/wizard-steps/ContractBasicsStep.tsx');
    expect(basics).toContain('followsClientSchedule ? (\n        <ClientCadenceFrequencyNotice');
  });

  it('the per-line alternate frequency is hidden under client cadence', () => {
    const fixed = read('../src/components/billing-dashboard/contracts/wizard-steps/FixedLineEditor.tsx');
    expect(fixed).toContain('&& !followsClientSchedule && (\n        <BillingFrequencyOverrideSelect');
    expect(fixed).toContain('clientPeriodRateLabel');
    for (const relative of [
      '../src/components/billing-dashboard/contracts/wizard-steps/HourlyServicesStep.tsx',
      '../src/components/billing-dashboard/contracts/wizard-steps/UsageBasedServicesStep.tsx',
    ]) {
      expect(read(relative)).toContain("(data.cadence_owner ?? 'client') !== 'client'");
    }
  });

  // These two steps hold ONE frequency control for the whole family while the
  // frequency is stored per line, and the submission writes the line's own
  // value, so the control has to read and write those lines: otherwise a
  // resumed quarterly line reads "Monthly" and still bills quarterly.
  // Behaviour: wizardAlternateLineFrequency.test.tsx.
  it('the group alternate frequency reads and writes the lines it names', () => {
    for (const [relative, lineKey] of [
      ['../src/components/billing-dashboard/contracts/wizard-steps/HourlyServicesStep.tsx', 'hourly_services'],
      ['../src/components/billing-dashboard/contracts/wizard-steps/UsageBasedServicesStep.tsx', 'usage_services'],
    ] as const) {
      const source = read(relative);
      expect(source).toContain('alternateLineFrequency({');
      expect(source).toContain('value={alternateBillingFrequency}');
      expect(source).toContain(`${lineKey}: applyAlternateLineFrequency(`);
    }
    // And the answer to a resumed divergent one reaches those same lines.
    const draft = read('../src/components/billing-dashboard/contracts/wizard-steps/draftLineFrequency.ts');
    expect(draft).toContain('clientCadenceFrequencies(data.hourly_services)');
    expect(draft).toContain('clientCadenceFrequencies(data.usage_services)');
  });

  it('quick-add and the custom line dialog get the same treatment', () => {
    const quickAdd = read('../src/components/billing-dashboard/contracts/ContractDialog.tsx');
    expect(quickAdd).toContain('<ClientCadenceFrequencyNotice');
    expect(quickAdd).toContain('divergentPresetFrequencyBlocker(presetSelection, clientBillingCycle)');
    // Quick add holds no cadence control, so its pointer names the screen that does.
    expect(quickAdd).toContain('pointerTarget="contract-wizard"');
    // The notice is true only of the selected presets that follow the client's
    // schedule AFTER the divergent-frequency choices: a preset stored on the
    // contract's own cadence keeps its own frequency, and so does a divergent
    // one the operator sent to the contract's schedule, so the notice follows
    // the resolved selection rather than the stored cadence owner.
    expect(quickAdd).toContain('selectedClientCadencePresets.length > 0 ?');
    expect(quickAdd).toContain('presetSelection.selectedPresetCadence(clientBillingCycle)');
    const presetHook = read('../src/components/billing-dashboard/contracts/useContractLinePresetSelection.ts');
    expect(presetHook).toContain('resolveCopiedRecurringLineCadenceOwner({');
    expect(presetHook).toContain('resolution: divergentResolutions[preset.preset_id],');
    // The header is committed before the presets are copied, so the pre-write
    // choice cannot be asked while the client's cycle is still in flight.
    expect(quickAdd).toContain('const isClientCycleUnknown = Boolean(clientId) && (isLoadingSelectedClient || !clientBillingCycle);');
    expect(quickAdd).toContain('if (!startDate || isClientCycleUnknown) return;');
    const customLine = read('../src/components/billing-dashboard/contracts/CreateCustomContractLineDialog.tsx');
    expect(customLine).toContain('<ClientCadenceFrequencyNotice');
    expect(customLine).toContain('pointerTarget="cadence-above"');
    expect(customLine).toContain("cadence_owner: followsClientSchedule ? 'client' : 'contract'");
    expect(customLine).toContain("cadence_anchor: cadenceSchedule === 'contract_line' ? 'line' : 'assignment'");
  });

  it('the contract header states the billed cycle instead of offering a frequency', () => {
    const detail = read('../src/components/billing-dashboard/contracts/ContractDetail.tsx');
    // The select only survives where a line bills on the contract's own schedule.
    expect(detail).toContain(
      "summary !== null && summary.billedClientCadenceLineCount > 0 && summary.billedContractCadenceLineCount === 0",
    );
    // The read-access reason is claimed only where there is a client to be
    // permitted to: a contract with no client assigned has no schedule to read.
    expect(detail).toContain('contractClientId && !contractClientBillingCycle && <ClientCadenceCycleUnavailableNotice');
    expect(detail).toContain('pointerTarget="contract-lines-tab"');
    // The stat is derived from the lines' effective schedules: a contract whose
    // only line is a quarterly contract-cadence line never reads the monthly
    // header row quick add stored.
    expect(detail).toContain('resolveEffectiveContractCadence({');
    // Derived from the lines that can bill, counted apart from the contract's
    // line configuration: a disabled quarterly line alongside an active monthly
    // one bills monthly, so the header must not read "Mixed".
    expect(detail).toContain('...(summary.billedContractCadenceFrequencies ?? []),');
    expect(detail).toContain('hasClientCadenceLines: hasLinesOnClientCycle');
    expect(detail).toContain('billedCadenceMixed={headerBilledCadence.status === \'mixed\'}');
    expect(detail).toContain("headerBilledCadence.status === 'unknown' && headerFrequencyFollowsClient");
    // Lines on the contract's own schedule carry the frequency the engine
    // bills, so the header select is replaced there too: editing it would save
    // a value nothing reads and leave the derived stat where it was.
    expect(detail).toContain(
      'const headerFrequencyFollowsLines = summary !== null && summary.billedContractCadenceLineCount > 0;',
    );
    expect(detail).toContain(
      'const headerFrequencyEditable = !headerFrequencyFollowsClient && !headerFrequencyFollowsLines;',
    );
    expect(detail).toContain('headerFrequencyFollowsLines ? (\n                          <ContractCadenceFrequencyNotice');
    // Saving the card never rewrites a frequency the user did not edit: with
    // the select hidden, a name or description save leaves the stored value.
    expect(detail).toContain(
      'if (headerFrequencyEditable && editBillingFrequency !== formBaseline?.billingFrequency) {',
    );
    // ... and a contract stored without one does not become unsavable because
    // of a field this card no longer edits.
    expect(detail).toContain('if (headerFrequencyEditable && !editBillingFrequency) {');
    const header = read('../src/components/billing-dashboard/contracts/ContractHeader.tsx');
    // A client cycle is read from the cycle namespace, which carries the
    // spellings (bi-weekly, semi-annually) the line-frequency enum does not.
    expect(header).toContain('formatClientBillingCycleLabel(billedClientBillingCycle)');
    expect(header).toContain('formatBillingFrequency(billedLineFrequency)');
    expect(header).toContain("t('contractHeader.values.mixedFrequency'");
    const actions = read('../src/actions/contractActions.ts');
    expect(actions).toContain("if ((row.cadence_owner ?? 'client') === 'contract') {");
    expect(actions).toContain('billedContractCadenceLineCount,');
    expect(actions).toContain('billedClientCadenceLineCount,');
    expect(actions).toContain('billedContractCadenceFrequencies,');
    // Both branches group the lines that can bill; the total line count stays a
    // configuration number and keeps counting every line.
    expect(actions).toContain("  .where({ contract_id: contractId, is_active: true })\n        .groupBy('cadence_owner', 'billing_frequency')");
    expect(actions).toContain("  .where({ template_id: contractId, is_active: true })\n        .groupBy('cadence_owner', 'billing_frequency')");
  });

  it('mounts the mismatch inventory on the reachable client-contracts dashboard tab', () => {
    const dashboard = read('../src/components/billing-dashboard/BillingDashboard.tsx');
    const clientTab = dashboard.split('<Tabs.Content value="client-contracts">')[1].split('</Tabs.Content>')[0];
    expect(clientTab).toContain('<ContractCadenceFrequencyAuditPanel />');
  });

  it('the overview row states the cycle a client-cadence line bills on', () => {
    const overview = read('../src/components/billing-dashboard/contracts/ContractOverview.tsx');
    expect(overview).toContain('line.profile_billing_cycle ?? clientBillingCycle');
    expect(overview).toContain("(line.cadence_owner ?? 'client') === 'client' && clientCadenceCycle");
    expect(overview).toContain('{formatFrequencyLabel(billedFrequency)}');
    const actions = read('../src/actions/contractActions.ts');
    expect(actions).toContain('clientBillingCycle: await getClientBillingCycle(knex, tenant, clientId)');
    expect(actions).toContain("'cl.cadence_owner',");
    expect(actions.match(/cadence_owner: line.cadence_owner \?\? 'client'/g)).toHaveLength(2);
  });

  it('the add-lines dialog asks before its parallel copies', () => {
    const source = read('../src/components/billing-dashboard/contracts/AddContractLinesDialog.tsx');
    expect(source).toContain('divergentPresetFrequencyBlocker(presetSelection, clientBillingCycle)');
    expect(source).toContain('<DivergentPresetFrequencyChoice');
  });

  it('the template lines step offers only schedulable contract frequencies', () => {
    const source = read('../src/components/billing-dashboard/contracts/wizard-steps/TemplateLinesStep.tsx');
    expect(source).toContain('options={contractCadenceFrequencyOptions}');
    expect(source).toContain('const contractCadenceFrequencyOptions = frequencyOptions.filter((option) =>\n    isSupportedContractCadenceFrequency(option.value),\n  );');
    expect(source).toContain('unsupportedContractCadenceTemplateFrequency(line, edit)');
  });

  it('the template wizard says when its frequency applies', () => {
    const source = read('../src/components/billing-dashboard/contracts/template-wizard/steps/TemplateContractBasicsStep.tsx');
    expect(source).toContain("Applies when lines bill on the contract's own cadence.");
    expect(source).toContain("follow that client's billing cycle");
  });

  it('the preview names the client cycle under client cadence, translated', () => {
    const source = read('../src/components/billing-dashboard/contracts/recurringAuthoringPreview.ts');
    expect(source).toContain('clientBillingCycle');
    expect(source).toContain('recurringPreview.cadenceOwner.client.summaryWithCycle');
    // The cycle goes through the reader's language, never the raw token
    // (behaviour: clientCadenceFrequencyLocalization.ui.test.tsx).
    expect(source).toContain('cycle: formatCycle(input.clientBillingCycle)');
    for (const relative of [
      '../src/components/billing-dashboard/contracts/wizard-steps/FixedLineEditor.tsx',
      '../src/components/billing-dashboard/contracts/wizard-steps/ReviewContractStep.tsx',
    ]) {
      expect(read(relative)).toContain('formatClientBillingCycle');
    }
  });

  it('the line list shows the billed cycle, flags a mismatch and offers the resolution', () => {
    const source = read('../src/components/billing-dashboard/contracts/ContractLines.tsx');
    expect(source).toContain('contract-line-frequency-mismatch-');
    expect(source).toContain('<ContractLineFrequencyResolution');
    const resolution = read('../src/components/billing-dashboard/contracts/ContractLineFrequencyResolution.tsx');
    expect(resolution).toContain('Billed once per {{cycle}} billing period.');
    expect(resolution).toContain('Confirm the rate is per {{cycle}} billing period');
  });

  // Contract cadence schedules only the frequencies it supports. Saving a
  // weekly/bi-weekly line onto it retired the client-cadence periods and
  // created none, so the editor and the server both require a supported one.
  it('the line editor cannot save a cadence the contract schedule cannot bill', () => {
    const source = read('../src/components/billing-dashboard/contracts/ContractLines.tsx');
    expect(source).toContain('contractLineFrequencyNeedsSupportedChoice({');
    expect(source).toContain('if (frequencyChoiceRequired) {');
    expect(source).toContain('disabled={isSavingLine || frequencyChoiceRequired ||');
    const policy = read('../../../shared/billingClients/recurringAuthoringPolicy.ts');
    expect(policy).toContain('!isSupportedContractCadenceFrequency(effectiveFrequency)');
    expect(policy).toContain('(requestsFrequencyChange || requestsCadenceOwnerChange)');
    // The same typed refusal the rest of the card uses, so every surface (action
    // error, REST 400, dialog) already names the cycle and the supported options.
    const update = read('../src/lib/billing/contractLineUpdate.ts');
    expect(update).toContain('isClientCadenceFrequencyNotAllowedError(error)');
  });

  it('changing a client billing cycle states the non-scaling per-period effect', () => {
    const source = read('../../clients/src/components/clients/ClientBillingSchedule.tsx');
    expect(source).toContain('clientBillingSchedule.impact.perPeriodRates');
    expect(source).toContain('Their rate does not scale');
    const preview = read('../../../shared/billingClients/clientCadenceScheduleRegeneration.ts');
    expect(preview).toContain('clientCadenceLineCount');
    expect(preview).toContain('await getClientCadenceRateImpact(trx,');
    expect(preview).toContain('...rateImpact');
    // The count and the example amount describe what the new cycle will CHARGE,
    // so they read the engine's live lines, not every configured one. The
    // frequency re-label keeps the unfiltered list on purpose.
    const rule = read('../../../shared/billingClients/clientCadenceLineFrequency.ts');
    expect(rule).toContain('const lines = await listLiveClientCadenceLinesForClient(conn, params);');
    expect(rule).toContain('whereLiveClientCadenceRecurringLine(query.andWhere(\'cc.client_id\', params.clientId))');
    expect(rule).toContain('const lines = await listClientCadenceLinesForClient(trx, params);');
  });
});
