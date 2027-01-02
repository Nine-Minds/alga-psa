import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(import.meta.dirname, '../../../../..');
const planRoot = path.join(
  repoRoot,
  'ee',
  'docs',
  'plans',
  '2026-03-16-service-period-first-billing-and-cadence-ownership'
);

const read = (file: string) => fs.readFileSync(path.join(planRoot, file), 'utf8');
const appendix = read('PASS0_RECURRING_TIMING_APPENDIX.md');
const cutoverSequence = read('CUTOVER_SEQUENCE.md');
const featureSubsystemMap = read('FEATURE_SUBSYSTEM_MAP.md');
const persistedServicePeriodRecord = read('PERSISTED_SERVICE_PERIOD_RECORD.md');
const prd = read('PRD.md');
const recurringServicePeriodGenerationHorizon = read('RECURRING_SERVICE_PERIOD_GENERATION_HORIZON.md');
const recurringServicePeriodBackfill = read('RECURRING_SERVICE_PERIOD_BACKFILL.md');
const recurringServicePeriodEditOperations = read('RECURRING_SERVICE_PERIOD_EDIT_OPERATIONS.md');
const recurringServicePeriodEditSurfaces = read('RECURRING_SERVICE_PERIOD_EDIT_SURFACES.md');
const recurringServicePeriodGovernance = read('RECURRING_SERVICE_PERIOD_GOVERNANCE.md');
const recurringServicePeriodRegenerationTriggers = read('RECURRING_SERVICE_PERIOD_REGENERATION_TRIGGERS.md');
const recurringServicePeriodSourceOverrideBoundary = read('RECURRING_SERVICE_PERIOD_SOURCE_OVERRIDE_BOUNDARY.md');
const recurringServicePeriodUiStates = read('RECURRING_SERVICE_PERIOD_UI_STATES.md');
const recurringServicePeriodEditValidation = read('RECURRING_SERVICE_PERIOD_EDIT_VALIDATION.md');
const recurringServicePeriodEditConflicts = read('RECURRING_SERVICE_PERIOD_EDIT_CONFLICTS.md');
const recurringServicePeriodListing = read('RECURRING_SERVICE_PERIOD_LISTING.md');
const recurringServicePeriodAuthoringPreview = read('RECURRING_SERVICE_PERIOD_AUTHORING_PREVIEW.md');
const recurringServicePeriodOperationalViews = read('RECURRING_SERVICE_PERIOD_OPERATIONAL_VIEWS.md');
const recurringServicePeriodDueSelection = read('RECURRING_SERVICE_PERIOD_DUE_SELECTION.md');
const recurringServicePeriodInvoiceLinkage = read('RECURRING_SERVICE_PERIOD_INVOICE_LINKAGE.md');
const recurringServicePeriodLifecycle = read('RECURRING_SERVICE_PERIOD_LIFECYCLE.md');
const recurringServicePeriodImmutability = read('RECURRING_SERVICE_PERIOD_IMMUTABILITY.md');
const recurringServicePeriodParityComparison = read('RECURRING_SERVICE_PERIOD_PARITY_COMPARISON.md');
const recurringServicePeriodProvenance = read('RECURRING_SERVICE_PERIOD_PROVENANCE.md');
const recurringServicePeriodRegeneration = read('RECURRING_SERVICE_PERIOD_REGENERATION.md');
const recurringServicePeriodAdministrativeRepair = read('RECURRING_SERVICE_PERIOD_ADMIN_REPAIR.md');
const recurringServicePeriodChargeFamilies = read('RECURRING_SERVICE_PERIOD_CHARGE_FAMILIES.md');
const recurringServicePeriodCoexistence = read('RECURRING_SERVICE_PERIOD_COEXISTENCE.md');
const recurringServicePeriodBucketSemantics = read('RECURRING_SERVICE_PERIOD_BUCKET_SEMANTICS.md');
const recurringServicePeriodPostMaterializationLifecycle = read('RECURRING_SERVICE_PERIOD_POST_MATERIALIZATION_LIFECYCLE.md');
const recurringServicePeriodAuthoringPredictability = read('RECURRING_SERVICE_PERIOD_AUTHORING_PREDICTABILITY.md');
const recurringServicePeriodEditGrouping = read('RECURRING_SERVICE_PERIOD_EDIT_GROUPING.md');
const recurringServicePeriodExplanations = read('RECURRING_SERVICE_PERIOD_EXPLANATIONS.md');
const recurringServicePeriodTroubleshooting = read('RECURRING_SERVICE_PERIOD_TROUBLESHOOTING.md');
const richerServicePeriodEditingFollowOn = read('RICHER_SERVICE_PERIOD_EDITING_FOLLOW_ON.md');
const crossDomainServicePeriodLedgerFollowOn = read('CROSS_DOMAIN_SERVICE_PERIOD_LEDGER_FOLLOW_ON.md');
const reportingDateBasis = read('REPORTING_DATE_BASIS.md');
const recurrenceStorageMatrix = read('RECURRENCE_STORAGE_MATRIX.md');
const runbook = read('RUNBOOK.md');
const scratchpad = read('SCRATCHPAD.md');
const featureChecklist = JSON.parse(read('features.json')) as Array<{ id: string; implemented: boolean }>;
const testChecklist = JSON.parse(read('tests.json')) as Array<{ id: string; implemented: boolean }>;
const contractReportActionsSource = fs.readFileSync(
  path.join(repoRoot, 'packages', 'billing', 'src', 'actions', 'contractReportActions.ts'),
  'utf8'
);
const portalDashboardSource = fs.readFileSync(
  path.join(repoRoot, 'packages', 'client-portal', 'src', 'actions', 'client-portal-actions', 'dashboard.ts'),
  'utf8'
);
const financialServiceSource = fs.readFileSync(
  path.join(repoRoot, 'server', 'src', 'lib', 'api', 'services', 'FinancialService.ts'),
  'utf8'
);
const inventory = JSON.parse(read('pass-0-source-inventory.json')) as {
  timingControls: {
    resolveServicePeriodRefs: string[];
    productLateStageProrationRefs: string[];
    licenseLateStageProrationRefs: string[];
    billingCycleAlignmentRefs: string[];
  };
  periodFieldInventory: {
    servicePeriodFieldRefs: string[];
  };
  servicePeriodConsumers: {
    creditsRefs: string[];
    prepaymentRefs: string[];
    negativeInvoiceRefs: string[];
    accountingExportRefs: string[];
    portalBillingRefs: string[];
    reportingRefs: string[];
  };
  outOfScopeCompatibilityMatrix: Array<{ flow: string; status: string; boundary: string }>;
};

const rgList = (pattern: string, ...roots: string[]) =>
  execFileSync(
    'rg',
    ['-l', pattern, ...roots, '--glob', '!**/coverage/**', '--glob', '!**/dist/**'],
    { cwd: repoRoot, encoding: 'utf8' }
  )
    .trim()
    .split('\n')
    .filter(Boolean)
    .filter((file) => file !== 'server/src/test/unit/docs/servicePeriodFirstBillingPlan.contract.test.ts')
    .sort();

const persistedReaderExclusions = new Set([
  'packages/types/src/interfaces/recurringTiming.interfaces.ts',
  'server/src/test/unit/billing/recurringTiming.domain.test.ts',
  'shared/billingClients/recurringTiming.ts',
]);

// Files that began referencing billing_cycle_alignment after the pass-0
// inventory snapshot was taken; they are excluded from the snapshot equality
// check so the inventory remains an accurate record of its point in time.
const billingCycleAlignmentPostInventoryRefs = new Set([
  // Atomic quick-add contract saves extracted preset copying into a shared
  // transactional service after the pass-0 snapshot.
  'packages/billing/src/services/contractLinePresetCopyService.ts',
  'packages/billing/src/services/quoteConversionService.ts',
  // Quote-to-contract quantity parity moved line construction into a shared
  // builder and added alignment comparison coverage after the pass-0 snapshot.
  'shared/billingClients/quoteToContractLines.ts',
  'server/src/test/infrastructure/billing/quotes/quoteConversion.test.ts',
  // Prepaid balance alert subscriber integration test (feature/low-balance-alerts)
  // seeds billing_cycle_alignment in fixtures; landed after the pass-0 snapshot.
  'server/src/lib/eventBus/subscribers/prepaidBalanceAlertSubscriber.integration.test.ts',
  'packages/reporting/src/actions/report-actions/deferred-revenue/deferredRevenueReportFixtures.ts',
  'server/src/lib/api/openapi/routes/contractLines.ts',
  'server/src/lib/mcp/registry.generated.ts',
  'server/src/test/integration/contractLineBucketsMigration.integration.test.ts',
  'shared/workflow/runtime/actions/__tests__/businessOperations.time.db.test.ts',
  'shared/workflow/runtime/actions/businessOperations/crmWorkerDal.ts',
  // Explicit usage-contract semantics work split ContractLines authoring into
  // CreateCustomContractLineDialog and added the fixed pricing-basis coverage
  // after the pass-0 snapshot.
  'packages/billing/src/components/billing-dashboard/contracts/CreateCustomContractLineDialog.tsx',
  'packages/billing/tests/ContractLineServiceForm.fixedPricingBasis.test.tsx',
  // Fixed-fee zero-catalog-price regression suite (feature/alga-2026-0002499)
  // seeds billing_cycle_alignment on its contract-line fixtures; it landed
  // after the pass-0 snapshot.
  'server/src/test/integration/billing/fixedFeeZeroCatalogPrice.integration.test.ts',
  // Contract service catalog-rate prefill added fixed recurring base-rate
  // seeding coverage whose config fixtures carry the legacy alignment field;
  // it landed after the pass-0 snapshot.
  'packages/billing/tests/fixedContractLineConfiguration.baseRateSeed.test.tsx',
  // Per-seat recurring services (feature/contract-services-per-seat-recurring-quantities)
  // seed billing_cycle_alignment in their preset fixtures after the snapshot.
  'server/src/test/integration/contractServicesPerSeatPreset.integration.test.ts',
  // Bundled-service rate refusal coverage seeds billing_cycle_alignment in its
  // preset fixtures; it landed after the pass-0 snapshot.
  'server/src/test/integration/bundledServiceRate.writePaths.integration.test.ts',
  // Hourly minimum/rounding defaults moved onto the contract line
  // (fix/contract_hourly_defaults); the detailed-projection regression test
  // seeds billing_cycle_alignment on its row fixtures and landed after the
  // pass-0 snapshot.
  'packages/billing/tests/contractLineDetailedHourlyTermsProjection.test.ts',
  // Contract renewal automation (feature/contract_renewal_automation) seeds
  // billing_cycle_alignment on cloned renewal-draft and auto-renewed contract
  // fixtures; it landed after the pass-0 snapshot.
  'packages/billing/tests/renewalDraftClone.db.test.ts',
  'packages/jobs/tests/autoRenewalExtension.db.test.ts',
  'server/src/test/unit/billing/autoRenewedTermBilling.db.test.ts',
  // Contract template line API/editor alignment (PR #4651) persists and exposes
  // billing_cycle_alignment through the canonical template-line repository and REST API.
  'packages/billing/src/components/billing-dashboard/contracts/ContractTemplateDetail.tsx',
  'packages/billing/src/lib/billing/contractLineUpdate.ts',
  'packages/billing/src/repositories/contractTemplateLineRepository.ts',
  'server/src/lib/api/openapi/routes/quotesContractsV1.ts',
  'server/src/test/integration/api/contractTemplateLines.integration.test.ts',
  // Tenant export and transfer (ee/plans/2026-12-07-tenant-data-export) carries the
  // contract-line alignment setting in the AMP schema and its native mapping.
  'packages/jobs/src/lib/migrations/apply/workspaceMapping.ts',
  'packages/migration-spec/src/workspace.ts',
  // AMP 2.11 contract templates and presets: SDK and database-test fixtures
  // seed the same alignment setting on their fixed configurations.
  'packages/migration-sdk/tests/fixtures/workspace.json',
  'server/test-utils/contractTemplatesFixture.ts',
  // Marketplace pricing policy, publication, contract-binding, reconciliation-issue, quantity-application, invoice-protection, evidence-snapshot, workflow-occurrence, S16 operations, S17 UI & customer-presentation DB suites (plan pl-1c2265e9, S6/S7/S8/S9/S10/S11/S12/S14/S16/S17/S18)
  // seed contract_lines fixtures carrying billing_cycle_alignment after the pass-0 snapshot.
  'server/src/test/integration/marketplaceCatalogAndContractUi.integration.test.ts',
  'server/src/test/integration/marketplaceContractBindings.integration.test.ts',
  'server/src/test/integration/marketplaceInvoiceCustomerPresentation.integration.test.ts',
  'server/src/test/integration/marketplaceInvoiceEvidenceSnapshot.integration.test.ts',
  'server/src/test/integration/marketplaceInvoiceProtection.integration.test.ts',
  'server/src/test/integration/marketplaceOperationsS16.integration.test.ts',
  'server/src/test/integration/marketplacePricingPolicy.integration.test.ts',
  'server/src/test/integration/marketplacePricingPublication.integration.test.ts',
  'server/src/test/integration/marketplaceQuantityApplication.integration.test.ts',
  'server/src/test/integration/marketplaceReconciliationIssues.integration.test.ts',
  'server/src/test/integration/marketplaceWorkflowOccurrences.integration.test.ts',
]);

// Files whose billing_cycle_alignment references were removed after the pass-0
// inventory snapshot was taken (the infra-suite repair replaced the legacy
// contract_lines fixture in creditApplication with the shared
// createFixedPlanAssignment helper); the snapshot remains an accurate record
// of its point in time.
const billingCycleAlignmentPostInventoryRemovals = new Set([
  'server/src/lib/repositories/contractLineRepository.ts',
  'server/src/test/infrastructure/billing/credits/creditApplication.test.ts',
]);

// Files that began referencing persisted service-period fields after the
// pass-0 inventory snapshot was taken (recurring service-period ledger work
// landed after the inventory was captured).
const servicePeriodPostInventoryRefs = new Set([
  // alga-2027-0003958: the held final periods of ended contracts, their hold
  // migration, and the DB suites that prove when a final period is billed.
  'server/migrations/20270101120000_hold_ended_contract_final_periods.cjs',
  'shared/billingClients/endedContractHold.ts',
  'packages/billing/src/lib/billing/restoreSkippedServicePeriod.ts',
  // The same work's probe for empty windows, and its suites.
  'packages/billing/src/lib/billing/recurringBillableActivityProbe.ts',
  'server/src/test/integration/billing/emptyRecurringWindowResolution.integration.test.ts',
  'server/src/test/unit/billing/automaticInvoices.emptyRecurringWindows.ui.test.tsx',
  'server/src/test/unit/billing/recurringBillableActivityProbe.test.ts',
  // Transfer suites that seed held and due periods to prove what an import leaves billable.
  'server/src/lib/migrations/ampWorkspaceBillingDetail.db.test.ts',
  'server/src/lib/migrations/tenantImport.db.test.ts',
  // Exported-invoice deletion coverage seeds a billed period to verify it survives refusal.
  'server/src/test/integration/exportedInvoiceDeletion.integration.test.ts',
  // alga-2026-0003874: the mixed fixed line suite supplies a service period so the
  // engine can settle prorated coverage.
  'packages/billing/tests/contractBilling.mixedFixedLine.test.ts',
  // alga-2026-0003876: the contract line save suite seeds a service period to prove
  // which boundary view mode reads saved unit pricing at.
  'packages/billing/tests/contractLineSave.db.test.ts',
  // alga-2026-0003876: the per-seat display suite moves a line's first service period to
  // prove the overview prices its rate and amount at the same date.
  'server/src/test/integration/contractServicesPerSeatDisplay.integration.test.ts',
  // alga-2026-0002825: tenant export redaction policy names the service-period keys
  // an audit entry may carry out of the tenant.
  'packages/jobs/src/lib/migrations/auditEntryPolicy.ts',
  // alga-2026-0003661: marketplace fixed-text guard renders the contract panel with a
  // pricing preview fixture that carries service-period bounds.
  'server/src/test/unit/components/integrations/marketplaceHardcodedText.test.tsx',
  // alga-2026-0003661: the template designer's field labels are keyed by binding path,
  // so the invoicing locale files name the item service-period fields.
  'server/public/locales/af/msp/invoicing.json',
  'server/public/locales/de/msp/invoicing.json',
  'server/public/locales/en/msp/invoicing.json',
  'server/public/locales/es/msp/invoicing.json',
  'server/public/locales/fr/msp/invoicing.json',
  'server/public/locales/it/msp/invoicing.json',
  'server/public/locales/nl/msp/invoicing.json',
  'server/public/locales/pl/msp/invoicing.json',
  'server/public/locales/pt/msp/invoicing.json',
  'server/public/locales/sv/msp/invoicing.json',
  'server/public/locales/xx/msp/invoicing.json',
  'server/public/locales/yy/msp/invoicing.json',
  // alga-2026-0003838: billing-cycle change preview prices full service periods and
  // tests the periods it rebuilds.
  'packages/billing/src/lib/billing/chargeResolution/projectRecurringPeriodValue.ts',
  'packages/billing/tests/billingFrequencyClientCadence.db.test.ts',
  // Hot-path budget clock regression evaluates the calendar month-end close policy
  // against an arrears window carrying service-period bounds.
  'server/src/test/contract/hotPathQueryBudget.db.test.ts',
  // alga-2026-0003012: shared invoice field policy classifies service-period fields for create and update.
  'server/src/lib/api/schemas/invoiceFieldPolicy.ts',
  // Bundle presentation compares component quantities across billed periods.
  'packages/billing/src/lib/invoiceBundleComponents/bundleComponents.test.ts',
  'packages/billing/src/lib/invoiceBundleComponents/components.ts',
  'packages/billing/src/lib/invoiceBundleComponents/preview.ts',
  'packages/billing/src/lib/invoiceBundleComponents/previousPeriod.ts',
  'packages/billing/src/lib/invoiceBundleComponents/snapshot.ts',
  'packages/client-portal/src/components/billing/InvoiceDetailsDialog.bundleRows.test.tsx',
  'server/src/test/integration/billing/invoiceBundleComponentRows.integration.test.ts',
  // alga-2026-0002883 (CM T0-2): late approved hourly time loader reads persisted service-period fields.
  'packages/billing/src/lib/billing/lateHourlyTime.ts',
  // alga-2026-0002883 (CM T0-2): late approved hourly time integration test seeds persisted service-period fields.
  'server/src/test/integration/billing/lateApprovedHourlyTime.integration.test.ts',
  // alga-2026-0002714: products-contract recurring-total unit test builds contract-line fixtures with service-period fields.
  'packages/billing/src/lib/billing/compute/recurringMemberRate.test.ts',
  // alga-2026-0002714: products-contract totals integration test seeds and reads persisted service-period fields.
  'server/src/test/integration/productsContractTotals.integration.test.ts',
  // Workflow event emitter contract fixtures (alga0002106) carry billing event payloads with period fields.
  'server/src/test/unit/workflow-event-contracts/contracts/billing.ts',
  'server/src/test/integration/billing/billingProfileAttribution.integration.test.ts',
  // alga-2026-0003868: periods of a billing profile with its own billing cycle.
  'server/src/test/integration/api/billingProfilesInvoiceWorkflow.integration.test.ts',
  'server/src/test/integration/api/contractLineBillingProfile.integration.test.ts',
  'server/src/test/integration/billing/clientMergeBillingCycles.integration.test.ts',
  'packages/billing/src/lib/billing/pricing/isPeriodAlreadyInvoiced.ts',
  // alga-2026-0002684: cadence Prepaid Block reads the client-cadence billed recurring periods.
  'shared/billingClients/billedClientCadenceRecurringPeriods.ts',
  'shared/billingClients/resolveFixedLineRate.ts',
  // Recurring contract valuation derives the service period containing the
  // valuation date so a monthly value is priced on the same window the engine
  // bills; it reads the persisted boundaries when one exists.
  'shared/billingClients/contractValuationPeriods.ts',
  // alga-2026-0002499: contract-scoped client-cadence billed-boundary regression test.
  'server/src/test/unit/billing/clientCadenceContractBoundary.regeneration.test.ts',
  // alga-2026-0002499: generation guard now reads the contract-scoped billed boundary.
  'server/src/test/infrastructure/billing/invoices/clientCadenceGenerationGuard.test.ts',
  // Invoice ticket presentation (origin/main a81661446e) added template
  // descriptors and behavioral coverage after this historical snapshot.
  'packages/billing/src/lib/invoice-template-ast/collectionDescriptors.ts',
  'server/src/test/integration/invoiceTicketProduction.integration.test.ts',
  'server/src/test/unit/billing/invoiceTicketPresentation.test.ts',
  // alga-2026-0002771: by-ticket plain-text/rounded-hours coverage builds
  // time-charge fixtures with service-period timing after this snapshot.
  'server/src/test/unit/billing/invoiceByTicketPlainText.test.ts',
  // alga-2026-0002684: shared contract charge resolution (billing engine and
  // simulator) reads contract-line service-period bounds through charge sources.
  'packages/billing/src/lib/billing/chargeResolution/databaseChargeSource.ts',
  'packages/billing/src/lib/billing/chargeResolution/resolveContractLineCharges.ts',
  'server/src/test/unit/billing/engineUnhandledChargeConfiguration.test.ts',
  'server/src/test/unit/billing/resolveContractLineCharges.test.ts',
  'server/src/test/unit/billing/scenarioChargeSource.test.ts',
  // Explicit usage-contract measurement semantics (usage period totals, seat
  // revisions, unit-pricing revisions) added persisted service-period readers
  // and fixtures after the pass-0 snapshot.
  'packages/billing/src/actions/contractLineUnitPricingActions.ts',
  'packages/billing/src/components/billing-dashboard/UsagePeriodTotalQuickEntry.tsx',
  'packages/billing/src/components/billing-dashboard/UsageTracking.tsx',
  'packages/billing/src/lib/billing/seatRevisions.ts',
  'packages/billing/src/lib/billing/usagePeriodTotalIdentity.ts',
  'packages/billing/tests/automaticInvoices.duplicateIdentityDedupe.test.tsx',
  'server/src/test/infrastructure/billing/invoices/contractQuantityUsageSemantics.test.ts',
  // alga-2026-0002695: Prepaid Block issuance due-work rows map issuances onto
  // service-period windows; added after the pass-0 snapshot.
  'packages/billing/src/lib/prepaidBlockDueWork.ts',
  'server/src/test/unit/billing/prepaidBlockAcceptance.db.test.ts',
  'packages/billing/tests/prepaidBlockDueWork.db.test.ts',
  'packages/billing/tests/prepaidBlockInvoicing.db.test.ts',
  // alga-2026-0002684: prepaid-block charge rules and compute (shared by the
  // billing engine and the simulator) read issuance service-period bounds; the
  // DB, migration and compute tests seed or assert them.
  'packages/billing/src/lib/billing/chargeResolution/prepaidBlockRules.ts',
  'packages/billing/src/lib/billing/compute/computePrepaidBlockCharges.ts',
  'packages/billing/tests/prepaidBlockDeployFixes.db.test.ts',
  'packages/billing/tests/prepaidBlockDuplicateGuard.db.test.ts',
  'packages/client-portal/tests/clientHourBlocks.minorUnits.db.test.ts',
  'server/migrations/__tests__/prepaidHoursContractsMigration.integration.test.ts',
  'server/src/test/unit/billing/computeCadencePrepaidBlockCharges.test.ts',
  'shared/billingClients/__tests__/recurringRunExecutionIdentity.prepaidBlockStream.test.ts',
  // Calendar month-end close and grouped zero-dollar claims added persisted
  // window readers and regression fixtures after the pass-0 snapshot.
  'packages/billing/src/actions/calendarMonthEndCloseActions.db.test.ts',
  'packages/billing/src/actions/groupedZeroDollarRecurringClaim.db.test.ts',
  'packages/billing/src/actions/recurringBillingRunActions.ts',
  'packages/billing/src/lib/billing/clientCadenceWindowMaterialization.ts',
  'server/src/test/integration/billing/recurringInvoiceHistory.db.test.tsx',
  'server/src/test/unit/billing/calendarMonthEndCloseActions.test.ts',
  'server/src/test/unit/billing/calendarMonthEndClosePolicy.test.ts',
  'shared/billingClients/calendarMonthEndClosePolicy.ts',
  'packages/billing/src/actions/billingAndTax.ts',
  'packages/billing/src/actions/billingCycleActions.ts',
  // Deferred-revenue reporting reads persisted service-period boundaries to
  // value prepaid bucket liability; it landed after the pass-0 snapshot.
  'packages/reporting/src/actions/report-actions/deferred-revenue/compose.test.ts',
  'packages/reporting/src/actions/report-actions/deferred-revenue/deferredRevenueReportFixtures.ts',
  'packages/reporting/src/actions/report-actions/deferred-revenue/fee.test.ts',
  'packages/reporting/src/actions/report-actions/deferred-revenue/fee.ts',
  'packages/reporting/src/actions/report-actions/deferred-revenue/loaders.ts',
  // Prepaid hour-block charge computation stamps servicePeriodStart/End onto
  // the charges it emits; it landed with the ad-hoc hour-blocks work, well
  // after the pass-0 snapshot.
  'packages/billing/src/lib/billing/compute/computeHourBlockCharges.ts',
  'packages/billing/src/lib/billing/compute/computeHourBlockCharges.test.ts',
  // Project-billing wave tests (feature/project-billing) landed after the
  // pass-0 snapshot and reference service-period fields in fixtures/assertions.
  'packages/billing/src/actions/accountingExportActions.test.ts',
  'packages/billing/src/actions/recurringApprovalBlockers.warning.test.ts',
  'shared/billingClients/clientCadenceScheduleRegeneration.ts',
  'packages/billing/src/actions/contractCadenceServicePeriodMaterialization.ts',
  'packages/billing/src/actions/profitabilityReportActions.static.test.ts',
  'packages/billing/src/actions/profitabilityReportActions.ts',
  'packages/billing/src/actions/recurringApprovalBlockers.ts',
  'packages/billing/src/actions/recurringServicePeriodActions.ts',
  // Ticket-time project attribution added compute fixtures that stamp the
  // service-period timing fields onto their time-charge inputs.
  'server/src/test/unit/billing/projectBillingEngine.test.ts',
  // The charge-compute extraction (feature/billing-contract-simulator) moved
  // billingEngine.ts compute logic — including its service-period field
  // handling — into the pure compute layer; billingEngine.ts itself is
  // excluded by name above.
  'packages/billing/src/lib/billing/compute/compute.test.ts',
  'packages/billing/src/lib/billing/compute/computeBucketCharges.ts',
  'packages/billing/src/lib/billing/compute/computeDiscountsAndAdjustments.ts',
  'packages/billing/src/lib/billing/compute/computeFixedCharges.ts',
  'packages/billing/src/lib/billing/compute/computeRecurringQuantityCharges.ts',
  'packages/billing/src/lib/billing/compute/computeTimeBasedCharges.ts',
  'packages/billing/src/lib/billing/compute/computeUsageBasedCharges.ts',
  'packages/billing/src/lib/billing/compute/productionGolden.test.ts',
  'packages/billing/src/lib/billing/compute/types.ts',
  // Ad-hoc prepaid hour blocks (feature/ad-hoc-prepaid-hour-blocks) compute
  // landed after the pass-0 snapshot and reads persisted service-period
  // boundaries when allocating hour-block charges.
  'packages/billing/src/lib/billing/compute/computeHourBlockCharges.test.ts',
  'packages/billing/src/lib/billing/compute/computeHourBlockCharges.ts',
  // Contract-simulator scenario interfaces mirror service-period fields for
  // simulated invoice lines; the simulator landed after the pass-0 snapshot.
  'packages/types/src/interfaces/contractSimulation.interfaces.ts',
  'packages/billing/src/components/billing-dashboard/AutomaticInvoices.tsx',
  'packages/billing/src/components/invoice-designer/inspector/TableEditorWidget.integration.test.tsx',
  // Ticket-time designer bindings suite (feature/invoice-layouts-ticket-level-
  // billed-time-details) landed after the pass-0 snapshot; it asserts the
  // non-time tables keep their recurring service-period binding suggestions.
  'packages/billing/tests/invoiceDesignerTicketTimeBindings.test.ts',
  // The designer field picker now generates its per-document-kind options from
  // the binding catalogs, so the invoice line-item options — including the
  // persisted service-period boundaries — are declared here; it landed after
  // the pass-0 snapshot.
  'packages/billing/src/components/invoice-designer/fields/documentBindingCatalog.ts',
  'packages/billing/src/components/invoice-designer/fields/documentBindingCatalog.test.ts',
  'shared/billingClients/bucketUsageService.ts',
  'packages/billing/tests/accounting/accountingExportInvoiceSelector.preview.test.ts',
  'packages/billing/tests/accounting/accountingExportValidation.rules.test.ts',
  'packages/billing/tests/automaticInvoices.groupedParentRows.test.tsx',
  'packages/billing/tests/recurringApprovalBlockers.servicePeriodBoundary.test.ts',
  'server/src/test/unit/accounting/xeroInvoiceMapping.test.ts',
  // Two-way Xero reconciliation fixtures persist export-line service periods;
  // this suite was introduced after the pass-0 snapshot.
  'server/src/test/integration/accounting/xeroInboundReconciliation.integration.test.ts',
  // The contract wizard's first-invoice notice derives the first service
  // period a new contract will bill; it landed after the pass-0 snapshot.
  'packages/billing/src/lib/firstInvoiceDate.ts',
  'packages/billing/src/lib/firstInvoiceDate.test.ts',
  // The notice renders the first service period resolved by firstInvoiceDate.
  'packages/billing/src/components/billing-dashboard/contracts/wizard-steps/FirstInvoiceNotice.tsx',
  'server/src/lib/api/services/InvoiceService.ts',
  // seedBillingChargeSources backs fabricated usage charges with usage_tracking
  // rows keyed off the charge's servicePeriodStart.
  'server/test-utils/billingTestHelpers.ts',
  // The obligation_type collapse migration (alga0002072) rewrites persisted
  // recurring service-period rows and its suite seeds their boundaries; both
  // landed after the pass-0 snapshot.
  'server/migrations/20261010120000_collapse_recurring_service_period_obligation_type.cjs',
  'server/migrations/__tests__/collapseRecurringServicePeriodObligationTypeMigration.integration.test.ts',
  'server/src/test/infrastructure/billing/invoices/clientBillingCycleAnchors.test.ts',
  'server/src/test/infrastructure/billing/invoices/clientBillingCycleRecurringServicePeriods.test.ts',
  'server/src/test/integration/api/invoiceService.recurringCoexistence.integration.test.ts',
  'server/src/test/integration/contractWizard.integration.test.ts',
  // P0 journey suites (tests/p0_journeys) landed after the pass-0 snapshot and
  // assert persisted service-period columns on generated invoices.
  'server/src/test/integration/journeys/contractWizardToInvoice.journey.integration.test.ts',
  'server/src/test/integration/billing/profitabilityReporting.integration.test.ts',
  'server/src/test/unit/api/invoiceRecurringList.contract.test.ts',
  'server/src/test/unit/billing/automaticInvoices.nonContractSelection.ui.test.tsx',
  'server/src/test/unit/billing/automaticInvoices.recurringDueWork.ui.test.tsx',
  'server/src/test/unit/billing/billingEngine.endExclusiveQueries.test.ts',
  'server/src/test/unit/billing/bucketUsageService.periods.test.ts',
  'server/src/test/unit/billing/contractPurchaseOrderSupport.ui.test.tsx',
  // Default billing settings fallback regression suite builds recurring
  // service-period selector-input fixtures; it landed after the pass-0 snapshot.
  'server/src/test/unit/billing/invoiceGeneration.defaultBillingSettingsFallback.test.ts',
  'server/src/test/unit/billing/invoiceGeneration.duplicate.test.ts',
  'server/src/test/unit/billing/invoiceGeneration.emptyResult.test.ts',
  'server/src/test/unit/billing/invoiceGeneration.selectorInputGenerate.test.ts',
  'server/src/test/unit/billing/invoiceQueries.recurringDetailRead.test.ts',
  'server/src/test/unit/billing/nonContractDueWork.integration.test.ts',
  'server/src/test/unit/billing/recurringBillingRunActions.test.ts',
  'server/src/test/unit/billing/recurringDueWorkReader.integration.test.ts',
  'server/src/test/unit/billing/recurringServicePeriodActions.test.ts',
  // Tax-cap invoice regression coverage uses persisted service-period
  // boundaries in recurring-charge fixtures; it landed after the snapshot.
  'server/src/test/unit/billing/taxCapInvoiceCompute.test.ts',
  'server/src/test/unit/billing/taxRateCaps.db.test.ts',
  'server/src/test/unit/billing/updateClientBillingSchedule.test.ts',
  // Credit draw-down policy suite (feature/credit-drawdown-policy-controls)
  // landed after the pass-0 snapshot and seeds invoice charges with persisted
  // service-period columns in its fixtures.
  'server/src/test/infrastructure/billing/credits/creditDrawdownPolicy.test.ts',
  'server/src/test/infrastructure/billing/credits/creditServiceTypeRestrictionMode.test.ts',
  'server/src/test/infrastructure/billing/credits/invoiceCreditReversalLifecycle.test.ts',
  'server/src/test/unit/contractReportActions.sharedContractResults.test.ts',
  // Batched fixed-charge preview loader suite seeds persisted service-period
  // rows in its fixtures; it landed after the pass-0 snapshot.
  'packages/billing/tests/billingEngine.previewFixedAmounts.batchedLoad.test.ts',
  'shared/billingClients/recurringDueWork.ts',
  'shared/workflow/expression-authoring/adapters/invoiceContextAdapter.ts',
  // PO overage dialog suite (feature/po-overage-dialog-nan-amount-and-100x-overstatem)
  // landed after the pass-0 snapshot and seeds invoice candidates with persisted
  // service-period columns in its fixtures.
  'packages/billing/tests/automaticInvoices.poOverageDialog.test.tsx',
  // T013 golden-output gate (billing-profiles S1) landed after the pass-0
  // snapshot; its baseline fixtures assert persisted service-period columns.
  'server/src/test/integration/billing/goldenOutput/baseline.json',
  'server/src/test/integration/billing/goldenOutput/goldenOutputBaseline.integration.test.ts',
  // Contract-cadence replenishment regression suites landed after the pass-0
  // snapshot and seed persisted service-period columns in their fixtures.
  'server/src/test/infrastructure/billing/invoices/contractCadenceServicePeriodReplenishment.test.ts',
  'server/src/test/infrastructure/billing/invoices/contractCadenceServicePeriodReplenishment.concurrency.test.ts',
  // The replenishment coverage audit and its regression fixtures also read
  // persisted boundaries and were added after the historical snapshot.
  'packages/billing/src/actions/contractCadenceCoverageAudit.ts',
  'server/src/test/infrastructure/billing/invoices/contractCadenceCoverageAudit.test.ts',
  // Fixed-fee allocation coverage (feature/alga-2026-0002499) asserts the
  // service-period boundaries stamped on allocated fixed charges; it landed
  // after the pass-0 snapshot.
  'packages/billing/src/lib/billing/compute/computeFixedCharges.allocation.test.ts',
  // Contract invoice adjustments (card b97eda7b) reconcile automatic discounts
  // against the invoice's persisted service window and surface each generated
  // charge's period in the draft editor; both readers landed after the
  // pass-0 snapshot.
  'packages/billing/src/services/invoiceAutomaticAdjustments.ts',
  'packages/billing/src/components/billing-dashboard/ManualInvoices.tsx',
  // The same card's line-window guard, protected-history check and partial-period
  // descriptions read persisted charge periods; their tests assert them. The
  // protected-history check moved into the transaction-scoped update module
  // with the single-transaction contract line save (alga-2026-0002714).
  'packages/billing/src/lib/billing/contractLineUpdate.ts',
  'packages/billing/src/actions/invoiceActions.ts',
  // The adjustment evaluator itself moved to shared/billingClients so recurring
  // valuation and the simulator settle discounts through the same code as
  // invoice generation; the compute module is now a re-export with no readers
  // of its own.
  'shared/billingClients/contractInvoiceAdjustments.ts',
  'packages/billing/src/lib/billing/compute/contractInvoiceAdjustments.test.ts',
  'packages/billing/src/services/contractInvoiceAdjustments.db.test.ts',
  'packages/billing/tests/partialPeriodInvoiceDescription.test.ts',
  'server/src/test/infrastructure/billing/contracts/contractLineProtectedHistory.test.ts',
  // Scheduled recurring quantity/price revisions (per-seat recurring services)
  // resolve their boundaries and true-up windows from persisted service periods.
  'packages/billing/src/components/billing-dashboard/contracts/RecurringUnitSchedulePanel.tsx',
  // Its discard-prompt acceptance suite stubs the effective-pricing reader,
  // which is keyed by the persisted service_period_start boundary.
  'packages/billing/tests/RecurringUnitSchedulePanel.discardDialog.test.tsx',
  'packages/billing/src/lib/billing/recurringPricingIdentity.ts',
  'packages/billing/src/lib/billing/recurringPricingIdentity.test.ts',
  // Quote-converted first-invoice regression (alga0002168) asserts the contract
  // line's first service period was materialized.
  'server/src/test/integration/billing/quoteConvertedFirstInvoice.integration.test.ts',
  // Arrears-only line gap detection and repair (block In Advance billing on Hourly/Usage
  // lines) read and rewrite persisted service-period rows; like the contract-cadence
  // materialization and coverage-audit actions above, they landed after the pass-0 snapshot.
  'packages/billing/src/actions/arrearsOnlyLineGaps.ts',
  'packages/billing/src/actions/arrearsOnlyLineRepair.ts',
  // Accounting export projects persisted recurring-detail service periods onto
  // export lines through one shared module, used by both the invoice selector
  // and validation, so fixed lines with several service periods export correctly.
  'packages/billing/src/services/accountingExportServicePeriods.ts',
  'server/src/test/integration/accounting/fixedLineMultiServicePeriods.integration.test.ts',
  'server/src/test/unit/accounting/accountingExportService.providerTax.test.ts',
  'server/src/test/unit/accounting/accountingExportServicePeriods.test.ts',
  // Hourly minimum/rounding defaults moved onto the contract line
  // (fix/contract_hourly_defaults); these regression suites seed
  // servicePeriodStart/End on their time-charge fixtures and landed after
  // the pass-0 snapshot.
  'packages/billing/tests/contractLinesHourlyTerms.test.tsx',
  'server/src/test/integration/api/contractLineService.routes.integration.test.ts',
  // Contract renewal automation (feature/contract_renewal_automation) activates
  // successor renewal drafts and splits the final cycle's remaining recurring
  // service periods across the expiring and renewed contracts; it landed after
  // the pass-0 snapshot.
  'packages/billing/src/services/renewalActivationService.ts',
  'packages/billing/src/services/renewalServicePeriodRemainder.ts',
  'packages/billing/tests/renewalServicePeriodRemainder.test.ts',
  'packages/billing/tests/renewalDraftClone.db.test.ts',
  'packages/jobs/tests/autoRenewalExtension.db.test.ts',
  'server/src/test/unit/billing/autoRenewedTermBilling.db.test.ts',
  'server/src/test/unit/billing/renewalActivationCompletion.db.test.ts',
  // Catalog pricebooks & CSV bulk import/reactivation impact preview/apply flows
  // resolve effective service periods when previewing contract-line rate changes.
  'packages/billing/src/lib/catalog/previewCatalogPriceChanges.ts',
  'server/scripts/prepare-pricebook-review-periods.ts',
  'server/src/components/settings/billing/PriceBookImportDialog.tsx',
  'server/src/components/settings/billing/PriceBooksTab.tsx',
  'server/src/lib/migrations/priceBookImportActions.ts',
  // Tenant export and transfer (ee/plans/2026-12-07-tenant-data-export) carries persisted
  // service periods in the AMP schema, its native mapping, and their fixtures.
  'packages/jobs/src/lib/migrations/apply/workspaceMapping.ts',
  'packages/migration-sdk/tests/fixtures/workspace.json',
  'packages/migration-spec/src/workspace.ts',
  'server/src/lib/migrations/ampWorkspace.db.test.ts',
  'server/src/test/unit/migrations/csvBundle.test.ts',
  'server/src/test/infrastructure/billing/catalogPricing/catalogPriceResolution.test.ts',
  'server/src/test/integration/ampMigrationPipeline.integration.test.ts',
  'server/src/test/integration/billing/priceBookLifecycle.integration.test.ts',
  'server/src/test/integration/billing/pricebookCatalogPricing.integration.test.ts',
  'server/src/test/unit/PriceBooksTab.i18n.test.tsx',
  'server/src/test/unit/PriceBooksTab.reactivationImpact.test.tsx',
  // Recurring invoice service-principal API integration test (PR #4651) seeds
  // persisted service-period boundaries to verify preview/generation end to end.
  'server/src/test/integration/api/recurringInvoiceApiKey.integration.test.ts',
  // Marketplace pricing publication, contract-binding, quantity-application, invoice-protection, evidence-snapshot, S17 action/auth & customer-presentation suites/contracts (plan pl-1c2265e9, S7/S8/S10/S11/S12/S17/S18)
  // seed or reference persisted service-period / billing-cycle fixtures to verify billed-period, hold, and closed-invoice protection behavior.
  'packages/ee/src/lib/actions/marketplace/marketplaceClientAndContractActions.ts',
  'packages/ee/src/lib/integrations/marketplace/invoiceProtectionContracts.ts',
  'server/src/test/integration/marketplaceContractBindings.integration.test.ts',
  'server/src/test/integration/marketplaceInvoiceCustomerPresentation.integration.test.ts',
  'server/src/test/integration/marketplaceInvoiceEvidenceSnapshot.integration.test.ts',
  'server/src/test/integration/marketplaceInvoiceProtection.integration.test.ts',
  'server/src/test/integration/marketplacePricingPublication.integration.test.ts',
  'server/src/test/integration/marketplaceQuantityApplication.integration.test.ts',
  'server/src/test/unit/integrations/marketplaceInvoiceProtection.test.ts',
  'server/src/test/unit/integrations/marketplaceS17ActionsAuth.test.ts',
  'server/src/test/unit/integrations/marketplaceS17Ui.test.tsx',
  'server/src/test/integration/api/clientContractLineUnassign.routes.integration.test.ts',
  'server/src/test/integration/removedContractLineBilling.integration.test.ts',
  'server/src/test/integration/removedContractLineReaders.integration.test.ts',
  'server/test-utils/contractLineFixtures.ts',
  'shared/billingClients/contractLineBillingRetirement.ts',
  'shared/billingClients/contractLineDeactivationGuard.ts',
]);

// Files whose persisted service-period field references were removed after the
// pass-0 inventory snapshot was taken (the tenant-facade migration replaced the
// raw SQL strings these wiring tests asserted); the snapshot remains an
// accurate record of its point in time.
const servicePeriodPostInventoryRemovals = new Set([
  'packages/billing/tests/invoiceQueries.recurringDetailRefresh.wiring.test.ts',
  // Deleted with the credit-reconciliation subsystem (credit balance is now
  // derived from the ledger, so the reconciliation feature and its orphaned
  // dashboard UI are gone).
  'packages/billing/src/actions/creditReconciliationActions.ts',
  'packages/billing/src/components/billing-dashboard/CreditManagement.tsx',
  'packages/reporting/src/actions/reconciliationReportActions.servicePeriods.test.ts',
  'server/src/test/unit/billing/creditReconciliation.servicePeriods.test.ts',
  // The mock-DB unit test was replaced by the DB-backed T-REST integration
  // tests in server/src/test/integration/billingInvoiceTiming.integration.test.ts
  // (alga0002228).
  'server/src/test/unit/api/invoiceService.deleteRecurringDetailGuard.test.ts',
  'packages/clients/src/actions/clientContractLineActions.ts',
]);

describe('service-period-first billing plan artifacts', () => {
  it('T001: inventory captures every live resolveServicePeriod reference in recurring timing paths', () => {
    expect(inventory.timingControls.resolveServicePeriodRefs.slice().sort()).toEqual(
      rgList('resolveServicePeriod', 'packages', 'server', 'shared')
    );
  });

  it('T002: inventory captures every live billing_cycle_alignment reference in runtime, schemas, UI, and tests', () => {
    expect(
      inventory.timingControls.billingCycleAlignmentRefs
        .filter((file) => !billingCycleAlignmentPostInventoryRemovals.has(file))
        .slice()
        .sort()
    ).toEqual(
      rgList('billing_cycle_alignment', 'packages', 'server', 'shared').filter(
        (file) => !billingCycleAlignmentPostInventoryRefs.has(file)
      )
    );
  });

  it('T003: inventory captures persisted service-period readers outside the billing engine', () => {
    const outsideEngine = rgList(
      'service_period_start|service_period_end|servicePeriodStart|servicePeriodEnd',
      'packages',
      'server',
      'shared'
    ).filter((file) =>
      file !== 'packages/billing/src/lib/billing/billingEngine.ts'
      && !persistedReaderExclusions.has(file)
    );

    // Include post-snapshot readers in the equality check so additions remain
    // accounted for and stale entries are detected when references move.
    expect(
      [...new Set([
        ...inventory.periodFieldInventory.servicePeriodFieldRefs
          .filter((file) => file !== 'packages/billing/src/lib/billing/billingEngine.ts')
          .filter((file) => !servicePeriodPostInventoryRemovals.has(file)),
        ...servicePeriodPostInventoryRefs,
      ])].sort()
    ).toEqual(outsideEngine);
  });

  it('T004: inventory captures credits, prepayment, negative-invoice, portal, reporting, and export consumers', () => {
    const consumerSet = new Set([
      ...inventory.servicePeriodConsumers.creditsRefs,
      ...inventory.servicePeriodConsumers.prepaymentRefs,
      ...inventory.servicePeriodConsumers.negativeInvoiceRefs,
      ...inventory.servicePeriodConsumers.accountingExportRefs,
      ...inventory.servicePeriodConsumers.portalBillingRefs,
      ...inventory.servicePeriodConsumers.reportingRefs
    ]);

    expect(consumerSet).toContain('packages/billing/src/actions/creditActions.ts');
    expect(consumerSet).toContain('server/src/test/infrastructure/billing/invoices/prepaymentInvoice.test.ts');
    expect(consumerSet).toContain('server/src/test/infrastructure/billing/invoices/negativeInvoiceCredit.test.ts');
    expect(consumerSet).toContain('packages/billing/src/services/accountingExportInvoiceSelector.ts');
    expect(consumerSet).toContain('packages/client-portal/src/actions/account.ts');
    expect(consumerSet).toContain('packages/billing/src/actions/contractReportActions.ts');
  });

  it('T005 and T006: parity matrix covers the required recurring scenario families and overlays', () => {
    expect(appendix).toContain('| Billing frequency | monthly, quarterly, semi-annual, annual, weekly, bi-weekly |');
    expect(appendix).toContain('| Due position | advance, arrears |');
    expect(appendix).toContain('| Coverage shape | full period, mid-period start, mid-period end, no-coverage |');
    expect(appendix).toContain('| Charge family | fixed recurring, recurring product, recurring license, recurring bucket / allowance where timing matters |');
    expect(appendix).toContain('| Commercial modifiers | pricing schedules, discounts, custom contract rates, catalog rates |');
    expect(appendix).toContain('| Financial overlays | purchase-order required, credits, prepayment, negative invoice follow-on |');
  });

  it('T007 and T008: parity harness contract defines comparable legacy and canonical outputs plus blocking drift rules', () => {
    expect(appendix).toContain('BillingEngine.calculateBilling(...)');
    expect(appendix).toContain('generateInvoice(...)');
    expect(appendix).toContain('candidate adapter contract');
    expect(appendix).toContain('Blocking drift:');
    expect(appendix).toContain('Non-blocking drift during staged rollout:');
  });

  it('T151: staged rollout keeps client-cadence parity ahead of any contract-cadence enablement', () => {
    expect(appendix).toContain('## Staged Rollout Plan');
    expect(appendix).toContain('### Stage 1 — Additive groundwork only');
    expect(appendix).toContain('Keep contract cadence blocked on all live write paths;');
    expect(appendix).toContain('### Stage 2 — Client-cadence parity comparison');
    expect(appendix).toContain('Run comparison mode for client-cadence recurring lines only.');
    expect(appendix).toContain('contract cadence remains write-blocked while parity comparison is still required');
    expect(appendix).toContain('### Stage 3 — Client-cadence cutover');
    expect(appendix).toContain('Keep contract cadence blocked until client-cadence parity validation is signed off');
    expect(appendix).toContain('### Stage 4 — Contract-cadence enablement');
    expect(appendix).toContain('Enable contract cadence only after Stage 3 has been stable long enough to prove parity');
  });

  it('T009: out-of-scope matrix explicitly names time, usage, materials, and manual-only boundaries', () => {
    const flowNames = inventory.outOfScopeCompatibilityMatrix.map((entry) => entry.flow);
    expect(flowNames).toEqual([
      'time entry billing',
      'usage-record billing',
      'materials and non-recurring charges',
      'manual-only invoices'
    ]);
  });

  it('T060: appendix explicitly freezes bucket, time, and usage behaviors outside the first recurring cut', () => {
    expect(appendix).toContain('Time entry billing stays event-driven in v1:');
    expect(appendix).toContain('selection continues to use `time_entries.start_time` / `time_entries.end_time` against the invoice window');
    expect(appendix).toContain('Usage-record billing stays event-driven in v1:');
    expect(appendix).toContain('selection continues to use usage-event dates and current end-exclusive overlap rules');
    expect(appendix).toContain('Bucket behavior is split explicitly:');
    expect(appendix).toContain('in scope now: recurring bucket contract lines where allowance periods, rollover, overage charging, and tax-date evaluation already depend on recurring timing semantics');
    expect(appendix).toContain('still out of scope: generic bucket reporting, remaining-unit readers, and other bucket metrics that are not tied to recurring contract-backed billing selection');
  });

  it('T168: advanced service-period ledger extensions remain an explicit follow-on boundary instead of leaking into recurring v1', () => {
    expect(prd).toContain('## Follow-on Boundary — Advanced Service-Period Ledger Extensions');
    expect(prd).toContain('long-range materialization horizons beyond the v1 operational window');
    expect(prd).toContain('archival or cold-storage strategies for billed or superseded service-period records');
    expect(prd).toContain('performance-oriented denormalization, read-side caches, or projection tables');
    expect(appendix).toContain('## Follow-On Boundary — Advanced Service-Period Ledger Extensions');
    expect(appendix).toContain('Recurring v1 must stop at the first authoritative persisted service-period ledger');
    expect(appendix).toContain('Trigger this follow-on only when there is source-backed evidence that v1 cannot stay operationally safe without it');
    expect(appendix).toContain('rollback posture if tenants temporarily carry both the canonical ledger and performance-oriented derivatives');
  });

  it('T169: time and usage unification remains an explicit follow-on boundary instead of leaking into recurring v1', () => {
    expect(prd).toContain('## Follow-on Boundary — Time And Usage Unification');
    expect(prd).toContain('time-entry billing and usage-record billing stay on their event-driven truth sources for recurring v1');
    expect(prd).toContain('a separate follow-on plan is required before time or usage can adopt canonical service-period or ledger semantics');
    expect(appendix).toContain('## Follow-On Boundary — Full Time And Usage Unification');
    expect(appendix).toContain('Recurring v1 does not silently expand into a general time-and-usage service-period ledger.');
    expect(appendix).toContain('time-entry billing keeps `time_entries.start_time` / `time_entries.end_time` and current invoice-window overlap semantics as its authoritative selection model');
    expect(appendix).toContain('usage-record billing keeps usage-event timestamps and current billed-through semantics as its authoritative selection model');
  });

  it('T258: persisted recurring execution records remain explicitly out of scope unless their follow-on boundary is invoked', () => {
    expect(prd).toContain('## Follow-on Boundary — Persisted Recurring Execution Records');
    expect(prd).toContain('persisted recurring run records keyed by execution-window identity');
    expect(prd).toContain('durable selection snapshots for every due-work batch');
    expect(appendix).toContain('## Follow-On Boundary — Persisted Recurring Execution Records');
    expect(appendix).toContain('It does not automatically include a durable recurring-run ledger or persisted due-selection snapshots.');
    expect(appendix).toContain('rollback posture when some tenants have durable recurring execution records and others still rely on transient scheduler metadata');
  });

  it('T259: invoice-schema versioning remains explicitly out of scope unless its follow-on boundary is invoked', () => {
    expect(prd).toContain('## Follow-on Boundary — Invoice-Schema Versioning');
    expect(prd).toContain('dual old-shape and new-shape invoice support additive');
    expect(prd).toContain('explicit invoice payload version markers for API or export consumers');
    expect(appendix).toContain('## Follow-On Boundary — Invoice-Schema Versioning');
    expect(appendix).toContain('Recurring v1 keeps old-shape and new-shape invoice support additive.');
    expect(appendix).toContain('whether versioning applies only at API boundaries or also to stored export, workflow, and audit projections');
  });

  it('T061: recurring product timing sources remain source-backed after migration', () => {
    // The extracted compute layer's tests exercise the product pricing markers;
    // they landed after the pass-0 snapshot.
    const productTimingPostInventoryRefs = new Set([
      'packages/billing/src/lib/billing/compute/compute.test.ts',
    ]);
    expect(inventory.timingControls.productLateStageProrationRefs.slice().sort()).toEqual(
      rgList(
        'calculateProductCharges\\(|Error calculating initial tax for product service|Missing pricing for product',
        'packages',
        'server',
        'shared'
      ).filter((file) => !productTimingPostInventoryRefs.has(file))
    );
    expect(appendix).toContain('### Recurring product migration seam inventory');
    expect(appendix).toContain('now resolves due product periods through the shared recurring timing helper');
    expect(appendix).toContain('now excludes license-tagged catalog rows so product and license recurring families do not double-bill the same catalog item');
    expect(appendix).toContain('Product tax now evaluates against the canonical due service-period end date');
  });

  it('T065: recurring license timing sources remain source-backed after migration', () => {
    expect(inventory.timingControls.licenseLateStageProrationRefs.slice().sort()).toEqual(
      rgList(
        `calculateLicenseCharges\\(|Error calculating initial tax for license service|Missing pricing for license`,
        'packages',
        'server',
        'shared'
      )
    );
    expect(appendix).toContain('### Recurring license migration seam inventory');
    expect(appendix).toContain('now resolves due license periods through the same shared recurring timing helper used by fixed and product recurring charges');
    expect(appendix).toContain('now uses explicit `service_catalog.item_kind = product` plus `is_license = true` selection so the placeholder license query is gone');
    expect(appendix).toContain('License tax and period metadata now evaluate from the canonical due service period');
  });

  it('T010: fixture builder contract stays cadence-owner-aware and independent from invoice side effects', () => {
    expect(appendix).toContain('cadence owner');
    expect(appendix).toContain('without requiring invoice persistence as a side effect');
    expect(appendix).toContain('fixed, product, and license recurring families');
  });

  it('T286 and T294: backfill policy initializes only future persisted rows and keeps billed history outside mutation scope', () => {
    expect(recurringServicePeriodBackfill).toContain('# Recurring Service-Period Backfill');
    expect(recurringServicePeriodBackfill).toContain('## Historical Boundary');
    expect(recurringServicePeriodBackfill).toContain('legacyBilledThroughEnd');
    expect(recurringServicePeriodBackfill).toContain('candidate periods ending on or before the boundary are skipped');
    expect(recurringServicePeriodBackfill).toContain('candidate that overlaps the boundary is rejected');
    expect(recurringServicePeriodBackfill).toContain('## Initialization Policy');
    expect(recurringServicePeriodBackfill).toContain('`provenance.reasonCode = backfill_materialization`');
    expect(recurringServicePeriodBackfill).toContain('## Existing Future Rows');
    expect(recurringServicePeriodBackfill).toContain('`reasonCode = backfill_realignment`');
    expect(recurringServicePeriodBackfill).toContain('shared/billingClients/backfillRecurringServicePeriods.ts');
    expect(persistedServicePeriodRecord).toContain('## Backfill Boundary');
    expect(persistedServicePeriodRecord).toContain('already billed historical coverage stays authoritative on invoice detail history');
  });

  it('T345: boundary adjustment remains part of the minimal v1 edit surface before continuity and UI passes land', () => {
    expect(recurringServicePeriodEditOperations).toContain('# Recurring Service-Period Edit Operations');
    expect(recurringServicePeriodEditOperations).toContain('## Minimal Supported Operations');
    expect(recurringServicePeriodEditOperations).toContain('`boundary_adjustment`');
    expect(recurringServicePeriodEditOperations).toContain('shared/billingClients/editRecurringServicePeriodBoundaries.ts');
    expect(recurringServicePeriodEditOperations).toContain('## Revision And Provenance Rule');
    expect(recurringServicePeriodEditOperations).toContain('`lifecycleState = superseded`');
    expect(recurringServicePeriodEditOperations).toContain('`lifecycleState = edited`');
    expect(recurringServicePeriodEditOperations).toContain('`invoice_window_adjustment`');
    expect(recurringServicePeriodEditOperations).toContain('`activity_window_adjustment`');
    expect(recurringServicePeriodEditOperations).toContain('## Minimal Local Validation');
    expect(recurringServicePeriodEditOperations).toContain('billed or locked rows remain non-editable in place');
  });

  it('T346: skip and defer are defined as explicit superseding revisions rather than in-place state toggles', () => {
    expect(recurringServicePeriodEditOperations).toContain('`skip`');
    expect(recurringServicePeriodEditOperations).toContain('`defer`');
    expect(recurringServicePeriodEditOperations).toContain('shared/billingClients/skipOrDeferRecurringServicePeriod.ts');
    expect(recurringServicePeriodEditOperations).toContain('`lifecycleState = skipped`');
    expect(recurringServicePeriodEditOperations).toContain('`reasonCode = skip`');
    expect(recurringServicePeriodEditOperations).toContain('`reasonCode = defer`');
    expect(recurringServicePeriodEditOperations).toContain('defer must supply a new invoice window');
  });

  it('T347: split and merge remain explicitly unsupported in v1', () => {
    expect(recurringServicePeriodEditOperations).toContain('## Unsupported In V1');
    expect(recurringServicePeriodEditOperations).toContain('Split and merge are explicitly not supported in v1.');
    expect(recurringServicePeriodEditOperations).toContain('shared/billingClients/recurringServicePeriodEditCapabilities.ts');
    expect(recurringServicePeriodEditOperations).toContain('supported v1 edit operations are `boundary_adjustment`, `skip`, and `defer`');
    expect(recurringServicePeriodEditOperations).toContain('`split` and `merge` fail fast as unsupported v1 operations');
  });

  it('T298: edit validation rejects gaps and overlaps against adjacent active service periods', () => {
    expect(recurringServicePeriodEditValidation).toContain('# Recurring Service-Period Edit Validation');
    expect(recurringServicePeriodEditValidation).toContain('## Continuity Rule');
    expect(recurringServicePeriodEditValidation).toContain('adjacent active rows on the same `scheduleKey`');
    expect(recurringServicePeriodEditValidation).toContain('shared/billingClients/recurringServicePeriodEditValidation.ts');
    expect(recurringServicePeriodEditValidation).toContain('## Rejected States');
    expect(recurringServicePeriodEditValidation).toContain('gap before the edited period');
    expect(recurringServicePeriodEditValidation).toContain('overlap before the edited period');
    expect(recurringServicePeriodEditValidation).toContain('gap after the edited period');
    expect(recurringServicePeriodEditValidation).toContain('overlap after the edited period');
  });

  it('T299: regeneration surfaces explicit conflict records when source changes diverge from preserved user edits', () => {
    expect(recurringServicePeriodEditConflicts).toContain('# Recurring Service-Period Edit Conflicts');
    expect(recurringServicePeriodEditConflicts).toContain('## Conflict Rule');
    expect(recurringServicePeriodEditConflicts).toContain('shared/billingClients/regenerateRecurringServicePeriods.ts');
    expect(recurringServicePeriodEditConflicts).toContain('## Conflict Kinds');
    expect(recurringServicePeriodEditConflicts).toContain('`missing_candidate`');
    expect(recurringServicePeriodEditConflicts).toContain('`service_period_mismatch`');
    expect(recurringServicePeriodEditConflicts).toContain('`invoice_window_mismatch`');
    expect(recurringServicePeriodEditConflicts).toContain('`activity_window_mismatch`');
    expect(recurringServicePeriodEditConflicts).toContain('preserved user edits remain active');
  });

  it('T348: future persisted service periods have an explicit listing query independent from due selection', () => {
    expect(recurringServicePeriodListing).toContain('# Recurring Service-Period Listing');
    expect(recurringServicePeriodListing).toContain('## Listing Query');
    expect(recurringServicePeriodListing).toContain('`IRecurringServicePeriodListingQuery`');
    expect(recurringServicePeriodListing).toContain('shared/billingClients/recurringServicePeriodListing.ts');
    expect(recurringServicePeriodListing).toContain('## Default Listing Scope');
    expect(recurringServicePeriodListing).toContain('`generated`');
    expect(recurringServicePeriodListing).toContain('`skipped`');
    expect(recurringServicePeriodListing).toContain('servicePeriod.end > asOf');
    expect(recurringServicePeriodListing).toContain('billing staff can inspect future intent even when a row is skipped or not currently due');
  });

  it('T300: billing staff operational views can inspect upcoming persisted service periods before invoice generation', () => {
    expect(recurringServicePeriodOperationalViews).toContain('# Recurring Service-Period Operational Views');
    expect(recurringServicePeriodOperationalViews).toContain('## Shared View Contract');
    expect(recurringServicePeriodOperationalViews).toContain('`IRecurringServicePeriodOperationalView`');
    expect(recurringServicePeriodOperationalViews).toContain('shared/billingClients/recurringServicePeriodOperationalView.ts');
    expect(recurringServicePeriodOperationalViews).toContain('## Required Upcoming Rows');
    expect(recurringServicePeriodOperationalViews).toContain('source obligation reference');
    expect(recurringServicePeriodOperationalViews).toContain('invoice-window boundaries');
    expect(recurringServicePeriodOperationalViews).toContain('display-state label, tone, detail, and optional reason label');
    expect(recurringServicePeriodOperationalViews).toContain('## Default Operational Summary');
    expect(recurringServicePeriodOperationalViews).toContain('`exceptionRows`');
    expect(recurringServicePeriodOperationalViews).toContain('edited`, `skipped`, or `locked` state');
    expect(recurringServicePeriodOperationalViews).toContain('before invoice generation');
  });

  it('T308: authoring previews show illustrative future materialized service periods before a recurring line is saved', () => {
    expect(recurringServicePeriodAuthoringPreview).toContain('# Recurring Service-Period Authoring Preview');
    expect(recurringServicePeriodAuthoringPreview).toContain('## Preview Contract');
    expect(recurringServicePeriodAuthoringPreview).toContain('packages/billing/src/components/billing-dashboard/contracts/recurringAuthoringPreview.ts');
    expect(recurringServicePeriodAuthoringPreview).toContain('`materializedPeriodsHeading`');
    expect(recurringServicePeriodAuthoringPreview).toContain('`materializedPeriods[]`');
    expect(recurringServicePeriodAuthoringPreview).toContain('## Illustrative Materialized Periods');
    expect(recurringServicePeriodAuthoringPreview).toContain('client-cadence previews use the client-cadence materialization helper');
    expect(recurringServicePeriodAuthoringPreview).toContain('contract-cadence previews use the contract-cadence materialization helper');
    expect(recurringServicePeriodAuthoringPreview).toContain('the preview rows are explanatory examples, not persisted ledger records');
    expect(recurringServicePeriodAuthoringPreview).toContain('before save instead of appearing only after contract creation');
  });

  it('T309: administrative regeneration and repair flows are defined for missing, drifted, or mislinked future persisted periods', () => {
    expect(recurringServicePeriodAdministrativeRepair).toContain('# Recurring Service-Period Administrative Repair');
    expect(recurringServicePeriodAdministrativeRepair).toContain('## Supported Administrative Repair Modes');
    expect(recurringServicePeriodAdministrativeRepair).toContain('restore missing future generated rows');
    expect(recurringServicePeriodAdministrativeRepair).toContain('realign future untouched generated rows to current source cadence');
    expect(recurringServicePeriodAdministrativeRepair).toContain('repair incorrect invoice linkage on locked or billed rows');
    expect(recurringServicePeriodAdministrativeRepair).toContain('## Safety Rules');
    expect(recurringServicePeriodAdministrativeRepair).toContain('billed history stays immutable except for the already-named corrective flow `invoice_linkage_repair`');
    expect(recurringServicePeriodAdministrativeRepair).toContain('missing future periods are restored as generated rows; they do not rewrite historical invoices');
    expect(recurringServicePeriodAdministrativeRepair).toContain('## Diagnosis To Repair Mapping');
    expect(recurringServicePeriodAdministrativeRepair).toContain('missing future coverage -> restore missing generated rows ahead of the horizon boundary');
  });

  it('T310: historical invoices without persisted service-period rows coexist explicitly with future schedules that have them', () => {
    expect(recurringServicePeriodCoexistence).toContain('# Recurring Service-Period Coexistence');
    expect(recurringServicePeriodCoexistence).toContain('## Historical Versus Future Boundary');
    expect(recurringServicePeriodCoexistence).toContain('historical invoices may have no persisted recurring service-period records');
    expect(recurringServicePeriodCoexistence).toContain('the system does not backfill historical invoices into synthetic persisted future-period rows');
    expect(recurringServicePeriodCoexistence).toContain('## Reader Behavior During Coexistence');
    expect(recurringServicePeriodCoexistence).toContain('historical invoice-header or flat-row fallback timing when canonical detail periods do not exist');
    expect(recurringServicePeriodCoexistence).toContain('future persisted schedule rows that have not yet produced an invoice');
    expect(recurringServicePeriodCoexistence).toContain('## Migration And Regeneration Rule');
    expect(recurringServicePeriodCoexistence).toContain('backfill/materialization starts from the future billed-history boundary');
    expect(recurringServicePeriodCoexistence).toContain('historical invoice reads stay on the earlier dual-shape compatibility contract');
  });

  it('T311: bucket and allowance semantics remain tied to the active persisted period when future rows are edited or skipped', () => {
    expect(recurringServicePeriodBucketSemantics).toContain('# Recurring Service-Period Bucket Semantics');
    expect(recurringServicePeriodBucketSemantics).toContain('included allowance belongs to the active service period boundary');
    expect(recurringServicePeriodBucketSemantics).toContain('skip removes that future allowance period from ordinary due selection');
    expect(recurringServicePeriodBucketSemantics).toContain('defer moves the due invoice window for the edited period');
    expect(recurringServicePeriodBucketSemantics).toContain('edited bucket periods remain preserved');
  });

  it('T312: billed-through, renewal, and replacement logic stay anchored to canonical linked periods after materialization', () => {
    expect(recurringServicePeriodPostMaterializationLifecycle).toContain('# Recurring Service-Period Post-Materialization Lifecycle');
    expect(recurringServicePeriodPostMaterializationLifecycle).toContain('linked billed periods advance billed-through boundaries');
    expect(recurringServicePeriodPostMaterializationLifecycle).toContain('future persisted periods that may still be regenerated, superseded, or explicitly edited');
    expect(recurringServicePeriodPostMaterializationLifecycle).toContain('billed linked periods remain historical truth');
  });

  it('T313: templates, presets, and new recurring lines keep predictable schedules after creation even when live future periods are edited later', () => {
    expect(recurringServicePeriodAuthoringPredictability).toContain('# Recurring Service-Period Authoring Predictability');
    expect(recurringServicePeriodAuthoringPredictability).toContain('future persisted service-period edits belong to that live line');
    expect(recurringServicePeriodAuthoringPredictability).toContain('template or preset changes do not retroactively rewrite those future edits');
    expect(recurringServicePeriodAuthoringPredictability).toContain('new lines created from the same preset or template get a fresh generated schedule');
  });

  it('T314: moving a future edited period across invoice windows changes due selection and grouping according to the edited active row', () => {
    expect(recurringServicePeriodEditGrouping).toContain('# Recurring Service-Period Edit Grouping');
    expect(recurringServicePeriodEditGrouping).toContain('Due selection uses the active persisted row’s `invoiceWindow`, not the source rule’s old window.');
    expect(recurringServicePeriodEditGrouping).toContain('an edited row leaving its original invoice window is no longer selected there');
    expect(recurringServicePeriodEditGrouping).toContain('grouping starts from the edited invoice-window identity');
  });

  it('T315: client-facing explanations and support tooling keep persisted service-period edits and provenance explainable', () => {
    expect(recurringServicePeriodExplanations).toContain('# Recurring Service-Period Explanations');
    expect(recurringServicePeriodExplanations).toContain('lifecycle state');
    expect(recurringServicePeriodExplanations).toContain('provenance kind and reason code');
    expect(recurringServicePeriodExplanations).toContain('whether the final billed timing reflects an edited or deferred period');
  });

  it('T317: operator runbook is sufficient to diagnose service-period generation failures and override conflicts', () => {
    expect(recurringServicePeriodTroubleshooting).toContain('# Recurring Service-Period Troubleshooting Runbook');
    expect(recurringServicePeriodTroubleshooting).toContain('## Generation Failure Triage');
    expect(recurringServicePeriodTroubleshooting).toContain('`recurring_service_periods`');
    expect(recurringServicePeriodTroubleshooting).toContain('`missing_candidate`');
    expect(recurringServicePeriodTroubleshooting).toContain('`invoice_linkage_repair`');
    expect(recurringServicePeriodTroubleshooting).toContain('Do not delete canonical `invoice_charge_details` rows');
  });

  it('T318: advanced mass-edit or bulk schedule transform capabilities remain explicitly out of v1 unless the documented follow-on boundary is invoked', () => {
    expect(richerServicePeriodEditingFollowOn).toContain('# Follow-on Boundary — Richer Service-Period Editing');
    expect(richerServicePeriodEditingFollowOn).toContain('`boundary_adjustment`');
    expect(richerServicePeriodEditingFollowOn).toContain('`skip`');
    expect(richerServicePeriodEditingFollowOn).toContain('`defer`');
    expect(richerServicePeriodEditingFollowOn).toContain('split one future period into multiple billable periods');
    expect(richerServicePeriodEditingFollowOn).toContain('bulk or mass editing across many obligations at once');
  });

  it('T319: extending the materialized service-period ledger to time, usage, or other billing domains remains explicitly out of this recurring v1 plan', () => {
    expect(crossDomainServicePeriodLedgerFollowOn).toContain('# Follow-on Boundary — Cross-Domain Service-Period Ledger Extension');
    expect(crossDomainServicePeriodLedgerFollowOn).toContain('time-entry billing');
    expect(crossDomainServicePeriodLedgerFollowOn).toContain('usage-record billing');
    expect(crossDomainServicePeriodLedgerFollowOn).toContain('manual invoices, credits, or prepayment artifacts');
    expect(crossDomainServicePeriodLedgerFollowOn).toContain('event-driven');
    expect(crossDomainServicePeriodLedgerFollowOn).toContain('future materialization is stable');
  });

  it('T179 and T180: PRD and scratchpad preserve the expanded blast radius and recursive decomposition at implementation-grade depth', () => {
    expect(prd).toContain('system-wide recurring-billing normalization');
    expect(prd).toContain('reporting and accounting exports');
    expect(prd).toContain('Specify the entire blast radius at implementation depth');
    expect(prd).toContain('parity first');
    expect(prd).toContain('new option second');
    expect(prd).toContain('cleanup last');

    expect(scratchpad).toContain('The plan must explicitly cover invoice generation, invoice detail consumers, credits/prepayment/negative invoice behavior, APIs/models/repos, templates/wizards/forms, portal/report/export surfaces, migrations/defaulting, and post-cutover cleanup.');
    expect(scratchpad).toContain('Use recursive top-down decomposition for the feature/test lists');
    expect(scratchpad).toContain('Second-pass agent critique showed the plan still needed dedicated categories');
  });

  it('T279 and T280: checklist artifacts retain implementation-grade breadth and traceable tail coverage after decomposition', () => {
    expect(featureChecklist).toHaveLength(270);
    expect(testChecklist).toHaveLength(349);
    expect(featureChecklist.at(-1)?.id).toBe('F270');
    expect(testChecklist.at(-1)?.id).toBe('T332');
    expect(featureChecklist.some((item) => item.id === 'F150' && item.implemented)).toBe(true);
    expect(featureChecklist.some((item) => item.id === 'F220' && item.implemented)).toBe(true);
    expect(featureChecklist.some((item) => item.id === 'F224' && item.implemented)).toBe(true);
    expect(testChecklist.some((item) => item.id === 'T170' && item.implemented)).toBe(true);
    expect(testChecklist.some((item) => item.id === 'T250' && item.implemented)).toBe(true);
    expect(testChecklist.some((item) => item.id === 'T253' && item.implemented)).toBe(true);
  });

  it('T329 and T330: plan artifacts treat materialized service periods as in-scope v1 behavior while preserving implementation-grade detail after the expansion', () => {
    expect(prd).toContain('materialized service-period records represent those boundaries as editable future billing objects');
    expect(scratchpad).toContain('Materialized service periods are now in-scope for v1.');
    expect(scratchpad).toContain('if users need to change a future recurring period explicitly');
    expect(scratchpad).toContain('Use recursive top-down decomposition for the feature/test lists');
    expect(scratchpad).toContain('Downstream persisted-period contracts are now explicit across charge-family behavior, bucket semantics, post-materialization lifecycle, authoring predictability, grouping after edits, and client/support explanations');
    expect(scratchpad).toContain('The first DB-backed persisted-ledger lifecycle validation now exists');
  });

  it('T349: edit transport surfaces define request, provenance, and structured validation feedback before dashboard editing lands', () => {
    expect(recurringServicePeriodEditSurfaces).toContain('# Recurring Service-Period Edit Surfaces');
    expect(recurringServicePeriodEditSurfaces).toContain('## Request Contract');
    expect(recurringServicePeriodEditSurfaces).toContain('`IRecurringServicePeriodEditRequest`');
    expect(recurringServicePeriodEditSurfaces).toContain('shared/billingClients/recurringServicePeriodEditRequests.ts');
    expect(recurringServicePeriodEditSurfaces).toContain('`boundary_adjustment`');
    expect(recurringServicePeriodEditSurfaces).toContain('`skip`');
    expect(recurringServicePeriodEditSurfaces).toContain('`defer`');
    expect(recurringServicePeriodEditSurfaces).toContain('## Success Response');
    expect(recurringServicePeriodEditSurfaces).toContain('`supersededRecord`');
    expect(recurringServicePeriodEditSurfaces).toContain('`editedRecord`');
    expect(recurringServicePeriodEditSurfaces).toContain('explicit `provenance`');
    expect(recurringServicePeriodEditSurfaces).toContain('## Validation Feedback');
    expect(recurringServicePeriodEditSurfaces).toContain('`continuity_gap_before`');
    expect(recurringServicePeriodEditSurfaces).toContain('`missing_deferred_invoice_window`');
    expect(recurringServicePeriodEditSurfaces).toContain('`unknown_validation_error`');
    expect(recurringServicePeriodEditSurfaces).toContain('## Deliberate Boundary');
    expect(recurringServicePeriodEditSurfaces).toContain('repository/controller wiring for loading `recordId` targets from the database');
    expect(recurringServicePeriodEditSurfaces).toContain('Those remain sequenced behind `F253-F259`.');
  });

  it('T302: UI state affordances differentiate generated, edited, skipped, locked, billed, and superseded periods', () => {
    expect(recurringServicePeriodUiStates).toContain('# Recurring Service-Period UI States');
    expect(recurringServicePeriodUiStates).toContain('## State Affordance Contract');
    expect(recurringServicePeriodUiStates).toContain('`IRecurringServicePeriodDisplayState`');
    expect(recurringServicePeriodUiStates).toContain('shared/billingClients/recurringServicePeriodDisplayState.ts');
    expect(recurringServicePeriodUiStates).toContain('## Required Distinctions');
    expect(recurringServicePeriodUiStates).toContain('`generated` -> `Generated`');
    expect(recurringServicePeriodUiStates).toContain('`edited` -> `Edited`');
    expect(recurringServicePeriodUiStates).toContain('`skipped` -> `Skipped`');
    expect(recurringServicePeriodUiStates).toContain('`locked` -> `Locked`');
    expect(recurringServicePeriodUiStates).toContain('`billed` -> `Billed`');
    expect(recurringServicePeriodUiStates).toContain('`superseded` -> `Superseded`');
    expect(recurringServicePeriodUiStates).toContain('## Tone And Detail Guidance');
    expect(recurringServicePeriodUiStates).toContain('`edited` uses `accent`');
    expect(recurringServicePeriodUiStates).toContain('`billed` uses `success`');
    expect(recurringServicePeriodUiStates).toContain('`reasonLabel` is additive and comes from provenance');
    expect(recurringServicePeriodUiStates).toContain('## Deliberate Boundary');
    expect(recurringServicePeriodUiStates).toContain('Those remain sequenced behind `F253-F259`.');
  });

  it('T303: governance surfaces define permissions and audit requirements for viewing and mutating persisted service periods', () => {
    expect(recurringServicePeriodGovernance).toContain('# Recurring Service-Period Governance');
    expect(recurringServicePeriodGovernance).toContain('## Governance Contract');
    expect(recurringServicePeriodGovernance).toContain('`IRecurringServicePeriodGovernanceRequirement`');
    expect(recurringServicePeriodGovernance).toContain('shared/billingClients/recurringServicePeriodGovernance.ts');
    expect(recurringServicePeriodGovernance).toContain('`view`');
    expect(recurringServicePeriodGovernance).toContain('`edit_boundaries`');
    expect(recurringServicePeriodGovernance).toContain('`regenerate`');
    expect(recurringServicePeriodGovernance).toContain('`invoice_linkage_repair`');
    expect(recurringServicePeriodGovernance).toContain('## Permission Keys');
    expect(recurringServicePeriodGovernance).toContain('`billing.recurring_service_periods.view`');
    expect(recurringServicePeriodGovernance).toContain('`billing.recurring_service_periods.correct_history`');
    expect(recurringServicePeriodGovernance).toContain('## Audit Requirements');
    expect(recurringServicePeriodGovernance).toContain('`recurring_service_period.boundary_adjusted`');
    expect(recurringServicePeriodGovernance).toContain('`recurring_service_period.invoice_linkage_repaired`');
    expect(recurringServicePeriodGovernance).toContain('`auditRequired = false`');
    expect(recurringServicePeriodGovernance).toContain('## Lifecycle-Aware Decisions');
    expect(recurringServicePeriodGovernance).toContain('locked and billed rows reject edit, skip, defer, and regenerate');
    expect(recurringServicePeriodGovernance).toContain('locked and billed rows still allow `invoice_linkage_repair` and `archive`');
    expect(recurringServicePeriodGovernance).toContain('## Deliberate Boundary');
    expect(recurringServicePeriodGovernance).toContain('Those remain sequenced behind `F254-F259`.');
  });

  it('T304 and T305: regeneration triggers classify contract-line, assignment, cadence-owner, and billing-schedule edits explicitly', () => {
    expect(recurringServicePeriodRegenerationTriggers).toContain('# Recurring Service-Period Regeneration Triggers');
    expect(recurringServicePeriodRegenerationTriggers).toContain('## Trigger Classification Contract');
    expect(recurringServicePeriodRegenerationTriggers).toContain('`IRecurringServicePeriodRegenerationTriggerInput`');
    expect(recurringServicePeriodRegenerationTriggers).toContain('`IRecurringServicePeriodRegenerationDecision`');
    expect(recurringServicePeriodRegenerationTriggers).toContain('shared/billingClients/recurringServicePeriodRegenerationTriggers.ts');
    expect(recurringServicePeriodRegenerationTriggers).toContain('## Trigger Families');
    expect(recurringServicePeriodRegenerationTriggers).toContain('### Contract-Line Edits');
    expect(recurringServicePeriodRegenerationTriggers).toContain('`triggerKind = contract_line_edit`');
    expect(recurringServicePeriodRegenerationTriggers).toContain('Pure pricing edits do not regenerate persisted periods.');
    expect(recurringServicePeriodRegenerationTriggers).toContain('### Contract-Assignment Edits');
    expect(recurringServicePeriodRegenerationTriggers).toContain('`regenerationReasonCode = activity_window_changed`');
    expect(recurringServicePeriodRegenerationTriggers).toContain('### Cadence-Owner Changes');
    expect(recurringServicePeriodRegenerationTriggers).toContain('`scope = replace_schedule_identity`');
    expect(recurringServicePeriodRegenerationTriggers).toContain('### Billing-Schedule Changes');
    expect(recurringServicePeriodRegenerationTriggers).toContain('`scope = client_cadence_dependents`');
    expect(recurringServicePeriodRegenerationTriggers).toContain('Contract-cadence obligations remain out of scope for this trigger');
    expect(recurringServicePeriodRegenerationTriggers).toContain('## Safety Invariants');
    expect(recurringServicePeriodRegenerationTriggers).toContain('preserve user-edited future overrides');
    expect(recurringServicePeriodRegenerationTriggers).toContain('preserve billed history');
    expect(recurringServicePeriodRegenerationTriggers).toContain('## Deliberate Boundary');
    expect(recurringServicePeriodRegenerationTriggers).toContain('Live trigger wiring and DB-backed regeneration flow remain sequenced behind `F255-F259`.');
  });

  it('T306: source rules, materialized overrides, and corrective ledger state stay distinguishable after edits', () => {
    expect(recurringServicePeriodSourceOverrideBoundary).toContain('# Recurring Service-Period Source Versus Override Boundary');
    expect(recurringServicePeriodSourceOverrideBoundary).toContain('## Authority Boundary Contract');
    expect(recurringServicePeriodSourceOverrideBoundary).toContain('`IRecurringServicePeriodAuthorityBoundary`');
    expect(recurringServicePeriodSourceOverrideBoundary).toContain('shared/billingClients/recurringServicePeriodAuthorityBoundary.ts');
    expect(recurringServicePeriodSourceOverrideBoundary).toContain('## Source-Rule Subjects');
    expect(recurringServicePeriodSourceOverrideBoundary).toContain('`cadence_owner`');
    expect(recurringServicePeriodSourceOverrideBoundary).toContain('`futureEffect = regenerate_unedited_future`');
    expect(recurringServicePeriodSourceOverrideBoundary).toContain('## Materialized Override Subjects');
    expect(recurringServicePeriodSourceOverrideBoundary).toContain('`service_period_boundary`');
    expect(recurringServicePeriodSourceOverrideBoundary).toContain('`futureEffect = supersede_current_revision`');
    expect(recurringServicePeriodSourceOverrideBoundary).toContain('## Ledger-State Subjects');
    expect(recurringServicePeriodSourceOverrideBoundary).toContain('`invoice_linkage`');
    expect(recurringServicePeriodSourceOverrideBoundary).toContain('`changeChannel = corrective_flow`');
    expect(recurringServicePeriodSourceOverrideBoundary).toContain('## Practical Product Rule');
    expect(recurringServicePeriodSourceOverrideBoundary).toContain('source-rule change: the obligation itself changed');
    expect(recurringServicePeriodSourceOverrideBoundary).toContain('materialized override: billing staff explicitly edited, skipped, or deferred one future period');
    expect(recurringServicePeriodSourceOverrideBoundary).toContain('corrective history flow: support or finance repaired billed-history linkage');
    expect(recurringServicePeriodSourceOverrideBoundary).toContain('## Deliberate Boundary');
    expect(recurringServicePeriodSourceOverrideBoundary).toContain('Those remain sequenced behind `F256-F266`.');
  });

  it('documents the architecture thesis and system-surface matrix in the PRD and appendix', () => {
    expect(prd).toContain('## Architecture Thesis');
    expect(prd).toContain('cadence owner generates service-period boundaries');
    expect(prd).toContain('## System Surfaces In Scope');
    expect(appendix).toContain('## System-Surface Matrix');
    expect(appendix).toContain('Accounting exports');
    expect(appendix).toContain('Portal / reporting / downstream readers');
    expect(appendix).toContain('Migration / cleanup');
  });

  it('documents the authoritative persisted service-period record contract for materialized recurring billing', () => {
    expect(persistedServicePeriodRecord).toContain('# Persisted Service-Period Record');
    expect(persistedServicePeriodRecord).toContain('## Record Identity');
    expect(persistedServicePeriodRecord).toContain('recordId');
    expect(persistedServicePeriodRecord).toContain('scheduleKey');
    expect(persistedServicePeriodRecord).toContain('periodKey');
    expect(persistedServicePeriodRecord).toContain('## Obligation And Cadence Linkage');
    expect(persistedServicePeriodRecord).toContain('IPersistedRecurringObligationRef');
    expect(persistedServicePeriodRecord).toContain('## Boundary Contract');
    expect(persistedServicePeriodRecord).toContain('servicePeriod');
    expect(persistedServicePeriodRecord).toContain('invoiceWindow');
    expect(persistedServicePeriodRecord).toContain('## Provenance And Lifecycle');
    expect(persistedServicePeriodRecord).toContain('RecurringServicePeriodLifecycleState');
    expect(persistedServicePeriodRecord).toContain('RecurringServicePeriodProvenanceKind');
    expect(persistedServicePeriodRecord).toContain('F232');
    expect(persistedServicePeriodRecord).toContain('F233-F255');
  });

  it('documents the recurring service-period lifecycle states, allowed transitions, and terminal-state policy', () => {
    expect(recurringServicePeriodLifecycle).toContain('# Recurring Service-Period Lifecycle');
    expect(recurringServicePeriodLifecycle).toContain('## State Meanings');
    expect(recurringServicePeriodLifecycle).toContain('`generated`');
    expect(recurringServicePeriodLifecycle).toContain('`edited`');
    expect(recurringServicePeriodLifecycle).toContain('`skipped`');
    expect(recurringServicePeriodLifecycle).toContain('`locked`');
    expect(recurringServicePeriodLifecycle).toContain('`billed`');
    expect(recurringServicePeriodLifecycle).toContain('`superseded`');
    expect(recurringServicePeriodLifecycle).toContain('`archived`');
    expect(recurringServicePeriodLifecycle).toContain('## Allowed Transitions');
    expect(recurringServicePeriodLifecycle).toContain('generated -> edited | skipped | locked | billed | superseded | archived');
    expect(recurringServicePeriodLifecycle).toContain('billed -> archived');
    expect(recurringServicePeriodLifecycle).toContain('## Terminal States');
    expect(recurringServicePeriodLifecycle).toContain('shared/billingClients/recurringServicePeriodLifecycle.ts');
  });

  it('documents the recurring service-period invoice linkage contract and billed-history traceability boundary', () => {
    expect(recurringServicePeriodInvoiceLinkage).toContain('# Recurring Service-Period Invoice Linkage');
    expect(recurringServicePeriodInvoiceLinkage).toContain('## Linkage Shape');
    expect(recurringServicePeriodInvoiceLinkage).toContain('invoiceChargeDetailId');
    expect(recurringServicePeriodInvoiceLinkage).toContain('`invoice_charge_details.item_detail_id` remains the canonical recurring detail identity');
    expect(recurringServicePeriodInvoiceLinkage).toContain('## Lifecycle Effect');
    expect(recurringServicePeriodInvoiceLinkage).toContain('lifecycleState = billed');
    expect(recurringServicePeriodInvoiceLinkage).toContain('invoice_linkage_repair');
    expect(recurringServicePeriodInvoiceLinkage).toContain('shared/billingClients/recurringServicePeriodInvoiceLinkage.ts');
    expect(recurringServicePeriodInvoiceLinkage).toContain('server/migrations/20260318143000_add_invoice_linkage_to_recurring_service_periods.cjs');
    expect(persistedServicePeriodRecord).toContain('RECURRING_SERVICE_PERIOD_INVOICE_LINKAGE.md');
  });

  it('documents the persisted recurring service-period due-selection query contract and its runtime-cutover boundary', () => {
    expect(recurringServicePeriodDueSelection).toContain('# Recurring Service-Period Due Selection');
    expect(recurringServicePeriodDueSelection).toContain('## Query Inputs');
    expect(recurringServicePeriodDueSelection).toContain('resolved `scheduleKeys[]` scope');
    expect(recurringServicePeriodDueSelection).toContain('## Eligibility Rules');
    expect(recurringServicePeriodDueSelection).toContain('only `generated`, `edited`, and `locked` rows are eligible by default');
    expect(recurringServicePeriodDueSelection).toContain('rows with existing `invoiceLinkage` are excluded');
    expect(recurringServicePeriodDueSelection).toContain('## Ordering');
    expect(recurringServicePeriodDueSelection).toContain('shared/billingClients/recurringServicePeriodDueSelection.ts');
    expect(recurringServicePeriodDueSelection).toContain('`F256` is still the later pass');
  });

  it('documents persisted schedule parity comparison between legacy derived timing and materialized service-period schedules', () => {
    expect(recurringServicePeriodParityComparison).toContain('# Recurring Service-Period Parity Comparison');
    expect(recurringServicePeriodParityComparison).toContain('## Normalized Identity');
    expect(recurringServicePeriodParityComparison).toContain('`scheduleKey`');
    expect(recurringServicePeriodParityComparison).toContain('`periodKey`');
    expect(recurringServicePeriodParityComparison).toContain('shared/billingClients/recurringServicePeriodKeys.ts');
    expect(recurringServicePeriodParityComparison).toContain('## Drift Types');
    expect(recurringServicePeriodParityComparison).toContain('`missing_persisted_period`');
    expect(recurringServicePeriodParityComparison).toContain('`unexpected_persisted_period`');
    expect(recurringServicePeriodParityComparison).toContain('`invoice_window_mismatch`');
    expect(recurringServicePeriodParityComparison).toContain('shared/billingClients/recurringServicePeriodParity.ts');
  });

  it('T284: documents the persisted provenance model for generated, user-edited, regenerated, and repair rows', () => {
    expect(recurringServicePeriodProvenance).toContain('# Recurring Service-Period Provenance');
    expect(recurringServicePeriodProvenance).toContain('## Provenance Kinds');
    expect(recurringServicePeriodProvenance).toContain('| `generated` |');
    expect(recurringServicePeriodProvenance).toContain('| `user_edited` |');
    expect(recurringServicePeriodProvenance).toContain('| `regenerated` |');
    expect(recurringServicePeriodProvenance).toContain('| `repair` |');
    expect(recurringServicePeriodProvenance).toContain('## Field Requirements By Kind');
    expect(recurringServicePeriodProvenance).toContain('Generated provenance requires sourceRunKey');
    expect(recurringServicePeriodProvenance).toContain('`boundary_adjustment`');
    expect(recurringServicePeriodProvenance).toContain('`billing_schedule_changed`');
    expect(recurringServicePeriodProvenance).toContain('shared/billingClients/recurringServicePeriodProvenance.ts');
    expect(persistedServicePeriodRecord).toContain('RECURRING_SERVICE_PERIOD_PROVENANCE.md');
  });

  it('T285: documents the v1 generation horizon, replenishment threshold, and continuity policy for future persisted service periods', () => {
    expect(recurringServicePeriodGenerationHorizon).toContain('# Recurring Service-Period Generation Horizon');
    expect(recurringServicePeriodGenerationHorizon).toContain('target future coverage window: `180` days');
    expect(recurringServicePeriodGenerationHorizon).toContain('low-water replenishment threshold: `45` days');
    expect(recurringServicePeriodGenerationHorizon).toContain('initial materialization or backfill should keep generating');
    expect(recurringServicePeriodGenerationHorizon).toContain('steady-state maintenance should replenish');
    expect(recurringServicePeriodGenerationHorizon).toContain('## Continuity Rule');
    expect(recurringServicePeriodGenerationHorizon).toContain('`gap`');
    expect(recurringServicePeriodGenerationHorizon).toContain('`overlap`');
    expect(recurringServicePeriodGenerationHorizon).toContain('shared/billingClients/recurringServicePeriodGenerationHorizon.ts');
  });

  it('T288 and T289: documents regeneration of untouched future rows and explicit preservation of edited overrides', () => {
    expect(recurringServicePeriodRegeneration).toContain('# Recurring Service-Period Regeneration');
    expect(recurringServicePeriodRegeneration).toContain('untouched generated future rows may be refreshed');
    expect(recurringServicePeriodRegeneration).toContain('user-edited or repair-driven future rows must not be silently overwritten');
    expect(recurringServicePeriodRegeneration).toContain('by reusing the prior `periodKey` and incrementing `revision`');
    expect(recurringServicePeriodRegeneration).toContain('provenance.kind = user_edited');
    expect(recurringServicePeriodRegeneration).toContain('provenance.kind = repair');
    expect(recurringServicePeriodRegeneration).toContain('shared/billingClients/regenerateRecurringServicePeriods.ts');
  });

  it('T290: documents immutability for locked or billed service periods and the narrow corrective-flow boundary', () => {
    expect(recurringServicePeriodImmutability).toContain('# Recurring Service-Period Immutability');
    expect(recurringServicePeriodImmutability).toContain('locked or billed rows are immutable in place');
    expect(recurringServicePeriodImmutability).toContain('invoice_linkage_repair');
    expect(recurringServicePeriodImmutability).toContain('edit_boundaries');
    expect(recurringServicePeriodImmutability).toContain('shared/billingClients/recurringServicePeriodMutations.ts');
  });

  it('T250: the recurrence field source-of-truth matrix matches the authoritative storage model and compatibility seams', () => {
    expect(recurrenceStorageMatrix).toContain('# Recurrence Storage Matrix');
    expect(recurrenceStorageMatrix).toContain('`contract_lines.billing_timing`');
    expect(recurrenceStorageMatrix).toContain('`contract_template_lines.billing_timing`');
    expect(recurrenceStorageMatrix).toContain('`contract_line_presets.billing_timing`');
    expect(recurrenceStorageMatrix).toContain('`contract_template_line_terms.billing_timing` is legacy read compatibility only');
    expect(recurrenceStorageMatrix).toContain('`contract_template_line_fixed_config.enable_proration`');
    expect(recurrenceStorageMatrix).toContain('`contract_line_preset_fixed_config.enable_proration`');
    expect(recurrenceStorageMatrix).toContain('Readers may fall back for staged compatibility, but writes must target the authoritative storage surface');
  });

  it('T160: runbook covers parity checks, mixed-cadence troubleshooting, and rollback posture with executable commands', () => {
    expect(runbook).toContain('# Service-Period-First Billing Runbook');
    expect(runbook).toContain('## Parity Checks');
    expect(runbook).toContain('npx vitest run src/test/unit/billing/billingEngine.cleanupSource.test.ts --coverage.enabled false');
    expect(runbook).toContain('DB_PORT=57433 npx vitest run src/test/integration/billingInvoiceTiming.integration.test.ts -t "T171|T172|T173|T174" --coverage.enabled false');
    expect(runbook).toContain('RECURRING_BILLING_COMPARISON_MODE=legacy-vs-canonical');
    expect(runbook).toContain('## Mixed-Cadence Troubleshooting');
    expect(runbook).toContain('contract_lines.cadence_owner');
    expect(runbook).toContain('invoice_charge_details');
    expect(runbook).toContain('## Rollback Posture');
    expect(runbook).toContain('do not delete canonical `invoice_charge_details` rows');
    expect(runbook).toContain('do not force `billing_cycle_alignment` back into live execution');
  });

  it('T253: reader-first then writer and scheduler cutover stages stay explicit for coexistence safety', () => {
    expect(cutoverSequence).toContain('# Cutover Sequence');
    expect(cutoverSequence).toContain('## Reader-First Core Cutover');
    expect(cutoverSequence).toContain('### Stage A — Reader compatibility before writer cutover');
    expect(cutoverSequence).toContain('### Stage B — Writer cutover after reader compatibility');
    expect(cutoverSequence).toContain('### Stage C — Scheduler identity cutover after reader and writer stability');
    expect(cutoverSequence).toContain('### Stage D — Grouping and invoice-candidate policy cutover');
    expect(cutoverSequence).toContain('### Stage E — Contract-cadence tenant enablement');
  });

  it('T254: reporting, portal, and export cutover order stays explicit after the canonical invoice read-model lands', () => {
    expect(cutoverSequence).toContain('## Downstream Consumer Cutover');
    expect(cutoverSequence).toContain('### Portal and dashboard readers');
    expect(cutoverSequence).toContain('### Reporting families');
    expect(cutoverSequence).toContain('### Accounting export readers and adapters');
    expect(cutoverSequence).toContain('Export adapters are the last downstream step');
  });

  it('T255: rollback posture remains explicit while historical flat invoices and canonical detail-backed invoices coexist', () => {
    expect(cutoverSequence).toContain('## Rollback And Coexistence');
    expect(cutoverSequence).toContain('Historical flat invoices and canonical detail-backed invoices will remain queryable together for an extended period.');
    expect(cutoverSequence).toContain('must not delete canonical `invoice_charge_details`');
    expect(cutoverSequence).toContain('must not force contract-cadence identities back through fake `billingCycleId` bridges');
    expect(cutoverSequence).toContain('Keep dual-shape invoice schema support until product explicitly decides that historical flat readers can be removed.');
  });

  it('T148: runbook explains how to trace cadence-owner disputes and service-period mismatches through persisted metadata', () => {
    expect(runbook).toContain('## Cadence-Owner Dispute Investigation');
    expect(runbook).toContain('was the line stored as `client` cadence or `contract` cadence when the invoice was generated?');
    expect(runbook).toContain('cl.contract_line_id,');
    expect(runbook).toContain('left join invoice_charge_details icd');
    expect(runbook).toContain('## Service-Period Mismatch Investigation');
    expect(runbook).toContain('invoice headers remain the invoice-window grouping dates');
    expect(runbook).toContain('canonical recurring detail rows remain the authoritative recurring coverage dates for migrated recurring lines');
    expect(runbook).toContain('If the detail period is correct but the consumer output is wrong, investigate reader hydration, flattening, or export adapter logic.');
  });

  it('T256: projection-mismatch runbook stays explicit enough to diagnose header-versus-detail disagreements', () => {
    expect(runbook).toContain('## Projection Mismatch Investigation');
    expect(runbook).toContain('confirm whether the invoice charge has `invoice_charge_details` rows');
    expect(runbook).toContain('parent_service_period_start');
    expect(runbook).toContain('canonical_detail_start');
    expect(runbook).toContain('if `detail_period_count > 0`, canonical recurring detail periods remain authoritative');
  });

  it('T257: authoring-default drift runbook stays explicit enough to diagnose divergence across templates, presets, and live authoring paths', () => {
    expect(runbook).toContain('## Authoring-Default Drift Investigation');
    expect(runbook).toContain('contract wizard');
    expect(runbook).toContain('preset create or reuse');
    expect(runbook).toContain('template_billing_timing');
    expect(runbook).toContain('legacy compatibility fields may still exist, but they must not be the reason a live recurring line silently changes cadence or timing');
  });

  it('T170: feature-to-subsystem mapping stays explicit enough to trace implementation progress across all affected surfaces', () => {
    expect(featureSubsystemMap).toContain('# Feature-To-Subsystem Map');
    expect(featureSubsystemMap).toContain('## Tracking Discipline');
    expect(featureSubsystemMap).toContain('## Subsystem Bands');
    expect(featureSubsystemMap).toContain('Architecture, inventory, and parity scaffolding');
    expect(featureSubsystemMap).toContain('Invoice generation, persistence, and recurring billing runs');
    expect(featureSubsystemMap).toContain('Data model, repositories, APIs, and recurrence storage reconciliation');
    expect(featureSubsystemMap).toContain('Reporting, portal readers, and accounting/export consumers');
    expect(featureSubsystemMap).toContain('Materialized service-period ledger');
    expect(featureSubsystemMap).toContain('runtime billing and timing domain');
    expect(featureSubsystemMap).toContain('credits, prepayment, and negative-invoice flows');
  });

  it('T221: reporting-date-basis policy distinguishes billing overview and finance-reporting families explicitly', () => {
    expect(reportingDateBasis).toContain('# Reporting And Analytics Date-Basis Policy');
    expect(reportingDateBasis).toContain('| Billing overview and invoice summary surfaces |');
    expect(reportingDateBasis).toContain('invoice-window and invoice-header dates for operational state');
    expect(reportingDateBasis).toContain('| Financial analytics and collections-style aggregates |');
    expect(reportingDateBasis).toContain('invoices.created_at');
    expect(reportingDateBasis).toContain('transactions.created_at');
  });

  it('T222: contract revenue and expiration families use the documented date basis', () => {
    expect(reportingDateBasis).toContain('| Contract revenue reporting |');
    expect(reportingDateBasis).toContain('`invoice_charge_details.service_period_end` when canonical recurring detail rows exist');
    expect(reportingDateBasis).toContain('| Contract expiration and renewal-decision reporting |');
    expect(reportingDateBasis).toContain('`client_contracts.end_date` and renewal `decision_due_date`');
    expect(contractReportActionsSource).toContain('Contract revenue is the report family that intentionally pivots to');
  });

  it('T223: financial analytics remain explicitly invoice-date and transaction-date based when mixed cadence can diverge from coverage dates', () => {
    expect(reportingDateBasis).toContain('no recurring service-period fallback unless a later analytics plan explicitly redefines that metric');
    expect(reportingDateBasis).toContain('financial-operational surfaces keep their invoice-header or transaction-date basis');
    expect(financialServiceSource).toContain('Financial analytics intentionally stay on invoice / transaction document');
    expect(financialServiceSource).toContain('coverage-based metrics belong in recurring readers');
  });

  it('T230: portal and dashboard metrics are split by intended date basis instead of silently inheriting invoice-header assumptions', () => {
    expect(reportingDateBasis).toContain('Recent invoice activity is one of the portal surfaces');
    expect(portalDashboardSource).toContain('Recent invoice activity is one of the portal surfaces that is allowed to');
    expect(portalDashboardSource).toContain('Pending invoice counts remain financial-document / invoice-state');
  });
});
