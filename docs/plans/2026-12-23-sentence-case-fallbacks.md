# Label may be the wrong one

[Card 12 of the page chrome series](./2026-12-19-page-chrome-consolidation.md#after-card-12)
reviewed 403 findings and the custom page-size option. This record preserves
every original fallback, including punctuation and case differences.
Locations refer to `e3dd9cb563` before the edits. Repeated locations are
separate branches of the same call. The label column records the original
English, including both forms of counted labels.

## Held for the operator (resolved in card 13)

The asset title names a component. The asset and contact descriptions
describe implementation details. The two event filters contain example
identifiers. The operator approved the code wording for all six keys on
23 December. All seven calls now match the English labels, including
“Asset workspace”. The nine translations use the same meaning. The table
keeps the original values for reference.

| File and line | Namespace and key | Old code text | English label |
|---|---|---|---|
| `packages/assets/src/components/AssetDashboardClient.tsx:1732` | `msp/assets:assetDashboardClient.title` | `Asset Workspace` | `Asset Dashboard Client` |
| `packages/assets/src/components/AssetDashboardClient.tsx:1734` | `msp/assets:assetDashboardClient.description` | `Operate at scale with filters, saved views, and bulk actions.` | `Main asset list page with filters, table and grid views, bulk actions, and drawer flows` |
| `packages/clients/src/components/contacts/ContactPhoneNumbersEditor.tsx:791` | `msp/contacts:contactPhoneNumbersEditor.description` | `Add one or more phone numbers and choose exactly one default.` | `Phone number editor with type management, validation, defaults, and extension support` |
| `packages/clients/src/components/contacts/ContactPortalTab.tsx:781` | `msp/contacts:contactPortalTab.description` | `Manage client portal access and permissions for this contact` | `Client portal access management for a contact, including invitations and role updates` |
| `packages/clients/src/components/contacts/ContactPortalTab.tsx:808` | `msp/contacts:contactPortalTab.description` | `Manage client portal access and permissions for this contact` | `Client portal access management for a contact, including invitations and role updates` |
| `ee/server/src/components/workflow-designer/WorkflowEventList.tsx:486` | `msp/workflows:eventList.filters.eventNamePlaceholder` | `Event name…` | `workflow.event` |
| `ee/server/src/components/workflow-designer/WorkflowEventList.tsx:494` | `msp/workflows:eventList.filters.correlationKeyPlaceholder` | `Correlation key…` | `corr-123` |

## Shared smart search

These four calls take their namespace from the screen. The first label is
for projects and the second for tickets. The shared fallback stays generic.

| File and line | Namespace and key | Old code text | English label |
|---|---|---|---|
| `ee/server/src/components/smartSearch/SmartSearchResults.tsx:284` | `features/projects or features/tickets:smartSearch.scoring` | `Scored {{scored}} of {{total}}` | `Scored {{scored}} of {{total}} projects`<br>`Scored {{scored}} of {{total}} tickets` |
| `ee/server/src/components/smartSearch/SmartSearchResults.tsx:286` | `features/projects or features/tickets:smartSearch.summary` | `Scored {{total}} · {{strong}} strong · {{possible}} possible` | `Scored {{total}} projects · {{strong}} strong · {{possible}} possible`<br>`Scored {{total}} tickets · {{strong}} strong · {{possible}} possible` |
| `ee/server/src/components/smartSearch/SmartSearchResults.tsx:292` | `features/projects or features/tickets:smartSearch.cancelled` | `Search cancelled after {{scored}} of {{total}}` | `Search cancelled after {{scored}} of {{total}} projects`<br>`Search cancelled after {{scored}} of {{total}} tickets` |
| `ee/server/src/components/smartSearch/SmartSearchResults.tsx:341` | `features/projects or features/tickets:smartSearch.failedCount` | `{{count}} could not be scored` | `{{count}} projects could not be scored`<br>`{{count}} tickets could not be scored` |

## Differences to review first

The inventory bill reference says RMA. Some access messages describe a
different audience or permission, and user deactivation shares a deletion
message. Credit transfer guidance differs about currency conversion.
The Xero and QuickBooks CSV introductions appear reversed. These calls
now copy their labels. For draft quotes alone the label changed to match
the existing `quoteId` argument in all languages.

| File and line | Namespace and key | Old code text | English label |
|---|---|---|---|
| `packages/inventory/src/components/dashboard/AttentionStream.tsx:253` | `features/inventory:dashboard.attention.refFallback` | `bill` | `RMA` |
| `server/src/components/co-managed/CoManagedTicketHandbackComposer.tsx:99` | `msp/licensing:coManaged.ticket.noteAudience` | `This note is visible to the customer.` | `Visible to authorized IT staff in both organizations. This note is not sent to requesters.` |
| `server/src/components/co-managed/CoManagedPolicyEditors.tsx:121` | `msp/licensing:coManaged.policy.permissionDenied` | `Your role does not include permission to change co-managed access.` | `Your role does not include permission to view co-managed access. Ask an administrator for the co-management read permission.` |
| `packages/client-portal/src/components/settings/UserManagementSettings.tsx:333` | `client-portal:clientSettings.users.deleteError` | `Failed to prepare user deactivation` | `Failed to delete user` |
| `packages/client-portal/src/components/settings/UserManagementSettings.tsx:398` | `client-portal:clientSettings.users.deleteError` | `Failed to deactivate user` | `Failed to delete user` |
| `packages/client-portal/src/components/settings/UserManagementSettings.tsx:245` | `client-portal:clientSettings.users.deleteError` | `Failed to validate user deletion` | `Failed to delete user` |
| `packages/billing/src/components/credits/TransferCreditDialog.tsx:129` | `msp/credits:transferDialog.hints.currencyMismatch` | `Target client uses {{currency}}; credits can only be transferred to a {{sourceCurrency}} client.` | `The selected client uses a different currency; conversion may apply.` |
| `packages/billing/src/components/credits/TransferCreditDialog.tsx:128` | `msp/credits:transferDialog.hints.currencyMatch` | `Target client currency: {{currency}}` | `The selected client uses the same currency.` |
| `packages/integrations/src/components/settings/integrations/QboIntegrationSettings.tsx:402` | `msp/integrations:integrations.qbo.settings.csvAvailablePrefix` | `If you prefer a manual workflow, keep using` | `Prefer a file-based workflow?` |
| `packages/integrations/src/components/settings/integrations/XeroIntegrationSettings.tsx:828` | `msp/integrations:integrations.xero.settings.csvAvailablePrefix` | `Prefer a file-based workflow?` | `If you prefer a manual workflow, keep using` |
| `packages/billing/src/components/billing-dashboard/invoicing/InvoicePreviewDrawerContent.tsx:75` | `msp/invoicing:invoicePreview.errors.loadFailed` | `Unable to load invoice.` | `Failed to load preview: {{message}}` |
| `packages/assets/src/components/groups/AssetGroupDrawer.tsx:124` | `msp/assets:errors.permissions.readAssets` | `You do not have permission to view this group.` | `Permission denied: Cannot read assets` |
| `packages/auth/src/components/settings/security/SessionManagement.tsx:182` | `common:sessionManagement.description` | `Manage your active sessions and logout from other devices` | `Manage your active login sessions across all devices (max 5 sessions)` |
| `server/src/components/layout/StopwatchHeaderIndicator.tsx:76` | `msp/core:header.stopwatch.untitled` | `Stopwatch` | `Untitled` |
| `server/src/app/auth/password-reset/set-new-password/SetNewPasswordClient.tsx:178` | `msp/auth:passwordReset.confirmation.logoAlt` | `Client logo` | `Logo` |
| `server/src/app/auth/password-reset/set-new-password/SetNewPasswordClient.tsx:185` | `msp/auth:passwordReset.confirmation.logoAlt` | `Client logo` | `Logo` |
| `server/src/app/auth/password-reset/set-new-password/SetNewPasswordClient.tsx:194` | `msp/auth:passwordReset.confirmation.logoAlt` | `Client logo` | `Logo` |
| `packages/client-portal/src/components/billing/QuotesTab.tsx:77` | `client-portal:billing.quotes.draftQuote` | `Draft {{quoteId}}` | `Draft {{count}}` |

## Other aligned defaults

The reporting jobs use `msp/reports` and the billing export uses `msp/billing`.
All locales supply the labels. The document grid uses either
`common:documents.pagination.perPage` or `features/documents:pagination.perPage`,
which agree in each language.

### `packages/billing`

| File and line | Namespace and key | Old code text | English label |
|---|---|---|---|
| `packages/billing/src/components/billing-dashboard/AutomaticInvoices.tsx:2397` | `msp/invoicing:common.actions.retry` | `Retry` | `Try again` |
| `packages/billing/src/components/billing-dashboard/AutomaticInvoices.tsx:2625` | `msp/invoicing:automaticInvoices.ready.dateRange` | `Service period start date range` | `Invoice window` |
| `packages/billing/src/components/billing-dashboard/AutomaticInvoices.tsx:4133` | `msp/invoicing:automaticInvoices.monthEndClose.title` | `Close this period at month end?` | `Close {{servicePeriod}} at month end?` |
| `packages/billing/src/components/billing-dashboard/ManualInvoices.tsx:247` | `msp/invoicing:manualInvoices.automatedItems.title` | `Generated line items` | `Automated line items` |
| `packages/billing/src/components/billing-dashboard/ManualInvoices.tsx:1252` | `msp/invoicing:manualInvoices.partialPeriod.overlapConfirm` | `A companion contract-change adjustment now overlaps this partial-period change. Save both adjustments?` | `An automatic contract change adjustment already overlaps this period. Add this separate manual adjustment anyway?` |
| `packages/billing/src/components/billing-dashboard/ManualInvoices.tsx:1647` | `msp/invoicing:manualInvoices.description` | `Use manual invoices for one-off or adjustment lines. They coexist with recurring invoices without redefining recurring service periods.` | `Create a manual invoice and optionally include automated recurring items.` |
| `packages/billing/src/components/billing-dashboard/ManualInvoices.tsx:1723` | `msp/invoicing:draftInvoiceAdjustments.sessionExpired` | `Your session expired while loading invoice details. Your current edits remain here. Sign in again, then retry loading.` | `Your session expired while loading invoice adjustments. Sign in again, then retry loading this invoice.` |
| `packages/billing/src/components/billing-dashboard/contract-lines/GenericContractLineServicesList.tsx:199` | `msp/contract-lines:services.generic.errors.enterRateForService` | `Please enter a rate for "{{serviceName}}" (no usable {{currency}} catalog rate configured)` | `Please enter a rate for "{{serviceName}}" (no {{currency}} price configured)` |
| `packages/billing/src/components/billing-dashboard/contract-lines/GenericContractLineServicesList.tsx:541` | `msp/contract-lines:services.generic.serviceToAdd.noCurrencyPrice` | `No usable {{currency}} catalog rate` | `No {{currency}} price` |
| `packages/billing/src/components/billing-dashboard/contracts/BucketPoolEditor.tsx:352` | `msp/contracts:bucketPools.errors.invalidAfterHoursRule` | `Enter a multiplier greater than zero and select a business hours schedule.` | `Enter a valid after-hours rule.` |
| `packages/billing/src/components/billing-dashboard/contracts/BucketPoolEditor.tsx:417` | `msp/contracts:bucketPools.errors.scheduleRequired` | `Create a business hours schedule in settings before enabling this rule.` | `Select a business hours schedule before applying this rule.` |
| `packages/billing/src/components/billing-dashboard/contracts/BucketPoolEditor.tsx:510` | `msp/contracts:bucketPools.labels.multiplier` | `Multiplier` | `×` |
| `packages/billing/src/components/billing-dashboard/contracts/BucketPoolEditor.tsx:596` | `msp/contracts:bucketPools.actions.addPool` | `New bucket pool` | `Add pool` |
| `packages/billing/src/components/billing-dashboard/contracts/BucketPoolEditor.tsx:700` | `msp/contracts:bucketPools.errors.scheduleRequired` | `Create a business hours schedule in settings before enabling this rule.` | `Select a business hours schedule before applying this rule.` |
| `packages/billing/src/components/billing-dashboard/contracts/ContractDiscounts.tsx:490` | `msp/contracts:contractDiscounts.dialog.contractAttachmentLineScopeLocked` | `This discount is attached to this client contract. To make it line-scoped, detach it and create a line-scoped attachment.` | `This discount is attached to this client contract. To make it line-scoped, detach it and create a line-scoped discount.` |
| `packages/billing/src/components/billing-dashboard/contracts/ContractDiscounts.tsx:543` | `msp/contracts:contractDiscounts.fields.linePlaceholder` | `Select a contract line` | `Optional: keep this discount line-scoped` |
| `packages/billing/src/components/billing-dashboard/contracts/ContractHeader.tsx:73` | `msp/contracts:common.notAvailable` | `—` | `-` |
| `packages/billing/src/components/billing-dashboard/contracts/ContractLines.tsx:2159` | `msp/contracts:contractLines.configuration.billedEditExplanation` | `After a line has billed, invoice text and line dates remain editable. Dates cannot exclude service periods already billed or claimed; rates and quantities use prospective changes.` | `After a line has billed, invoice text and line dates remain editable. Start and end dates cannot exclude service periods already billed or claimed; rates and quantities use prospective changes.` |
| `packages/billing/src/components/billing-dashboard/contracts/TemplateDefaultDiscountsPanel.tsx:141` | `msp/contracts:contractDiscounts.scopes.contract` | `Contract-wide` | `This contract` |
| `packages/billing/src/components/billing-dashboard/contracts/TemplateDefaultDiscountsPanel.tsx:141` | `msp/contracts:contractDiscounts.scopes.line` | `Contract line` | `A contract line` |
| `packages/billing/src/components/billing-dashboard/contracts/TemplateDefaultDiscountsPanel.tsx:141` | `msp/contracts:contractDiscounts.scopes.service` | `Service` | `A service` |
| `packages/billing/src/components/billing-dashboard/contracts/template-wizard/steps/TemplateFixedFeeServicesStep.tsx:434` | `msp/contracts:templateFixed.help.unitRateOptional` | `Optional. The unit rate is in the template's base currency. Leave it empty to use this service's catalog price in that currency.` | `Optional. Leave the unit rate empty to use this service's catalog price in the client's currency when a contract is created.` |
| `packages/billing/src/components/billing-dashboard/contracts/template-wizard/steps/TemplateHourlyServicesStep.tsx:149` | `msp/contracts:templateHourly.info.description` | `These services are billed based on actual time tracked. Each time entry will be multiplied by the service's hourly rate to calculate the invoice amount.` | `These services are billed based on actual time tracked. Each time entry is multiplied by the service's hourly rate to calculate the invoice amount.` |
| `packages/billing/src/components/billing-dashboard/contracts/wizard-steps/BucketPoolDraftEditor.tsx:259` | `msp/contracts:bucketPools.errors.scheduleLoadFailed` | `Business hours schedules could not be loaded. Try again before enabling this rule.` | `Unable to load business hours schedules.` |
| `packages/billing/src/components/billing-dashboard/contracts/wizard-steps/BucketPoolDraftEditor.tsx:260` | `msp/contracts:bucketPools.errors.scheduleRequired` | `Create a business hours schedule in settings before enabling this rule.` | `Select a business hours schedule before applying this rule.` |
| `packages/billing/src/components/billing-dashboard/contracts/wizard-steps/BucketPoolDraftEditor.tsx:332` | `msp/contracts:bucketPools.labels.noServicesOnLine` | `Add an hourly service to this contract line before choosing pool members.` | `Add a service to this contract line before creating a bucket pool.` |
| `packages/billing/src/components/billing-dashboard/contracts/wizard-steps/BucketPoolDraftEditor.tsx:354` | `msp/contracts:bucketPools.labels.burnMultiplier` | `Burn multiplier (×)` | `Burn multiplier` |
| `packages/billing/src/components/billing-dashboard/contracts/wizard-steps/BucketPoolDraftEditor.tsx:451` | `msp/contracts:bucketPools.actions.addPool` | `New bucket pool` | `Add pool` |
| `packages/billing/src/components/billing-dashboard/contracts/wizard-steps/BucketPoolDraftEditor.tsx:501` | `msp/contracts:bucketPools.labels.noServicesOnLine` | `Add an hourly service to this contract line before choosing pool members.` | `Add a service to this contract line before creating a bucket pool.` |
| `packages/billing/src/components/billing-dashboard/contracts/wizard-steps/BucketPoolDraftEditor.tsx:520` | `msp/contracts:bucketPools.labels.burnMultiplier` | `Burn multiplier (×)` | `Burn multiplier` |
| `packages/billing/src/components/billing-dashboard/contracts/wizard-steps/BucketPoolDraftEditor.tsx:562` | `msp/contracts:bucketPools.errors.scheduleLoadFailed` | `Business hours schedules could not be loaded. Try again before enabling this rule.` | `Unable to load business hours schedules.` |
| `packages/billing/src/components/billing-dashboard/contracts/wizard-steps/BucketPoolDraftEditor.tsx:563` | `msp/contracts:bucketPools.errors.scheduleRequired` | `Create a business hours schedule in settings before enabling this rule.` | `Select a business hours schedule before applying this rule.` |
| `packages/billing/src/components/billing-dashboard/contracts/wizard-steps/TemplateLinesStep.tsx:326` | `msp/contracts:wizardTemplateLines.bucketPools` | `{{count}} bucket pool(s) copied from the template` | `{{count}} bucket pool copied from the template`<br>`{{count}} bucket pools copied from the template` |
| `packages/billing/src/components/billing-dashboard/invoicing/FinalizedTab.tsx:708` | `msp/invoicing:finalizedTab.empty.description` | `Finalized invoices will appear here once you've approved and finalized your drafts.` | `Finalize draft invoices to see them here.` |
| `packages/billing/src/components/billing-dashboard/invoicing/SendInvoiceEmailDialog.tsx:213` | `msp/invoicing:sendEmail.actions.scheduling` | `Scheduling invoice email...` | `Scheduling...` |
| `packages/billing/src/components/billing-dashboard/invoicing/SendInvoiceEmailDialog.tsx:323` | `msp/invoicing:sendEmail.fields.useDefault` | `Use default` | `Use default sender` |
| `packages/billing/src/components/billing-dashboard/quotes/QuoteDetail.tsx:130` | `msp/quotes:quoteDetail.labels.phase` | `Phase` | `Phase: {{phase}}` |
| `packages/billing/src/components/billing-dashboard/quotes/QuoteForm.tsx:1545` | `msp/quotes:common.actions.submitForApproval` | `Request approval` | `Submit for approval` |
| `packages/billing/src/components/billing-dashboard/quotes/QuoteForm.tsx:2083` | `msp/quotes:quoteForm.fields.createFromTemplate` | `+ From template` | `Create from template` |
| `packages/billing/src/components/billing-dashboard/quotes/QuoteForm.tsx:2191` | `msp/quotes:quoteForm.moreDetails.subtitle` | `PO number, PDF layout` | `PO number, opportunity, PDF layout` |
| `packages/billing/src/components/billing-dashboard/quotes/QuoteForm.tsx:2347` | `msp/quotes:common.actions.submitForApproval` | `Request approval` | `Submit for approval` |
| `packages/billing/src/components/billing-dashboard/quotes/QuoteForm.tsx:2356` | `msp/quotes:common.labels.quoteLayout` | `Document layout` | `Quote layout` |
| `packages/billing/src/components/billing-dashboard/quotes/QuoteForm.tsx:2413` | `msp/quotes:quoteForm.dialogs.send.useDefault` | `Use default` | `Use default sender` |
| `packages/billing/src/components/billing-dashboard/quotes/QuoteSendDialog.tsx:152` | `msp/quotes:quoteForm.dialogs.send.useDefault` | `Use default` | `Use default sender` |
| `packages/billing/src/components/billing-dashboard/quotes/QuotesTab.tsx:528` | `msp/quotes:quoteDetail.errors.revise` | `Failed to create quote revision.` | `Failed to create quote revision` |
| `packages/billing/src/components/billing-dashboard/quotes/QuotesTab.tsx:736` | `msp/quotes:quotesTab.dialogs.delete.description` | `Are you sure you want to delete this quote? This action cannot be undone.` | `This action cannot be undone.` |
| `packages/billing/src/components/billing-dashboard/reports/ProfitabilityReport.tsx:137` | `msp/reports:units.dash` | `-` | `—` |
| `packages/billing/src/components/billing-dashboard/reports/ProfitabilityReport.tsx:146` | `msp/reports:units.dash` | `-` | `—` |
| `packages/billing/src/components/credits/ExpireCreditDialog.tsx:98` | `msp/credits:expireDialog.reasonPlaceholder` | `Why are you expiring this credit?` | `Explain why this credit is being expired...` |
| `packages/billing/src/components/hour-blocks/HourBlocksSection.tsx:207` | `msp/hour-blocks:detail.sourceInvoice` | `Invoice` | `Source invoice` |
| `packages/billing/src/components/hour-blocks/HourBlocksSection.tsx:216` | `msp/hour-blocks:detail.sourceInvoice` | `Invoice` | `Source invoice` |
| `packages/billing/src/components/hour-blocks/SellHourBlockDialog.tsx:248` | `msp/hour-blocks:sell.rateLabel` | `Rate per hour` | `Rate per hour ({{currency}})` |
| `packages/billing/src/components/project-billing/ScheduleEntryDialog.tsx:123` | `features/projects:billing.entry.errorPercentage` | `Enter a percentage greater than zero and no more than 100` | `Enter a percentage between 0 and 100` |
| `packages/billing/src/components/project-billing/ScheduleEntryDialog.tsx:342` | `features/projects:billing.entry.requiresPaymentBeforeWorkHint` | `Shows technicians a warning until the linked invoice is paid. Work is not blocked.` | `Show a warning to technicians until the linked invoice is paid. This warning does not block work.` |
| `packages/billing/src/components/settings/billing/QuickAddService.tsx:290` | `msp/billing-settings:quickAddService.validation.unitOfMeasureRequired` | `Usage services require a unit.` | `Unit of measure is required` |
| `packages/billing/src/components/settings/tax/CatalogTaxRateBackfill.tsx:52` | `msp/billing-settings:tax.backfill.errors.preview` | `Failed to load the backfill preview.` | `Failed to preview catalog items.` |
| `packages/billing/src/components/settings/tax/CatalogTaxRateBackfill.tsx:92` | `msp/billing-settings:tax.backfill.toast.applied` | `Applied the default tax rate to {{changed}} item(s); {{skipped}} skipped.` | `Default tax rate applied to selected items.` |
| `packages/billing/src/components/settings/tax/CatalogTaxRateBackfill.tsx:123` | `msp/billing-settings:tax.backfill.actions.apply` | `Apply to selected` | `Apply selected` |
| `packages/billing/src/components/settings/tax/CatalogTaxRateBackfill.tsx:133` | `msp/billing-settings:tax.backfill.title` | `Apply default to existing products and services` | `Apply default to existing catalog items` |
| `packages/billing/src/components/settings/tax/CatalogTaxRateBackfill.tsx:138` | `msp/billing-settings:tax.backfill.description` | `Fill the tax rate on existing products and services that currently have none. This changes future billing taxability and does not rewrite issued invoices.` | `Preview products and services that currently have no tax rate.` |
| `packages/billing/src/components/settings/tax/CatalogTaxRateBackfill.tsx:144` | `msp/billing-settings:tax.backfill.actions.preview` | `Preview affected items…` | `Preview existing items` |
| `packages/billing/src/components/settings/tax/CatalogTaxRateBackfill.tsx:152` | `msp/billing-settings:tax.backfill.dialog.title` | `Apply default tax rate to existing items` | `Apply default tax rate` |
| `packages/billing/src/components/settings/tax/CatalogTaxRateBackfill.tsx:159` | `msp/billing-settings:tax.backfill.loading` | `Loading affected items...` | `Loading preview...` |
| `packages/billing/src/components/settings/tax/CatalogTaxRateBackfill.tsx:169` | `msp/billing-settings:tax.backfill.empty` | `No products or services currently have an unset tax rate.` | `No eligible products or services found.` |
| `packages/billing/src/components/settings/tax/CatalogTaxRateBackfill.tsx:179` | `msp/billing-settings:tax.backfill.warning` | `A NULL tax rate may mean intentionally non-taxable, not just unset. Review the list and clear any item you want to leave alone.` | `This changes future billing taxability and does not rewrite issued invoices.` |
| `packages/billing/src/components/settings/tax/CatalogTaxRateBackfill.tsx:185` | `msp/billing-settings:tax.backfill.target` | `Target default: {{rate}}` | `Target rate: {{rate}}` |
| `packages/billing/src/components/settings/tax/CatalogTaxRateBackfill.tsx:191` | `msp/billing-settings:tax.backfill.count` | `{{selected}} of {{total}} item(s) selected.` | `{{count}} eligible item(s)` |
| `packages/billing/src/components/settings/tax/DefaultTaxRateSettings.tsx:57` | `msp/billing-settings:tax.defaultRate.errors.load` | `Failed to load tax rates.` | `Failed to load the default tax rate.` |
| `packages/billing/src/components/settings/tax/DefaultTaxRateSettings.tsx:61` | `msp/billing-settings:tax.defaultRate.errors.load` | `Failed to load tax rates.` | `Failed to load the default tax rate.` |
| `packages/billing/src/components/settings/tax/DefaultTaxRateSettings.tsx:70` | `msp/billing-settings:tax.defaultRate.errors.load` | `Failed to load tax rates.` | `Failed to load the default tax rate.` |
| `packages/billing/src/components/settings/tax/DefaultTaxRateSettings.tsx:98` | `msp/billing-settings:tax.defaultRate.options.none` | `No default (new clients use the oldest active rate; catalog items are non-taxable)` | `No tenant default` |
| `packages/billing/src/components/settings/tax/DefaultTaxRateSettings.tsx:134` | `msp/billing-settings:tax.defaultRate.loading` | `Loading tax rates...` | `Loading default tax rate...` |
| `packages/billing/src/components/settings/tax/DefaultTaxRateSettings.tsx:149` | `msp/billing-settings:tax.defaultRate.tooltip` | `New clients and, when no rate is chosen, new products and services inherit this rate. It does not change existing assignments or issued invoices.` | `Choose the tax rate inherited by new clients, products, and services.` |
| `packages/billing/src/components/settings/tax/DefaultTaxRateSettings.tsx:158` | `msp/billing-settings:tax.defaultRate.description` | `Choose the regional rate that new clients, products, and services should inherit.` | `Set the tax rate assigned to new clients and catalog items. Existing records are unchanged.` |
| `packages/billing/src/components/settings/tax/DefaultTaxRateSettings.tsx:168` | `msp/billing-settings:tax.defaultRate.invalid` | `The saved default tax rate is no longer usable (inactive, expired, or its region is inactive). Choose a replacement rate.` | `The configured default is no longer active or valid. Choose another rate.` |
| `packages/billing/src/components/settings/tax/DefaultTaxRateSettings.tsx:179` | `msp/billing-settings:tax.defaultRate.empty` | `No active tax rates yet. Create a region and an active rate below, then choose it here.` | `Create an active tax rate before choosing a default.` |
| `packages/billing/src/components/settings/tax/DefaultTaxRateSettings.tsx:199` | `msp/billing-settings:tax.defaultRate.help` | `When this is cleared, new clients are not made tax-exempt: they fall back to the oldest active rate. New products and services created without a chosen rate are left non-taxable (no rate). Existing client and catalog assignments and issued invoices are unchanged.` | `When unset, new catalog items remain non-taxable and new clients use the oldest active rate when one exists.` |
| `packages/billing/src/components/settings/tax/DefaultTaxRateSettings.tsx:213` | `msp/billing-settings:tax.defaultRate.actions.save` | `Save default rate` | `Save default` |
| `packages/billing/src/components/ticket/QuickInvoiceTicketDialog.tsx:317` | `msp/invoicing:quickInvoice.unknownService` | `Billable time` | `Billable item` |
| `packages/billing/src/components/ticket/QuickInvoiceTicketDialog.tsx:380` | `msp/invoicing:quickInvoice.unknownService` | `Product` | `Billable item` |
| `packages/billing/src/lib/SpendByBillingProfileReportCsv.ts:25` | `msp/billing:spendByProfile.columns.unattributed` | `Unattributed (fell back to default)` | `Fell back to default` |

### `packages/client-portal`

| File and line | Namespace and key | Old code text | English label |
|---|---|---|---|
| `packages/client-portal/src/components/appointments/AppointmentRequestDetailsPage.tsx:80` | `features/appointments:details.title` | `Appointment Request Details` | `Appointment Details` |
| `packages/client-portal/src/components/appointments/AppointmentRequestDetailsPage.tsx:93` | `features/appointments:errors.loadFailed` | `Failed to load appointment details` | `Failed to load appointments. Please try again.` |
| `packages/client-portal/src/components/appointments/AppointmentRequestDetailsPage.tsx:97` | `features/appointments:errors.loadFailed` | `Failed to load appointment details` | `Failed to load appointments. Please try again.` |
| `packages/client-portal/src/components/appointments/AppointmentRequestDetailsPage.tsx:115` | `features/appointments:messages.cancelSuccess` | `Appointment request cancelled` | `Appointment cancelled successfully.` |
| `packages/client-portal/src/components/appointments/AppointmentRequestDetailsPage.tsx:124` | `features/appointments:messages.cancelFailed` | `Failed to cancel appointment` | `Failed to cancel appointment. Please try again.` |
| `packages/client-portal/src/components/appointments/AppointmentRequestDetailsPage.tsx:127` | `features/appointments:messages.cancelFailed` | `Failed to cancel appointment` | `Failed to cancel appointment. Please try again.` |
| `packages/client-portal/src/components/appointments/AppointmentRequestDetailsPage.tsx:133` | `features/appointments:status.pending` | `Pending` | `Pending Approval` |
| `packages/client-portal/src/components/appointments/AppointmentRequestDetailsPage.tsx:134` | `features/appointments:status.approved` | `Approved` | `Confirmed` |
| `packages/client-portal/src/components/appointments/AppointmentRequestDetailsPage.tsx:260` | `features/appointments:details.statusApproved` | `Your appointment has been approved` | `This appointment has been confirmed` |
| `packages/client-portal/src/components/appointments/AppointmentRequestDetailsPage.tsx:261` | `features/appointments:details.statusPending` | `Your appointment request is being reviewed` | `This appointment is pending approval` |
| `packages/client-portal/src/components/appointments/AppointmentRequestDetailsPage.tsx:262` | `features/appointments:details.statusDeclined` | `Your appointment request was declined` | `This appointment request was declined` |
| `packages/client-portal/src/components/appointments/AppointmentRequestDetailsPage.tsx:263` | `features/appointments:details.statusCancelled` | `This appointment request was cancelled` | `This appointment was cancelled` |
| `packages/client-portal/src/components/appointments/AppointmentRequestDetailsPage.tsx:279` | `features/appointments:details.reference` | `Reference Number` | `Reference` |
| `packages/client-portal/src/components/appointments/AppointmentRequestDetailsPage.tsx:298` | `features/appointments:table.minutes` | `minutes` | `min` |
| `packages/client-portal/src/components/appointments/AppointmentRequestDetailsPage.tsx:329` | `features/appointments:details.technician` | `Preferred Technician` | `Assigned Technician` |
| `packages/client-portal/src/components/appointments/AppointmentRequestDetailsPage.tsx:403` | `features/appointments:details.cancelButton` | `Cancel Request` | `Cancel Appointment` |
| `packages/client-portal/src/components/appointments/AppointmentRequestDetailsPage.tsx:416` | `features/appointments:cancel.title` | `Cancel Appointment Request` | `Cancel Appointment` |
| `packages/client-portal/src/components/appointments/RequestAppointmentModal.tsx:639` | `features/appointments:step3.noTimeSlotsAvailable` | `No time slots available for this date` | `No time slots available for this date. Please select a different date.` |
| `packages/client-portal/src/components/billing/InvoiceDetailsDialog.tsx:291` | `features/billing:invoice.downloadFailed` | `Failed to download PDF.` | `Failed to download PDF. Please try again.` |
| `packages/client-portal/src/components/billing/InvoiceDetailsDialog.tsx:318` | `features/billing:invoice.sendEmailFailed` | `Failed to send email.` | `Failed to send invoice email. Please try again.` |
| `packages/client-portal/src/components/billing/InvoiceDetailsDialog.tsx:474` | `features/billing:invoice.number` | `Invoice number` | `Invoice #` |
| `packages/client-portal/src/components/billing/InvoicesTab.tsx:221` | `features/billing:invoice.downloadFailed` | `Failed to download PDF.` | `Failed to download PDF. Please try again.` |
| `packages/client-portal/src/components/billing/InvoicesTab.tsx:250` | `features/billing:invoice.sendEmailFailed` | `Failed to send email.` | `Failed to send invoice email. Please try again.` |
| `packages/client-portal/src/components/billing/PaymentMethodsTab.tsx:130` | `client-portal:account.billing.labels.defaultTag` | `Default` | `(Default)` |
| `packages/client-portal/src/components/billing/PaymentMethodsTab.tsx:131` | `client-portal:account.billing.actions.setDefault` | `Set default` | `Set Default` |
| `packages/client-portal/src/components/billing/PaymentMethodsTab.tsx:133` | `client-portal:account.billing.actions.addPaymentMethod` | `Add card` | `Add Payment Method` |
| `packages/client-portal/src/components/documents/ClientDocumentsPage.tsx:506` | `features/documents:portal.view` | `View document` | `View` |
| `packages/client-portal/src/components/documents/ClientDocumentsPage.tsx:508` | `features/documents:portal.loadingPreview` | `Loading preview` | `Loading preview…` |
| `packages/client-portal/src/components/layout/ClientPortalSidebar.tsx:160` | `client-portal:nav.requestServices` | `Request Services` | `Service Requests` |
| `packages/client-portal/src/components/notifications/ClientNotificationsList.tsx:104` | `client-portal:notifications.preferences.loadError` | `Failed to load notifications` | `Failed to load preferences` |
| `packages/client-portal/src/components/profile/ClientProfile.tsx:130` | `client-portal:profile.messages.updateError` | `Failed to save profile` | `Failed to update profile` |
| `packages/client-portal/src/components/profile/ClientProfile.tsx:131` | `client-portal:profile.messages.updateError` | `Failed to save profile` | `Failed to update profile` |
| `packages/client-portal/src/components/projects/ClientKanbanBoard.tsx:343` | `features/projects:tasks.estimatedHours` | `Est` | `Estimated hours` |
| `packages/client-portal/src/components/projects/ClientKanbanBoard.tsx:351` | `features/projects:fields.hoursLogged` | `Logged` | `Hours logged` |
| `packages/client-portal/src/components/projects/ClientKanbanBoard.tsx:487` | `features/projects:phases.title` | `Phases` | `Project phases` |
| `packages/client-portal/src/components/projects/ClientKanbanBoard.tsx:549` | `features/projects:tasks.noTasks` | `No tasks` | `No tasks to display` |
| `packages/client-portal/src/components/projects/ClientTaskListView.tsx:434` | `features/projects:startDate` | `Start` | `Start date` |
| `packages/client-portal/src/components/projects/ClientTaskListView.tsx:440` | `features/projects:endDate` | `End` | `End date` |
| `packages/client-portal/src/components/projects/ClientTaskListView.tsx:753` | `features/projects:tasks.noTasks` | `No tasks in this phase` | `No tasks to display` |
| `packages/client-portal/src/components/projects/ProjectPhaseTasksView.tsx:294` | `features/projects:startDate` | `Start` | `Start date` |
| `packages/client-portal/src/components/projects/ProjectPhaseTasksView.tsx:300` | `features/projects:endDate` | `End` | `End date` |
| `packages/client-portal/src/components/projects/ProjectPhaseTasksView.tsx:395` | `features/projects:tasks.estimatedHours` | `Est` | `Estimated hours` |
| `packages/client-portal/src/components/projects/ProjectPhaseTasksView.tsx:402` | `features/projects:fields.hoursLogged` | `Logged` | `Hours logged` |
| `packages/client-portal/src/components/projects/ProjectPhaseTasksView.tsx:409` | `features/projects:tasks.services` | `Service` | `Services` |
| `packages/client-portal/src/components/projects/ProjectTasksSection.tsx:237` | `features/projects:fields.hoursLogged` | `Actual hours` | `Hours logged` |
| `packages/client-portal/src/components/projects/ProjectTasksSection.tsx:257` | `features/projects:tasks.services` | `Service` | `Services` |
| `packages/client-portal/src/components/projects/TaskDocumentUpload.tsx:403` | `features/documents:upload` | `Upload` | `Upload Document` |
| `packages/client-portal/src/components/projects/TaskDocumentUpload.tsx:508` | `features/documents:title` | `Attachments` | `Documents` |
| `packages/client-portal/src/components/projects/TaskDocumentUpload.tsx:540` | `features/documents:upload` | `Upload` | `Upload Document` |
| `packages/client-portal/src/components/settings/ClientPasswordChangeForm.tsx:57` | `client-portal:profile.changePassword.requirements` | `Password must be at least 8 characters long` | `Password must be at least 8 characters` |
| `packages/client-portal/src/components/settings/ClientPasswordChangeForm.tsx:64` | `client-portal:profile.changePassword.success` | `Password changed successfully` | `Password updated successfully` |
| `packages/client-portal/src/components/settings/ClientPasswordChangeForm.tsx:71` | `client-portal:profile.changePassword.error` | `Failed to change password` | `Failed to update password` |
| `packages/client-portal/src/components/settings/ClientUserDetails.tsx:156` | `client-portal:clientSettings.users.failedToLoad` | `Failed to load user details. Please try again.` | `Failed to load user details` |
| `packages/client-portal/src/components/settings/ClientUserDetails.tsx:187` | `client-portal:clientSettings.users.failedToUpdate` | `Failed to update user. User not found.` | `Failed to update user` |
| `packages/client-portal/src/components/settings/ClientUserDetails.tsx:191` | `client-portal:clientSettings.users.failedToUpdate` | `Failed to update user. Please try again.` | `Failed to update user` |
| `packages/client-portal/src/components/settings/ClientUserDetails.tsx:283` | `client-portal:clientSettings.users.userNotFound` | `No user found` | `User not found` |
| `packages/client-portal/src/components/settings/ClientUserDetails.tsx:536` | `client-portal:clientSettings.users.resetPassword` | `Reset Password` | `Reset User Password` |
| `packages/client-portal/src/components/settings/VisibilityGroupsSettings.tsx:175` | `client-portal:clientSettings.visibilityGroups.loadError` | `Unable to load visibility group` | `Unable to load visibility groups` |
| `packages/client-portal/src/components/settings/VisibilityGroupsSettings.tsx:195` | `client-portal:clientSettings.visibilityGroups.loadError` | `Unable to load visibility group` | `Unable to load visibility groups` |
| `packages/client-portal/src/components/settings/VisibilityGroupsSettings.tsx:363` | `client-portal:clientSettings.visibilityGroups.description` | `Manage ticket boards that each client portal contact can access.` | `Manage which ticket boards each client portal contact can access.` |
| `packages/client-portal/src/components/settings/VisibilityGroupsSettings.tsx:545` | `client-portal:clientSettings.visibilityGroups.loading` | `Loading assignments...` | `Loading groups...` |
| `packages/client-portal/src/components/tickets/TicketDetails.tsx:606` | `features/tickets:messages.statusUpdateError` | `Failed to update ticket status.` | `Failed to update ticket status` |
| `packages/client-portal/src/components/tickets/TicketList.tsx:397` | `features/tickets:messages.statusUpdateError` | `Failed to update ticket status.` | `Failed to update ticket status` |
| `packages/client-portal/src/components/tickets/TicketList.tsx:703` | `features/tickets:responseState.none` | `No response pending` | `No response state` |

### `server/src`

| File and line | Namespace and key | Old code text | English label |
|---|---|---|---|
| `server/src/app/error.tsx:23` | `common:pages.errors.somethingWentWrong` | `Something went wrong` | `Something went wrong!` |
| `server/src/app/global-error.tsx:25` | `common:pages.errors.somethingWentWrong` | `Something went wrong` | `Something went wrong!` |
| `server/src/app/msp/call/page.tsx:46` | `msp/core:telephony.quickCall.heading` | `Log a call` | `Log this call` |
| `server/src/app/msp/licenses/purchase/success/page.tsx:197` | `msp/licensing:purchaseSuccess.updatedSteps.invoiceProrated` | `Your next invoice will include any partial-period charge adjustments` | `Your next invoice will include the prorated charges` |
| `server/src/components/co-managed/CoManagedCalloutStrip.tsx:37` | `msp/licensing:coManaged.callout.escalatedUnassigned` | `{{count}} escalated, unassigned` | `{{count}} escalated ticket, unassigned`<br>`{{count}} escalated tickets, unassigned` |
| `server/src/components/co-managed/CoManagedCalloutStrip.tsx:42` | `msp/licensing:coManaged.callout.awaitingReply` | `{{count}} awaiting your reply` | `{{count}} ticket awaiting your reply`<br>`{{count}} tickets awaiting your reply` |
| `server/src/components/co-managed/CoManagedClientRecovery.tsx:35` | `msp/licensing:coManaged.provisioning.workerUnavailable` | `The provisioning worker is unavailable. Try again.` | `Seats are reserved, but the provisioning worker could not be reached. Retry this workspace when the worker is available.` |
| `server/src/components/co-managed/CoManagedClientRecovery.tsx:41` | `msp/licensing:coManaged.provisioning.retryError` | `Could not recover this setup. Try again.` | `Unable to retry this operation. Refresh to check its current status.` |
| `server/src/components/co-managed/CoManagedClientRecovery.tsx:55` | `msp/licensing:coManaged.provisioning.deliveryFailed` | `The administrator invitation could not be delivered.` | `Invitation delivery failed; retry to send it.` |
| `server/src/components/co-managed/CoManagedClientSetup.tsx:137` | `msp/licensing:coManaged.provisioning.visibility` | `Visibility` | `Proposed ticket access` |
| `server/src/components/co-managed/CoManagedClientSetup.tsx:141` | `msp/licensing:coManaged.provisioning.destination` | `Escalation board` | `MSP escalation queue` |
| `server/src/components/co-managed/CoManagedClientSetup.tsx:145` | `msp/licensing:coManaged.provisioning.recoverRequest` | `The request was submitted. Retry recovers the same operation.` | `This request has already been submitted. Retry to recover its result without creating another workspace.` |
| `server/src/components/co-managed/CoManagedClientSetup.tsx:148` | `msp/licensing:coManaged.provisioning.submit` | `Submit` | `Create workspace and invite administrator` |
| `server/src/components/co-managed/CoManagedClientView.tsx:64` | `msp/licensing:coManaged.client.selectionRequired` | `Select a co-managed relationship` | `Multiple co-managed relationships` |
| `server/src/components/co-managed/CoManagedClientView.tsx:85` | `msp/licensing:coManaged.provisioning.workspace` | `Workspace` | `Workspace name` |
| `server/src/components/co-managed/CoManagedClientView.tsx:93` | `msp/licensing:coManaged.provisioning.refresh` | `Refresh` | `Refresh workspaces` |
| `server/src/components/co-managed/CoManagedClientView.tsx:101` | `msp/licensing:coManaged.provisioning.seats` | `Seats` | `Technician seats` |
| `server/src/components/co-managed/CoManagedClientView.tsx:124` | `msp/licensing:coManaged.provisioning.invitationExpired` | `Invitation expired` | `Administrator invitation expired. Send a new link to the same administrator.` |
| `server/src/components/co-managed/CoManagedClientView.tsx:126` | `msp/licensing:coManaged.provisioning.deliveryFailed` | `Delivery failed` | `Invitation delivery failed; retry to send it.` |
| `server/src/components/co-managed/CoManagedClientView.tsx:128` | `msp/licensing:coManaged.provisioning.invitationSent` | `Invitation sent` | `Administrator invitation sent` |
| `server/src/components/co-managed/CoManagedCombinedOverview.tsx:82` | `msp/licensing:coManaged.allocated` | `Allocated` | `Allocated to clients` |
| `server/src/components/co-managed/CoManagedCustomerHome.tsx:48` | `msp/licensing:coManaged.provisioning.seats` | `Seats` | `Technician seats` |
| `server/src/components/co-managed/CoManagedPolicyEditors.tsx:150` | `msp/licensing:coManaged.policy.viewOnly` | `View` | `View only` |
| `server/src/components/co-managed/CoManagedProjectTaskConversation.tsx:68` | `msp/licensing:coManaged.conversation.audience` | `Audience` | `Visible to` |
| `server/src/components/co-managed/CoManagedPurchaseReview.tsx:29` | `msp/licensing:coManaged.checkoutExpired` | `The checkout session expired. Review the purchase again.` | `This checkout expired. Start a new purchase to continue.` |
| `server/src/components/co-managed/CoManagedPurchaseReview.tsx:34` | `msp/licensing:coManaged.purchaseError` | `The purchase could not be completed. Recover the same operation.` | `Could not complete the seat purchase. You can resume it safely.` |
| `server/src/components/co-managed/CoManagedRequesterTaskConversation.tsx:82` | `msp/licensing:coManaged.conversation.audienceHelp.requester` | `Messages here are visible to you and your IT provider. Internal notes are never shown.` | `Visible to authorized requesters and IT staff in both organizations.` |
| `server/src/components/co-managed/CoManagedSeatClientView.tsx:41` | `msp/licensing:coManaged.provisioning.refresh` | `Refresh` | `Refresh workspaces` |
| `server/src/components/co-managed/CoManagedSharedTicket.tsx:90` | `features/tickets:conversation.shared.loading` | `Loading the conversation...` | `Loading the shared conversation...` |
| `server/src/components/co-managed/CoManagedSharedTicket.tsx:96` | `features/tickets:conversation.shared.loadError` | `The conversation could not be loaded.` | `The shared conversation could not be loaded.` |
| `server/src/components/co-managed/CoManagedSlaPolicyPanel.tsx:90` | `msp/licensing:coManaged.loading` | `Loading…` | `Loading co-managed seat capacity…` |
| `server/src/components/co-managed/CoManagedTicketHandbackComposer.tsx:92` | `msp/licensing:coManaged.ticket.note` | `Shared IT note` | `Handoff note` |
| `server/src/components/co-managed/CoManagedTicketHandbackComposer.tsx:102` | `msp/licensing:coManaged.ticket.uncertain` | `We could not confirm the result. Retry to confirm; the request will not be applied twice.` | `The result could not be confirmed. Retry the same request, or reload to check the current ticket before making another change.` |
| `server/src/components/co-managed/CoManagedTicketHandbackComposer.tsx:108` | `msp/licensing:coManaged.queue.bulkHandback.returned` | `Returned` | `Returned to customer IT` |
| `server/src/components/co-managed/CoManagedTicketHandbackComposer.tsx:117` | `msp/licensing:coManaged.ticket.handback` | `Return to customer IT` | `Return to customer` |
| `server/src/components/co-managed/QualifiedTicketList.tsx:167` | `msp/licensing:coManaged.ticket.restricted` | `Restricted` | `Restricted ticket` |
| `server/src/components/co-managed/QualifiedTicketList.tsx:237` | `msp/licensing:coManaged.queue.columns.workspace` | `Customer` | `Workspace` |
| `server/src/components/co-managed/QualifiedTicketList.tsx:355` | `msp/licensing:coManaged.ticket.loading` | `Loading tickets…` | `Loading…` |
| `server/src/components/co-managed/SharedTicketScreen.tsx:90` | `features/tickets:conversation.shared.loading` | `Loading the conversation...` | `Loading the shared conversation...` |
| `server/src/components/co-managed/SharedTicketScreen.tsx:96` | `features/tickets:conversation.shared.loadError` | `The conversation could not be loaded.` | `The shared conversation could not be loaded.` |
| `server/src/components/dashboard/DashboardContainer.tsx:201` | `msp/dashboard:mobileApp.restore` | `Get the mobile app` | `Get AlgaPSA mobile app` |
| `server/src/components/dashboard/MobileAppCard.tsx:154` | `msp/dashboard:mobileApp.title` | `Get the mobile app` | `Download AlgaPSA mobile app` |
| `server/src/components/keyboard-shortcuts/KeyboardShortcutsPanel.tsx:235` | `msp/keyboard-shortcuts:settings.messages.bindingUpdated` | `Shortcut updated` | `Keyboard shortcut updated` |
| `server/src/components/keyboard-shortcuts/KeyboardShortcutsPanel.tsx:237` | `msp/keyboard-shortcuts:settings.errors.saveFailed` | `Failed to save keyboard shortcut` | `Failed to save keyboard shortcut preferences` |
| `server/src/components/keyboard-shortcuts/KeyboardShortcutsPanel.tsx:330` | `msp/keyboard-shortcuts:settings.loading` | `Loading keyboard shortcuts…` | `Loading keyboard shortcuts...` |
| `server/src/components/keyboard-shortcuts/KeyboardShortcutsPanel.tsx:344` | `msp/keyboard-shortcuts:settings.title` | `Keyboard shortcuts` | `Keyboard Shortcuts` |
| `server/src/components/keyboard-shortcuts/KeyboardShortcutsPanel.tsx:347` | `msp/keyboard-shortcuts:settings.description` | `Customize keyboard shortcuts for your account.` | `Customize keyboard shortcuts for this device and account.` |
| `server/src/components/keyboard-shortcuts/KeyboardShortcutsPanel.tsx:356` | `msp/keyboard-shortcuts:settings.errors.saveFailed` | `Failed to save keyboard shortcut` | `Failed to save keyboard shortcut preferences` |
| `server/src/components/keyboard-shortcuts/KeyboardShortcutsPanel.tsx:467` | `msp/keyboard-shortcuts:settings.messages.resetOne` | `Shortcut reset` | `Keyboard shortcut reset` |
| `server/src/components/keyboard-shortcuts/KeyboardShortcutsPanel.tsx:467` | `msp/keyboard-shortcuts:settings.errors.saveFailed` | `Failed to save keyboard shortcut` | `Failed to save keyboard shortcut preferences` |
| `server/src/components/keyboard-shortcuts/KeyboardShortcutsPanel.tsx:468` | `msp/keyboard-shortcuts:settings.errors.saveFailed` | `Failed to save keyboard shortcut` | `Failed to save keyboard shortcut preferences` |
| `server/src/components/keyboard-shortcuts/KeyboardShortcutsPanel.tsx:546` | `msp/keyboard-shortcuts:settings.errors.saveFailed` | `Failed to save keyboard shortcut` | `Failed to save keyboard shortcut preferences` |
| `server/src/components/keyboard-shortcuts/KeyboardShortcutsPanel.tsx:548` | `msp/keyboard-shortcuts:settings.resetAll.message` | `All custom keyboard shortcuts will be removed and restored to the {{profile}} profile.` | `All custom keyboard shortcuts will be removed.` |
| `server/src/components/keyboard-shortcuts/KeyboardShortcutsPanel.tsx:556` | `msp/keyboard-shortcuts:settings.conflict.title` | `Reassign shortcut?` | `Replace existing shortcut?` |
| `server/src/components/keyboard-shortcuts/KeyboardShortcutsPanel.tsx:558` | `msp/keyboard-shortcuts:settings.conflict.message` | `{{binding}} is already assigned to {{action}}. Reassign it and leave {{action}} unbound?` | `{{binding}} is already assigned to {{action}}.` |
| `server/src/components/keyboard-shortcuts/KeyboardShortcutsPanel.tsx:612` | `msp/keyboard-shortcuts:settings.capturePrompt` | `Press keys…` | `Press keys` |
| `server/src/components/layout/CallInteractionDialog.tsx:88` | `common:status.loading` | `Loading…` | `Loading...` |
| `server/src/components/settings/billing/PriceBookImportDialog.tsx:336` | `msp/billing-settings:priceBooks.import.errors.applyFailed` | `The request did not return a final status. Some import work may have been saved. Reopen the report or retry this job to check its persisted status.` | `The request did not return a final status. The import may have been saved. Use Check saved import status to reopen this job and see its persisted result.` |
| `server/src/components/settings/general/ClientPortalSettings.tsx:875` | `msp/settings:clientPortalLanguage.help.defaultLanguage` | `When set, client portal users see this language unless their individual preference or their client’s default overrides it.` | `When set, client portal users see this language unless their individual preference or their client's default overrides it.` |
| `server/src/components/settings/migrations/MigrationJobsHome.tsx:612` | `msp/settings:importExport.migration.upload.fileHint` | `AMP (.amp) or CSV/XLSX, up to {{megabytes}} MB per file. Spreadsheets become an AMP package before staging; nothing is imported until you run the migration.` | `AMP (.amp) or CSV/XLSX, up to {{megabytes}} MB per file. Spreadsheets and source exports are converted in the background; nothing is imported until you run the migration.` |

### `ee/server`

| File and line | Namespace and key | Old code text | English label |
|---|---|---|---|
| `ee/server/src/components/billing/simulator/ScenarioPanel.tsx:845` | `msp/contracts:contractSimulator.scenario.fields.cadenceOwner` | `Cadence owner` | `Billing schedule` |
| `ee/server/src/components/billing/simulator/ScenarioPanel.tsx:1019` | `msp/contracts:contractSimulator.scenario.fields.overtimeThreshold` | `Overtime threshold hours` | `Overtime threshold (hours)` |
| `ee/server/src/components/billing/simulator/ScenarioPanel.tsx:1185` | `msp/contracts:contractSimulator.scenario.fields.configurationType` | `Configuration type` | `Service billing method` |
| `ee/server/src/components/billing/simulator/ScenarioPanel.tsx:1291` | `msp/contracts:contractSimulator.scenario.fields.roundUpMinutes` | `Round up minutes` | `Round up to minutes` |
| `ee/server/src/components/billing/simulator/SimulatedInvoiceDetail.tsx:231` | `msp/contracts:contractSimulator.compare.removed` | `removed vs live` | `Removed from current contract` |
| `ee/server/src/components/marketplace/ClientMarketplaceAllocationsPanel.tsx:154` | `msp/clients:marketplaceAllocations.columns.quantity` | `Quantity` | `Attributed quantity` |
| `ee/server/src/components/marketplace/MarketplacePricingPoliciesPanel.tsx:646` | `msp/billing-settings:marketplace.policies.authority.inheritOffer` | `Use offer policy` | `From offer` |
| `ee/server/src/components/service-principals/McpAgentCreateGate.tsx:51` | `msp/settings:servicePrincipals.mcp.blockedAccess` | `API and MCP access for existing service principals is blocked immediately below Pro. Existing agents remain visible for cleanup.` | `API and MCP access for service principals is blocked immediately below Pro. Existing records remain available for cleanup.` |
| `ee/server/src/components/settings/integrations/HuduIntegrationSettings.tsx:254` | `msp/integrations:integrations.hudu.settings.success.connectedNewInstance` | `Connected to Hudu. This is a different Hudu instance, so the asset layout map, the cached company list, the contact layout picks and the last run report were cleared — they named records in the previous instance. Sync directions, policies and the contact field map were kept.` | `Connected to Hudu. This is a different Hudu instance, so the asset layout map, the cached client list, the contact layout picks and the last run report were cleared — they named records in the previous instance. Sync directions, policies and the contact field map were kept.` |
| `ee/server/src/components/settings/integrations/hudu/HuduSyncAutomationManager.tsx:127` | `msp/integrations:integrations.hudu.settings.sync.toastErrorTitle` | `Hudu import failed` | `Hudu sync error` |
| `ee/server/src/components/settings/integrations/hudu/HuduSyncAutomationManager.tsx:146` | `msp/integrations:integrations.hudu.settings.sync.toastErrorTitle` | `Hudu sync failed` | `Hudu sync error` |
| `ee/server/src/components/settings/integrations/hudu/HuduSyncAutomationManager.tsx:165` | `msp/integrations:integrations.hudu.settings.sync.toastErrorTitle` | `Hudu auto-sync update failed` | `Hudu sync error` |
| `ee/server/src/components/workflow-designer/WorkflowDesigner.tsx:4850` | `msp/workflows:designer.form.tenantTimezoneDefault` | `tenant timezone` | `Tenant timezone` |
| `ee/server/src/components/workflow-designer/WorkflowDesigner.tsx:4851` | `msp/workflows:designer.form.onDate` | `on` | `On the day` |
| `ee/server/src/components/workflow-designer/WorkflowDesigner.tsx:4851` | `msp/workflows:designer.form.tenantTimezoneDefault` | `tenant timezone` | `Tenant timezone` |
| `ee/server/src/components/workflow-designer/WorkflowDesigner.tsx:5072` | `msp/workflows:designer.form.inputDataDatePrefix` | `This workflow receives the date source payload defined by` | `This workflow receives the payload defined by` |
| `ee/server/src/components/workflow-designer/WorkflowRunDialog.tsx:659` | `msp/workflows:runDialog.payload.payloadLabel` | `Payload` | `payload` |
| `ee/server/src/components/workflow-designer/WorkflowRunDialog.tsx:1512` | `msp/workflows:runDialog.payload.payloadLabel` | `Payload` | `payload` |
| `ee/server/src/components/workflow-designer/mapping/InputMappingEditor.tsx:679` | `msp/workflows:inputMappingEditor.askAi.shortcutHint` | `Open Quick Ask for regex guidance` | `Open Quick Ask for transform guidance` |
| `ee/server/src/components/workflow-designer/mapping/InputMappingEditor.tsx:679` | `msp/workflows:inputMappingEditor.askAi.shortcutHint` | `Open Quick Ask for JSONata guidance` | `Open Quick Ask for transform guidance` |
| `ee/server/src/components/workflow-designer/mapping/InputMappingEditor.tsx:680` | `msp/workflows:inputMappingEditor.askAi.ariaLabel` | `Ask AI for regex help` | `Ask AI for transform help` |
| `ee/server/src/components/workflow-designer/mapping/InputMappingEditor.tsx:680` | `msp/workflows:inputMappingEditor.askAi.ariaLabel` | `Ask AI for JSONata help` | `Ask AI for transform help` |
| `ee/server/src/components/workflow-designer/mapping/InputMappingEditor.tsx:2372` | `msp/workflows:inputMappingEditor.kindMatchSuffix` | `(the same kind of record)` | `(same kind of record)` |
| `ee/server/src/components/workflow-designer/mapping/InputMappingEditor.tsx:2405` | `msp/workflows:inputMappingEditor.askAi.shortcutHint` | `Open Quick Ask for regex guidance` | `Open Quick Ask for transform guidance` |
| `ee/server/src/components/workflow-designer/mapping/InputMappingEditor.tsx:2405` | `msp/workflows:inputMappingEditor.askAi.shortcutHint` | `Open Quick Ask for JSONata guidance` | `Open Quick Ask for transform guidance` |
| `ee/server/src/components/workflow-designer/mapping/InputMappingEditor.tsx:2408` | `msp/workflows:inputMappingEditor.askAi.ariaLabel` | `Ask AI for regex help` | `Ask AI for transform help` |
| `ee/server/src/components/workflow-designer/mapping/InputMappingEditor.tsx:2408` | `msp/workflows:inputMappingEditor.askAi.ariaLabel` | `Ask AI for JSONata help` | `Ask AI for transform help` |
| `ee/server/src/components/workflow-designer/mapping/WorkflowValueSourceChooser.tsx:82` | `msp/workflows:valueSourceChooser.tierSameKind` | `The same kind of record` | `Same kind of record` |

### Other packages

| File and line | Namespace and key | Old code text | English label |
|---|---|---|---|
| `packages/assets/src/components/AssetBentoLayout.tsx:288` | `msp/assets:assetDetailTabs.tabs.serviceHistory` | `Service history` | `Service History` |
| `packages/assets/src/components/AssetBentoLayout.tsx:291` | `msp/assets:assetDetailTabs.tabs.relatedAssets` | `Related assets` | `Related Assets` |
| `packages/assets/src/components/AssetBentoLayout.tsx:302` | `msp/assets:assetDetailTabs.tabs.documentsPasswords` | `Documents & passwords` | `Documents & Passwords` |
| `packages/assets/src/components/AssetBentoLayout.tsx:748` | `msp/assets:assetDetailTabs.tabs.relatedAssets` | `Related assets` | `Related Assets` |
| `packages/assets/src/components/AssetBentoLayout.tsx:815` | `msp/assets:assetDetailTabs.tabs.serviceHistory` | `Service history` | `Service History` |
| `packages/assets/src/components/AssetBentoLayout.tsx:871` | `msp/assets:assetDetailTabs.tabs.documentsPasswords` | `Documents & passwords` | `Documents & Passwords` |
| `packages/assets/src/components/MaintenanceCommandCenter.tsx:240` | `msp/assets:maintenanceCommandCenter.description` | `Command center — asset maintenance schedules across all clients.` | `Command center for preventive work across all client assets.` |
| `packages/assets/src/components/QuickAddAsset.tsx:787` | `msp/assets:quickAddAsset.title` | `Add New Asset` | `Quick Add Asset` |
| `packages/assets/src/components/QuickAddAsset.tsx:968` | `msp/assets:quickAddAsset.fields.assetTagRequired` | `Asset Tag` | `Asset Tag *` |
| `packages/assets/src/components/QuickAddAsset.tsx:981` | `msp/assets:quickAddAsset.placeholders.assetTag` | `Enter existing or scanned tag` | `Enter asset tag` |
| `packages/assets/src/components/licenses/LicenseDetail.tsx:103` | `msp/assets:licenses.errors.loadFailed` | `Unable to load license.` | `Unable to load licenses.` |
| `packages/assets/src/components/settings/AssetTypesManager.tsx:468` | `msp/settings:settings.assetTypes.description` | `Manage the asset types available in your asset module. Custom types carry a field schema that drives their create/edit forms.` | `Custom types use a field schema for their forms; built-in types also support additional fields.` |
| `packages/auth/src/components/ClientPortalSignIn.tsx:82` | `client-portal:auth.configurationMessage` | `Sign-in failed. Please try again or contact support.` | `Sign-in failed. Please try again or contact your service provider.` |
| `packages/auth/src/components/MspLoginForm.tsx:138` | `msp/auth:signIn.errors.ssoRequiredMessage` | `Your organization requires single sign-on. Use one of the single sign-on options below to sign in.` | `Your organization requires single sign-on. Use one of the single sign-on options to sign in.` |
| `packages/auth/src/components/settings/security/SessionManagement.tsx:45` | `common:sessionManagement.errors.loadFailed` | `Failed to load sessions` | `Failed to load active sessions` |
| `packages/auth/src/components/settings/security/SessionManagement.tsx:58` | `common:sessionManagement.confirmations.logoutCurrent` | `Are you sure you want to logout from this device?` | `This will log you out of your current session. Are you sure?` |
| `packages/auth/src/components/settings/security/SessionManagement.tsx:90` | `common:sessionManagement.confirmations.logoutAllOther` | `Are you sure you want to logout from all other devices?` | `This will log you out from all other devices. Are you sure?` |
| `packages/auth/src/components/settings/security/SessionManagement.tsx:116` | `common:sessionManagement.errors.revokeAllFailed` | `Failed to revoke all other sessions` | `Failed to revoke sessions` |
| `packages/auth/src/components/settings/security/SessionManagement.tsx:122` | `common:sessionManagement.errors.logoutAllFailed` | `Failed to logout from all other devices` | `Failed to logout from other devices` |
| `packages/auth/src/components/settings/security/SessionManagement.tsx:268` | `common:sessionManagement.warnings.oauthLogout` | `Revoking this session will not revoke {{provider}} OAuth access. Revoke access from your {{provider}} account settings.` | `This will log you out of AlgaPSA only. You'll remain signed into {{provider}}.` |
| `packages/clients/src/components/clients/BillingConfiguration.tsx:225` | `msp/clients:billingConfiguration.defaultTaxAssignError` | `Failed to assign default tax rate. Please try again.` | `Failed to assign default tax rate` |
| `packages/clients/src/components/clients/BillingConfiguration.tsx:251` | `msp/clients:billingConfiguration.defaultTaxChangeError` | `Failed to change default tax rate. Please try again.` | `Failed to change default tax rate` |
| `packages/clients/src/components/clients/ClientBillingProfileSettings.tsx:231` | `msp/clients:clientBillingProfileSettings.cardOnFile` | `{{type}} •••• {{last4}}{{expiry}}` | `{{type}} ending in {{last4}}{{expiry}}` |
| `packages/clients/src/components/clients/ClientLanguagePreference.tsx:122` | `msp/clients:clientLanguagePreference.thisClient` | `this client` | `client` |
| `packages/clients/src/components/clients/ClientLanguagePreference.tsx:140` | `msp/clients:clientLanguagePreference.thisClient` | `this client` | `client` |
| `packages/clients/src/components/clients/ClientPrepaidBalanceAlertSettings.tsx:166` | `msp/clients:clientPrepaidBalanceAlertSettings.loadError` | `Failed to load settings` | `Failed to load prepaid balance alert settings` |
| `packages/clients/src/components/clients/ClientPrepaidBalanceAlertSettings.tsx:174` | `msp/clients:clientPrepaidBalanceAlertSettings.loadError` | `Failed to load settings` | `Failed to load prepaid balance alert settings` |
| `packages/clients/src/components/clients/ClientPrepaidBalanceAlertSettings.tsx:221` | `msp/clients:clientPrepaidBalanceAlertSettings.loadError` | `Failed to load settings` | `Failed to load prepaid balance alert settings` |
| `packages/clients/src/components/clients/ClientPrepaidBalanceAlertSettings.tsx:341` | `msp/clients:clientPrepaidBalanceAlertSettings.saveError` | `Failed to save settings` | `Failed to save prepaid balance alert settings` |
| `packages/clients/src/components/clients/ClientPrepaidBalanceAlertSettings.tsx:649` | `msp/clients:clientPrepaidBalanceAlertSettings.replenishmentHorizon` | `Replenishment horizon days` | `Skip top-ups within this many days of contract end` |
| `packages/clients/src/components/clients/ClientTaxRates.tsx:119` | `msp/clients:clientTaxRates.taxRateCreateError` | `Failed to create tax rate. Please try again.` | `Failed to create tax rate: {{message}}` |
| `packages/clients/src/components/clients/ClientTaxRates.tsx:153` | `msp/clients:clientTaxRates.createNewRate` | `Create new rate` | `Create new tax rate` |
| `packages/clients/src/components/clients/ClientTaxRates.tsx:211` | `msp/clients:clientTaxRates.createNewRate` | `Create new rate` | `Create new tax rate` |
| `packages/clients/src/components/clients/Clients.tsx:1519` | `msp/clients:clientLifecycle.active` | `Active clients` | `Active client` |
| `packages/clients/src/components/clients/Clients.tsx:1520` | `msp/clients:clientLifecycle.prospect` | `Prospects` | `Prospect` |
| `packages/clients/src/components/clients/Clients.tsx:1521` | `msp/clients:clientLifecycle.former` | `Former clients` | `Former client` |
| `packages/clients/src/components/clients/QuickAddClient.tsx:720` | `msp/clients:quickAddClient.createClient` | `Create` | `Create client` |
| `packages/clients/src/components/clients/QuickAddClient.tsx:1051` | `msp/clients:quickAddClient.contactName` | `Name` | `Contact name` |
| `packages/clients/src/components/clients/TaxSettingsForm.tsx:317` | `msp/clients:taxSettingsForm.effectiveTaxSource` | `Effective tax source: {{source}}` | `Effective tax source:` |
| `packages/clients/src/components/contacts/ContactPortalTab.tsx:762` | `msp/contacts:contactPortalTab.title` | `Client portal access` | `Portal access` |
| `packages/clients/src/components/contacts/ContactPortalTab.tsx:778` | `msp/contacts:contactPortalTab.title` | `Client portal access` | `Portal access` |
| `packages/clients/src/components/contacts/ContactPortalTab.tsx:805` | `msp/contacts:contactPortalTab.title` | `Client portal access` | `Portal access` |
| `packages/clients/src/components/contacts/ContactsImportDialog.tsx:179` | `msp/contacts:contactsImportDialog.errors.readingCsv` | `Error reading CSV file. Please check the file and try again.` | `Error reading CSV file: {{message}}` |
| `packages/documents/src/components/DocumentFilters.tsx:284` | `common:documents.filters.clear` | `Reset` | `Clear filters` |
| `packages/documents/src/components/Documents.tsx:628` | `features/documents:pagination.perPage` | `9 per page` | `{{count}} per page` |
| `packages/documents/src/components/Documents.tsx:629` | `features/documents:pagination.perPage` | `18 per page` | `{{count}} per page` |
| `packages/documents/src/components/Documents.tsx:630` | `features/documents:pagination.perPage` | `27 per page` | `{{count}} per page` |
| `packages/documents/src/components/Documents.tsx:631` | `features/documents:pagination.perPage` | `36 per page` | `{{count}} per page` |
| `packages/documents/src/components/FolderTreeView.tsx:220` | `common:documents.visibility.internalOnly` | `Internal only` | `Internal` |
| `packages/documents/src/components/FolderTreeView.tsx:302` | `common:documents.folders.deleteAction` | `Delete` | `Delete folder` |
| `packages/documents/src/components/kb/KBArticleList.tsx:137` | `msp/knowledge-base:list.clientScope.oneClient` | `1 client` | `1 selected client` |
| `packages/ee/src/components/licensing/LicensePurchaseForm.tsx:17` | `msp/licensing:purchaseForm.enterpriseOnlyHosted` | `Purchase and manage additional user licenses with a hosted AlgaPSA Pro deployment.` | `License purchasing is available in Pro for hosted deployments.` |
| `packages/integrations/src/components/email/EmailProviderCard.tsx:417` | `msp/email-providers:providerCard.authFailure.description` | `Inbound email for {{mailbox}} is paused because its credentials no longer work. Messages are not lost — they remain in the source mailbox.` | `Inbound email for {{mailbox}} is paused because its credentials no longer work. Messages are not lost — they remain in the source mailbox and will be imported after you reconnect.` |
| `packages/integrations/src/components/email/MicrosoftProviderForm.tsx:512` | `msp/email-providers:forms.microsoft.basic.description` | `Connect a Microsoft 365 mailbox for inbound tickets and optional outbound sending` | `Basic settings for your Microsoft 365 email provider` |
| `packages/integrations/src/components/email/MicrosoftProviderForm.tsx:805` | `msp/email-providers:forms.common.oauth.authorized` | `Connected` | `Authorized` |
| `packages/integrations/src/components/email/admin/EmailSenderRoutingCards.tsx:227` | `msp/admin:email.senderIdentities.errors.saveFailed` | `Could not save sender routing. Please try again.` | `Could not add sender. Check the address and try again.` |
| `packages/integrations/src/components/email/admin/EmailSenderRoutingCards.tsx:254` | `msp/admin:email.senderIdentities.routing.useDefault` | `Use ticket default` | `Use default` |
| `packages/integrations/src/components/email/admin/EmailSettings.tsx:586` | `msp/admin:email.descriptions.outbound` | `Choose SMTP, Resend, or a connected Microsoft 365 mailbox for outbound email` | `Configure SMTP or API settings for sending emails from your application` |
| `packages/integrations/src/components/email/admin/EmailSettings.tsx:722` | `msp/admin:email.test.description` | `Runs the saved provider through a structured diagnostics checklist. A test message is only sent when you explicitly enable it in the dialog.` | `Saves the current settings, then verifies the provider connection. Enter an address to also send a test message.` |
| `packages/integrations/src/components/email/admin/OutboundEmailDiagnosticsDialog.tsx:92` | `msp/admin:outboundDiagnostics.states.failed` | `Could not check email settings. Try again.` | `Diagnostics failed` |
| `packages/integrations/src/components/email/admin/OutboundEmailDiagnosticsDialog.tsx:99` | `msp/admin:outboundDiagnostics.states.failed` | `Could not check email settings. Try again.` | `Diagnostics failed` |
| `packages/integrations/src/components/email/forms/InboundEmailRuleForm.tsx:627` | `msp/email-providers:inboundRules.form.pattern` | `Pattern (capture group 1 is the value to match)` | `Pattern (capture group 1 is the client name)` |
| `packages/integrations/src/components/settings/integrations/AccountingIntegrationsSetup.tsx:337` | `msp/integrations:integrations.accounting.setup.activeConfiguration` | `Integration settings` | `Active configuration` |
| `packages/integrations/src/components/settings/integrations/IntegrationsSettingsPage.tsx:382` | `msp/settings:integrations.items.telephony.description` | `Journal calls as interactions, recognise callers, and turn a call into a ticket.` | `Journal calls as interactions, recognise callers, and turn a call into a ticket` |
| `packages/integrations/src/components/settings/integrations/MicrosoftIntegrationSettings.tsx:436` | `msp/integrations:integrations.microsoft.settings.errors.loadBindings` | `Failed to load Microsoft bindings` | `Failed to load Microsoft service choices` |
| `packages/integrations/src/components/settings/integrations/MicrosoftIntegrationSettings.tsx:557` | `msp/integrations:integrations.microsoft.emailSetup.copied` | `Approval link copied` | `{{label}} copied` |
| `packages/integrations/src/components/settings/integrations/QboIntegrationSettings.tsx:291` | `msp/integrations:integrations.qbo.settings.errors.disconnect` | `Failed to finalize the QuickBooks disconnect.` | `Failed to disconnect QuickBooks.` |
| `packages/integrations/src/components/settings/integrations/TacticalRmmIntegrationSettings.tsx:904` | `msp/integrations:integrations.rmm.tactical.sections.softwareInventoryDescription` | `Optional: ingest cached software inventory via Tactical /software/ (no per-agent refresh calls).` | `Optional: ingest cached software inventory via Tactical /api/software/ (no per-agent refresh calls).` |
| `packages/integrations/src/components/settings/integrations/TeamsIntegrationSettings.tsx:1101` | `msp/integrations:integrations.teams.settings.wizard.step.sideload.body` | `Upload the downloaded package to the Teams admin center (Manage apps → Upload new app) or sideload it from the Teams client.` | `Upload the downloaded package to the Teams admin center (Manage apps then Upload new app) or sideload it from the Teams client.` |
| `packages/integrations/src/components/settings/integrations/TeamsIntegrationSettings.tsx:1110` | `msp/integrations:integrations.teams.settings.wizard.step.verify.hint` | `Use the Diagnostics & Test Message card below to verify the setup end-to-end.` | `Use the Diagnostics & test message card below to verify the setup end to end.` |
| `packages/integrations/src/components/settings/integrations/XeroIntegrationSettings.tsx:339` | `msp/integrations:integrations.xero.settings.errors.disconnect` | `Failed to finalize the Xero disconnect.` | `Failed to disconnect Xero.` |
| `packages/integrations/src/components/settings/integrations/XeroIntegrationSettings.tsx:452` | `msp/integrations:integrations.xero.settings.loading` | `Checking the Xero connection…` | `Loading Xero settings…` |
| `packages/integrations/src/components/settings/integrations/XeroIntegrationSettings.tsx:712` | `msp/integrations:integrations.xero.settings.connection.notConnected` | `Add credentials from your Xero app before connecting an organisation.` | `No live Xero organisation is connected yet. Save credentials, then click Connect Xero.` |
| `packages/integrations/src/components/settings/integrations/XeroIntegrationSettings.tsx:768` | `msp/integrations:integrations.xero.settings.actions.saveCredentials` | `Save credentials` | `Save Xero credentials` |
| `packages/inventory/src/components/KitManager.tsx:279` | `features/inventory:kits.pricing.validation.fixedRequired` | `Kit price must be greater than 0.` | `Fixed kit price must be greater than 0.` |
| `packages/inventory/src/components/KitManager.tsx:316` | `features/inventory:kits.pricing.validation.fixedRequired` | `Kit price must be greater than 0.` | `Fixed kit price must be greater than 0.` |
| `packages/inventory/src/components/KitManager.tsx:491` | `features/inventory:kits.pricing.sum` | `Sum of components` | `Sum of component prices` |
| `packages/inventory/src/components/KitManager.tsx:609` | `features/inventory:kits.fields.componentPlaceholder` | `Select a product` | `Select a product…` |
| `packages/inventory/src/components/VendorBillsManager.tsx:182` | `features/inventory:vendorBills.exportError` | `Couldn't retry the export.` | `Couldn't export the bill.` |
| `packages/msp-composition/src/reports/modules/EmailChannelHealthReport.tsx:228` | `msp/reports:reportsPage.metrics.avgTicketCreationTime` | `Avg. ticket creation time` | `Avg. email-to-ticket time` |
| `packages/msp-composition/src/reports/modules/EmailChannelHealthReport.tsx:234` | `msp/reports:reportsPage.sections.emailProcessingStatus` | `Email processing status` | `Processing status` |
| `packages/msp-composition/src/reports/modules/EmployeeUtilizationReport.tsx:200` | `msp/reports:reportsPage.metrics.usersWithoutCapacity` | `Users without capacity` | `Missing capacity` |
| `packages/msp-composition/src/reports/modules/reportShared.tsx:109` | `msp/reports:reportsPage.rosterScope.managed` | `Showing your own work and the people you manage, not the whole company.` | `Showing your own work and the people you manage, not everyone.` |
| `packages/onboarding/src/components/dashboard/DashboardOnboardingSection.tsx:178` | `msp/dashboard:onboarding.cta.hidingSection` | `Hiding...` | `Hiding section…` |
| `packages/onboarding/src/components/steps/AddClientStep.tsx:270` | `msp/onboarding:addClientStep.note.optional` | `Nothing here is final — you can skip this step and add or change clients anytime from your dashboard.` | `You can skip this step and add or change clients anytime from your dashboard.` |
| `packages/onboarding/src/components/steps/BillingSetupStep.tsx:199` | `msp/onboarding:billingSetupStep.fields.defaultCurrency.description` | `This currency will be used as the default across all billing — services, contracts, quotes, and invoices. You can override it per client later.` | `This currency will be used as the default across all billing: services, contracts, quotes, and invoices. You can override it per client later.` |
| `packages/onboarding/src/components/steps/BillingSetupStep.tsx:287` | `msp/onboarding:billingSetupStep.fields.serviceType.emptyHelp` | `Confirm a suggested service type below, or add your own — nothing else here is set in stone.` | `Confirm a suggested service type below, or add your own. You can change these later.` |
| `packages/onboarding/src/components/steps/BillingSetupStep.tsx:524` | `msp/onboarding:billingSetupStep.serviceTypes.import.description` | `These are standard for most MSPs. Uncheck any you don't want, then confirm to add the rest — you can rename or remove them anytime later.` | `These are standard for most MSPs. Uncheck any you don't want, then confirm to add the rest. You can rename or remove them later.` |
| `packages/onboarding/src/components/steps/ClientContactStep.tsx:173` | `msp/onboarding:clientContactStep.footer.optional` | `Nothing here is final — you can skip this step and add or change contacts anytime from the client's profile.` | `You can skip this step and add or change contacts anytime from the client's profile.` |
| `packages/onboarding/src/components/steps/ClientInfoStep.tsx:322` | `msp/onboarding:clientInfoStep.fields.language.help` | `This sets the default language for your workspace. You can change it later in settings.` | `Becomes the organization default for everyone: MSP staff and client portal users. Individual users and clients can override it later.` |
| `packages/onboarding/src/components/steps/ClientInfoStep.tsx:356` | `msp/onboarding:clientInfoStep.header.description` | `Let's start with your MSP's own company details and your admin login — not a client you support.` | `Let's start with your MSP's own company details and your admin login, not a client you support.` |
| `packages/onboarding/src/components/steps/ClientInfoStep.tsx:432` | `msp/onboarding:clientInfoStep.fields.language.help` | `Becomes the organization default for everyone — MSP staff and client portal users. Individual users and clients can override it later.` | `Becomes the organization default for everyone: MSP staff and client portal users. Individual users and clients can override it later.` |
| `packages/onboarding/src/components/steps/TeamMembersStep.tsx:671` | `msp/onboarding:teamMembersStep.optional.description` | `Nothing here is final — you can skip this step and invite, remove, or change team members anytime from Settings > Users.` | `You can skip this step and invite or manage team members anytime from Settings > Users.` |
| `packages/onboarding/src/components/steps/TicketingConfigStep.tsx:2907` | `msp/onboarding:ticketingConfigStep.statuses.addForm.fields.displayOrder.reassigned` | `Display order {{requested}} is already used on this board — used {{assigned}} instead.` | `Display order {{requested}} is already used on this board, so {{assigned}} was used instead.` |
| `packages/projects/src/components/PhaseListItem.tsx:542` | `features/projects:phases.markComplete` | `Mark phase complete` | `Mark complete` |
| `packages/projects/src/components/ProjectActiveToggle.tsx:37` | `features/projects:projectEdit.updateError` | `Failed to update project status` | `Failed to update project` |
| `packages/projects/src/components/ProjectDetail.tsx:3542` | `features/projects:projectDetail.bulkTagsSuccess` | `Tags added to {{count}} task(s)` | `Tags added to {{count}} task`<br>`Tags added to {{count}} tasks` |
| `packages/projects/src/components/ProjectDetail.tsx:3551` | `features/projects:projectDetail.bulkTagsSuccess` | `Tags added to {{count}} task(s)` | `Tags added to {{count}} task`<br>`Tags added to {{count}} tasks` |
| `packages/projects/src/components/ProjectInfo.tsx:424` | `features/projects:projectInfo.shareTooltip` | `Print project tasks` | `Print, import and export` |
| `packages/projects/src/components/ProjectPhases.tsx:210` | `features/projects:projectPhases.addTask` | `+ Add task` | `Add task` |
| `packages/projects/src/components/ProjectPhases.tsx:218` | `features/projects:projectPhases.addPhase` | `+ Add phase` | `Add phase` |
| `packages/reporting/src/components/deferred-revenue/DeferredRevenueReport.tsx:580` | `msp/reports:deferredRevenue.table.adjustments` | `Adjustments` | `Adj.` |
| `packages/reporting/src/lib/schedulable/runtime.ts:255` | `msp/reports:reportsPage.sections.emailProcessingStatus` | `Email processing status` | `Processing status` |
| `packages/reporting/src/lib/schedulable/runtime.ts:386` | `msp/reports:reportsPage.metrics.usersWithoutCapacity` | `Without capacity` | `Missing capacity` |
| `packages/reporting/src/lib/schedulable/runtime.ts:440` | `msp/reports:reportsPage.table.estimatedHours` | `Estimated hours` | `Estimated` |
| `packages/reporting/src/lib/schedulable/runtime.ts:441` | `msp/reports:reportsPage.table.actualHours` | `Actual hours` | `Actual` |
| `packages/reporting/src/lib/schedulable/runtime.ts:466` | `msp/reports:reportsPage.table.estimatedHours` | `Estimated hours` | `Estimated` |
| `packages/reporting/src/lib/schedulable/runtime.ts:467` | `msp/reports:reportsPage.table.actualHours` | `Actual hours` | `Actual` |
| `packages/scheduling/src/components/schedule/AvailabilitySettings.tsx:1339` | `msp/schedule:availabilitySettings.common.teamSelect.label` | `Select Team` | `Filter technicians by team` |
| `packages/scheduling/src/components/schedule/AvailabilitySettings.tsx:1348` | `msp/schedule:availabilitySettings.common.teamSelect.placeholder` | `Select a team` | `All authorized technicians` |
| `packages/surveys/src/components/templates/TemplateForm.tsx:261` | `msp/surveys:settings.templateForm.form.description` | `The rating question, any follow-up questions and the page’s colours live in the form designer.` | `The rating question, any follow-up questions and the page's colours live in the form designer.` |
| `packages/tickets/src/components/BulkBundleDialog.tsx:103` | `features/tickets:bulk.bundle.unresolvedSelectedTickets` | `Could not load {{count}} selected ticket(s).` | `Could not load {{count}} selected ticket.`<br>`Could not load {{count}} selected tickets.` |
| `packages/tickets/src/components/BulkBundleDialog.tsx:378` | `features/tickets:bulk.bundle.syncUpdatesHelp` | `Child tickets keep their current status when bundled. With sync updates on, workflow fields are locked on children. With it off, children manage their own status, assignee and priority. Internal notes stay on the master.` | `Children keep their current status when bundled. With sync updates on, closing or reopening the master closes or reopens all children, status, assignee and priority changes on the master apply to them, and their workflow fields are locked. With it off, children manage their own status, assignee and priority. Internal notes stay on the master.` |
| `packages/tickets/src/components/TicketingDashboard.tsx:2573` | `features/tickets:fields.assignedTo` | `Assignee` | `Assigned to` |
| `packages/tickets/src/components/TicketingDashboard.tsx:2573` | `features/tickets:fields.assignedTo` | `Assignee` | `Assigned to` |
| `packages/tickets/src/components/settings/BoardsSettings.tsx:707` | `msp/settings:ticketing.boards.emailSender.saved` | `Ticket sender saved` | `Sender saved` |
| `packages/tickets/src/components/settings/BoardsSettings.tsx:713` | `msp/settings:ticketing.boards.emailSender.saveFailed` | `Could not save ticket sender. Please try again.` | `Could not save sender routing. Please try again.` |
| `packages/tickets/src/components/settings/BoardsSettings.tsx:1926` | `msp/settings:ticketing.boards.fields.slaPolicy.label` | `SLA` | `SLA policy` |
| `packages/tickets/src/components/settings/BoardsSettings.tsx:2335` | `msp/settings:ticketing.boards.editor.sections.appearanceHelp` | `Tab pinning and the board’s default list view` | `Tab pinning and the board's default list view` |
| `packages/tickets/src/components/settings/BoardsSettings.tsx:2716` | `msp/settings:ticketing.boards.emailSender.label` | `Send ticket email from` | `Outbound sender` |
| `packages/tickets/src/components/settings/BoardsSettings.tsx:2717` | `msp/settings:ticketing.boards.emailSender.inboundWarning` | `Changing this From address does not change where inbound replies are received.` | `This sender is used for outbound ticket email. Inbound mail settings are unchanged.` |
| `packages/tickets/src/components/settings/BoardsSettings.tsx:2724` | `msp/settings:ticketing.boards.emailSender.displayName` | `Display name override (optional)` | `Display name` |
| `packages/tickets/src/components/templates/TicketTemplateEditor.tsx:400` | `features/tickets:externalLinks.errors.externalIdRequired` | `External ID is required.` | `External ID is required` |
| `packages/tickets/src/components/ticket/TicketDetails.tsx:776` | `features/tickets:messages.ticketClosed` | `Ticket closed` | `Ticket closed successfully` |
| `packages/tickets/src/components/ticket/TicketDetails.tsx:1904` | `features/tickets:info.loading` | `Loading…` | `Loading...` |
| `packages/tickets/src/components/ticket/TicketDetails.tsx:1947` | `features/tickets:info.loading` | `Loading…` | `Loading...` |
| `packages/tickets/src/components/ticket/TicketDetails.tsx:3480` | `features/tickets:messages.ticketClosed` | `Ticket closed` | `Ticket closed successfully` |
| `packages/tickets/src/components/ticket/TicketDetails.tsx:4001` | `features/tickets:liveUpdates.connection.reconnecting` | `Live updates offline — reconnecting…` | `Live updates offline - reconnecting...` |
| `packages/tickets/src/components/ticket/TicketExternalLinksSection.tsx:331` | `features/tickets:externalLinks.errors.externalIdRequired` | `External ID is required.` | `External ID is required` |
| `packages/tickets/src/components/ticket/bento/BentoHero.tsx:1375` | `features/tickets:info.discardChangesMessage` | `Are you sure you want to discard your unsaved changes?` | `You have unsaved changes. Are you sure you want to discard them?` |
| `packages/ui/src/components/DataTable.tsx:368` | `common:pagination.itemsPerPageOption` | `10 per page` | `{{count}} items/page` |
| `packages/ui/src/components/DataTable.tsx:369` | `common:pagination.itemsPerPageOption` | `25 per page` | `{{count}} items/page` |
| `packages/ui/src/components/DataTable.tsx:370` | `common:pagination.itemsPerPageOption` | `50 per page` | `{{count}} items/page` |
| `packages/ui/src/components/DataTable.tsx:371` | `common:pagination.itemsPerPageOption` | `100 per page` | `{{count}} items/page` |
| `packages/ui/src/components/DataTable.tsx:378` | `common:pagination.itemsPerPageOption` | `${pageSize} per page` | `{{count}} items/page` |
| `packages/ui/src/components/HybridThreadNode.tsx:225` | `common:commentThread.showEarlierReplies` | `Show 1 earlier reply`<br>`Show ${hiddenCount} earlier replies` | `Show {{count}} earlier reply`<br>`Show {{count}} earlier replies` |
| `packages/ui/src/components/Pagination.tsx:66` | `common:pagination.itemsPerPageOption` | `9 items/page` | `{{count}} items/page` |
| `packages/ui/src/components/Pagination.tsx:70` | `common:pagination.itemsPerPageOption` | `18 items/page` | `{{count}} items/page` |
| `packages/ui/src/components/Pagination.tsx:74` | `common:pagination.itemsPerPageOption` | `27 items/page` | `{{count}} items/page` |
| `packages/ui/src/components/Pagination.tsx:78` | `common:pagination.itemsPerPageOption` | `36 items/page` | `{{count}} items/page` |
| `packages/ui/src/components/TreeSelect.tsx:722` | `common:form.noResults` | `No results` | `No results found` |
| `packages/user-activities/src/components/ActivityActionMenu.tsx:191` | `msp/user-activities:drawer.menu.dismissError` | `Failed to dismiss task. Please try again.` | `Failed to dismiss task: {{message}}` |
