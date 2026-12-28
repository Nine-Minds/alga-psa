# Number fields: audit

Every `type="number"` field in the app at 5e22fa1bbb, in the scope of the `ui-raw-number-field`
rule (`.tsx` outside `packages/ui` and `packages/ui-kit`, without tests and stories): 333 fields
in 175 files. Lines are those of that commit. The rules are in
[Number fields](../../../docs/ui/design_guidelines.md#number-fields).

- Part 1, projects, scheduling and tickets: 55 fields, read one by one and moved to the shared
  control.
- Part 2, everything else: 278 fields for the next card. The columns come from a script that reads
  the field's attributes and its `onChange`; the kind and the named handlers were corrected by
  hand. Read the field before you move it.

## Part 1: moved

When a field is left empty: **E** it stays empty, **R** saving asks for a value, **D** the default
or the last value comes back, visibly.

Hours (decimals, at most 2, no padding)

| File:line | Field | Before | No value showed | min/max/step | When left empty |
|---|---|---|---|---|---|
| projects `TaskForm.tsx`:2316 | Estimated hours | number state, 0 back at once | 0 | 0/–/0.5 | E, grey 0; saves 0 minutes |
| projects `ProjectDetailsEdit.tsx`:388 | Budgeted hours | emptiable, own regex and key filter | words | 0/–/0.25 | E, grey 0; saves null |
| projects `ProjectQuickAdd.tsx`:349 | Budgeted hours | emptiable | words | 0/–/0.25 | E, grey 0; saves null |
| projects `TaskListView.tsx`:130 | Inline hours (raw `<input>`) | emptiable | empty | 0/–/0.5 | E; saves null |
| projects `TemplateTaskForm.tsx`:822 | Estimated hours | emptiable | "0" | 0/–/0.5 | E; saves nothing |
| projects `TemplateTasksStep.tsx`:331 | Estimated hours | typing 0 cleared the field | "Optional" | 0/–/0.5 | E, grey 0 |

Hours and minutes (whole)

| File:line | Field | Before | min/max | When left empty |
|---|---|---|---|---|
| scheduling `TimeEntryDurationFields.tsx`:55 | Duration hours | 0 back at once | 0/– | D (0); unit beside the field |
| scheduling `TimeEntryDurationFields.tsx`:67 | Duration minutes | 0 back at once | 0/59 | D (0); unit beside the field |
| scheduling `AvailabilitySettings.tsx`:896 | Minimum notice hours | emptiable, saved 24 unseen | 0/– | D (24); 0 also saves 24 |
| scheduling `AvailabilitySettings.tsx`:1002 | User default duration | emptiable | 1/– | E, words: the service default applies |
| scheduling `AvailabilitySettings.tsx`:1012 | Buffer minutes | emptiable, hint "15" but saved 0 | 0/– | E, grey 0; saves 0 |
| scheduling `AvailabilitySettings.tsx`:1219 | Service default duration | typing 0 cleared the field | 1/– | E, words |
| tickets `BoardsSettings.tsx`:2669 | Reopen cutoff hours | 168 back at once | 1/– | D (168) |
| tickets `BoardNotificationRuleCard.tsx`:646 | Escalation threshold minutes | emptiable | 5/10080 | E, grey 0; the rule check refuses it |
| tickets `BoardNotificationRuleCard.tsx`:661 | Repeat every (minutes) | emptiable | 5/10080 | E, words: "Send once" |

Days and periods (whole)

| File:line | Field | Before | min/max | When left empty |
|---|---|---|---|---|
| projects `TemplateEditor.tsx`:1437 | Phase duration | emptiable | 0/– | E, grey 0 |
| projects `TemplateEditor.tsx`:1448 | Phase start offset | 0 back at once | 0/– | D (0) |
| projects `TemplateTaskForm.tsx`:839 | Start offset days | emptiable | 0/– | E, words: "No start date" |
| projects `TemplateTaskForm.tsx`:855 | Duration days | emptiable | 0/– | E, grey 0 |
| projects `TemplatePhasesStep.tsx`:200 | Duration days | typing 0 cleared the field | 0/– | E, grey 0 |
| projects `TemplatePhasesStep.tsx`:215 | Start offset | 0 back at once | 0/– | D (0) |
| projects `TemplateTasksStep.tsx`:350 | Start offset | emptiable | 0/– | E, words: "No start date" |
| projects `TemplateTasksStep.tsx`:365 | Duration days | typing 0 cleared the field | 0/– | E, grey 0 |
| scheduling `AvailabilitySettings.tsx`:887 | Advance booking days | emptiable, saved 30 unseen | 0/– | D (30); 0 also saves 30 |
| scheduling `TimePeriodSettings.tsx`:341, 630 | Frequency | NaN | 1/– | R |
| scheduling `TimePeriodSettings.tsx`:378, 667 | Start day | NaN | 1/31 | R |
| scheduling `TimePeriodSettings.tsx`:415, 704 | End day | NaN | 1/31 | R |
| scheduling `TimePeriodSettings.tsx`:446, 735 | Start day of month | NaN | 1/31 | R |
| scheduling `TimePeriodSettings.tsx`:481, 770 | End day of month | NaN | 1/31 | R |
| tickets `RecurringTicketEditor.tsx`:634 | Create days before due | 0 back at once | 0/365 | D (0) |
| tickets `BoardsSettings.tsx`:2919 | Auto-close inactivity days | 1 back at once | 1/– | D (1) |
| tickets `BoardsSettings.tsx`:2931 | Warning days before | emptiable | 1/– | E, words |

Quantities and counts (whole)

| File:line | Field | Before | min/max | When left empty |
|---|---|---|---|---|
| projects `ProjectMaterialsDrawer.tsx`:638 | Quantity | 1 back at once | 1/1 if serialized | D (1) |
| projects `AddClientItemsDialog.tsx`:148 | Quantity | 0 back, 0 sent | 1/– | R |
| projects `PackBoxDialog.tsx`:124 | Pack quantity | the line was unticked | 1/line max | D (last value) |
| projects `ProjectStagingPage.tsx`:692 | Change quantity | 0 back, 0 sent | packed, at least 1/– | R: Save is off |
| projects `ReserveStagingDialog.tsx`:276 | Quantity | 0 back | 1/– | R |
| tickets `TicketChargeEditDialog.tsx`:69 | Quantity (− and + buttons) | emptiable | 1/2147483647 | R: Save is off |
| tickets `TicketFixedFeeServicesCard.tsx`:219 | Quantity (− and + buttons) | emptiable | 1/2147483647 | R: Add is off |
| tickets `TicketMaterialsCard.tsx`:485 | Quantity | 1 back at once | 1/1 if serialized | D (1) |
| tickets `AssetRuleBuilder.tsx`:85 | Asset rule conditions | initial value back at once | per condition | D (the condition's initial value) |
| tickets `BoardNotificationRuleCard.tsx`:677 | Max reminders | emptiable | 1/20 | E, grey 0; the rule check refuses it |
| scheduling `AvailabilitySettings.tsx`:1197 | Max appointments per day | typing 0 cleared the field | 1/– | E, words: "No limit" |
| scheduling `EntryPopup.tsx`:1760 | Recurrence interval | NaN | 1/100 | D (last value) |
| scheduling `EntryPopup.tsx`:1812 | Occurrences | NaN, then the field disappeared | 1/100 | D (last value) |

Order (whole)

| File:line | Field | Before | When left empty |
|---|---|---|---|
| tickets `BoardsSettings.tsx`:2293 | Display order | 0 back at once | D (0) |
| tickets `CategoriesSettings.tsx`:709 | Display order | 0 back at once | D (0) |

Money (`CurrencyInput`)

| File:line | Field | Before | When left empty |
|---|---|---|---|
| projects `ProjectMaterialsDrawer.tsx`:614 | Sale price | redrawn on every key, 0.00 back | D (0.00) |
| projects `ProjectMaterialsDrawer.tsx`:902 | Edit sale price | same | D (0.00) |
| projects `ReserveStagingDialog.tsx`:317 | Planned rate | same | D (0.00) |

## Part 2: still to move

"Can be emptied" says what happens while typing. "No value shows" is the grey text of an empty
field; a dash means none. All fields are raw; `<input>` marks one without the shared `Input`.
Shared-control candidates are `CurrencyInput` for money and `NumericInput` for the rest.

### Hours (13)

| File:line | Field | Can be emptied | No value shows | min | max | step |
|---|---|---|---|---|---|---|
| `ee/server/src/components/billing/simulator/ScenarioPanel.tsx`:1028 `<input>` | `line.overtime_threshold ?? ""` | yes | "threshold hours" | – | – | – |
| `ee/server/src/components/marketplace/ContractItemMarketplacePanel.tsx`:719 | `'contract-binding-stale-hours-${idScope}'` | yes | – | `1` | – | – |
| `ee/server/src/components/settings/billing/PaymentSettings.tsx`:130 | `customHours` | no: a number comes back | – | `PAYMENT_LINK_EXPIRATION_MIN_HOURS` | `PAYMENT_LINK_EXPIRATION_MAX_HOURS` | – |
| `ee/server/src/components/settings/billing/PaymentSettingsConfig.tsx`:123 | `customHours` | no: a number comes back | – | `PAYMENT_LINK_EXPIRATION_MIN_HOURS` | `PAYMENT_LINK_EXPIRATION_MAX_HOURS` | – |
| `ee/server/src/components/workflow-designer/WorkflowDesigner.tsx`:7888 | `'time-wait-duration-hours-${step.id}'` | yes | – | – | – | – |
| `packages/billing/src/components/billing-dashboard/contract-lines/ServiceBucketConfigForm.tsx`:92 | `'total-${unitNamePluralLower}-input-${serviceId}'` | no: a number comes back | "Enter total hours" | `0` | – | `0.01` |
| `packages/billing/src/components/billing-dashboard/contracts/BucketOverlayFields.tsx`:127 | `automationId ? '${automationId}-included' : undefined` | yes | "e.g., 40" | `0` | – | `mode === 'hours' ? 0.25 : 1` |
| `packages/billing/src/components/billing-dashboard/contracts/BucketPoolEditor.tsx`:391 | `hoursInput` | yes | – | `0` | – | – |
| `packages/billing/src/components/billing-dashboard/contracts/BucketPoolEditor.tsx`:610 | `totalHours` | yes | – | `0` | – | – |
| `packages/billing/src/components/hour-blocks/AdjustHourBlockDialog.tsx`:84 | `hb-adjust-delta` | yes | – | – | – | `0.5` |
| `packages/billing/src/components/hour-blocks/GrantHourBlockDialog.tsx`:222 | `hb-grant-hours` | yes | "e.g. 10" | `0.1` | – | `0.5` |
| `packages/clients/src/components/interactions/QuickAddInteraction.tsx`:1402 | `durationHours` | yes | "0" | `0` | `24` | – |
| `server/src/components/settings/general/UserDetails.tsx`:613 | `user-weekly-capacity` | yes | `t('userDetails.fields.weeklyCapacity.pl…` | `0` | – | – |

### Minutes (36)

| File:line | Field | Can be emptied | No value shows | min | max | step |
|---|---|---|---|---|---|---|
| `ee/server/src/components/billing/simulator/ScenarioPanel.tsx`:959 `<input>` | `line.minimum_billable_time ?? ""` | yes | "from services" | `0` | – | – |
| `ee/server/src/components/billing/simulator/ScenarioPanel.tsx`:989 `<input>` | `line.round_up_to_nearest ?? ""` | yes | "from services" | `0` | – | – |
| `ee/server/src/components/billing/simulator/ScenarioPanel.tsx`:1271 `<input>` | `config.minimum_billable_time` | no: a number comes back | "minimum minutes" | – | – | – |
| `ee/server/src/components/billing/simulator/ScenarioPanel.tsx`:1300 `<input>` | `config.round_up_to_nearest` | no: a number comes back | "round minutes" | – | – | – |
| `ee/server/src/components/settings/integrations/Action1IntegrationSettings.tsx`:297 | `'action1-grace-${signal.id}'` | no: a number comes back | – | `0` | `10080` | – |
| `ee/server/src/components/settings/integrations/UniFiIntegrationSettings.tsx`:469 | `unifi-grace-minutes` | yes | – | `0` | `1440` | – |
| `ee/server/src/components/workflow-designer/WorkflowDesigner.tsx`:7825 | `'event-wait-timeout-${step.id}'` | yes | – | – | – | – |
| `ee/server/src/components/workflow-designer/WorkflowDesigner.tsx`:7896 | `'time-wait-duration-minutes-${step.id}'` | yes | – | – | – | – |
| `ee/server/src/components/workflow-designer/WorkflowDesigner.tsx`:7904 | `'time-wait-duration-seconds-${step.id}'` | yes | – | – | – | – |
| `packages/billing/src/components/billing-dashboard/ContractLineDialog.tsx`:806 | `minimum-billable-time` | yes | "15" | `0` | – | `15` |
| `packages/billing/src/components/billing-dashboard/ContractLineDialog.tsx`:831 | `round-up-to-nearest` | yes | "15" | `0` | – | `15` |
| `packages/billing/src/components/billing-dashboard/contract-lines/HourlyContractLinePresetConfiguration.tsx`:324 | `minimum-billable-time` | no: a number comes back | "e.g., 15" | `0` | – | – |
| `packages/billing/src/components/billing-dashboard/contract-lines/HourlyContractLinePresetConfiguration.tsx`:350 | `round-up-to-nearest` | no: a number comes back | "e.g., 15" | `0` | – | – |
| `packages/billing/src/components/billing-dashboard/contracts/ContractLinePresetPicker.tsx`:307 | `'min-billable-${presetId}'` | yes | – | `0` | – | `1` |
| `packages/billing/src/components/billing-dashboard/contracts/ContractLinePresetPicker.tsx`:322 | `'round-up-${presetId}'` | yes | – | `0` | – | `1` |
| `packages/billing/src/components/billing-dashboard/contracts/ContractLines.tsx`:2180 | `'min-billable-${line.contract_line_id}'` | yes | `hourlyMinutesPlaceholder( line.minimum_…` | `0` | – | – |
| `packages/billing/src/components/billing-dashboard/contracts/ContractLines.tsx`:2215 | `'round-up-${line.contract_line_id}'` | yes | `hourlyMinutesPlaceholder( line.round_up…` | `0` | – | – |
| `packages/billing/src/components/billing-dashboard/contracts/CreateCustomContractLineDialog.tsx`:628 | `minimum-billable-time` | yes | – | `0` | – | `15` |
| `packages/billing/src/components/billing-dashboard/contracts/CreateCustomContractLineDialog.tsx`:647 | `round-up-to-nearest` | yes | – | `0` | – | `15` |
| `packages/billing/src/components/billing-dashboard/contracts/template-wizard/steps/TemplateHourlyServicesStep.tsx`:173 | `template-min-time` | no: a number comes back | "15" | `0` | – | – |
| `packages/billing/src/components/billing-dashboard/contracts/template-wizard/steps/TemplateHourlyServicesStep.tsx`:200 | `template-round-up` | no: a number comes back | "15" | `0` | – | – |
| `packages/billing/src/components/billing-dashboard/contracts/wizard-steps/HourlyServicesStep.tsx`:187 | `minimum-billable-time` | no: a number comes back | "15" | `0` | – | – |
| `packages/billing/src/components/billing-dashboard/contracts/wizard-steps/HourlyServicesStep.tsx`:210 | `round-up-to` | no: a number comes back | "15" | `0` | – | – |
| `packages/billing/src/components/billing-dashboard/contracts/wizard-steps/TemplateLinesStep.tsx`:499 | `'tpl-line-min-${lineId}'` | no: a number comes back | – | `0` | – | – |
| `packages/billing/src/components/billing-dashboard/contracts/wizard-steps/TemplateLinesStep.tsx`:519 | `'tpl-line-round-${lineId}'` | no: a number comes back | – | `0` | – | – |
| `packages/billing/src/components/billing-dashboard/service-configurations/BucketServiceConfigPanel.tsx`:104 | `bucket-total-minutes` | no: a number comes back | "Enter total hours" | `1` | – | `1` |
| `packages/billing/src/components/billing-dashboard/service-configurations/HourlyServiceConfigPanel.tsx`:183 | `minimum-billable-time` | no: a number comes back | "15" | `0` | – | `1` |
| `packages/billing/src/components/billing-dashboard/service-configurations/HourlyServiceConfigPanel.tsx`:212 | `round-up-to-nearest` | no: a number comes back | "15" | `0` | – | `1` |
| `packages/clients/src/components/clients/ClientPrepaidBalanceAlertSettings.tsx`:591 | `prepaid-bucket-replenishment-minutes` | yes | – | `1` | – | `1` |
| `packages/clients/src/components/clients/ClientPrepaidBalanceAlertSettings.tsx`:648 | `contractBucketMinutes` | yes | "Bucket top-up minutes" | `0` | – | `1` |
| `packages/clients/src/components/interactions/QuickAddInteraction.tsx`:1415 | `durationMinutes` | yes | "0" | `0` | `59` | – |
| `packages/integrations/src/components/settings/integrations/telephony/ThreecxIntegrationSettings.tsx`:424 | `threecx-cdr-lookback` | yes | – | `1` | `365` | – |
| `packages/sla/src/components/SlaPolicyForm.tsx`:930 | `'sla-target-response-custom-${target.priority_id}'` | yes | "Minutes" | `1` | – | – |
| `packages/sla/src/components/SlaPolicyForm.tsx`:969 | `'sla-target-resolution-custom-${target.priority_id}'` | yes | "Minutes" | `1` | – | – |
| `server/src/components/settings/security/AdminWebhooksSetup.tsx`:1590 | `inbound-webhook-idempotency-window` | no: a number comes back | – | `60` | – | – |
| `server/src/components/telephony/QuickCallTicketForm.tsx`:466 | `quick-call-time-minutes` | yes | – | `0` | – | – |

### Days/periods (40)

| File:line | Field | Can be emptied | No value shows | min | max | step |
|---|---|---|---|---|---|---|
| `ee/packages/workflows/src/components/automation-hub/WorkflowScheduleDialog.tsx`:1412 | `schedule-dialog-recurring-day-of-month` | yes | – | `1` | `31` | – |
| `ee/server/src/components/settings/integrations/HuntressIntegrationSettings.tsx`:442 | `huntress-poll-interval` | yes | – | `1` | `60` | – |
| `ee/server/src/components/workflow-designer/DateTriggerStatusAgeFields.tsx`:100 | `workflow-date-status-days` | yes | – | `1` | `365` | – |
| `ee/server/src/components/workflow-designer/DateTriggerStatusAgeFields.tsx`:122 | `workflow-date-status-repeat-days` | yes | – | `1` | `365` | – |
| `ee/server/src/components/workflow-designer/WorkflowDesigner.tsx`:4828 | `workflow-date-offset` | no: a number comes back | – | `0` | `365` | – |
| `ee/server/src/components/workflow-designer/WorkflowDesigner.tsx`:7880 | `'time-wait-duration-days-${step.id}'` | yes | – | – | – | – |
| `packages/assets/src/components/settings/AssetCheckoutSettings.tsx`:254 | `asset-checkout-settings-default-period` | yes | "Open-ended" | `1` | `MAX_DEFAULT_CHECKOUT_PERIOD_DAYS` | `1` |
| `packages/assets/src/components/settings/AssetCheckoutSettings.tsx`:284 | `asset-checkout-settings-reminder-lead` | yes | "Disabled" | `1` | `MAX_REMINDER_LEAD_DAYS` | `1` |
| `packages/assets/src/components/tabs/CreateMaintenanceScheduleDialog.tsx`:356 | `frequency-interval` | yes | "1" | `1` | – | – |
| `packages/billing/src/components/billing-dashboard/contracts/ContractDetail.tsx`:2364 | `'assignment-notice-period-${assignment.client_contract_id}'` | no: a number comes back | "e.g., 30" | `0` | – | `1` |
| `packages/billing/src/components/billing-dashboard/contracts/ContractDetail.tsx`:2402 | `'assignment-renewal-term-${assignment.client_contract_id}'` | yes | "e.g., 12" | `1` | – | `1` |
| `packages/billing/src/components/billing-dashboard/contracts/ContractDialog.tsx`:639 | `quick-add-notice-period-days` | yes | "e.g., 30" | `0` | – | `1` |
| `packages/billing/src/components/billing-dashboard/contracts/ContractDialog.tsx`:658 | `quick-add-renewal-term-months` | yes | "e.g., 12" | `1` | – | `1` |
| `packages/billing/src/components/billing-dashboard/contracts/PrepaidBlockConfigFields.tsx`:222 | `'${idPrefix}-expiry-months'` | yes | "Never expires" | `1` | `120` | – |
| `packages/billing/src/components/billing-dashboard/contracts/PricingScheduleDialog.tsx`:394 | `duration-value` | yes | "e.g., 6" | `1` | – | – |
| `packages/billing/src/components/billing-dashboard/contracts/wizard-steps/ContractBasicsStep.tsx`:595 | `notice-period-fixed` | no: a number comes back | "e.g., 30" | `0` | – | `1` |
| `packages/billing/src/components/billing-dashboard/contracts/wizard-steps/ContractBasicsStep.tsx`:622 | `renewal-term-fixed` | yes | "e.g., 12" | `1` | – | `1` |
| `packages/billing/src/components/billing-dashboard/contracts/wizard-steps/ContractBasicsStep.tsx`:705 | `notice-period-evergreen` | no: a number comes back | "e.g., 30" | `0` | – | `1` |
| `packages/billing/src/components/billing-dashboard/contracts/wizard-steps/ContractBasicsStep.tsx`:732 | `renewal-term-evergreen` | yes | "e.g., 12" | `1` | – | `1` |
| `packages/billing/src/components/billing-dashboard/quotes/QuoteApprovalDashboard.tsx`:241 | `quote-email-link-review-lifetime` | yes | "Default: until the quote expires" | `24` | `2160` | `1` |
| `packages/billing/src/components/settings/billing/CreditExpirationSettings.tsx`:141 | `expiration-days` | yes | – | `1` | – | – |
| `packages/billing/src/components/settings/billing/PaymentTermEditor.tsx`:135 | `payment-term-days` | yes | – | `calendar ? 1 : 0` | `calendar ? 31 : 3650` | – |
| `packages/billing/src/components/settings/billing/QuoteSettings.tsx`:74 | `default-quote-validity-days` | yes | – | `MIN_QUOTE_VALIDITY_DAYS` | `MAX_QUOTE_VALIDITY_DAYS` | `1` |
| `packages/client-portal/src/components/billing/AlgaPayPaymentMethodsPanel.tsx`:483 | `'portal-algapay-notice-${profile.billingProfileId}'` | yes | – | `0` | `30` | – |
| `packages/clients/src/components/clients/AlgaPayBillingProfileAutopay.tsx`:325 | `'msp-algapay-notice-${billingProfileId}'` | yes | – | `0` | `30` | – |
| `packages/clients/src/components/clients/ClientContractDialog.tsx`:326 | `client-contract-notice-period-days` | yes | "e.g., 30" | `0` | – | `1` |
| `packages/clients/src/components/clients/ClientContractDialog.tsx`:341 | `client-contract-renewal-term-months` | yes | "e.g., 12" | `1` | – | `1` |
| `packages/clients/src/components/clients/ClientCreditExpirationSettings.tsx`:219 | `expiration-days` | yes | – | `1` | – | – |
| `packages/clients/src/components/clients/ClientPrepaidBalanceAlertSettings.tsx`:606 | `prepaid-replenishment-horizon` | yes | – | `0` | `3650` | `1` |
| `packages/clients/src/components/clients/ClientPrepaidBalanceAlertSettings.tsx`:649 | `contractHorizonDays` | yes | – | `0` | – | `1` |
| `packages/integrations/src/components/settings/integrations/RmmAlertAutomationSettings.tsx`:1820 | `'${provider}-polling-interval'` | no: 0 or not a number | – | `5` | `60` | – |
| `packages/integrations/src/components/settings/integrations/RmmDeviceSyncSettings.tsx`:171 | `'${provider}-device-sync-interval'` | yes | – | `DEVICE_SYNC_MIN_MINUTES` | `DEVICE_SYNC_MAX_MINUTES` | `1` |
| `packages/inventory/src/components/VendorPriceList.tsx`:263 | `vendor-offer-lead-time` | yes | – | – | – | – |
| `packages/jobs/src/components/monitoring/ClearJobHistoryButton.tsx`:141 | `clear-job-history-days` | yes | – | `1` | – | `1` |
| `packages/marketing/src/components/SequenceDialog.tsx`:197 | `'marketing-sequence-step-${index}-delay'` | yes | – | `0` | – | – |
| `server/src/app/msp/settings/opportunities/OpportunitiesSettingsBody.tsx`:224 | `opportunities-settings-nudge-days` | no: a number comes back | – | – | – | – |
| `server/src/app/msp/settings/opportunities/OpportunitiesSettingsBody.tsx`:231 | `opportunities-settings-interrupt-days` | no: a number comes back | – | – | – | – |
| `server/src/app/msp/settings/opportunities/OpportunitiesSettingsBody.tsx`:272 | `opportunities-settings-renewal-lead` | no: a number comes back | – | – | – | – |
| `server/src/app/msp/settings/opportunities/OpportunitiesSettingsBody.tsx`:288 | `opportunities-settings-asset-age` | no: a number comes back | – | – | – | – |
| `server/src/app/msp/settings/opportunities/OpportunityStepTemplatesSettings.tsx`:140 | `'opportunity-step-template-${stage}-offset-${index}'` | no: a number comes back | – | – | – | – |

### Quantity/count (64)

| File:line | Field | Can be emptied | No value shows | min | max | step |
|---|---|---|---|---|---|---|
| `ee/server/src/components/billing/simulator/AssumptionsPanel.tsx`:284 `<input>` | `'assumption-flat-${row.lineKey}-${row.serviceId}'` | no: a number comes back | – | `0` | – | `any` |
| `ee/server/src/components/billing/simulator/AssumptionsPanel.tsx`:387 `<input>` | `'assumption-override-${row.lineKey}-${row.serviceId}-${peri…` | no: a number comes back | `String(flat)` | – | – | `any` |
| `ee/server/src/components/billing/simulator/ScenarioPanel.tsx`:1239 `<input>` | `service.quantity` | no: a number comes back | – | `1` | – | – |
| `ee/server/src/components/billing/simulator/ScenarioPanel.tsx`:1380 `<input>` | `config.minimum_usage ?? ""` | yes | "minimum" | – | – | – |
| `ee/server/src/components/billing/simulator/ScenarioPanel.tsx`:1439 `<input>` | `tier.min_quantity` | no: 0 or not a number | – | – | – | – |
| `ee/server/src/components/billing/simulator/ScenarioPanel.tsx`:1461 `<input>` | `tier.max_quantity ?? ""` | yes | – | – | – | – |
| `ee/server/src/components/licensing/LicensePurchaseForm.tsx`:579 | `licenses-to-add` | no: a number comes back | – | `1` | – | `1` |
| `ee/server/src/components/licensing/ReduceLicensesModal.tsx`:281 | `new-quantity` | no: a number comes back | – | `1` | `currentLicenseCount - 1` | – |
| `ee/server/src/components/workflow-designer/WorkflowDeadLetterQueue.tsx`:113 | `workflow-dead-letter-min-retries` | yes | "3" | – | – | – |
| `ee/server/src/components/workflow-designer/WorkflowDesigner.tsx`:7548 | `'foreach-concurrency-${step.id}'` | no: 0 or not a number | – | – | – | – |
| `packages/assets/src/components/AssetForm.tsx`:898 | `formData.workstation.cpu_cores ?? ''` | yes | – | – | – | – |
| `packages/assets/src/components/AssetForm.tsx`:988 | `formData.network_device.port_count ?? ''` | yes | – | – | – | – |
| `packages/assets/src/components/AssetForm.tsx`:1073 | `formData.server.cpu_cores ?? ''` | yes | – | – | – | – |
| `packages/assets/src/components/AssetForm.tsx`:1251 | `formData.printer.monthly_duty_cycle ?? ''` | yes | – | – | – | – |
| `packages/assets/src/components/custody/CustodyFields.tsx`:254 | `'${idPrefix}-accessory-${index}-qty'` | no: a number comes back | – | `1` | `999` | – |
| `packages/assets/src/components/licenses/LicenseFormDialog.tsx`:254 | `'${id}-seats'` | yes | – | `1` | – | `1` |
| `packages/billing/src/components/billing-dashboard/ContractLineDialog.tsx`:685 | `'quantity-${index}'` | no: a number comes back | – | `isUnitFixedService(service) ? '0' : '1'` | – | `1` |
| `packages/billing/src/components/billing-dashboard/ContractLines.tsx`:391 | `value?.toString() \|\| ''` | yes | – | – | – | – |
| `packages/billing/src/components/billing-dashboard/EditContractLineServiceQuantityDialog.tsx`:135 | `quantity-input` | yes | – | `1` | – | `1` |
| `packages/billing/src/components/billing-dashboard/FixedContractLinePresetServicesList.tsx`:306 | `'preset-service-quantity-${record.service_id}'` | yes | – | `isUnitFixedService(record) ? '0' : '1'` | – | `1` |
| `packages/billing/src/components/billing-dashboard/LineItem.tsx`:517 | `quantity-input` | no: a number comes back | – | `0.01` | – | `0.01` |
| `packages/billing/src/components/billing-dashboard/LineItem.tsx`:537 | `quantity-input` | no: a number comes back | – | `0.01` | – | `0.01` |
| `packages/billing/src/components/billing-dashboard/LineItem.tsx`:556 | `credit-unit-input` | no: a number comes back | – | `0` | – | `amountStep` |
| `packages/billing/src/components/billing-dashboard/ManualInvoices.tsx`:2090 | `partial-period-units-input` | yes | – | `0` | – | `0.01` |
| `packages/billing/src/components/billing-dashboard/UsagePeriodTotalQuickEntry.tsx`:94 | `'period-total-quantity-${entryId}'` | yes | "0" | `0` | – | `1` |
| `packages/billing/src/components/billing-dashboard/UsageTracking.tsx`:842 | `quantity-input` | no: 0 or not a number | – | – | – | – |
| `packages/billing/src/components/billing-dashboard/contract-lines/EditContractLineServiceQuantityDialog.tsx`:96 | `service-quantity-input` | no: a number comes back | – | `1` | – | – |
| `packages/billing/src/components/billing-dashboard/contract-lines/ServiceTierEditor.tsx`:167 | `'tier-${serviceId}-${tier.id}-from'` | yes | – | `0` | – | `1` |
| `packages/billing/src/components/billing-dashboard/contract-lines/ServiceTierEditor.tsx`:182 | `'tier-${serviceId}-${tier.id}-to'` | yes | "Unlimited" | `tier.fromAmount` | – | `1` |
| `packages/billing/src/components/billing-dashboard/contract-lines/ServiceUsageConfigForm.tsx`:176 | `'minimum-usage-${serviceId}'` | yes | "0" | `0` | – | `1` |
| `packages/billing/src/components/billing-dashboard/contracts/ContractLines.tsx`:2400 | `'quantity-${serviceConfig.configuration.config_id}'` | yes | – | `isUnitPriced ? "0" : "1"` | – | – |
| `packages/billing/src/components/billing-dashboard/contracts/CreateCustomContractLineDialog.tsx`:512 | `'quantity-${index}'` | no: 0 or not a number | – | `0` | – | – |
| `packages/billing/src/components/billing-dashboard/contracts/QuantityInput.tsx`:28 | `id` | yes | – | `String(min)` | – | `1` |
| `packages/billing/src/components/billing-dashboard/contracts/RecurringUnitSchedulePanel.tsx`:594 | `'recurring-quantity-${configId}'` | yes | – | `0` | – | `1` |
| `packages/billing/src/components/billing-dashboard/contracts/template-wizard/TemplateServicePreviewSection.tsx`:145 | `'preview-quantity-${service.id}'` | no: a number comes back | – | `service.recurringUnits ? '0' : '1'` | – | – |
| `packages/billing/src/components/billing-dashboard/contracts/template-wizard/steps/TemplateProductsStep.tsx`:143 | `'template-product-quantity-${index}'` | no: a number comes back | – | `1` | – | – |
| `packages/billing/src/components/billing-dashboard/contracts/wizard-steps/ProductsStep.tsx`:180 | `'product-quantity-${index}'` | no: a number comes back | – | `1` | – | – |
| `packages/billing/src/components/billing-dashboard/contracts/wizard-steps/TemplateLinesStep.tsx`:572 | `'tpl-qty-${lineId}-${service.service_id}'` | no: a number comes back | – | `0` | – | – |
| `packages/billing/src/components/billing-dashboard/service-config/ServiceRateTiers.tsx`:334 | `'min-quantity-${tier.id}'` | no: a number comes back | – | `1` | – | – |
| `packages/billing/src/components/billing-dashboard/service-config/ServiceRateTiers.tsx`:344 | `'max-quantity-${tier.id}'` | yes | "Unlimited" | `tier.minQuantity + 1` | – | – |
| `packages/billing/src/components/billing-dashboard/service-configurations/BaseServiceConfigPanel.tsx`:177 | `service-quantity` | yes | "Enter quantity" | `0` | – | `1` |
| `packages/billing/src/components/billing-dashboard/service-configurations/UsageServiceConfigPanel.tsx`:359 | `'${idPrefix}minimum-usage'` | no: a number comes back | "0" | `0` | – | `1` |
| `packages/billing/src/components/billing-dashboard/service-configurations/UsageServiceConfigPanel.tsx`:446 | `'${idPrefix}tier-${tier.id}-from'` | no: 0 or not a number | – | `0` | – | `1` |
| `packages/billing/src/components/billing-dashboard/service-configurations/UsageServiceConfigPanel.tsx`:463 | `'${idPrefix}tier-${tier.id}-to'` | yes | "Unlimited" | `tier.min_quantity + 1` | – | `1` |
| `packages/billing/src/components/settings/billing/QuickAddService.tsx`:806 | `inventoryCount` | no: 0 or not a number | "Inventory count" | – | – | – |
| `packages/billing/src/components/settings/billing/ServiceCatalogManager.tsx`:1654 | `inventory-count` | no: a number comes back | "Inventory count" | – | – | – |
| `packages/inventory/src/components/ClientStockPoolsSection.tsx`:525 | `client-stock-pool-quantity` | yes | – | `1` | `activeItem.available` | `1` |
| `packages/inventory/src/components/CycleCountsManager.tsx`:408 | `'count-qty-${line.service_id}'` | yes | – | `0` | – | – |
| `packages/inventory/src/components/KitManager.tsx`:619 | `kit-component-quantity` | yes | – | `1` | – | `1` |
| `packages/inventory/src/components/KitManager.tsx`:805 | `kit-sales-order-preview-quantity` | yes | – | `1` | – | `1` |
| `packages/inventory/src/components/PurchaseOrdersManager.tsx`:814 | `'purchase-order-line-qty-${idx}'` | yes | – | `1` | – | `1` |
| `packages/inventory/src/components/PurchaseOrdersManager.tsx`:937 | `'receive-line-qty-${line.po_line_id}'` | yes | – | `1` | – | – |
| `packages/inventory/src/components/SalesOrderDetail.tsx`:892 | `so-fulfill-quantity` | yes | – | `1` | `remainingOf(fulfillLine)` | – |
| `packages/inventory/src/components/SalesOrdersManager.tsx`:896 | `'sales-order-line-qty-${idx}'` | yes | – | `1` | – | `1` |
| `packages/inventory/src/components/StockOverview.tsx`:733 | `receive-stock-quantity` | yes | – | `1` | – | `1` |
| `packages/inventory/src/components/StockUnitsManager.tsx`:846 | `restock-quantity` | yes | – | `1` | – | – |
| `packages/inventory/src/components/TransfersManager.tsx`:519 | `'transfer-line-quantity-${idx}'` | no: 0 or not a number | – | – | – | – |
| `packages/inventory/src/components/TransfersManager.tsx`:632 | `'load-list-qty-${row.service_id}'` | no: 0 or not a number | – | `0` | `Math.max(0, row.source_available)` | – |
| `server/src/components/co-managed/CoManagedClientSetup.tsx`:128 | `'${idPrefix}-seats'` | no: 0 or not a number | – | `1` | `capacity?.available ?? 0` | `1` |
| `server/src/components/co-managed/CoManagedPoolQuantity.tsx`:56 | `inputId` | no: 0 or not a number | – | `min` | `max` | `1` |
| `server/src/components/co-managed/CoManagedSeatPanel.tsx`:119 | `'${idPrefix}-seat-allocation'` | no: 0 or not a number | – | `1` | – | `1` |
| `server/src/components/co-managed/CoManagedSeatSetup.tsx`:269 | `'${idPrefix}-seat-count'` | no: 0 or not a number | – | `1` | `purchaseOpen ? undefined : Math.max(1, …` | `1` |
| `server/src/components/co-managed/CoManagedUpgradeBilling.tsx`:32 | `co-upgrade-paid-seats` | no: 0 or not a number | – | `seatsRequired` | `100000` | `1` |
| `server/src/components/co-managed/CoManagedUpgradePurchase.tsx`:60 | `co-upgrade-purchase-quantity` | no: 0 or not a number | – | `seatsRequired` | `100000` | `1` |

### Money/rate (37)

| File:line | Field | Can be emptied | No value shows | min | max | step |
|---|---|---|---|---|---|---|
| `ee/server/src/components/billing/simulator/ScenarioPanel.tsx`:159 `<input>` | `'${id}-input'` | yes | – | – | – | `0.01` |
| `ee/server/src/components/billing/simulator/ScenarioPanel.tsx`:1055 `<input>` | `line.overtime_rate == null ? "" : line.overtime_rate / 100` | no: a number comes back | "overtime rate per hour" | – | – | – |
| `ee/server/src/components/billing/simulator/ScenarioPanel.tsx`:1485 `<input>` | `tier.rate / 100` | no: a number comes back | – | – | – | – |
| `ee/server/src/components/billing/simulator/ScenarioPanel.tsx`:1835 `<input>` | `schedule.custom_rate == null ? "" : schedule.custom_rate / …` | no: a number comes back | – | – | – | `1 / scheduleRateFactor` |
| `ee/server/src/components/billing/simulator/ScenarioPanel.tsx`:2142 `<input>` | `adjustment.amount / 100` | no: a number comes back | – | – | – | – |
| `ee/server/src/components/settings/account/AiUsageSection.tsx`:620 | `ai-usage-autotopup-threshold` | yes | – | `0` | – | – |
| `packages/billing/src/components/billing-dashboard/ContractLines.tsx`:357 | `value?.toString() \|\| ''` | yes | – | – | – | – |
| `packages/billing/src/components/billing-dashboard/CreditApplicationUI.tsx`:329 | `amount-input` | no: a number comes back | – | `protectedListing ? 1 : 0` | `protectedListing ? protectedMaxAmount :…` | `protectedListing ? 1 : 0.01` |
| `packages/billing/src/components/billing-dashboard/LineItem.tsx`:707 | `rate-input` | no: a number comes back | – | – | – | `amountStep` |
| `packages/billing/src/components/billing-dashboard/contract-lines/ServiceBucketConfigForm.tsx`:134 | `'overage-rate-${unitNameSingularLower}-input-${serviceId}'` | yes | "Enter overage rate" | `0` | – | `0.01` |
| `packages/billing/src/components/billing-dashboard/contract-lines/ServiceTierEditor.tsx`:201 | `'tier-${serviceId}-${tier.id}-rate'` | yes | – | `0` | – | `0.01` |
| `packages/billing/src/components/billing-dashboard/contracts/BucketPoolEditor.tsx`:395 | `rateInput` | yes | – | `0` | – | `0.01` |
| `packages/billing/src/components/billing-dashboard/contracts/BucketPoolEditor.tsx`:614 | `overageRate` | yes | – | `0` | – | `0.01` |
| `packages/billing/src/components/billing-dashboard/contracts/ContractLineRateDialog.tsx`:92 | `custom-rate` | yes | – | `0` | – | `0.01` |
| `packages/billing/src/components/billing-dashboard/contracts/ContractLines.tsx`:2441 | `'rate-${serviceConfig.configuration.config_id}'` | no: a number comes back | `isRecurringProduct && productCatalogCur…` | `0` | – | `0.01` |
| `packages/billing/src/components/billing-dashboard/contracts/ContractPlanRateDialog.tsx`:88 | `custom-rate` | yes | – | `0` | – | `0.01` |
| `packages/billing/src/components/billing-dashboard/contracts/PricingScheduleDialog.tsx`:502 | `custom-rate` | yes | `(0).toFixed(rateFractionDigits)` | `0` | – | `String(1 / rateMinorUnitFactor)` |
| `packages/billing/src/components/billing-dashboard/contracts/RecurringUnitSchedulePanel.tsx`:644 | `'recurring-rate-${configId}'` | yes | "Inherited from catalog" | `0` | – | `0.01` |
| `packages/billing/src/components/billing-dashboard/service-config/ServiceRateTiers.tsx`:359 | `'rate-${tier.id}'` | no: a number comes back | – | `0` | – | `0.01` |
| `packages/billing/src/components/billing-dashboard/service-configurations/BaseServiceConfigPanel.tsx`:208 | `service-custom-rate` | yes | "Default: {{rate}}" | `0` | – | `0.01` |
| `packages/billing/src/components/billing-dashboard/service-configurations/BucketServiceConfigPanel.tsx`:170 | `bucket-overage-rate` | no: a number comes back | "Enter overage rate" | `0` | – | `0.01` |
| `packages/billing/src/components/billing-dashboard/service-configurations/HourlyServiceConfigPanel.tsx`:305 | `new-user-type-rate` | yes | "Enter rate" | `0` | – | `0.01` |
| `packages/billing/src/components/billing-dashboard/service-configurations/UsageServiceConfigPanel.tsx`:487 | `'${idPrefix}tier-${tier.id}-rate'` | no: 0 or not a number | – | `0` | – | `0.01` |
| `packages/billing/src/components/hour-blocks/GrantHourBlockDialog.tsx`:234 | `hb-grant-rate` | yes | – | `0` | – | `0.01` |
| `packages/billing/src/components/project-billing/BillingSetupWizard.tsx`:184 | `billing-setup-total` | yes | "0.00" | `0` | – | `0.01` |
| `packages/billing/src/components/project-billing/BillingSetupWizard.tsx`:213 | `billing-setup-cap` | yes | "No cap" | `0` | – | `0.01` |
| `packages/billing/src/components/project-billing/CapPanel.tsx`:121 | `billing-cap-amount` | yes | "No cap" | `0` | – | `0.01` |
| `packages/billing/src/components/project-billing/PhaseRateOverridesEditor.tsx`:223 | `billing-override-rate` | yes | "Leave blank to keep" | `0` | – | `0.01` |
| `packages/billing/src/components/project-billing/ProjectBillingView.tsx`:318 | `billing-terms-total` | yes | – | `0` | – | `0.01` |
| `packages/billing/src/components/project-billing/ScheduleEntryDialog.tsx`:244 | `billing-entry-amount` | yes | "0.00" | `0` | – | `0.01` |
| `packages/billing/src/components/settings/billing/CostRatesSettings.tsx`:493 | `cost-rate-amount` | yes | – | `0` | – | `0.01` |
| `packages/billing/src/components/settings/tax/TaxThresholdEditor.tsx`:462 | `preview-amount` | no: a number comes back | – | – | – | – |
| `packages/billing/src/components/settings/tax/TaxThresholdEditor.tsx`:525 | `tax-threshold-min-field` | no: a number comes back | "e.g., 0" | `0` | – | `0.01` |
| `packages/billing/src/components/settings/tax/TaxThresholdEditor.tsx`:557 | `tax-threshold-max-field` | yes | "e.g., 10000 or empty" | `0` | – | `0.01` |
| `packages/clients/src/components/clients/ClientPrepaidBalanceAlertSettings.tsx`:456 | `prepaid-credit-threshold` | yes | "e.g. 500.00" | `0` | – | `0.01` |
| `packages/clients/src/components/clients/ClientPrepaidBalanceAlertSettings.tsx`:570 | `prepaid-replenishment-amount` | yes | – | `1` | – | `String(1 / 10 ** currencyFractionDigits…` |
| `packages/inventory/src/components/rma/RmaWarrantyPanel.tsx`:541 | `rma-warranty-vendor-charge-amount` | yes | – | `0.01` | – | `0.01` |

### Percent (16)

| File:line | Field | Can be emptied | No value shows | min | max | step |
|---|---|---|---|---|---|---|
| `ee/server/src/components/billing/simulator/ScenarioPanel.tsx`:1988 `<input>` | `discount.discount_type === "percentage" ? discount.value * …` | no: a number comes back | – | – | – | – |
| `ee/server/src/components/marketplace/MarketplacePricingPoliciesPanel.tsx`:619 | `marketplace-policy-rate-percent` | yes | – | `0` | `draft.pricingMode === 'target_margin' ?…` | `0.01` |
| `ee/server/src/components/workflow-designer/WorkflowDesigner.tsx`:4306 | `workflow-settings-failure-threshold` | yes | "0.5" | – | – | – |
| `packages/billing/src/components/billing-dashboard/contracts/PrepaidBlockConfigFields.tsx`:250 | `'${idPrefix}-threshold'` | yes | "No threshold" | `1` | `99` | – |
| `packages/billing/src/components/billing-dashboard/contracts/TemplateDefaultDiscountsPanel.tsx`:138 | `template-default-discount-value` | yes | – | `0.01` | – | `0.01` |
| `packages/billing/src/components/billing-dashboard/quotes/QuoteLineItemsEditor.tsx`:998 | `discountValue` | yes | `discountType === 'percentage' ? '10' : …` | `0` | – | `discountType === 'percentage' ? '1' : r…` |
| `packages/billing/src/components/project-billing/ScheduleEntryDialog.tsx`:276 | `billing-entry-percentage` | yes | "0" | `0.1` | `100` | `0.1` |
| `packages/billing/src/components/settings/tax/TaxComponentEditor.tsx`:486 | `tax-component-rate-field` | no: a number comes back | "e.g., 10" | `0` | `100` | `0.01` |
| `packages/billing/src/components/settings/tax/TaxRateDialog.tsx`:190 | `tax-rate-percentage-field` | yes | "Enter percentage" | – | – | – |
| `packages/billing/src/components/settings/tax/TaxThresholdEditor.tsx`:591 | `tax-threshold-rate-field` | no: a number comes back | "e.g., 10" | `0` | `100` | `0.01` |
| `packages/clients/src/components/clients/ClientPrepaidBalanceAlertSettings.tsx`:520 | `prepaid-bucket-percent` | yes | "e.g. 80" | `1` | `100` | `1` |
| `packages/clients/src/components/clients/TaxRateCreateForm.tsx`:199 | `tax-rate-percentage` | yes | "e.g., 8.25 *" | – | – | `0.01` |
| `packages/sla/src/components/SlaPolicyForm.tsx`:1009 | `'sla-target-escalation-1-${target.priority_id}'` | no: a number comes back | – | `0` | `200` | – |
| `packages/sla/src/components/SlaPolicyForm.tsx`:1025 | `'sla-target-escalation-2-${target.priority_id}'` | no: a number comes back | – | `0` | `200` | – |
| `packages/sla/src/components/SlaPolicyForm.tsx`:1041 | `'sla-target-escalation-3-${target.priority_id}'` | no: a number comes back | – | `0` | `200` | – |
| `packages/sla/src/components/SlaPolicyForm.tsx`:1154 | `'sla-threshold-percent-${index}'` | no: a number comes back | – | `0` | `200` | – |

### Size/limit (27)

| File:line | Field | Can be emptied | No value shows | min | max | step |
|---|---|---|---|---|---|---|
| `ee/server/src/components/credentials/CredentialFormDialog.tsx`:413 | `credential-form-generator-length` | no: a number comes back | – | `8` | `64` | – |
| `ee/server/src/components/service-principals/ServicePrincipalDialog.tsx`:186 | `service-principal-rate-max` | yes | – | – | – | – |
| `ee/server/src/components/service-principals/ServicePrincipalDialog.tsx`:196 | `service-principal-rate-refill` | yes | – | – | – | – |
| `ee/server/src/components/workflow-designer/WorkflowDesigner.tsx`:4288 | `workflow-settings-concurrency` | yes | `t('designer.propsPanel.unlimited')` | – | – | – |
| `ee/server/src/components/workflow-designer/WorkflowDesigner.tsx`:4317 | `workflow-settings-failure-min` | yes | "10" | – | – | – |
| `packages/assets/src/components/AssetForm.tsx`:910 | `formData.workstation.ram_gb ?? ''` | yes | – | – | – | – |
| `packages/assets/src/components/AssetForm.tsx`:934 | `formData.workstation.storage_capacity_gb ?? ''` | yes | – | – | – | – |
| `packages/assets/src/components/AssetForm.tsx`:1010 | `formData.network_device.power_draw_watts ?? ''` | yes | – | – | – | `0.01` |
| `packages/assets/src/components/AssetForm.tsx`:1085 | `formData.server.ram_gb ?? ''` | yes | – | – | – | – |
| `packages/billing/src/components/billing-dashboard/PropertyEditor.tsx`:77 `<input>` | `block.styles.fontSize?.replace('px', '') \|\| ''` | yes | – | – | – | – |
| `packages/billing/src/components/invoice-designer/DesignerShell.tsx`:683 | `designer-custom-width-input` | yes | – | `0` | – | `0.01` |
| `packages/billing/src/components/invoice-designer/DesignerShell.tsx`:697 | `designer-custom-height-input` | yes | – | `0` | – | `0.01` |
| `packages/billing/src/components/invoice-designer/DesignerShell.tsx`:2863 | `designer-margin-mm-input` | yes | – | `0` | `50` | `0.1` |
| `packages/billing/src/components/invoice-designer/inspector/DesignerSchemaInspector.tsx`:509 `<input>` | `domId` | yes | – | – | – | `getCssLengthStep(parsed.unit)` |
| `packages/billing/src/components/invoice-designer/inspector/DesignerSchemaInspector.tsx`:617 `<input>` | `'${domId}-${key}'` | yes | – | – | – | `getCssLengthStep(parsed.unit)` |
| `packages/billing/src/components/invoice-designer/toolbar/DesignerToolbar.tsx`:69 `<input>` | `gridSize` | no: 0 or not a number | – | `2` | `64` | – |
| `packages/billing/src/components/settings/billing/QuickAddService.tsx`:826 | `seatLimit` | no: 0 or not a number | "Seat limit" | – | – | – |
| `packages/billing/src/components/settings/billing/ServiceCatalogManager.tsx`:1680 | `seat-limit` | no: a number comes back | "Seat limit" | – | – | – |
| `packages/documents/src/components/ShareLinkDialog.tsx`:343 | `maxDownloads` | yes | "Max downloads" | `1` | – | – |
| `packages/integrations/src/components/email/MicrosoftProviderForm.tsx`:839 | `maxEmailsPerSync` | yes (form library) | – | `1` | `1000` | – |
| `packages/integrations/src/components/email/admin/EmailSettings.tsx`:646 | `daily-limit` | no: 0 or not a number | – | – | – | – |
| `packages/onboarding/src/components/steps/TicketingConfigStep.tsx`:1450 | `ticketPaddingLength` | no: a number comes back | – | `1` | `10` | – |
| `packages/reference-data/src/components/settings/NumberingSettings.tsx`:244 | `'${entityId}-padding-length-input'` | yes | – | `0` | `10` | – |
| `server/src/components/forms/builder/FormBuilderInspector.tsx`:703 | `'service-request-form-builder-rule-${rule}'` | yes | – | – | – | – |
| `server/src/components/settings/general/TicketNumberingSettings.tsx`:211 | `ticket-padding-length-input` | yes | – | `0` | `10` | – |
| `server/src/components/settings/security/AdminApiKeysSetup.tsx`:362 | `'api-rate-limit-max-tokens-${record.api_key_id}'` | yes | – | `1` | – | – |
| `server/src/components/settings/security/AdminApiKeysSetup.tsx`:371 | `'api-rate-limit-refill-${record.api_key_id}'` | yes | – | `1` | – | – |

### Order/position (28)

| File:line | Field | Can be emptied | No value shows | min | max | step |
|---|---|---|---|---|---|---|
| `ee/server/src/components/billing/simulator/ScenarioPanel.tsx`:2166 `<input>` | `(adjustment.period_index ?? 0) + 1` | no: a number comes back | – | `1` | – | – |
| `ee/server/src/components/workflow-designer/WorkflowDesigner.tsx`:4487 | `workflow-designer-version` | no: 0 or not a number | – | `1` | – | – |
| `ee/server/src/components/workflow-designer/WorkflowDesigner.tsx`:7591 | `'call-workflow-version-${step.id}'` | no: 0 or not a number | – | – | – | – |
| `ee/server/src/components/workflow-designer/WorkflowRunList.tsx`:786 | `workflow-runs-version` | yes | "Any version" | – | – | – |
| `packages/assets/src/components/settings/AssetTypesManager.tsx`:537 | `assets-types-display-order-input` | no: a number comes back | – | `0` | – | – |
| `packages/billing/src/components/billing-dashboard/contracts/ContractDiscounts.tsx`:523 | `contract-discount-priority` | yes | "Optional" | – | – | – |
| `packages/billing/src/components/billing-dashboard/documents/DocumentTemplateEditor.tsx`:516 | `document-template-version-input` | no: a number comes back | – | `1` | – | `1` |
| `packages/billing/src/components/billing-dashboard/quotes/QuoteDocumentTemplateEditor.tsx`:603 | `quote-template-version-input` | no: a number comes back | – | `1` | – | `1` |
| `packages/billing/src/components/settings/billing/ServiceCategoriesSettings.tsx`:452 | `display_order` | no: a number comes back | "Enter display order" | – | – | – |
| `packages/billing/src/components/settings/billing/ServiceTypeSettings.tsx`:502 | `order-number` | yes | "e.g., 1, 2, 3..." | – | – | – |
| `packages/billing/src/components/settings/billing/ServiceTypeSettings.tsx`:760 | `resolution.newOrder \|\| ''` | no: 0 or not a number | – | – | – | – |
| `packages/billing/src/components/settings/tax/TaxComponentEditor.tsx`:517 | `tax-component-sequence-field` | no: a number comes back | "e.g., 1" | `1` | – | – |
| `packages/documents/src/components/DocumentForm.tsx`:157 | `order-number-input` | yes (form library) | – | – | – | – |
| `packages/onboarding/src/components/steps/BillingSetupStep.tsx`:383 | `displayOrder` | no: a number comes back | "Leave empty for auto-generate" | – | – | – |
| `packages/onboarding/src/components/steps/TicketingConfigStep.tsx`:1470 | `ticketStartNumber` | no: a number comes back | – | `1` | – | – |
| `packages/onboarding/src/components/steps/TicketingConfigStep.tsx`:1625 | `new-board-order` | no: a number comes back | "Leave empty for auto-generate" | – | – | – |
| `packages/onboarding/src/components/steps/TicketingConfigStep.tsx`:2226 | `new-category-order` | no: a number comes back | "Leave empty for auto-generate" | – | – | – |
| `packages/onboarding/src/components/steps/TicketingConfigStep.tsx`:2792 | `new-status-order` | no: a number comes back | "Leave empty for auto-generate" | – | – | – |
| `packages/onboarding/src/components/steps/TicketingConfigStep.tsx`:3337 | `new-priority-order` | no: a number comes back | "Leave empty for auto-generate" | – | – | – |
| `packages/reference-data/src/components/dialogs/ConflictResolutionDialog.tsx`:197 | `resolution.newOrder \|\| existingOrder + 1` | no: a number comes back | "Enter new order" | – | – | – |
| `packages/reference-data/src/components/dialogs/StatusDialog.tsx`:198 | `status-order` | no: a number comes back | – | `1` | `100` | – |
| `packages/reference-data/src/components/settings/NumberingSettings.tsx`:264 | `'${entityId}-initial-value-input'` | yes | `t('numbering.fields.initialValue.placeh…` | `1` | – | – |
| `packages/reference-data/src/components/settings/NumberingSettings.tsx`:284 | `'${entityId}-last-number-input'` | yes | – | `settings?.initial_value ?? 1` | – | – |
| `packages/reference-data/src/components/settings/PrioritySettings.tsx`:484 | `level` | yes (form library) | – | `1` | `100` | – |
| `server/src/app/msp/service-requests/ServiceRequestDefinitionEditorPage.tsx`:1069 | `service-request-basics-sort-order` | yes | – | – | – | – |
| `server/src/components/settings/general/QuickAddInteractionType.tsx`:191 | `display-order` | no: a number comes back | `t('interactions.quickAdd.fields.display…` | `1` | – | – |
| `server/src/components/settings/general/TicketNumberingSettings.tsx`:234 | `ticket-initial-value-input` | yes | `t('ticketing.numbering.fields.initialVa…` | `1` | – | – |
| `server/src/components/settings/general/TicketNumberingSettings.tsx`:257 | `ticket-last-number-input` | yes | – | `settings.initial_value ?? 1` | – | – |

### Port (4)

| File:line | Field | Can be emptied | No value shows | min | max | step |
|---|---|---|---|---|---|---|
| `ee/server/src/components/ImapProviderForm.tsx`:315 | `port` | yes (form library) | – | – | – | – |
| `ee/server/src/components/settings/email/ManagedEmailSettings.tsx`:660 | `smtp-port` | no: a number comes back | "587" | – | – | – |
| `packages/integrations/src/components/email/ImapProviderForm.tsx`:334 | `port` | yes (form library) | – | – | – | – |
| `packages/integrations/src/components/email/admin/EmailSettings.tsx`:320 | `smtp-port` | no: 0 or not a number | "587" | – | – | – |

### Mixed/other (13)

| File:line | Field | Can be emptied | No value shows | min | max | step |
|---|---|---|---|---|---|---|
| `ee/server/src/components/billing/simulator/ScenarioPanel.tsx`:1569 `<input>` | `line.contract_line_type === "Usage" ? config.total_minutes …` | yes | – | – | – | – |
| `ee/server/src/components/settings/extensions/ExtensionSettings.tsx`:539 | `'setting-${key}'` | no: 0 or not a number | `placeholder \|\| ''` | – | – | – |
| `ee/server/src/components/workflow-designer/WorkflowConditionBuilder.tsx`:345 | `'${idPrefix}-number'` | yes | "Number" | – | – | – |
| `ee/server/src/components/workflow-designer/WorkflowDesigner.tsx`:7788 | `'event-wait-filter-value-${step.id}-${index}'` | no: 0 or not a number | – | – | – | – |
| `ee/server/src/components/workflow-designer/WorkflowDesigner.tsx`:8282 | `'config-${stepId}-${key}'` | no: 0 or not a number | – | – | – | – |
| `ee/server/src/components/workflow-designer/mapping/InputMappingEditor.tsx`:1543 | `'${idPrefix}-literal-num'` | no: 0 or not a number | – | – | – | – |
| `packages/assets/src/components/shared/CustomTypeFieldsPanel.tsx`:40 | `fieldId` | yes | – | – | – | – |
| `packages/billing/src/components/billing-dashboard/contracts/BucketPoolEditor.tsx`:428 | `ruleMultiplierInput` | yes | – | `0.001` | – | `0.001` |
| `packages/billing/src/components/billing-dashboard/contracts/BucketPoolEditor.tsx`:507 | `newMultiplier` | yes | – | `0.001` | – | `0.001` |
| `packages/billing/src/components/billing-dashboard/contracts/BucketPoolEditor.tsx`:668 | `multiplier` | yes | – | `0.001` | – | `0.001` |
| `packages/billing/src/components/billing-dashboard/contracts/BucketPoolEditor.tsx`:711 | `afterHoursMultiplier` | yes | – | `0.001` | – | `0.001` |
| `packages/billing/src/components/invoice-designer/inspector/DesignerSchemaInspector.tsx`:900 | `domId` | no: 0 or not a number | `examplePlaceholder(field.placeholder)` | `0` | – | – |
| `server/src/components/forms/builder/FormBuilderVisibilityRules.tsx`:162 | `'${idBase}-value'` | yes | – | – | – | – |
