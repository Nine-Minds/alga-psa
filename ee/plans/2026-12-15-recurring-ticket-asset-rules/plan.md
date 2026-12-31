# Recurring tickets: assets by rule

A recurring ticket schedule can pick the devices it links by a condition evaluated when each ticket is
generated, instead of only from a fixed per-client list. First use: a monthly "Patch review" ticket per
client that links and lists the devices with updates waiting. Prompted by an Xcitium customer, built for
every RMM: the conditions read columns the sync fills for all providers.

AlgaPSA ships this as part of the recurring-ticket feature; nothing in it is provider-specific.

## 1. What a rule is

One validated condition set, AND-ed, never free-form SQL. The schema and the query are the shared
asset-condition module `shared/lib/assets/` that the `assets.find` workflow action owns, so a workflow
and a schedule answer "which devices match?" identically.

Conditions (`assetConditionsSchema`): `pending_patches_at_least`, `has_failed_patches`, `agent_status`,
`not_seen_for_days`, `last_reboot_older_than_days`, `warranty_ends_within_days`,
`disk_utilization_at_least_percent`, `antivirus_status`. Scope kept on the rule: `asset_types`,
`rmm_managed`.

Two rules hold, both inherited from the shared module rather than restated: **unknown never matches** (a
device that reports nothing for a signal is not selected by a condition on it) and **conditions AND
together** (an empty condition set matches every device the scope allows).

Deliberately absent:

- **Reboot required.** No provider-neutral column holds it. Only Datto exposes
  `system_info.rebootRequired`; inventing a condition on a flag the schema does not store would quietly
  match nothing on every other RMM. Proposed below for when the flag is normalised.
- **`include_out_of_service`.** The shared scope can ask for retired and inactive hardware; a schedule
  never does. A device keeps its last reported patch counts after it leaves the floor, and a monthly run
  must not raise work for it.
- **`client_id` on the stored rule.** The rule is definition-level and evaluated per client of the
  schedule, so the client is supplied at generation time, not stored.

### What this card added to the shared module, and why

The sibling card owns `shared/lib/assets/`. This card was planned as a pure consumer of it; it is not
quite one, and the deviation is named here rather than left for a reader to find in the diff:

- **`shared/lib/assets/assetConditionsSchema.ts`** — the client-safe half, split out of
  `assetConditions.ts`. The schedule editor parses `recurringTicketDefinitionInputSchema` in the
  browser, and that schema embeds the condition schema; `assetConditions.ts` binds the query and so
  imports `@alga-psa/db`, which a browser bundle cannot carry. `assetConditions.ts` re-exports every
  name it moved, so existing importers — the sibling's included — see no change. One `shared/package.json`
  export and one tsup entry come with it.
- **`formatAssetConditionSummary`** — the per-asset summary line the amended plan expects from the
  module, taking an optional translate function. The generated ticket's comment and the editor's
  preview must print the same line in two different places (a worker with a tenant locale, a browser
  with the viewer's), so the formatter has to be shared rather than written twice.
- **`assetConditionSignalFields`** — which signals a given condition set selected on. Both callers need
  it: the comment prints only the readings the rule matched on, and the preview refuses to list a device
  whose matching signal the caller may not read.

Both are extensions of the shared module, never a fork: nothing in `packages/tickets` re-implements
matching or formatting. Follow-up for whoever touches either card next: `assets.find` still formats its
own device line inline (`shared/workflow/.../assets.ts`), so the two should converge on
`formatAssetConditionSummary` — one device line, one wording, one set of translations.

## 2. Where it lives

- `recurring_ticket_definitions.asset_rule` (jsonb, null = no rule) and
  `.skip_when_no_matching_assets` (boolean, default false). Migration
  `server/migrations/20261215120000_add_recurring_ticket_asset_rule.cjs`: two metadata-only column adds on
  an already tenant-distributed Citus table, guarded by `hasColumn` + `IF NOT EXISTS`, no new table, no
  RLS, no backfill. A definition without a rule behaves exactly as before.
- The per-client fixed `asset_ids` list is unchanged. **Combination is a de-duplicated union**, and the
  500-link cap is the rule's: the fixed list is a human's deliberate choice and is linked whole, so a
  schedule that never had a rule links exactly what it always did, and the rule's matches fill whatever
  room is left under the cap.
- `skip_when_no_matching_assets` requires a rule: without one nothing is ever matched, so every
  occurrence would skip. The definition schema refuses the pair, with a localized message key.
- The skip is the **rule's** verdict, not the ticket's: an occurrence is skipped when the rule matches
  nothing even for a client whose fixed asset list is not empty. Anything else would make the flag mean
  something different for each client on the same schedule. The editor's help text says so.

## 3. Generation

`generateRecurringTicketsForTenant`, inside the occurrence transaction, as the system (no actor):

1. Re-validate the stored rule. It is jsonb that an earlier release, an API client or a data repair may
   have written, so it is parsed, never trusted. A rule that no longer parses throws
   `invalid_asset_rule: <detail>`, which the existing `processCandidate` catch records as a **failed**
   occurrence with that reason: the ticket is never created without the devices it is about, the next
   sweep retries once the schedule is fixed, and the rest of the run is untouched.
2. Match for this client (`findRecurringAssetRuleMatches`, one capped read with one row past the cap as
   the truncation probe).
3. Zero matches and `skip_when_no_matching_assets` → finish the occurrence as **skipped** with reason
   `no_matching_assets`, beside the existing `client_inactive` and `previous_open:<number>` codes. Zero
   matches without the flag → the ticket is created with the fixed list only.
4. Union, de-duplicate, cap, link.
5. Write the device list as a system-authored **internal first comment** (not the description: the
   description belongs to the shared ticket template, so every schedule on that template would otherwise
   carry the same paragraph). One line per device with the readings the rule matched on
   (`LAPTOP04 (WS-004) — pending patches: 12`), 50 lines then "and N more", plus an explicit note when
   more devices matched than one ticket links.
6. A fixed list long enough to fill the 500 links on its own leaves the rule's matches outside the
   ticket's asset links. They are still named: the comment lists them under "matched but not linked",
   sharing the same 50-line budget, and the heading counts every matched device whichever side of the cap
   it fell. The alternative — linking what fits and saying nothing about the rest — makes a schedule whose
   rule did match read exactly like one that matched nothing, which is the one thing this feature must
   never do. The comment is therefore written whenever the rule matched a device, not only when one of
   them was linked.

The comment is localized with the tenant's default locale: the job handler resolves it (it already did,
for the title tokens) and injects a `features/tickets` translator, since a worker has no request locale.
Tests inject a pass-through.

## 4. UI

`packages/tickets/src/components/recurring/`:

- `AssetRuleBuilder` — one row per condition: a checkbox that adds or removes the key (never a neutral
  value), then its input. Agent statuses are read from the `msp/assets` pack, which already names them in
  every locale. Asset types are **not** scanned from the `assets` table: they come from the tenant's
  asset-type registry through a new `renderAssetTypePicker` cross-feature seam (the tickets package may
  not import assets), so a custom type is named here exactly as it is on every asset screen and a
  registered type with no device yet is still selectable.
- `RecurringTicketEditor` — an "Assets" card with the builder, the skip-when-none toggle, and a live
  preview. That preview counts across every client, not only the clients on the schedule, and says so
  under the count; the per-client counts live in the Clients section. The card is behind the asset seam,
  so AlgaDesk (no assets) never shows it.
- `RecurringClientsSection` — "Devices matching now: N" per client, expandable to the same device lines
  the ticket will carry, formatted in the viewer's locale with the shared formatter.
- `recurringUi.describeOccurrenceReason` — `no_matching_assets` and the `invalid_asset_rule:` prefix.

Every string is a `t()` key with English in `server/public/locales/en/features/tickets.json`
(`recurring.assetRule.*`, `recurring.sections.assets`, two history reasons); the nine shipped locales
carry the same wording.

### Authorization asymmetry, stated out loud

`previewRecurringAssetRule` needs `recurring_ticket:read` **and** `asset:read`, and then applies the
record-level asset read decision exactly as the asset list does: a device whose identity — or whose
matching signal — the caller may not read is dropped from the list *and* the count, because membership of
the result would otherwise report the hidden value.

Generation is not narrowed: it runs as the system, with no actor to decide for. So **a narrowed user's
preview can show fewer devices than the schedule will link**. The clients section says this on the card
("You only see devices you may read"); it is the same asymmetry every scheduled job has.

It also decides what the count may claim. The number is of devices this caller may read, while the
truncation flag belongs to the capped read underneath it, so a truncated preview promises a floor — "at
least N, and more match than this preview lists" — and never "more than N": for a narrowed caller, N can
be every device they are allowed to see.

## 5. API and MCP

`recurringTicketDefinitionInputSchema` is registered directly with the OpenAPI registry
(`workManagementV1.ts`), so adding the two fields put them in the published POST/PUT body with no route
change — the rule's conditions, their bounds and their descriptions included. `npm run generate:artifacts`
regenerated both specs, both MCP registries and the pseudo-locales.

## 6. Tests

- `definitionInput.test.ts` — defaults, round-trip of a full rule, empty rule accepted, skip-without-rule
  refused with its localized message key, unknown/out-of-range conditions refused, and that the schema
  still exposes `.shape` (the OpenAPI registration walks it).
- `assetRule.test.ts` — the condition/scope split, including the null client the editor previews with.
- `assetRuleComment.test.ts` — line composition, the 50-line cap and "and N more", the truncation note,
  the matched-but-not-linked block and its share of the line budget, reporting only the matched signals,
  omitting unreported ones, and translator injection.
- `recurringTicketGenerator.integration.test.ts` — link + first comment, union with the fixed list without
  duplicates, skip with `no_matching_assets`, zero matches without the flag still creating, unknown
  signals never matching, the truncation probe, a 500-device fixed list still naming the matches it left
  no link for, and a corrupted rule failing only its own occurrence while a sibling definition in the same
  sweep still generates.
- `recurringTicketsApiMcp.contract.test.ts` — the published body carries the rule with its full condition
  set and the skip flag.
- `AssetRuleBuilder.render.test.tsx` — every condition row present, keys added and dropped, other
  conditions preserved, the type scope driven through the seam and hidden where no asset seam supplies
  one.
- `recurringUi.test.ts` — the two new occurrence reasons, including that `invalid_asset_rule:` keeps the
  detail the generator recorded and drops the prefix.
- `MspRecurringTickets.productBoundary.test.ts` — both asset seams supplied for PSA, neither for
  AlgaDesk.
- `itilReviewCategoryMutations.test.ts` — its SQLite definition fixture carries the two new columns, so
  the create action's column set stays checked against a table that has them.

Rule-matching semantics (NULL handling, the OS+software patch split, the out-of-service scope) are the
shared module's own suites and are not duplicated here.

## 7. Proposed, not built

Each follows from the same mechanism and is a separate card:

1. **One ticket per matching asset**, as an alternative to one ticket per client — useful for "replace the
   devices whose warranty ends within 30 days", where each device is its own piece of work. Needs an
   occurrence ledger that can hold several tickets for one occurrence date, which today's unique
   `(tenant, definition_client_id, occurrence_date)` cannot.
2. **Conditions on the client** rather than the asset (contract type, open ticket count, onboarding state),
   as a second rule kind on the same definition.
3. **Per-client rule overrides**, beside the existing per-client overrides, for the client whose fleet
   wants a different threshold.
4. **A reboot-required condition**, once more than one provider normalises the flag — the column does not
   exist today and no rule should pretend otherwise.

## 8. Operator actions

None beyond the normal deploy of this repository change: two nullable/defaulted columns, no backfill, no
infrastructure or configuration change.
