import { serverOnlyAlias } from '../../scripts/lib/vitest-server-runtime.mjs';
import { defineConfig } from 'vitest/config';
import path from 'path';
import { exportedSourceAliases } from '../../scripts/lib/vitest-exported-source-aliases.mjs';

export default defineConfig({
  test: {
    // Required database suites execute in the workspace DB lane.
    exclude: ['**/node_modules/**', '**/*.db.test.?(c|m)[jt]s?(x)'],
    globals: true,
    environment: 'node',
    setupFiles: [path.resolve(__dirname, './vitest.setup.ts')],
    include: [
      'tests/**/*.test.ts',
      'tests/**/*.test.tsx',
      'src/adapters/accounting/exportCurrencyScaling.test.ts',
      'src/adapters/accounting/xeroAdapter.invoiceNumber.test.ts',
      'src/lib/invoice-template-ast/printSettings.test.ts',
      'src/lib/invoice-template-ast/previewSheet.test.ts',
      // Preview framing (sheet, guide, page caption) must never reach a PDF.
      'src/lib/invoice-template-ast/previewSeparation.test.ts',
      // And the caption it does draw speaks the reader's language, not the document's.
      'src/lib/invoice-template-ast/previewPageCaption.test.ts',
      'src/components/invoice-designer/preview/previewSheetScale.test.ts',
      // A page at 100% is wider than the pane it is read in, so it is dragged into view.
      'src/components/invoice-designer/preview/previewPan.test.ts',
      'src/components/invoice-designer/ast/workspaceAst.roundtrip.nodes.test.ts',
      'src/lib/invoice-template-ast/barcode/barcode.test.ts',
      'src/lib/invoice-template-ast/barcode/clientBundle.test.ts',
      'src/lib/document-templates/registry.test.ts',
      'src/lib/label-template-ast/**/*.test.ts',
      'src/lib/label-batch/**/*.test.ts',
      'src/components/invoice-designer/utils/documentKind.test.ts',
      'src/components/invoice-designer/fields/documentBindingCatalog.test.ts',
      'src/actions/projectBillingActions.contract.test.ts',
      'src/actions/invoiceEmailBrandLogo.contract.test.ts',
      // Scheduler and immediate invoice email authorization behavior.
      'src/actions/invoiceJobActions.sender.test.ts',
      'src/lib/prepaidBalanceAlerts.test.ts',
      'src/lib/hourBlockExpiration.test.ts',
      'src/lib/contractRecurringShape.test.ts',
      'src/lib/contractWizardBillingTiming.test.ts',
      'src/lib/taxRateApplicability.test.ts',
      'src/lib/currency/rateInput.test.ts',
      'src/lib/invoiceAdjustmentAllocation.test.ts',
      'src/lib/billing/compute/**/*.test.ts',
      'src/lib/billing/pricing/**/*.test.ts',
      'src/lib/billing/ticketFixedFeeWindow.test.ts',
      // Preview/generation consistency for scheduled recurring quantity/price
      // revisions — listed explicitly so this package's own `npm test` target
      // covers the stale-source comparison, not only the server-wide glob.
      'src/lib/billing/recurringPricingIdentity.test.ts',
      'src/lib/billing/__tests__/**/*.test.ts',
      'src/schemas/**/*.test.ts',
      'src/services/quoteAccessLinks.test.ts',
      'src/services/quoteAccessLinks.revoke.test.ts',
      'src/services/publicQuoteView.test.ts',
      'src/constants/billingQuoteValidity.test.ts',
      // Colocated suites for the document-preview tenant-branding seam. Most
      // src/ tests are reached only through server/vitest.config.ts (which globs
      // ../packages/**), but this package's own `npm test` target is a separate
      // CI job — listing them here keeps both invocations covering the seam
      // instead of silently reporting "No test files found".
      'src/actions/documentTemplateActions.worksheetPreview.test.ts',
      'src/actions/documentTemplateActions.labelQrContent.test.ts',
      'src/actions/documentTemplateActions.tenantBranding.test.ts',
      'src/actions/finalizeInvoice.authorization.test.ts',
      'src/actions/materialActions.readAuthorization.test.ts',
      'src/actions/billingSmallTenantScoped.contract.test.ts',
      'src/actions/qboItemImportActions.test.ts',
      'src/services/accountingSync/qboItemImportService.test.ts',
      'src/components/billing-dashboard/quotes/QuoteLineItemsEditor.cost.test.tsx',
      'src/actions/voidInvoiceActions.test.ts',
      'src/actions/documentTemplateActions.existingDocument.test.ts',
      'src/components/billing-dashboard/documents/DocumentTemplateEditor.existingDocument.test.tsx',
      // A standard layout is listed under its own name; only the "(Standard)" badge is translated.
      'src/components/billing-dashboard/documents/DocumentTemplatesPage.standardName.test.tsx',
      'src/components/billing-dashboard/LineItem.test.tsx',
      // Template services list: basis picker, and no live-line calls from its editor.
      'src/components/billing-dashboard/contract-lines/GenericContractLineServicesList.template.test.tsx',
      'src/components/billing-dashboard/ManualInvoices.expandedSave.test.tsx',
      'src/components/billing-dashboard/ManualInvoices.delegatedTaxLabel.test.tsx',
      'src/components/billing-dashboard/invoicing/DraftInvoiceAdjustmentsCard.authRecovery.test.tsx',
      'src/components/billing-dashboard/invoicing/InvoicePreviewPanel.test.tsx',
      'src/components/billing-dashboard/CreditApplicationUI.test.tsx',
      // Every surface that reads a document shows it as the pages it prints as.
      'src/components/billing-dashboard/TemplateRenderer.paginated.test.tsx',
      'src/components/billing-dashboard/quotes/QuotePreviewPanel.pages.test.tsx',
      'src/components/billing-dashboard/invoicing/DraftInvoiceDetailsCard.billingProfile.test.tsx',
      // Manual invoice total arithmetic must be selected by the billing
      // package's own test command as well as the server's monorepo glob.
      'src/components/billing-dashboard/manualInvoiceTotals.test.ts',
      // Catalog-price rollout reachability and the effective-date serialisation
      // regression — listed explicitly so this package's own `npm test` target
      // (the `nx affected -t test` lane) selects them, not only the server
      // coverage run that globs ../packages/**.
      'src/components/settings/billing/ServiceCatalogManager.rollout.contract.test.tsx',
      'src/components/settings/billing/DefaultTimeEntryServiceSettings.test.tsx',
      'src/components/settings/billing/ProductDocumentsSection.test.tsx',
      'src/components/settings/billing/CostRatesSettings.test.tsx',
      'src/components/settings/billing/DefaultPaymentTermsSettings.test.tsx',
      // The Billing → General tab reads the tenant settings once and shares the
      // result with its eight cards; listed here for the same reason as its
      // sibling card suites above.
      'src/components/settings/billing/DefaultBillingSettingsProvider.test.tsx',
      'src/components/settings/billing/QuickAddService.taxSelection.test.tsx',
      'src/components/settings/billing/PriceChangeRolloutDialog.contract.test.tsx',
      // Multi-select bulk actions on the catalog and product lists — listed for
      // the same reason as the suites above.
      'src/components/settings/billing/ServiceCatalogManager.bulkActions.contract.test.tsx',
      // Server-side search + filters on the Service Catalog list — listed for the
      // same reason as the suites above.
      'src/components/settings/billing/ServiceCatalogManager.search.contract.test.tsx',
      'src/components/settings/billing/ProductsManager.bulkActions.contract.test.tsx',
      'src/components/settings/billing/ProductsManager.printLabels.test.tsx',
      // Server-side sorting on both catalog lists — listed for the same reason as
      // the suites above.
      'src/components/settings/billing/catalogSorting.contract.test.tsx',
      'src/components/billing-dashboard/quotes/QuoteDocumentTemplateEditor.tenantBranding.test.tsx',
      'src/components/billing-dashboard/quotes/QuoteDocumentTemplateEditor.existingQuote.test.tsx',
      'src/components/invoice-designer/DesignerVisualWorkspace.test.tsx',
      // Totals-row presets are selected from the active document binding catalog
      // and export only render-model paths that catalog publishes.
      'src/components/invoice-designer/inspector/TotalsRowsEditorWidget.integration.test.tsx',
      'src/components/invoice-designer/preview/tenantBrandingOverlay.test.ts',
      // Tenant logo precedence on generated documents (Settings -> Branding
      // first, own-company client record second) — listed for the same reason
      // as the branding-seam suites above.
      'src/lib/adapters/tenantPartyAdapter.test.ts',
      'src/services/pdfGenerationService.tenantClientLogo.test.ts',
      // Server PDFs must embed the bundled Inter / JetBrains Mono rather than
      // whatever the image's fontconfig falls through to.
      'src/services/pdfFontEmbedding.e2e.test.ts',
      'src/lib/pdf-fonts/pdfFonts.drift.test.ts',
      // Behavioral coverage for realm-exact QBO mapping resolution — listed
      // explicitly for the same reason as the suites above.
      'src/services/accountingSync/realmScopedOperations.test.ts',
      'src/services/accountingSync/repairExceptionAssignments.test.ts',
      'src/services/accountingSync/syncNotificationService.test.ts',
      // Provider/organisation scoping of sync status and health, and the
      // resolved target's realm + Intuit environment that the invoice deep
      // link reads — listed for the same reason as the suites above.
      'src/actions/accountingSyncActions.org.test.ts',
      'src/actions/accountingSyncActions.disconnectScope.test.ts',
      'src/actions/accountingSyncActions.erroredOps.test.ts',
      'src/services/accountingSync/syncOperationsRepository.listErrored.test.ts',
      'src/components/billing-dashboard/invoicing/InvoicePreviewPanel.syncButton.test.tsx',
      'src/components/billing-dashboard/invoicing/InvoicePreviewPanel.acceptExternalTax.test.tsx',
      'src/components/billing-dashboard/invoicing/InvoiceHistorySection.taxChange.test.tsx',
      'src/components/billing-dashboard/invoicing/InvoicePreviewPanel.syncFailed.test.tsx',
      'src/components/invoices/InvoiceSyncColumnHeader.test.tsx',
      'src/services/invoiceService.deriveTaxTreatment.test.ts',
      'src/actions/resolveSyncTarget.test.ts',
      // Project billing-currency drift notices and cap re-pinning — listed for
      // the same reason as the suites above.
      'src/components/project-billing/projectBillingCurrency.test.tsx',
      // Ticket-level billed-time detail: snapshot aggregation, standard-template
      // bindings, and render parity — listed for the same reason as above.
      'src/lib/invoiceQuantity.test.ts',
      'src/lib/adapters/invoiceAdapters.test.ts',
      // The quote view model its by-location bands are built from — its sibling
      // adapters were already listed, this one was only reached by the
      // server-wide glob.
      'src/lib/adapters/quoteAdapters.test.ts',
      'src/lib/adapters/salesOrderAdapters.test.ts',
      'src/lib/sales-order-template-ast/standardTemplates.test.ts',
      'src/lib/invoice-template-ast/standardTemplates.test.ts',
      'src/lib/invoice-template-ast/standardTemplates.byTicket.test.ts',
      // Rich Terms & Conditions: write-path projection + designer richText
      // round-trip. Listed so this package's own `npm test` target covers them
      // alongside the server-wide glob.
      'src/lib/quoteTermsContent.test.ts',
      'src/components/invoice-designer/ast/workspaceAst.richText.test.ts',
      'src/components/invoice-designer/ast/workspaceAst.childRows.test.ts',
      'src/components/invoice-designer/inspector/widgets/BundleComponentRowsWidget.test.tsx',
      'src/components/invoice-designer/preview/sampleScenarios.bundles.test.ts',
      'src/components/billing-dashboard/contracts/template-wizard/steps/TemplateFixedFeeServicesStep.invoiceText.test.tsx',
      'src/components/invoice-designer/canvas/DesignCanvas.bundleRows.test.tsx',
      'src/components/billing-dashboard/quotes/QuoteForm.terms.test.tsx',
      // Multi-location quote editing (alga-2026-0002902): client-change
      // clearing, discount lines staying unsited, the remove-location
      // move/delete choice, and the create-from-template item override.
      'src/components/billing-dashboard/quotes/QuoteForm.locations.test.tsx',
      'src/components/billing-dashboard/quotes/QuoteLineItemsEditor.taxUnresolved.test.tsx',
      'src/components/billing-dashboard/quotes/quoteLineItemDraft.test.ts',
      'src/components/billing-dashboard/quotes/QuoteDecisionLine.test.tsx',
      'src/components/billing-dashboard/quotes/QuoteLineImage.test.tsx',
      'src/components/billing-dashboard/quotes/QuoteExternalSourceLine.test.tsx',
      // The quote page users open from the list (QuotesTab -> QuoteForm) for an imported quote.
      'src/components/billing-dashboard/quotes/QuotesTab.externalOrder.test.tsx',
      // Timezone-safe date-only rendering: the renderer and field formatting
      // share one UTC-pinned formatter — listed for the same reason as above.
      'src/lib/invoice-template-ast/fieldFormatting.test.ts',
      'src/lib/invoice-template-ast/childRows.test.ts',
      'src/lib/invoice-template-ast/bundleChildRows.test.ts',
      'src/lib/invoice-template-ast/standardTemplates.bundleQuantities.test.ts',
      'src/lib/invoice-template-ast/bundleRows.pdf.test.ts',
      // Forced page breaks only exist in a paginating engine, so this one also
      // prints with real Chromium and counts the pages it produced.
      'src/lib/invoice-template-ast/pageBreaks.pdf.test.ts',
      // The paginated preview is only true if it agrees with the printed pages:
      // this one draws both and compares them page for page.
      'src/lib/invoice-template-ast/previewPagination.pdf.test.ts',
      // Margins that repeat per page, and print scaling, likewise only exist on
      // paper: this one prints and measures where the ink landed.
      'src/lib/invoice-template-ast/printGeometry.pdf.test.ts',
      // Document pictures on paper: embedded, or left out without their alt text.
      'src/services/pdfDocumentImages.pdf.test.ts',
      'src/services/quoteProductPages.pdf.test.ts',
      'src/lib/invoiceBundleComponents/**/*.test.ts',
      'src/lib/invoice-template-ast/react-renderer.test.tsx',
      // Template value wording (alga-2026-0003138): the shared formatter, the author's
      // valueLabels map, and the standard quote template's Optional/Recurring columns.
      'src/lib/invoice-template-ast/valueFormatting.test.ts',
      'src/lib/invoice-template-ast/react-renderer.valueLabels.test.tsx',
      'src/lib/quote-template-ast/standardTemplates.optionalRecurring.test.ts',
      'src/components/invoice-designer/ast/workspaceAst.roundtrip.i18n.test.ts',
      'src/components/invoice-designer/inspector/widgets/ValueLabelsEditor.test.tsx',
      'src/lib/invoice-template-ast/server-render.inlineImages.test.ts',
      // The chunker has no route to the app, so a preview it paginates has to carry
      // its images inline or its pages disagree with the printed ones.
      'src/actions/templatePreviewImageInlining.test.ts',
      // Invoice discount render model (alga0002295): unformatted-field behaviour,
      // opt-in layout + back-compat renders, the derivation helper's call sites, and
      // the designer's catalog / Discount Row / preview-sample coverage.
      'src/lib/invoice-template-ast/react-renderer.unformattedField.test.tsx',
      'src/lib/invoice-template-ast/react-renderer.invoiceDiscount.test.tsx',
      'src/components/invoice-designer/ast/workspaceAst.discountRow.test.ts',
      'src/components/invoice-designer/fields/documentBindingCatalog.test.ts',
      'src/components/invoice-designer/preview/previewBindings.test.ts',
      'src/components/invoice-designer/utils/documentKind.test.ts',
      // Designer FIELDS-panel locale copy must match the field catalog in every locale.
      'src/components/invoice-designer/fields/fieldLocaleParity.test.ts',
      // A label class or field added to the contracts needs its name in every locale,
      // or a translated designer shows English beside its translated siblings.
      'src/components/billing-dashboard/documents/labelClassLocaleParity.test.ts',
      // Country-driven date shape: a document is dated the way its recipient
      // writes dates, whatever language it is written in.
      'src/lib/invoice-template-ast/fieldFormatting.country.test.ts',
      'src/lib/invoice-template-ast/react-renderer.country.test.tsx',
      'src/services/pdfGenerationService.renderCountry.test.ts',
      'src/services/pdfGenerationService.printSettings.test.ts',
      'src/services/pdfGenerationService.locale.test.ts',
      'src/services/pdfGenerationService.documentHtml.test.ts',
      // PDF document rendering must exercise the isolated Chromium policy, and
      // its existing print-settings tests must remain part of the package lane.
      'src/services/pdfGenerationService.ssrf.test.ts',
      // Per-seat unit-rate rendering on the template detail page and the
      // currency-neutral template review step — listed for the same reason as above.
      'src/components/billing-dashboard/contracts/ContractTemplateDetail.unitRate.test.tsx',
      'src/components/billing-dashboard/contracts/ContractTemplateDetail.hourlyTerms.test.tsx',
      'src/components/billing-dashboard/contracts/ContractTemplateDetail.manageServices.test.tsx',
      'src/components/billing-dashboard/contracts/template-wizard/steps/TemplateReviewContractStep.unitRate.test.tsx',
      // A $0 unit price is refused in the template wizard and in "Pricing by currency".
      'src/components/billing-dashboard/contracts/template-wizard/TemplateWizard.unitRateZero.test.tsx',
      'src/components/billing-dashboard/contracts/TemplatePricingSection.unitRateZero.test.tsx',
      // Contract-line service rates are stored in minor units; the services list
      // must not re-scale them. Listed for the same reason as above.
      'src/components/billing-dashboard/contract-lines/GenericContractLineServicesList.customRate.test.tsx',
      // Live contract-line adornments (preset picker, bucket overlay) follow the contract currency.
      'src/components/billing-dashboard/contracts/ContractLineCurrency.adornments.test.tsx',
      'src/components/billing-dashboard/contracts/ContractLineCurrency.inputs.test.tsx',
      // Hourly minimum/rounding must be stated wherever a line is created from.
      'src/components/billing-dashboard/ContractLineDialog.hourlyTerms.test.tsx',
      'src/components/billing-dashboard/contracts/ContractLinePresetPicker.hourlyTerms.test.tsx',
      'src/components/billing-dashboard/contracts/CreateCustomContractLineDialog.hourlyTerms.test.tsx',
      'src/components/billing-dashboard/contracts/wizard-steps/ReviewContractStep.hourlyTerms.test.tsx',
      'src/components/billing-dashboard/contracts/BucketPoolEditor.currency.test.tsx',
      // Wizard quantity input draft/commit behavior.
      'src/components/billing-dashboard/contracts/QuantityInput.test.tsx',
      'src/components/billing-dashboard/contracts/BillingTimingField.test.tsx',
      'src/components/billing-dashboard/contracts/wizard-steps/BillingTimingInheritance.test.tsx',
      'src/components/billing-dashboard/contracts/wizard-steps/ReviewContractStep.billingTiming.test.tsx',
      'src/components/billing-dashboard/contracts/wizard-steps/templateLineAmounts.test.ts',
      'src/components/billing-dashboard/contracts/wizard-steps/templatePickerOption.test.ts',
      'src/components/billing-dashboard/contracts/wizard-steps/TemplateLinesStep.fallback.test.tsx',
      'src/components/billing-dashboard/contracts/wizard-steps/TemplateLinesStep.clientCadence.test.tsx',
      // A client-cadence line cannot be authored with no client to follow.
      'src/components/billing-dashboard/contracts/CreateCustomContractLineDialog.unassignedClient.test.tsx',
      // A failed frequency audit must not read as "no mismatches".
      'src/components/billing-dashboard/contracts/ContractCadenceFrequencyAuditPanel.loadFailure.test.tsx',
      'src/components/billing-dashboard/contracts/wizard-steps/ContractCreatedConfirmation.test.tsx',
      'src/components/billing-dashboard/contracts/wizard-steps/TemplateLinesStep.hourlyTerms.test.tsx',
      'src/components/billing-dashboard/contracts/wizard-steps/HourlyServicesStep.hourlyTerms.test.tsx',
      'src/components/billing-dashboard/contracts/wizard-steps/ProductsStep.resumePricing.test.tsx',
      'src/components/billing-dashboard/service-configurations/HourlyServiceConfigPanel.hourlyTerms.test.tsx',
      'src/components/billing-dashboard/contracts/ContractWizard.templateErrors.test.tsx',
      // Template saves must stay valid upserts on Citus distributed tables.
      'src/models/templateSaveUpsert.citus.test.ts',
      'src/repositories/taxProviderDocumentUpsert.citus.test.ts',
      // Client AR must stay a single-shard, co-located join on Citus.
      'src/actions/billingProfileArActions.citus.test.ts',
      // Shared pure balance formula used by REST invoice reads and the client portal.
      'src/lib/balanceDue.test.ts',
      'src/lib/creditBalance.test.ts',
      'src/actions/contractSimulationActions.refusals.test.ts',
      // Pricing schedules: which line a schedule reprices, and the calendar
      // date it is stored under (a day early reprices a whole extra period).
      'src/components/billing-dashboard/contracts/PricingScheduleDialog.contract.test.tsx',
      'src/components/billing-dashboard/contracts/PricingSchedules.contract.test.tsx',
      'src/actions/contractPricingScheduleActions.customRate.test.ts',
      'src/actions/contractPricingScheduleActions.dates.test.ts',
    ],
    // Above vitest.setup.ts's 20s asyncUtilTimeout, so a stalled waitFor fails
    // as itself rather than as a test timeout.
    testTimeout: 30000,
    // Match testTimeout. The default hookTimeout is 10s, so a beforeAll doing
    // setup work had half the budget of a test doing the same work — which is
    // how hoisting a module compile out of a test made it fail sooner.
    hookTimeout: 30000,
    // Inline next-auth/@auth/core/next so vite transforms them and the next/server
    // alias below applies to next-auth's internal `import "next/server"`. Without it
    // the contract-wizard / automatic-invoices component suites render-crash on a
    // fresh CI install ("Cannot find module next/server"). Matches tickets.
    server: {
      deps: {
        inline: ['next-auth', '@auth/core', 'next'],
      },
    },
  },
  resolve: {
    alias: [
      serverOnlyAlias,
      // AlgaPay connection tests run the S1 simulator in-process (emulator packages are not linked/built).
      {
        find: /^@alga-psa\/emulator-host$/,
        replacement: path.resolve(__dirname, '../emulators/host/src/index.ts'),
      },
      {
        find: /^@alga-psa\/core\/net\/safeFetch$/,
        replacement: path.resolve(__dirname, '../core/src/lib/net/safeFetch.ts'),
      },
      { find: /^next\/server$/, replacement: path.resolve(__dirname, '../../node_modules/next/server.js') },
      {
        find: /^@alga-psa\/billing\/(.*)$/,
        replacement: `${path.resolve(__dirname, './src')}/$1`,
      },
      {
        find: /^@alga-psa\/ui\/(.*)$/,
        replacement: `${path.resolve(__dirname, '../ui/src')}/$1`,
      },
      {
        find: /^@alga-psa\/shared\/(.*)$/,
        replacement: `${path.resolve(__dirname, '../../shared')}/$1`,
      },
      {
        find: /^@alga-psa\/workflow-streams$/,
        replacement: `${path.resolve(__dirname, '../workflow-streams/src/streams/index.ts')}`,
      },
      {
        find: /^@alga-psa\/workflow-streams\/(.*)$/,
        replacement: `${path.resolve(__dirname, '../workflow-streams/src/streams/$1')}`,
      },
      // @alga-psa/workflows lives under ee/packages, so the generic
      // @alga-psa/<pkg> -> packages/<pkg>/src rules at the bottom of this list
      // resolve it to a directory that does not exist. Mirror
      // server/vitest.config.ts and point at the real tree, otherwise any suite
      // reaching the designer field catalog fails to transform.
      {
        find: /^@alga-psa\/workflows$/,
        replacement: path.resolve(__dirname, '../../ee/packages/workflows/src/index.ts'),
      },
      {
        find: /^@alga-psa\/workflows\/(.*)$/,
        replacement: `${path.resolve(__dirname, '../../ee/packages/workflows/src')}/$1`,
      },
      ...exportedSourceAliases('@alga-psa/core', path.resolve(__dirname, '../core')),
      {
        find: /^@alga-psa\/core\/fileNames$/,
        replacement: `${path.resolve(__dirname, '../core/src/lib/fileNames.ts')}`,
      },
      {
        find: /^@alga-psa\/core\/rendering\/(.*)$/,
        replacement: `${path.resolve(__dirname, '../core/src/lib/rendering')}/$1.ts`,
      },
      {
        find: /^@alga-psa\/core\/net\/(.*)$/,
        replacement: `${path.resolve(__dirname, '../core/src/lib/net')}/$1.ts`,
      },
      {
        find: /^@alga-psa\/core\/logger$/,
        replacement: `${path.resolve(__dirname, '../core/src/lib/logger.ts')}`,
      },
      // Same shape as the logger rule: `./capability` is exported from
      // src/lib, while its server/testing subpaths live under src/capability.
      // Reached through @alga-psa/ui's hooks barrel (useCapability).
      {
        find: /^@alga-psa\/core\/capability$/,
        replacement: path.resolve(__dirname, '../core/src/lib/capability.ts'),
      },
      {
        find: /^@alga-psa\/core\/capability\/(server|testing)$/,
        replacement: `${path.resolve(__dirname, '../core/src/capability')}/$1.ts`,
      },
      // Same shape as the logger rule: core's i18n exports sit under src/lib, so
      // the generic @alga-psa/<pkg>/<path> rule below misses them. Reached here
      // through @alga-psa/ui's date formatter.
      {
        find: /^@alga-psa\/core\/i18n\/(.*)$/,
        replacement: `${path.resolve(__dirname, '../core/src/lib/i18n')}/$1`,
      },
      // Published @alga-psa/db subpaths come from its exports map (most live under src/lib).
      ...exportedSourceAliases('@alga-psa/db', path.resolve(__dirname, '../db')),
      {
        find: /^@alga-psa\/auth\/sso\/entry$/,
        replacement: path.resolve(__dirname, '../auth/src/components/SsoProviderButtons.tsx'),
      },
      {
        find: /^@alga-psa\/auth\/(session|rbac|withAuth|apiAuth|nextAuthOptions|getCurrentUser)$/,
        replacement: `${path.resolve(__dirname, '../auth/src/lib')}/$1.ts`,
      },
      {
        find: /^@alga-psa\/auth\/types\/next-auth$/,
        replacement: path.resolve(__dirname, '../auth/src/types/next-auth.ts'),
      },
      {
        find: /^@alga-psa\/product-extension-actions$/,
        replacement: path.resolve(__dirname, '../product-extension-actions/oss/entry.ts'),
      },
      {
        find: /^@product\/service-principals\/entry$/,
        replacement: path.resolve(__dirname, '../product-service-principals/oss/entry.ts'),
      },
      {
        find: /^@enterprise$/,
        replacement: path.resolve(__dirname, '../ee/src/index.ts'),
      },
      {
        find: /^@enterprise\/(.*)$/,
        replacement: `${path.resolve(__dirname, '../ee/src')}/$1`,
      },
      {
        find: /^@alga-psa\/([^/]+)\/(.*)$/,
        replacement: `${path.resolve(__dirname, '..')}/$1/src/$2`,
      },
      {
        find: /^@alga-psa\/([^/]+)$/,
        replacement: `${path.resolve(__dirname, '..')}/$1/src`,
      },
      {
        find: '@shared',
        replacement: path.resolve(__dirname, '../../shared'),
      },
      {
        find: '@alga-psa/event-bus',
        replacement: path.resolve(__dirname, '../event-bus/src'),
      },
      {
        find: '@alga-psa/types',
        replacement: path.resolve(__dirname, '../types/src'),
      },
    ],
  },
});
