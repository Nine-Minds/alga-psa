# Number fields: audit

Every `type="number"` field in the app at 5e22fa1bbb, in the scope of the `ui-raw-number-field`
rule (`.tsx` outside `packages/ui` and `packages/ui-kit`, without tests and stories): 333 fields
in 175 files. Lines in Part 1 are those of that commit; lines in Part 2 are
those after the move. The rules are in
[Number fields](../../../docs/ui/design_guidelines.md#number-fields).

- Part 1, projects, scheduling and tickets: 55 fields, read one by one and moved to the shared
  control.
- Part 2, everything else: moved by the next card, together with the fields the rule could not see
  then (text fields with `inputMode="decimal"`, and fields that chose their type in code) and five
  fields inside `packages/ui`. It lists 349 controls: a field that switched between percent and
  money is two controls now.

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

## Part 2: moved

The tables come from a script that compares each field before and after the move; what a field
stores was assigned by hand, from the migrations and the save paths. The exceptions below were
checked by reading the save path.

- **Decimals**: the most a field keeps. "money" is `CurrencyInput`, the rest is `NumericInput`.
- **Limits**: applied when the field is left. In billing they are set only where saving already
  refuses a number outside them.
- **Left empty**: **E** it stays empty, **R** the field is required and saving asks for a value,
  **D (n)** the default n comes back, visibly. With E, saving does what it did before with an
  empty field: it saves nothing, null or 0, or its own check asks for a value. "The last number typed
  stays" is said of fields that ignore an emptied value: 365 backspaced to empty shows 3 again. They
  stored every key before as well.
- **Saved when empty**: "same", or what was saved before → what is saved now. The 18 changes are
  all faults of the old field.
- **†** the old check could not see this field.

### Other differences on save

| Where | Before | Now |
|---|---|---|
| Quote discount percent (`quote_items.discount_percentage`, integer) | 12.5 was saved as 13 | cut to 12 while it is typed |
| Marketing step delay | 1.5 was rounded to 2 | cut to 1 |
| Weekly capacity of a user (integer) | 37.5 was rounded to 38 | cut to 37 |
| Preset rate or minutes that are only entered and left | the shown value became the user's own | nothing changes |
| Designer field that is only entered and left | wrote 0, or emptied a custom CSS value | nothing changes |
| Contract quantity, minutes, notice days, months, priority, usage tiers; tax components and thresholds | a decimal was refused by the integer column | the fraction is cut |
| Included pool hours, discount percent | any number of decimals | 2 decimals |
| Invoice line quantity | the browser refused 0 | 0 is accepted |
| Template amount with more decimals than the currency has: 1.999 typed over 5.00 | 5.00 came back | the last amount that fits stays, visibly: 1.99 |

### Visible differences

- No browser arrows; scrolling never changes a number.
- An empty field shows a grey 0 (money 0.00) in place of examples such as "e.g. 30". Words stay
  where empty has a meaning. A stored 0 that means "none" reads as that grey 0.
- Money shows its currency sign and thousands separators.
- A number outside the limits moves to the nearest limit when the field is left.
- The raw inputs of the contract simulator and the document designer look like other fields.
- Letters in a money field are not read: "5 dollars" is 5, so the "decimal separator" message of the
  tax cap no longer appears for it.
- In a settings group a money field has the one width of short controls, like every number field.
- Quote line: the quantity and the unit price keep room for the number while they are edited, at
  least 80 and 128 px. In a narrow window the line table then scrolls sideways
  to the open field, until the field is left.
- The rate of a usage preset service and of a usage tier is 128 px wide, not 96, to make room for
  the currency sign.

### Removed per-screen handling

- Wheel handlers: `ContractLineDialog`, `contracts/ContractLines`, `CreateCustomContractLineDialog`,
  `PrepaidBlockConfigFields`, `BillingSetupWizard`, `ProjectBillingView`, `DesignerSchemaInspector`,
  `LicensePurchaseForm`, `WorkflowRunList`.
- Spin-button CSS: `ContractLineRateDialog`, `ContractPlanRateDialog`, `PricingScheduleDialog`,
  `ContractLineEditDialog`.

### Not moved

- `ee/extensions/softwareone-ext`: one number field, "Sync Interval". The extension has its own
  build, draws all its inputs by hand and is outside the lint scope.

### Enterprise (60)

| File:line | Field | Decimals | Limits | Stored as | Left empty | Saved when empty |
|---|---|---|---|---|---|---|
| `ee/packages/workflows/automation-hub/EventsCatalogV2.tsx`:785 † | simulate-form-${fieldPath} | type === 'integer' ? 0 : 20 | – | run payload (JSON) | E | same |
| `ee/packages/workflows/automation-hub/WorkflowScheduleDialog.tsx`:989 † | schedule-form-${fieldPath} | type === 'integer' ? 0 : 20 | – | run payload (JSON) | E | same |
| `ee/packages/workflows/automation-hub/WorkflowScheduleDialog.tsx`:1418 | schedule-dialog-recurring-day-of-month | 0 | 1 to 31 | cron expression | E | same |
| `ee/server/ImapProviderForm.tsx`:320 | port | 0 | 1 to 65535 | port, integer | E | same |
| `ee/server/billing/simulator/AssumptionsPanel.tsx`:284 | assumption-flat-${row.lineKey}-${row.serviceId} | 6 | 0 to – | not stored (what-if) | E, grey 0 | same |
| `ee/server/billing/simulator/AssumptionsPanel.tsx`:371 | assumption-override-${row.lineKey}-${row.serviceId}… | 6 | – | not stored (what-if) | E | same |
| `ee/server/billing/simulator/ScenarioPanel.tsx`:151 | ${id}-input | money | – | not stored (what-if) | E | same |
| `ee/server/billing/simulator/ScenarioPanel.tsx`:927 | line.minimum_billable_time | 0 | 0 to – | not stored (what-if) | E | same |
| `ee/server/billing/simulator/ScenarioPanel.tsx`:954 | line.round_up_to_nearest | 0 | 0 to – | not stored (what-if) | E | same |
| `ee/server/billing/simulator/ScenarioPanel.tsx`:990 | line.overtime_threshold | 0 | – | not stored (what-if) | E | same |
| `ee/server/billing/simulator/ScenarioPanel.tsx`:1009 | line.overtime_rate == null ? undefined : line.overt… | money | – | not stored (what-if) | E | same |
| `ee/server/billing/simulator/ScenarioPanel.tsx`:1179 | service.quantity | 0 | 1 to – | not stored (what-if) | D (1) | same |
| `ee/server/billing/simulator/ScenarioPanel.tsx`:1207 | config.minimum_billable_time \|\| undefined | 0 | 0 to – | not stored (what-if) | E, grey 0 | same |
| `ee/server/billing/simulator/ScenarioPanel.tsx`:1229 | config.round_up_to_nearest \|\| undefined | 0 | 0 to – | not stored (what-if) | E, grey 0 | same |
| `ee/server/billing/simulator/ScenarioPanel.tsx`:1302 | config.minimum_usage | 0 | – | not stored (what-if) | E | same |
| `ee/server/billing/simulator/ScenarioPanel.tsx`:1351 | tier.min_quantity | 0 | – | not stored (what-if) | D (0) | same |
| `ee/server/billing/simulator/ScenarioPanel.tsx`:1366 | tier.max_quantity | 0 | – | not stored (what-if) | E | same |
| `ee/server/billing/simulator/ScenarioPanel.tsx`:1381 | tier.rate / 100 | money | – | not stored (what-if) | D (0) | same |
| `ee/server/billing/simulator/ScenarioPanel.tsx`:1457 | line.contract_line_type === "Usage" ? config.total_… | line.contract_line_type === "Usag… | – | not stored (what-if) | D (0) | same |
| `ee/server/billing/simulator/ScenarioPanel.tsx`:1711 | schedule.custom_rate == null ? undefined : schedule… | money | – | not stored (what-if) | E | same |
| `ee/server/billing/simulator/ScenarioPanel.tsx`:1851 | discount.value * 100 | 2 | – | not stored (what-if) | D (0) | same |
| `ee/server/billing/simulator/ScenarioPanel.tsx`:1871 | discount.value / 100 | money | – | not stored (what-if) | D (0) | same |
| `ee/server/billing/simulator/ScenarioPanel.tsx`:2013 | adjustment.amount / 100 | money | – | not stored (what-if) | D (0) | same |
| `ee/server/billing/simulator/ScenarioPanel.tsx`:2031 | (adjustment.period_index ?? 0) + 1 | 0 | 1 to – | not stored (what-if) | D (1) | same |
| `ee/server/credentials/CredentialFormDialog.tsx`:414 | credential-form-generator-length | 0 | 8 to 64 | not stored (generator) | D (20) | same |
| `ee/server/licensing/LicensePurchaseForm.tsx`:579 | licenses-to-add | 0 | 1 to – | seat count sent to the payment provider, whole | D (1) | same |
| `ee/server/licensing/ReduceLicensesModal.tsx`:282 | new-quantity | 0 | 1 to currentLicenseCount - 1 | seat count sent to the payment provider, whole | E | same |
| `ee/server/marketplace/ContractItemMarketplacePanel.tsx`:721 | contract-binding-stale-hours-${idScope} | 2 | 1 to – | `stale_after_ms` bigint, hours × 3,600,000 | E | same |
| `ee/server/marketplace/MarketplacePricingPoliciesPanel.tsx`:621 | marketplace-policy-rate-percent | 4 | 0 to draft.pricingMode === '… | rate percent, 4 decimals | R | same |
| `ee/server/service-principals/ServicePrincipalDialog.tsx`:188 | service-principal-rate-max | 0 | 1 to rateLimitCeiling.maxTok… | rate limit, whole | E | same |
| `ee/server/service-principals/ServicePrincipalDialog.tsx`:200 | service-principal-rate-refill | 0 | 1 to rateLimitCeiling.refill… | rate limit, whole | E | same |
| `ee/server/settings/account/AiUsageSection.tsx`:621 | ai-usage-autotopup-threshold | 0 | 0 to – | credits, whole | E | same |
| `ee/server/settings/billing/PaymentSettings.tsx`:131 | customHours | 0 | PAYMENT_LINK_EXPIRATION… to PAYMENT_LINK_EXPIRATION… | payment settings (JSON), whole hours | D (168) | same |
| `ee/server/settings/billing/PaymentSettingsConfig.tsx`:124 | customHours | 0 | PAYMENT_LINK_EXPIRATION… to PAYMENT_LINK_EXPIRATION… | payment settings (JSON), whole hours | D (168) | same |
| `ee/server/settings/email/ManagedEmailSettings.tsx`:661 | smtp-port | 0 | 1 to 65535 | port, integer | D (587) | same |
| `ee/server/settings/extensions/ExtensionSettings.tsx`:540 | setting-${key} | 20 | – | extension settings (JSON) | E, or the default (D) | **0 → the setting's default, or null** |
| `ee/server/settings/integrations/Action1IntegrationSettings.tsx`:298 | action1-grace-${signal.id} | 0 | 0 to 10080 | integration settings, whole minutes or days | D (0) | same |
| `ee/server/settings/integrations/HuntressIntegrationSettings.tsx`:444 | huntress-poll-interval | 0 | 1 to 60 | integration settings, whole minutes or days | E | same |
| `ee/server/settings/integrations/UniFiIntegrationSettings.tsx`:470 | unifi-grace-minutes | 0 | 0 to 1440 | integration settings, whole minutes or days | E | same |
| `ee/server/workflow-designer/DateTriggerStatusAgeFields.tsx`:101 | workflow-date-status-days | 0 | 1 to 365 | workflow definition (JSON) | D (1) | same |
| `ee/server/workflow-designer/DateTriggerStatusAgeFields.tsx`:123 | workflow-date-status-repeat-days | 0 | 1 to 365 | workflow definition (JSON) | D (1) | same |
| `ee/server/workflow-designer/WorkflowConditionBuilder.tsx`:347 | ${idPrefix}-number | 20 | – | workflow definition (JSON) | E | same |
| `ee/server/workflow-designer/WorkflowDeadLetterQueue.tsx`:114 | workflow-dead-letter-min-retries | 0 | 0 to – | not stored (filter) | E | same |
| `ee/server/workflow-designer/WorkflowDesigner.tsx`:4288 | workflow-settings-concurrency | 0 | 0 to – | workflow definition (JSON) | E | same |
| `ee/server/workflow-designer/WorkflowDesigner.tsx`:4305 | workflow-settings-failure-threshold | 20 | 0 to 1 | workflow definition (JSON) | E | same |
| `ee/server/workflow-designer/WorkflowDesigner.tsx`:4316 | workflow-settings-failure-min | 0 | 0 to – | workflow definition (JSON) | E | same |
| `ee/server/workflow-designer/WorkflowDesigner.tsx`:4484 | workflow-designer-version | 0 | 1 to – | `workflow_definition_versions.version` integer | D (1) | **0 → 1** |
| `ee/server/workflow-designer/WorkflowDesigner.tsx`:4825 | workflow-date-offset | 0 | 0 to 365 | workflow definition (JSON) | D (0) | same |
| `ee/server/workflow-designer/WorkflowDesigner.tsx`:7551 | foreach-concurrency-${step.id} | 0 | 1 to – | workflow definition (JSON) | D (1) | **0 → 1** |
| `ee/server/workflow-designer/WorkflowDesigner.tsx`:7595 | call-workflow-version-${step.id} | 0 | 1 to – | workflow definition (JSON) | D (1) | **0 → 1** |
| `ee/server/workflow-designer/WorkflowDesigner.tsx`:7793 | event-wait-filter-value-${step.id}-${index} | 20 | – | workflow definition (JSON) | E | **0 → no value** |
| `ee/server/workflow-designer/WorkflowDesigner.tsx`:7830 | event-wait-timeout-${step.id} | 0 | 1 to – | workflow definition (JSON) | E | same |
| `ee/server/workflow-designer/WorkflowDesigner.tsx`:7880 | time-wait-duration-days-${step.id} | 0 | 0 to – | workflow definition (JSON) | E | same |
| `ee/server/workflow-designer/WorkflowDesigner.tsx`:7889 | time-wait-duration-hours-${step.id} | 0 | 0 to – | workflow definition (JSON) | E | same |
| `ee/server/workflow-designer/WorkflowDesigner.tsx`:7898 | time-wait-duration-minutes-${step.id} | 0 | 0 to – | workflow definition (JSON) | E | same |
| `ee/server/workflow-designer/WorkflowDesigner.tsx`:7907 | time-wait-duration-seconds-${step.id} | 0 | 0 to – | workflow definition (JSON) | E | same |
| `ee/server/workflow-designer/WorkflowDesigner.tsx`:8286 | config-${stepId}-${key} | propType === 'integer' ? 0 : 20 | – | workflow definition (JSON) | E | **0 → the schema's default, or no value** |
| `ee/server/workflow-designer/WorkflowRunDialog.tsx`:1875 † | run-form-${fieldPath} | type === 'integer' \|\| concreteT… | – | run payload (JSON) | E | same |
| `ee/server/workflow-designer/WorkflowRunList.tsx`:787 | workflow-runs-version | 0 | 1 to – | not stored (filter) | E | same |
| `ee/server/workflow-designer/mapping/InputMappingEditor.tsx`:1544 | ${idPrefix}-literal-num | fieldType === 'integer' ? 0 : 20 | – | workflow definition (JSON) | D (0) | same |

### Billing (180)

| File:line | Field | Decimals | Limits | Stored as | Left empty | Saved when empty |
|---|---|---|---|---|---|---|
| `billing/billing-dashboard/ContractLineDialog.tsx`:666 | quantity-${index} | 0 | isUnitFixedService(serv… to – | `quantity` integer | D (0) | same |
| `billing/billing-dashboard/ContractLineDialog.tsx`:780 | minimum-billable-time | 0 | 0 to – | minutes, integer | E | same |
| `billing/billing-dashboard/ContractLineDialog.tsx`:803 | round-up-to-nearest | 0 | 0 to – | minutes, integer | E | same |
| `billing/billing-dashboard/ContractLineDialog.tsx`:864 † | hourly-rate-${index} | money | 0 to – | rate, decimal(10,2), in minor units | D (0) | same |
| `billing/billing-dashboard/ContractLineDialog.tsx`:1068 † | unit-rate-${index} | money | 0 to – | rate, decimal(10,2), in minor units | D (0) | same |
| `billing/billing-dashboard/ContractLineDialog.tsx`:1448 † | base-rate | money | 0 to – | `base_rate` decimal(10,2), in minor units | E | same |
| `billing/billing-dashboard/ContractLines.tsx`:357 | value ?? undefined | 0 | – | `quantity` integer | the last number typed stays, and shows again | **0 → nothing is saved** |
| `billing/billing-dashboard/ContractLines.tsx`:393 | value ?? undefined | 0 | – | `custom_rate`, whole minor units | E | same |
| `billing/billing-dashboard/CreditApplicationUI.tsx`:316 | amount-input | protectedListing ? 0 : 2 | – to maxAmount | amount, minor units | E | same |
| `billing/billing-dashboard/EditContractLineServiceQuantityDialog.tsx`:136 | quantity-input | 0 | 1 to – | `quantity` integer | E | same |
| `billing/billing-dashboard/FixedContractLinePresetServicesList.tsx`:295 | preset-service-quantity-${record.service_id} | 0 | isUnitFixedService(reco… to – | `quantity` integer | D (0) | same |
| `billing/billing-dashboard/FixedContractLinePresetServicesList.tsx`:327 † | preset-service-unit-rate-${record.service_id} | money | 0 to – | `contract_line_preset_services.custom_rate` bigint, minor units | E | same |
| `billing/billing-dashboard/FixedContractLineServicesList.tsx`:584 † | fixed-add-product-rate-${service.service_id} | money | 0 to – | rate, decimal(10,2), in minor units | E | same |
| `billing/billing-dashboard/LineItem.tsx`:504 | quantity-input | 2 | 0 to – | `invoice_charges.quantity` numeric(14,6); the field takes 2 decimals (decision 2) | D (0) | same |
| `billing/billing-dashboard/LineItem.tsx`:522 | quantity-input | 2 | 0 to – | `invoice_charges.quantity` numeric(14,6); the field takes 2 decimals (decision 2) | D (0) | same |
| `billing/billing-dashboard/LineItem.tsx`:539 | credit-unit-input | money | 0 to – | `invoice_charges.unit_price`, minor units | D (0) | same |
| `billing/billing-dashboard/LineItem.tsx`:577 † | discount-value-input | 4 | 0 to 100 | `invoice_items.discount_percentage` decimal(10,4) | D (0) | same |
| `billing/billing-dashboard/LineItem.tsx`:591 | discount-value-input | money | 0 to – | `rate`, minor units | D (0) | same |
| `billing/billing-dashboard/LineItem.tsx`:669 | rate-input | money | – | `invoice_charges.unit_price`, minor units | D (0) | same |
| `billing/billing-dashboard/ManualInvoices.tsx`:2092 | partial-period-units-input | 2 | 0 to – | `invoice_charges.quantity` numeric(14,6); the field takes 2 decimals (decision 2) | R | same |
| `billing/billing-dashboard/PrepaymentInvoices.tsx`:127 | prepayment-amount-input | money | – | amount, minor units | E | same |
| `billing/billing-dashboard/PropertyEditor.tsx`:79 | textToNumber(block.styles.fontSize?.replace('px', '… | 0 | 1 to – | document template (JSON), px, mm or % | E | same |
| `billing/billing-dashboard/TaxCapFields.tsx`:59 |  | money | – | `tax_rates.cap_amount` bigint, minor units | E | same |
| `billing/billing-dashboard/TaxCapFields.tsx`:60 |  | 20 | – | `tax_rates.cap_amount` bigint, minor units | E | same |
| `billing/billing-dashboard/UsagePeriodTotalQuickEntry.tsx`:95 | period-total-quantity-${entryId} | 0 | 0 to – | `usage_tracking.quantity` decimal(10,2) | E | same |
| `billing/billing-dashboard/UsageTracking.tsx`:843 | quantity-input | 6 | – | `usage_tracking.quantity` decimal(10,2) | E, grey 0 | same |
| `billing/billing-dashboard/contract-lines/EditContractLineServiceQuantityDialog.tsx`:85 | service-quantity-input | 0 | 1 to – | `quantity` integer | E | same |
| `billing/billing-dashboard/contract-lines/EditContractLineServiceQuantityDialog.tsx`:100 † | service-rate-input | money | 0 to – | rate, decimal(10,2), in minor units | E | same |
| `billing/billing-dashboard/contract-lines/FixedContractLineConfiguration.tsx`:556 † | base-rate | money | 0 to – | `base_rate` decimal(10,2), in minor units | E | same |
| `billing/billing-dashboard/contract-lines/FixedContractLinePresetConfiguration.tsx`:354 † | base-rate | money | 0 to – | `base_rate` decimal(10,2), in minor units | E | same |
| `billing/billing-dashboard/contract-lines/GenericContractLineServicesList.tsx`:595 † | textToNumber(customRates[service.service_id!]) | money | 0 to – | rate, decimal(10,2), in minor units | E | same |
| `billing/billing-dashboard/contract-lines/HourlyContractLinePresetConfiguration.tsx`:325 | minimum-billable-time | 0 | 0 to – | minutes, integer | E | same |
| `billing/billing-dashboard/contract-lines/HourlyContractLinePresetConfiguration.tsx`:348 | round-up-to-nearest | 0 | 0 to – | minutes, integer | E | same |
| `billing/billing-dashboard/contract-lines/HourlyContractLinePresetServicesList.tsx`:398 † | service.custom_rate != null ? service.custom_rate /… | money | 0 to – | `contract_line_preset_services.custom_rate` bigint, minor units | D (0) | same |
| `billing/billing-dashboard/contract-lines/ServiceBucketConfigForm.tsx`:85 | total-${unitNamePluralLower}-input-${serviceId} | 2 | 0 to – | `total_minutes` integer; hours × 60 | E | same |
| `billing/billing-dashboard/contract-lines/ServiceBucketConfigForm.tsx`:120 | overage-rate-${unitNameSingularLower}-input-${servi… | money | 0 to – | rate, decimal(10,2), in minor units | E | same |
| `billing/billing-dashboard/contract-lines/ServiceTierEditor.tsx`:156 | tier-${serviceId}-${tier.id}-from | 0 | 0 to – | tier quantity, integer | D (0) | same |
| `billing/billing-dashboard/contract-lines/ServiceTierEditor.tsx`:170 | tier-${serviceId}-${tier.id}-to | 0 | tier.fromAmount to – | tier quantity, integer | E | same |
| `billing/billing-dashboard/contract-lines/ServiceTierEditor.tsx`:188 | tier-${serviceId}-${tier.id}-rate | 2 | 0 to – | tier rate, decimal(10,2) | D (0) | same |
| `billing/billing-dashboard/contract-lines/ServiceUsageConfigForm.tsx`:86 † | usage-contract-line-base-rate-${serviceId} | money | 0 to – | `base_rate` decimal(10,2), in minor units | E | same |
| `billing/billing-dashboard/contract-lines/ServiceUsageConfigForm.tsx`:129 | minimum-usage-${serviceId} | 0 | 0 to – | `minimum_usage` integer | E | same |
| `billing/billing-dashboard/contract-lines/UsageContractLinePresetServicesList.tsx`:411 † | service.custom_rate != null ? service.custom_rate /… | money | 0 to – | `contract_line_preset_services.custom_rate` bigint, minor units | D (0) | same |
| `billing/billing-dashboard/contracts/BucketOverlayFields.tsx`:105 | automationId ? '${automationId}-included' : undefin… | mode === 'hours' ? 2 : 0 | 0 to – | `total_minutes` integer; hours × 60 | E | same |
| `billing/billing-dashboard/contracts/BucketOverlayFields.tsx`:141 † | automationId ? '${automationId}-overage' : undefined | money | 0 to – | `overage_rate`, minor units | D (0) | same |
| `billing/billing-dashboard/contracts/BucketPoolEditor.tsx`:393 | hours | 2 | 0 to – | `total_minutes` integer; hours × 60 | E | same |
| `billing/billing-dashboard/contracts/BucketPoolEditor.tsx`:402 | rate | money | 0 to – | rate, decimal(10,2), in minor units | E | same |
| `billing/billing-dashboard/contracts/BucketPoolEditor.tsx`:441 | ruleMultiplier | 3 | 0.001 to – | `after_hours_multiplier` decimal(6,3) | E | same |
| `billing/billing-dashboard/contracts/BucketPoolEditor.tsx`:519 | newMultiplier | 3 | 0.001 to – | `after_hours_multiplier` decimal(6,3) | D (1) | same |
| `billing/billing-dashboard/contracts/BucketPoolEditor.tsx`:617 | totalHours | 2 | 0 to – | `total_minutes` integer; hours × 60 | E | same |
| `billing/billing-dashboard/contracts/BucketPoolEditor.tsx`:625 | overageRate | money | 0 to – | rate, decimal(10,2), in minor units | E | same |
| `billing/billing-dashboard/contracts/BucketPoolEditor.tsx`:684 | multiplier | 3 | 0.001 to – | `after_hours_multiplier` decimal(6,3) | D (1) | same |
| `billing/billing-dashboard/contracts/BucketPoolEditor.tsx`:729 | afterHoursMultiplier | 3 | 0.001 to – | `after_hours_multiplier` decimal(6,3) | E | same |
| `billing/billing-dashboard/contracts/ContractDetail.tsx`:2335 | assignment-notice-period-${assignment.client_contra… | 0 | 0 to – | integer | E | same |
| `billing/billing-dashboard/contracts/ContractDetail.tsx`:2355 | assignment-renewal-term-${assignment.client_contrac… | 0 | 1 to – | integer | E | same |
| `billing/billing-dashboard/contracts/ContractDetail.tsx`:2549 † | editData.po_amount == null ? undefined : Number(edi… | money | 0 to – | `po_amount` bigint, minor units | E | same |
| `billing/billing-dashboard/contracts/ContractDialog.tsx`:638 | quick-add-notice-period-days | 0 | 0 to – | integer | E | same |
| `billing/billing-dashboard/contracts/ContractDialog.tsx`:653 | quick-add-renewal-term-months | 0 | 1 to – | integer | E | same |
| `billing/billing-dashboard/contracts/ContractDialog.tsx`:796 † | po_amount | money | 0 to – | `po_amount` bigint, minor units | E | same |
| `billing/billing-dashboard/contracts/ContractDiscounts.tsx`:452 † | contract-discount-value | 2 | 0 to 100 | `discounts.value` decimal(10,4): percent as a fraction, or an amount | E | same |
| `billing/billing-dashboard/contracts/ContractDiscounts.tsx`:460 | contract-discount-value | money | 0 to – | `discounts.value` decimal(10,4): percent as a fraction, or an amount | E | same |
| `billing/billing-dashboard/contracts/ContractDiscounts.tsx`:539 | contract-discount-priority | 0 | – | integer | E | same |
| `billing/billing-dashboard/contracts/ContractLineEditDialog.tsx`:144 † | contract-line-rate | money | 0 to – | rate, decimal(10,2), in minor units | D (0) | same |
| `billing/billing-dashboard/contracts/ContractLinePresetPicker.tsx`:268 † | rate-override-${presetId} | money | 0 to – | rate, decimal(10,2), in minor units | the preset's rate comes back | same |
| `billing/billing-dashboard/contracts/ContractLinePresetPicker.tsx`:306 | min-billable-${presetId} | 0 | 0 to – | minutes, integer | E, grey 0 | same |
| `billing/billing-dashboard/contracts/ContractLinePresetPicker.tsx`:319 | round-up-${presetId} | 0 | 0 to – | minutes, integer | E, grey 0 | same |
| `billing/billing-dashboard/contracts/ContractLinePresetPicker.tsx`:387 † | hourly-rate-${presetId}-${service.service_id} | money | 0 to – | rate, decimal(10,2), in minor units | the preset's rate comes back | same |
| `billing/billing-dashboard/contracts/ContractLinePresetPicker.tsx`:425 † | rate-${presetId}-${service.service_id} | money | 0 to – | rate, decimal(10,2), in minor units | the preset's rate comes back | same |
| `billing/billing-dashboard/contracts/ContractLineRateDialog.tsx`:88 | custom-rate | money | 0 to – | rate, decimal(10,2), in minor units | D (0) | same |
| `billing/billing-dashboard/contracts/ContractLines.tsx`:2173 | min-billable-${line.contract_line_id} | 0 | 0 to – | minutes, integer | E | same |
| `billing/billing-dashboard/contracts/ContractLines.tsx`:2204 | round-up-${line.contract_line_id} | 0 | 0 to – | minutes, integer | E | same |
| `billing/billing-dashboard/contracts/ContractLines.tsx`:2385 | quantity-${serviceConfig.configuration.config_id} | 0 | isUnitPriced ? 0 : 1 to – | `quantity` integer | E | same |
| `billing/billing-dashboard/contracts/ContractLines.tsx`:2422 | rate-${serviceConfig.configuration.config_id} | money | 0 to – | rate, decimal(10,2), in minor units | E | same |
| `billing/billing-dashboard/contracts/ContractPlanRateDialog.tsx`:84 | custom-rate | money | 0 to – | rate, decimal(10,2), in minor units | D (0) | same |
| `billing/billing-dashboard/contracts/CreateCustomContractLineDialog.tsx`:506 | quantity-${index} | 0 | 0 to – | `quantity` integer | D (0) | same |
| `billing/billing-dashboard/contracts/CreateCustomContractLineDialog.tsx`:620 | minimum-billable-time | 0 | 0 to – | minutes, integer | E | same |
| `billing/billing-dashboard/contracts/CreateCustomContractLineDialog.tsx`:638 | round-up-to-nearest | 0 | 0 to – | minutes, integer | E | same |
| `billing/billing-dashboard/contracts/CreateCustomContractLineDialog.tsx`:702 † | hourly-rate-${index} | money | 0 to – | rate, decimal(10,2), in minor units | D (0) | same |
| `billing/billing-dashboard/contracts/CreateCustomContractLineDialog.tsx`:891 † | unit-rate-${index} | money | 0 to – | rate, decimal(10,2), in minor units | D (0) | same |
| `billing/billing-dashboard/contracts/CreateCustomContractLineDialog.tsx`:1322 † | base-rate | money | 0 to – | `base_rate` decimal(10,2), in minor units | E | same |
| `billing/billing-dashboard/contracts/PrepaidBlockConfigFields.tsx`:95 † | ${idPrefix}-hours | 6 | 0 to – | `total_minutes` integer; hours × 60 | E | same |
| `billing/billing-dashboard/contracts/PrepaidBlockConfigFields.tsx`:222 | ${idPrefix}-expiry-months | 0 | 1 to 120 | integer | E | same |
| `billing/billing-dashboard/contracts/PrepaidBlockConfigFields.tsx`:248 | ${idPrefix}-threshold | 0 | 1 to 99 | integer | E | same |
| `billing/billing-dashboard/contracts/PricingScheduleDialog.tsx`:396 | duration-value | 0 | 1 to – | integer | E | same |
| `billing/billing-dashboard/contracts/PricingScheduleDialog.tsx`:498 | custom-rate | money | 0 to – | `contract_pricing_schedules.custom_rate` integer, minor units | E | same |
| `billing/billing-dashboard/contracts/RecurringUnitSchedulePanel.tsx`:596 | recurring-quantity-${configId} | 0 | 0 to – | `quantity` integer | E | same |
| `billing/billing-dashboard/contracts/RecurringUnitSchedulePanel.tsx`:645 | recurring-rate-${configId} | money | 0 to – | `unit_rate_cents` bigint | E | same |
| `billing/billing-dashboard/contracts/TemplateDefaultDiscountsPanel.tsx`:144 | template-default-discount-value | 2 | 0 to 100 | `discounts.value` decimal(10,4): percent as a fraction, or an amount | E | same |
| `billing/billing-dashboard/contracts/TemplateDefaultDiscountsPanel.tsx`:153 | template-default-discount-value | money | 0 to – | `discounts.value` decimal(10,4): percent as a fraction, or an amount | E | same |
| `billing/billing-dashboard/contracts/TemplatePricingSection.tsx`:193 † | template-pricing-${currency}-${slot.slot_key} | money | 0 to – | `contract_template_prices.rate` integer, minor units | E: the price set has no amount there | same |
| `billing/billing-dashboard/contracts/template-wizard/TemplateServicePreviewSection.tsx`:145 | preview-quantity-${service.id} | 0 | service.recurringUnits … to – | `quantity` integer | D (0) | same |
| `billing/billing-dashboard/contracts/template-wizard/steps/TemplateFixedFeeServicesStep.tsx`:393 † | template-fixed-quantity-${index} | 0 | isUnitFixedService(serv… to – | `quantity` integer | the last number typed stays, and shows again | same |
| `billing/billing-dashboard/contracts/template-wizard/steps/TemplateHourlyServicesStep.tsx`:173 | template-min-time | 0 | 0 to – | minutes, integer | E | same |
| `billing/billing-dashboard/contracts/template-wizard/steps/TemplateHourlyServicesStep.tsx`:193 | template-round-up | 0 | 0 to – | minutes, integer | E | same |
| `billing/billing-dashboard/contracts/template-wizard/steps/TemplateProductsStep.tsx`:143 | template-product-quantity-${index} | 0 | 1 to – | `quantity` integer | D (1) | same |
| `billing/billing-dashboard/contracts/wizard-steps/ContractBasicsStep.tsx`:589 | notice-period-fixed | 0 | 0 to – | integer | E | same |
| `billing/billing-dashboard/contracts/wizard-steps/ContractBasicsStep.tsx`:604 | renewal-term-fixed | 0 | 1 to – | integer | E | same |
| `billing/billing-dashboard/contracts/wizard-steps/ContractBasicsStep.tsx`:674 | notice-period-evergreen | 0 | 0 to – | integer | E | same |
| `billing/billing-dashboard/contracts/wizard-steps/ContractBasicsStep.tsx`:689 | renewal-term-evergreen | 0 | 1 to – | integer | E | same |
| `billing/billing-dashboard/contracts/wizard-steps/ContractBasicsStep.tsx`:786 † | po_amount | money | 0 to – | `po_amount` bigint, minor units | E | same |
| `billing/billing-dashboard/contracts/wizard-steps/ContractDiscountsPanel.tsx`:184 † | wizard-discount-value | 2 | 0 to 100 | `discounts.value` decimal(10,4): percent as a fraction, or an amount | E | same |
| `billing/billing-dashboard/contracts/wizard-steps/ContractDiscountsPanel.tsx`:193 | wizard-discount-value | money | 0 to – | `discounts.value` decimal(10,4): percent as a fraction, or an amount | E | same |
| `billing/billing-dashboard/contracts/wizard-steps/FixedLineEditor.tsx`:365 † | ${idPrefix}-base-rate | money | 0 to – | `base_rate` decimal(10,2), in minor units | E | same |
| `billing/billing-dashboard/contracts/wizard-steps/FixedLineEditor.tsx`:460 † | ${idPrefix}-quantity-${serviceIndex} | 0 | isUnitFixedService(serv… to – | `quantity` integer | the last number typed stays, and shows again | same |
| `billing/billing-dashboard/contracts/wizard-steps/HourlyServicesStep.tsx`:177 | minimum-billable-time | 0 | 0 to – | minutes, integer | E | same |
| `billing/billing-dashboard/contracts/wizard-steps/HourlyServicesStep.tsx`:195 | round-up-to | 0 | 0 to – | minutes, integer | E | same |
| `billing/billing-dashboard/contracts/wizard-steps/HourlyServicesStep.tsx`:255 † | hourly-rate-${index} | money | 0 to – | rate, decimal(10,2), in minor units | D (0) | same |
| `billing/billing-dashboard/contracts/wizard-steps/ProductsStep.tsx`:180 | product-quantity-${index} | 0 | 1 to – | `quantity` integer | D (1) | same |
| `billing/billing-dashboard/contracts/wizard-steps/TemplateLinesStep.tsx`:203 † | tpl-amount-${idSuffix} | money | 0 to – | rate, decimal(10,2), in minor units | E: the template's amount applies; without one, a required amount is asked for | same |
| `billing/billing-dashboard/contracts/wizard-steps/TemplateLinesStep.tsx`:506 | tpl-line-min-${lineId} | 0 | 0 to – | minutes, integer | E | same |
| `billing/billing-dashboard/contracts/wizard-steps/TemplateLinesStep.tsx`:524 | tpl-line-round-${lineId} | 0 | 0 to – | minutes, integer | E | same |
| `billing/billing-dashboard/contracts/wizard-steps/TemplateLinesStep.tsx`:575 | tpl-qty-${lineId}-${service.service_id} | 0 | 0 to – | `quantity` integer | D (0) | same |
| `billing/billing-dashboard/contracts/wizard-steps/UsageBasedServicesStep.tsx`:216 † | unit-rate-${index} | money | 0 to – | rate, decimal(10,2), in minor units | D (0) | same |
| `billing/billing-dashboard/documents/DocumentTemplateEditor.tsx`:517 | document-template-version-input | 0 | 1 to – | template version, integer | D (1) | same |
| `billing/billing-dashboard/payments/AlgaPayRefundDialog.tsx`:278 † | ${idPrefix}-amount-input | money | 0 to – | amount, minor units | R | same |
| `billing/billing-dashboard/quotes/QuoteApprovalDashboard.tsx`:240 | quote-email-link-review-lifetime | 0 | 24 to 2160 | whole hours or days | E | same |
| `billing/billing-dashboard/quotes/QuoteDocumentTemplateEditor.tsx`:604 | quote-template-version-input | 0 | 1 to – | template version, integer | D (1) | same |
| `billing/billing-dashboard/quotes/QuoteLineItemsEditor.tsx`:117 |  | money | 0 to – | `quote_items.quantity` bigint, or `unit_price` in minor units | E | same |
| `billing/billing-dashboard/quotes/QuoteLineItemsEditor.tsx`:118 |  | 0 | 1 to – | `quote_items.quantity` bigint, or `unit_price` in minor units | E | same |
| `billing/billing-dashboard/quotes/QuoteLineItemsEditor.tsx`:997 | textToNumber(discountValue) | 0 | 0 to – | `quote_items.discount_percentage` integer, or `unit_price` in minor units | E | same |
| `billing/billing-dashboard/quotes/QuoteLineItemsEditor.tsx`:1005 | textToNumber(discountValue) | money | 0 to – | `quote_items.discount_percentage` integer, or `unit_price` in minor units | E | same |
| `billing/billing-dashboard/service-config/ServiceRateTiers.tsx`:335 | min-quantity-${tier.id} | 0 | 1 to – | tier quantity, integer | E, grey 0 | same |
| `billing/billing-dashboard/service-config/ServiceRateTiers.tsx`:345 | max-quantity-${tier.id} | 0 | tier.minQuantity + 1 to – | tier quantity, integer | E | same |
| `billing/billing-dashboard/service-config/ServiceRateTiers.tsx`:357 | rate-${tier.id} | money | 0 to – | rate, decimal(10,2), in minor units | D (0) | same |
| `billing/billing-dashboard/service-configurations/BaseServiceConfigPanel.tsx`:168 | service-quantity | 0 | 0 to – | `quantity` integer | E | same |
| `billing/billing-dashboard/service-configurations/BaseServiceConfigPanel.tsx`:195 | service-custom-rate | money | 0 to – | rate, decimal(10,2), in minor units | E | same |
| `billing/billing-dashboard/service-configurations/BucketServiceConfigPanel.tsx`:105 | bucket-total-minutes | 0 | 1 to – | `total_minutes` integer | E | same |
| `billing/billing-dashboard/service-configurations/BucketServiceConfigPanel.tsx`:167 | bucket-overage-rate | money | 0 to – | rate, decimal(10,2), in minor units | E | same |
| `billing/billing-dashboard/service-configurations/FixedServiceConfigPanel.tsx`:161 † | ${idPrefix}fixed-service-unit-rate | money | 0 to – | rate, decimal(10,2), in minor units | E | same |
| `billing/billing-dashboard/service-configurations/HourlyServiceConfigPanel.tsx`:179 | minimum-billable-time | 0 | 0 to – | minutes, integer | E | same |
| `billing/billing-dashboard/service-configurations/HourlyServiceConfigPanel.tsx`:204 | round-up-to-nearest | 0 | 0 to – | minutes, integer | E | same |
| `billing/billing-dashboard/service-configurations/HourlyServiceConfigPanel.tsx`:293 | new-user-type-rate | money | 0 to – | `user_type_rates.rate` decimal(10,2), in minor units | E | same |
| `billing/billing-dashboard/service-configurations/UsageServiceConfigPanel.tsx`:363 | ${idPrefix}minimum-usage | 0 | 0 to – | `minimum_usage` integer | E | same |
| `billing/billing-dashboard/service-configurations/UsageServiceConfigPanel.tsx`:446 | ${idPrefix}tier-${tier.id}-from | 0 | 0 to – | tier quantity, integer | D (0) | same |
| `billing/billing-dashboard/service-configurations/UsageServiceConfigPanel.tsx`:462 | ${idPrefix}tier-${tier.id}-to | 0 | 0 to – | tier quantity, integer | E | same |
| `billing/billing-dashboard/service-configurations/UsageServiceConfigPanel.tsx`:481 | ${idPrefix}tier-${tier.id}-rate | money | 0 to – | rate, decimal(10,2), in minor units | D (0) | same |
| `billing/credits/AddCreditButton.tsx`:142 | add-credit-amount | money | – | amount, minor units | R | same |
| `billing/hour-blocks/AdjustHourBlockDialog.tsx`:85 | hb-adjust-delta | 2 | – | `total_minutes` integer; hours × 60 | E | same |
| `billing/hour-blocks/GrantHourBlockDialog.tsx`:224 | hb-grant-hours | 2 | 0 to – | `total_minutes` integer; hours × 60 | E | same |
| `billing/hour-blocks/GrantHourBlockDialog.tsx`:234 | hb-grant-rate | money | 0 to – | `hourly_rate` integer, minor units | E | same |
| `billing/hour-blocks/SellHourBlockDialog.tsx`:239 | hb-hours | 1 | – | `total_minutes` integer; hours × 60 | E | same |
| `billing/invoice-designer/DesignerShell.tsx`:685 | designer-custom-width-input | 2 | 0 to – | document template (JSON), px, mm or % | E | same |
| `billing/invoice-designer/DesignerShell.tsx`:698 | designer-custom-height-input | 2 | 0 to – | document template (JSON), px, mm or % | E | same |
| `billing/invoice-designer/DesignerShell.tsx`:1746 † | currentFlexGrow | 2 | 0 to – | document template (JSON), plain number | E | same |
| `billing/invoice-designer/DesignerShell.tsx`:1756 † | currentFlexShrink | 2 | 0 to – | document template (JSON), plain number | E | same |
| `billing/invoice-designer/DesignerShell.tsx`:2853 | designer-margin-mm-input | 2 | 0 to 50 | document template (JSON), px, mm or % | E | same |
| `billing/invoice-designer/inspector/DesignerSchemaInspector.tsx`:494 | domId | 4 | – | document template (JSON), px, mm or % | E | same |
| `billing/invoice-designer/inspector/DesignerSchemaInspector.tsx`:585 | ${domId}-${key} | 4 | – | document template (JSON), px, mm or % | D (0) | same |
| `billing/invoice-designer/inspector/DesignerSchemaInspector.tsx`:869 | domId | 4 | 0 to – | document template (JSON), px, mm or % | E | same |
| `billing/invoice-designer/toolbar/DesignerToolbar.tsx`:70 | gridSize | 0 | 2 to 64 | not stored (editor grid) | the last number typed stays, and shows again | same |
| `billing/project-billing/BillingSetupWizard.tsx`:186 | billing-setup-total | money | 0 to – | bigint, minor units | E | same |
| `billing/project-billing/BillingSetupWizard.tsx`:211 | billing-setup-cap | money | 0 to – | bigint, minor units | E | same |
| `billing/project-billing/CapPanel.tsx`:123 | billing-cap-amount | money | 0 to – | bigint, minor units | E | same |
| `billing/project-billing/PhaseRateOverridesEditor.tsx`:224 | billing-override-rate | money | 0 to – | bigint, minor units | E | same |
| `billing/project-billing/ProjectBillingView.tsx`:319 | billing-terms-total | money | 0 to – | bigint, minor units | E | same |
| `billing/project-billing/ScheduleEntryDialog.tsx`:247 | billing-entry-amount | money | 0 to – | bigint, minor units | E | same |
| `billing/project-billing/ScheduleEntryDialog.tsx`:277 | billing-entry-percentage | 4 | 0 to 100 | `project_billing_schedule_entries.percentage` decimal(7,4) | E | same |
| `billing/settings/billing/CostRatesSettings.tsx`:494 | cost-rate-amount | money | 0 to – | `user_cost_rates.cost_rate` bigint, minor units | E | same |
| `billing/settings/billing/CreditExpirationSettings.tsx`:141 | expiration-days | 0 | 0 to – | `credit_expiration_days` integer | the last number typed stays, and shows again | same |
| `billing/settings/billing/PaymentTermEditor.tsx`:137 | payment-term-days | 0 | calendar ? 1 : 0 to calendar ? 31 : 3650 | days, integer | E | same |
| `billing/settings/billing/QuickAddProduct.tsx`:734 † | quick-add-product-price-rate-${index} | money | 0 to – | price or cost, minor units | D (0) | same |
| `billing/settings/billing/QuickAddProduct.tsx`:965 † | quick-add-product-cost | money | 0 to – | price or cost, minor units | E | same |
| `billing/settings/billing/QuickAddProduct.tsx`:1325 | quick-add-product-reorder-point | 0 | 0 to – | integer | E | same |
| `billing/settings/billing/QuickAddProduct.tsx`:1338 | quick-add-product-reorder-quantity | 0 | 0 to – | integer | E | same |
| `billing/settings/billing/QuickAddService.tsx`:631 † | price-rate-${index} | money | 0 to – | price or cost, minor units | D (0) | same |
| `billing/settings/billing/QuickAddService.tsx`:786 | inventoryCount | 0 | – | integer | E, grey 0 | **NaN → 0** |
| `billing/settings/billing/QuickAddService.tsx`:803 | seatLimit | 0 | – | integer | E, grey 0 | **NaN → 0** |
| `billing/settings/billing/QuoteSettings.tsx`:75 | default-quote-validity-days | 0 | MIN_QUOTE_VALIDITY_DAYS to MAX_QUOTE_VALIDITY_DAYS | `default_quote_validity_days` integer | E | same |
| `billing/settings/billing/ServiceCatalogManager.tsx`:1495 † | edit-price-rate-${index} | money | 0 to – | price or cost, minor units | D (0) | same |
| `billing/settings/billing/ServiceCatalogManager.tsx`:1647 | inventory-count | 0 | – | integer | D (0) | same |
| `billing/settings/billing/ServiceCatalogManager.tsx`:1667 | seat-limit | 0 | – | integer | D (0) | same |
| `billing/settings/billing/ServiceCategoriesSettings.tsx`:453 | display_order | 0 | – | `display_order` integer | D (0) | same |
| `billing/settings/billing/ServiceTypeSettings.tsx`:503 | order-number | 0 | – | `order_number` or `display_order`, integer | R | same |
| `billing/settings/billing/ServiceTypeSettings.tsx`:757 | resolution.newOrder \|\| undefined | 0 | – | `order_number` or `display_order`, integer | E | **NaN → no order sent** |
| `billing/settings/tax/TaxComponentEditor.tsx`:487 | tax-component-rate-field | 0 | 0 to 100 | `tax_components.rate` bigint | D (0) | same |
| `billing/settings/tax/TaxComponentEditor.tsx`:514 | tax-component-sequence-field | 0 | 1 to – | integer | D (1) | same |
| `billing/settings/tax/TaxRateDialog.tsx`:191 | tax-rate-percentage-field | 4 | – | `tax_rates.tax_percentage` decimal(10,4) | E | same |
| `billing/settings/tax/TaxThresholdEditor.tsx`:463 | preview-amount | money | 0 to – | not stored (preview) | D (0) | same |
| `billing/settings/tax/TaxThresholdEditor.tsx`:527 | tax-threshold-min-field | 0 | 0 to – | `tax_rate_thresholds` bigint | D (0) | same |
| `billing/settings/tax/TaxThresholdEditor.tsx`:555 | tax-threshold-max-field | 0 | 0 to – | `tax_rate_thresholds` bigint | E | same |
| `billing/settings/tax/TaxThresholdEditor.tsx`:583 | tax-threshold-rate-field | 0 | 0 to 100 | `tax_rate_thresholds` bigint | D (0) | same |

### Assets, inventory, clients, client portal, integrations (55)

| File:line | Field | Decimals | Limits | Stored as | Left empty | Saved when empty |
|---|---|---|---|---|---|---|
| `assets/AssetForm.tsx`:900 | formData.workstation.cpu_cores | 0 | – | asset extension table, integer | E | same |
| `assets/AssetForm.tsx`:912 | formData.workstation.ram_gb | 0 | – | asset extension table, integer | E | same |
| `assets/AssetForm.tsx`:936 | formData.workstation.storage_capacity_gb | 0 | – | asset extension table, integer | E | same |
| `assets/AssetForm.tsx`:990 | formData.network_device.port_count | 0 | – | asset extension table, integer | E | same |
| `assets/AssetForm.tsx`:1012 | formData.network_device.power_draw_watts | 2 | – | `power_draw_watts`, decimal | E | same |
| `assets/AssetForm.tsx`:1073 | formData.server.cpu_cores | 0 | – | asset extension table, integer | E | same |
| `assets/AssetForm.tsx`:1085 | formData.server.ram_gb | 0 | – | asset extension table, integer | E | same |
| `assets/AssetForm.tsx`:1251 | formData.printer.monthly_duty_cycle | 0 | – | asset extension table, integer | E | same |
| `assets/AssetForm.tsx`:1989 † | asset-purchase-cost-input | money | 0 to – | `assets.purchase_cost` bigint, minor units | E | same |
| `assets/QuickAddAsset.tsx`:1099 † | asset-purchase-cost-input | money | 0 to – | `assets.purchase_cost` bigint, minor units | E | same |
| `assets/custody/CustodyFields.tsx`:255 | ${idPrefix}-accessory-${index}-qty | 0 | 1 to 999 | integer | D (1) | same |
| `assets/licenses/LicenseFormDialog.tsx`:256 | ${id}-seats | 0 | 1 to – | integer | R | same |
| `assets/settings/AssetCheckoutSettings.tsx`:255 | asset-checkout-settings-default-period | 0 | 1 to MAX_DEFAULT_CHECKOUT_PE… | integer | E | same |
| `assets/settings/AssetCheckoutSettings.tsx`:281 | asset-checkout-settings-reminder-lead | 0 | 1 to MAX_REMINDER_LEAD_DAYS | integer | E | same |
| `assets/settings/AssetTypesManager.tsx`:538 | assets-types-display-order-input | 0 | 0 to – | `display_order` integer | D (0) | same |
| `assets/shared/CustomTypeFieldsPanel.tsx`:41 | fieldId | 20 | – | asset attributes (JSON) | E | same |
| `assets/tabs/CreateMaintenanceScheduleDialog.tsx`:358 | frequency-interval | 0 | 1 to – | integer | R | same |
| `client-portal/billing/AlgaPayPaymentMethodsPanel.tsx`:485 | portal-algapay-notice-${profile.billingProfileId} | 0 | 0 to 30 | whole days | E | same |
| `clients/clients/AlgaPayBillingProfileAutopay.tsx`:327 | msp-algapay-notice-${billingProfileId} | 0 | 0 to 30 | whole days | E | same |
| `clients/clients/ClientContractDialog.tsx`:327 | client-contract-notice-period-days | 0 | 0 to – | integer | E | same |
| `clients/clients/ClientContractDialog.tsx`:340 | client-contract-renewal-term-months | 0 | 1 to – | integer | E | same |
| `clients/clients/ClientCreditExpirationSettings.tsx`:217 | expiration-days | 0 | 0 to – | `credit_expiration_days` integer | the last number typed stays, and shows again | same |
| `clients/clients/ClientPrepaidBalanceAlertSettings.tsx`:458 | prepaid-credit-threshold | money | 0 to – | minor units | E | same |
| `clients/clients/ClientPrepaidBalanceAlertSettings.tsx`:520 | prepaid-bucket-percent | 0 | 1 to 100 | integer | E | same |
| `clients/clients/ClientPrepaidBalanceAlertSettings.tsx`:568 | prepaid-replenishment-amount | money | 0 to – | minor units | E | same |
| `clients/clients/ClientPrepaidBalanceAlertSettings.tsx`:588 | prepaid-bucket-replenishment-minutes | 0 | 1 to – | integer | E | same |
| `clients/clients/ClientPrepaidBalanceAlertSettings.tsx`:602 | prepaid-replenishment-horizon | 0 | 0 to 3650 | integer | E | same |
| `clients/clients/ClientPrepaidBalanceAlertSettings.tsx`:643 | textToNumber(contractBucketMinutes) | 0 | 0 to – | integer | E | same |
| `clients/clients/ClientPrepaidBalanceAlertSettings.tsx`:651 | textToNumber(contractHorizonDays) | 0 | 0 to – | integer | E | same |
| `clients/clients/TaxRateCreateForm.tsx`:201 | tax-rate-percentage | 4 | 0 to 100 | `tax_rates.tax_percentage` decimal(10,4) | R | same |
| `clients/interactions/QuickAddInteraction.tsx`:1395 | textToNumber(durationHours) | 0 | 0 to 24 | interaction or time entry, whole minutes | E | same |
| `clients/interactions/QuickAddInteraction.tsx`:1407 | textToNumber(durationMinutes) | 0 | 0 to 59 | interaction or time entry, whole minutes | E | same |
| `integrations/email/ImapProviderForm.tsx`:339 | port | 0 | 1 to 65535 | port, integer | E | same |
| `integrations/email/MicrosoftProviderForm.tsx`:844 | maxEmailsPerSync | 0 | 1 to 1000 | messages per sync, integer | E | same |
| `integrations/email/admin/EmailSettings.tsx`:321 | smtp-port | 0 | – | port, integer | D (587) | **NaN → 587** |
| `integrations/email/admin/EmailSettings.tsx`:646 | daily-limit | 0 | 1 to – | `tenant_email_settings.max_daily_emails` integer | D (1000) | **old limit while 1000 was shown → 1000** |
| `integrations/settings/integrations/RmmAlertAutomationSettings.tsx`:1821 | ${provider}-polling-interval | 0 | 5 to 60 | integration settings, whole minutes or days | E | same |
| `integrations/settings/integrations/RmmDeviceSyncSettings.tsx`:172 | ${provider}-device-sync-interval | 0 | DEVICE_SYNC_MIN_MINUTES to DEVICE_SYNC_MAX_MINUTES | integration settings, whole minutes or days | D (1) | same |
| `integrations/settings/integrations/telephony/ThreecxIntegrationSettings.tsx`:426 | threecx-cdr-lookback | 0 | 1 to 365 | integration settings, whole minutes or days | E | same |
| `inventory/ClientStockPoolsSection.tsx`:526 | client-stock-pool-quantity | 0 | 1 to activeItem.available | integer | R | same |
| `inventory/CycleCountsManager.tsx`:409 | count-qty-${line.service_id} | 0 | 0 to – | integer | E | same |
| `inventory/KitManager.tsx`:622 | kit-component-quantity | 0 | 1 to – | integer | R | same |
| `inventory/KitManager.tsx`:728 † | kit-fixed-price | money | 0 to – | minor units | R | same |
| `inventory/KitManager.tsx`:808 | kit-sales-order-preview-quantity | 0 | 1 to – | integer | E | same |
| `inventory/KitManager.tsx`:929 † | kit-create-fixed-price | money | 0 to – | minor units | R | same |
| `inventory/PurchaseOrdersManager.tsx`:815 | purchase-order-line-qty-${idx} | 0 | 1 to – | integer | E | same |
| `inventory/PurchaseOrdersManager.tsx`:937 | receive-line-qty-${line.po_line_id} | 0 | 1 to – | integer | E | same |
| `inventory/SalesOrderDetail.tsx`:894 | so-fulfill-quantity | 0 | 1 to remainingOf(fulfillLine) | integer | E | same |
| `inventory/SalesOrdersManager.tsx`:898 | sales-order-line-qty-${idx} | 0 | 1 to – | integer | E | same |
| `inventory/StockOverview.tsx`:734 | receive-stock-quantity | 0 | 1 to – | integer | R | same |
| `inventory/StockUnitsManager.tsx`:847 | restock-quantity | 0 | 1 to – | integer | E | same |
| `inventory/TransfersManager.tsx`:521 | transfer-line-quantity-${idx} | 0 | 1 to – | integer | E | **0 on screen, refused → empty, refused** |
| `inventory/TransfersManager.tsx`:635 | load-list-qty-${row.service_id} | 0 | 0 to Math.max(0, row.source_… | integer | D (0) | same |
| `inventory/VendorPriceList.tsx`:265 | vendor-offer-lead-time | 0 | – | integer | E | same |
| `inventory/rma/RmaWarrantyPanel.tsx`:543 | rma-warranty-vendor-charge-amount | money | 0 to – | amount, minor units | E | same |

### Shared editors in packages/ui (6)

| File:line | Field | Decimals | Limits | Stored as | Left empty | Saved when empty |
|---|---|---|---|---|---|---|
| `ui/BuiltinAssetSpecFields.tsx`:70 † | id | field.key === 'power_draw_watts' … | 0 to – | asset attribute; watts are decimal, the rest integer | E | same |
| `ui/labels/LabelPrintDialog.tsx`:469 | ${idPrefix}-copies-per-asset | 0 | 1 to isProduct ? MAX_LABEL_Q… | not stored (label count) | D (1) | same |
| `ui/labels/LabelPrintDialog.tsx`:499 | ${idPrefix}-quantity-${recordId} | 0 | 1 to MAX_LABEL_QUANTITY | not stored (label count) | D (1) | same |
| `ui/recurrence/RecurrenceRuleEditor.tsx`:127 | ${idPrefix}-interval | 0 | 1 to 999 | recurrence rule (JSON), whole | D (1) | same |
| `ui/recurrence/RecurrenceRuleEditor.tsx`:315 | ${idPrefix}-end-count | 0 | 1 to 10000 | recurrence rule (JSON), whole | D (1) | same |
| `ui/form-fields/FieldInputControl.tsx`:405 † | id | 20 | – | form answer, as text | R | same |

### Settings, onboarding, SLA, forms and the rest (48)

| File:line | Field | Decimals | Limits | Stored as | Left empty | Saved when empty |
|---|---|---|---|---|---|---|
| `documents/DocumentForm.tsx`:164 | order-number-input | 0 | – | `order_number` integer | E | same |
| `documents/ShareLinkDialog.tsx`:346 | maxDownloads | 0 | 1 to – | `document_share_links.max_downloads` integer | D (DEFAULT_MAX_DOWNLOADS) | **NaN → 10** |
| `jobs/monitoring/ClearJobHistoryButton.tsx`:142 | clear-job-history-days | 0 | 1 to – | not stored (whole days) | E | same |
| `marketing/SequenceDialog.tsx`:199 | marketing-sequence-step-${index}-delay | 0 | 0 to – | whole hours or days | E | same |
| `onboarding/steps/BillingSetupStep.tsx`:384 | displayOrder | 0 | 0 to – | `display_order` integer | E | same |
| `onboarding/steps/TicketingConfigStep.tsx`:1451 | ticketPaddingLength | 0 | 0 to 10 | `next_number.padding_length` integer | D (0) | same |
| `onboarding/steps/TicketingConfigStep.tsx`:1471 | ticketStartNumber | 0 | 1 to – | `next_number.initial_value` bigint | D (1) | same |
| `onboarding/steps/TicketingConfigStep.tsx`:1626 | new-board-order | 0 | 0 to – | `order_number` or `display_order`, integer | E | same |
| `onboarding/steps/TicketingConfigStep.tsx`:2228 | new-category-order | 0 | 0 to – | `order_number` or `display_order`, integer | E | same |
| `onboarding/steps/TicketingConfigStep.tsx`:2795 | new-status-order | 0 | 0 to – | `order_number` or `display_order`, integer | E | same |
| `onboarding/steps/TicketingConfigStep.tsx`:3341 | new-priority-order | 0 | 0 to – | `order_number` or `display_order`, integer | E | same |
| `reference-data/dialogs/ConflictResolutionDialog.tsx`:198 | resolution.newOrder \|\| existingOrder + 1 | 0 | – | `order_number` or `display_order`, integer | D (existingOrder + 1) | **0 → the number shown** |
| `reference-data/dialogs/StatusDialog.tsx`:199 | status-order | 0 | 1 to 100 | `order_number` or `display_order`, integer | R | **0 → a number is asked for** |
| `reference-data/settings/NumberingSettings.tsx`:240 | ${entityId}-padding-length-input | 0 | 0 to 10 | `next_number.padding_length` integer | D (0) | same |
| `reference-data/settings/NumberingSettings.tsx`:260 | ${entityId}-initial-value-input | 0 | 1 to – | `next_number.initial_value` bigint | E | **0 sent and refused → not sent** |
| `reference-data/settings/NumberingSettings.tsx`:279 | ${entityId}-last-number-input | 0 | settings?.initial_value… to – | `next_number.last_number` bigint | E | same |
| `reference-data/settings/PrioritySettings.tsx`:37 | level | 0 | 1 to 100 | `order_number` or `display_order`, integer | R | same |
| `sla/SlaPolicyForm.tsx`:931 | sla-target-response-custom-${target.priority_id} | 0 | 1 to – | integer | E | same |
| `sla/SlaPolicyForm.tsx`:965 | sla-target-resolution-custom-${target.priority_id} | 0 | 1 to – | integer | E | same |
| `sla/SlaPolicyForm.tsx`:1000 | sla-target-escalation-1-${target.priority_id} | 0 | 0 to 200 | integer | D (0) | same |
| `sla/SlaPolicyForm.tsx`:1012 | sla-target-escalation-2-${target.priority_id} | 0 | 0 to 200 | integer | D (0) | same |
| `sla/SlaPolicyForm.tsx`:1024 | sla-target-escalation-3-${target.priority_id} | 0 | 0 to 200 | integer | D (0) | same |
| `sla/SlaPolicyForm.tsx`:1133 | sla-threshold-percent-${index} | 0 | 0 to 200 | integer | D (0) | same |
| `server/app/msp/service-requests/ServiceRequestDefinitionEditorPage.tsx`:1070 | service-request-basics-sort-order | 0 | – | `sort_order` integer | D (0) | same |
| `server/app/msp/settings/opportunities/OpportunitiesSettingsBody.tsx`:224 | opportunities-settings-nudge-days | 0 | 1 to – | integer | E | same |
| `server/app/msp/settings/opportunities/OpportunitiesSettingsBody.tsx`:232 | opportunities-settings-interrupt-days | 0 | 1 to – | integer | E | same |
| `server/app/msp/settings/opportunities/OpportunitiesSettingsBody.tsx`:274 | opportunities-settings-renewal-lead | 0 | 1 to – | integer | E | same |
| `server/app/msp/settings/opportunities/OpportunitiesSettingsBody.tsx`:291 | opportunities-settings-asset-age | 0 | 1 to – | integer | E | same |
| `server/app/msp/settings/opportunities/OpportunityStepTemplatesSettings.tsx`:141 | opportunity-step-template-${stage}-offset-${index} | 0 | 0 to 365 | integer | D (0) | same |
| `server/co-managed/CoManagedClientSetup.tsx`:129 | ${idPrefix}-seats | 0 | 1 to Math.max(1, capacity?.a… | seats, integer | R | same |
| `server/co-managed/CoManagedPoolQuantity.tsx`:58 | inputId | 0 | owned ? 0 : min to max | seats, integer | E | same |
| `server/co-managed/CoManagedSeatPanel.tsx`:120 | ${idPrefix}-seat-allocation | 0 | 1 to – | seats, integer | E | same |
| `server/co-managed/CoManagedSeatSetup.tsx`:269 | ${idPrefix}-seat-count | 0 | 1 to purchaseOpen ? undefine… | seats, integer | R | same |
| `server/co-managed/CoManagedUpgradeBilling.tsx`:32 | co-upgrade-paid-seats | 0 | seatsRequired to 100000 | seats, integer | E | same |
| `server/co-managed/CoManagedUpgradePurchase.tsx`:63 | co-upgrade-purchase-quantity | 0 | seatsRequired to 100000 | seats, integer | E | same |
| `server/forms/builder/FormBuilderInspector.tsx`:704 | service-request-form-builder-rule-${rule} | 20 | – | definition or connection (JSON) | E | same |
| `server/forms/builder/FormBuilderVisibilityRules.tsx`:164 | ${idBase}-value | 20 | – | definition or connection (JSON) | E | same |
| `server/settings/general/QuickAddInteractionType.tsx`:192 | display-order | 0 | 0 to – | `display_order` integer | D (0) | same |
| `server/settings/general/TicketNumberingSettings.tsx`:209 | ticket-padding-length-input | 0 | 0 to 10 | `next_number.padding_length` integer | D (0) | same |
| `server/settings/general/TicketNumberingSettings.tsx`:232 | ticket-initial-value-input | 0 | 1 to – | `next_number.initial_value` bigint | E | **0 sent and refused → not sent** |
| `server/settings/general/TicketNumberingSettings.tsx`:254 | ticket-last-number-input | 0 | settings.initial_value … to – | `next_number.last_number` bigint | E | same |
| `server/settings/general/UserDetails.tsx`:614 | user-weekly-capacity | 0 | 0 to – | `resources.max_weekly_capacity` integer | E | same |
| `server/settings/migrations/MigrationConnectForm.tsx`:205 † | id | 0 | – | definition or connection (JSON) | E | same |
| `server/settings/security/AdminApiKeysSetup.tsx`:361 | api-rate-limit-max-tokens-${record.api_key_id} | 0 | 1 to – | rate limit, whole | E | same |
| `server/settings/security/AdminApiKeysSetup.tsx`:368 | api-rate-limit-refill-${record.api_key_id} | 0 | 1 to – | rate limit, whole | E | same |
| `server/settings/security/AdminWebhooksSetup.tsx`:1591 | inbound-webhook-idempotency-window | 0 | 60 to – | seconds, integer | D (86400) | same |
| `server/settings/security/inbound/InboundWebhookMappingFieldRow.tsx`:231 | inputId | field.type === 'int' ? 0 : 20 | – | definition or connection (JSON) | E | same |
| `server/telephony/QuickCallTicketForm.tsx`:467 | quick-call-time-minutes | 0 | 0 to – | interaction or time entry, whole minutes | E | same |
