# Bill and report the client's actual cadence

A quarterly 900.00 fixed line on a monthly client invoices 900.00 every month under
client cadence, while the old monthly valuation reported 300.00. Option 1 makes
that behavior explicit: client-cadence rates are per client billing period, and
reports normalize by the client's cycle. Engine invoice amounts and the supported
contract-anniversary schedules are unchanged. There is no data migration.

## Authoring and existing contracts

- The wizard, quick-add, custom-line dialog, template wizard, line editor and
  previews show the effective cycle and explain how to use the contract's own
  schedule for another frequency. Frequency overrides apply only to contract
  cadence. The line editor supports selecting that frequency and resolving a
  flagged legacy mismatch.
- **Contract cadence can only be chosen at a frequency it can schedule.** It
  materializes service periods for monthly, quarterly, semi-annual and annual
  only, so moving a weekly or bi-weekly line onto it used to retire that line's
  client-cadence periods and create none — the engine then refused the charge.
  The line editor now holds no unsupported value, says why, and keeps Save
  disabled until a supported frequency is chosen; the shared policy raises a
  typed refusal (REST: 400 `CLIENT_CADENCE_FREQUENCY_NOT_ALLOWED` with
  `error.details.contractCadenceSupported: false`) for any request that authors
  such a frequency or moves a line onto contract cadence while one is stored. An
  untouched line keeps its stored frequency, so legacy rows stay editable. The
  template-lines step offers only schedulable frequencies, and a template line
  already stored weekly or bi-weekly on the contract's own schedule blocks the
  clone with that message instead of copying a line that never invoices.
- **The header and contract-list Billing Frequency come from the lines'
  effective schedules, not `contracts.billing_frequency`.** Quick Add records
  the client's cycle on the header because it authors client-cadence lines by
  default, so a quarterly preset taken onto the contract's own schedule showed
  a quarterly line under a Monthly label. The stat now names the client's cycle,
  a single contract-cadence frequency, or "Mixed" when the lines disagree, and
  falls back to the stored value only when there is nothing to derive from. The
  header's Billing Frequency **select** is likewise offered only on a contract
  with no lines: with lines on the contract's own schedule it is replaced by what
  those lines bill and a pointer to the Contract Lines tab, because saving it
  wrote a column the engine never reads (a quarterly line stayed quarterly while
  the header said Annually). A header save still never rewrites a frequency the
  user did not edit.
- The shared authoring policy distinguishes requested changes from stored values.
  Unrelated edits and payloads repeating stored cadence/frequency leave legacy
  mismatches editable and preserve the stored frequency byte-for-byte.
- Divergent client-cadence preset/template copies require an explicit choice:
  bill at the authored frequency on contract cadence, or bill the rate every
  client period. Contract-cadence source lines retain their authored schedule.
  Divergent weekly/bi-weekly intents are refused with the client's cycle and
  supported contract frequencies in the message.
- Choices are collected before any write. Quick Add retains its atomic
  `saveQuickAddContract` transaction; Add Lines collects all choices before copying.
  Approval is scoped to the destination and cycle and discarded when either
  changes, including switching away and back; the wizard-from-template step
  discards its per-line approvals the same way, so an answer given for a monthly
  client is never applied to a weekly one. The shared copy resolver preserves
  an explicit contract-cadence answer even when the client's cycle matches.
- The alternate `contractLineMappingActions.addContractLine` attachment path now
  applies the same copy decision before writing. The model uses the action's
  transaction, and the action returns typed choice-required/unsupported results.
- Both quote converters use the shared quote-to-contract builder from PR #4522,
  which calls `resolveConvertedRecurringLineCadence`. Supported divergent quoted
  frequencies use contract cadence at the quoted price; unsupported divergent
  frequencies fail before conversion. Mixed-cadence drafts remain resumable.
- The existing cycle-change preview includes the affected per-period line count
  and explains that rates do not scale. The transaction refreshes only line
  frequencies matching the previous client cycle; legacy mismatches are not rewritten.
- Mismatch chips and the billing-dashboard audit expose existing divergent lines.
  Portal labels, contract reports and the simulator use effective cadence. Bucket
  fallback periods handle every client cycle. Cycle names and prompts are localized.

## Deployment and API compatibility

On deploy, a client-cadence line whose stored frequency differs from its client's
cycle gets the mismatch badge and appears in the audit. **Its reported monthly
value changes; what the engine bills does not.** This includes non-monthly clients
whose lines retained the monthly default, so exposure may be common. For example,
a monthly-labelled 900.00 line on a quarterly client changes from 900.00 to 300.00
in monthly valuation. The diff in `contractMonthlyValue.ts` changes normalization
frequency only; pricing-schedule and discount rate resolution belong to another card.

**The REST contract-line API now rejects (400) a requested `billing_frequency`
that diverges from the client's cycle under client cadence. Previously that value
was accepted and silently ignored by the engine.** Unrelated updates to existing
divergent lines, including bodies repeating stored cadence/frequency, are unaffected.
Switching to client cadence with an unresolved divergent frequency is also refused.

REST create accepts optional `contract_id` to resolve the owner cycle; an unknown
contract returns 404, including bulk create. Copy/template/assignment routes accept
`divergent_frequency_resolution: 'contract-cadence' | 'client-period'`; an unresolved
divergent copy returns 400 describing the choices before writing. Ownerless legacy
`plan_templates` copies are checked when attached to a client-owned contract.

REST write paths that author a contract-cadence frequency the contract schedule
cannot materialize (weekly, bi-weekly) now answer 400 with code
`CLIENT_CADENCE_FREQUENCY_NOT_ALLOWED` (`error.details.contractCadenceSupported`
is `false`, and `error.details.resolutions` lists only `client-period`) and the
supported frequencies in the message. The same refusal now also covers a
copy/from-template request whose SOURCE line bills on the contract's own
schedule at such a frequency. Previously such a body was accepted and left the line with no service
periods. A request that does not touch `billing_frequency` or `cadence_owner` is
unaffected, so an existing line in that state stays editable.

OpenAPI JSON/YAML variants and both MCP/chat registries were regenerated and committed
in earlier rounds. This review correction changes no REST schema or registry surface:
the new refusal is a validation result on existing fields, carried by the shared
error envelope that already derives its status from the thrown error.

The following read-only query is supplied for operator review, not executed here.
Production exposure sizing (with the operator's tenant exclusions) and any customer
credits or rate corrections require separate operator approval.

```sql
SELECT cl.tenant, count(*) AS mismatched_lines, count(DISTINCT ct.owner_client_id) AS clients
FROM contract_lines cl
JOIN contracts ct ON ct.tenant = cl.tenant AND ct.contract_id = cl.contract_id
JOIN clients cli ON cli.tenant = ct.tenant AND cli.client_id = ct.owner_client_id
WHERE cl.cadence_owner = 'client'
  AND replace(lower(trim(cl.billing_frequency)), 'semi_annually', 'semi-annually')
   <> replace(lower(trim(cli.billing_cycle)), 'semi_annually', 'semi-annually')
GROUP BY cl.tenant
ORDER BY mismatched_lines DESC;
```

## Known gaps and follow-up

The REST client update (`ClientService.update`), service-request account mapping
(`accountDestinationProvider`) and client merge remain outside
`applyClientCadenceChange`, as directed by the operator. They do not receive this
card's period regeneration or selective frequency refresh. Quick Add and Add Lines
require a resolved client cycle before saving; a failed or billing-redacted lookup
keeps submission blocked.

The EE document-assist context builder
(`packages/ee/src/services/documentAssistContextService.ts`) still describes a
contract with the stored `contracts.billing_frequency`, so its LLM context can
disagree with the corrected screens. It is left as a known gap: `packages/ee`
imports nothing from `@alga-psa/shared` (the stub graph would gain an
`ee-stubs -> shared` project cycle), and duplicating the cadence derivation there
would be a second copy of the rule this card centralises.

The previously observed wizard contracts-list refresh failure remains unattributed;
this PR does not claim to fix it.

One change in `packages/billing/src/models/contractLineMapping.ts` is outside the
cadence rule and is kept deliberately: detaching a line clears `custom_rate`, and
`contract_lines_rate_provenance_rate_check` requires `rate_provenance = 'inherited'`
for a cleared rate, so the detach also clears provenance. This card routes the
matching attach (`addContractLine`) through the authoring policy; without the
provenance clear the attach/detach round trip this card changed raises PostgreSQL
23514 for any priced preset line, which is why it is not split out.

[Option 2 follow-up](PRD.md) documents multiple-client-cycle service periods,
single invoice-window assignment, canonical timing selection, rollout parity,
gap repair, billed-through readers, anchors and cycle-change fallback rules.

## Validation

Latest review-correction round: the three reported findings (stale template
frequency approval across a destination change, unvalidated contract-cadence
template copies, and the ignored header frequency select) are fixed and covered.
**339 tests passed across 47 focused suites** for the changed surfaces — the
cadence domain rules (including the new contract-cadence copy refusal), the
template-lines step and its helpers, the authoring UI (including the new header
notice), the wiring guards, the wizard rendering suites, the REST contract-line
cadence suites and the preset/repository copy suites. Two failures reproduced
unchanged from before this round (`contractWizardCadenceOwner.wiring` T106/T231
and `templateCadenceOwnerRoundTrip.actions` T120), in sources this round does not
touch. Translations validate across all ten locales with the glossary gate green
(30 glossary tests), and shared, billing, clients and server TypeScript compile.
A single headless load of a contract detail page on the slot rendered the header
card with no page errors (the slot's dev server needed a stale `packages/core`
rebuild first, a build artifact of the main merge, not a repo change).

Previous review-correction round: the two correctness findings then reported were
fixed and covered (**111 tests across 4 focused suites**: cadence domain rules
including the unsupported-contract-cadence refusal and the effective-contract-cadence
derivation; the authoring UI including the blocked line-editor save; the wiring
guards; and the header-stat rendering suite).
Translations validate across all ten locales with the glossary gate green, and
shared, billing, clients and server TypeScript all compile.

Earlier rounds' coverage stands: attachment action/model refusals and both
resolutions, approval invalidation through the hook and the real Quick Add
dialog, copy decisions, atomic Quick Add, REST legacy editability, the
`saveContractLineEdit` public-action tests, quote-builder rates and cadence,
reporting, portal displays, bucket periods, cycle confirmation and the EE
simulator.

Earlier slot reproduction and DB evidence are retained: six monthly windows each
charged 900.00 for the quarterly fixed line and 12,000.00 for the annual line; MRR
agreed with each full monthly charge. Earlier headless browser evidence showed
900.00 in successive monthly previews. No new browser walkthrough, database,
container, production query, full-suite run or CI polling was performed this round.

## Main integration

Both merges are committed as real two-parent merges: `06127ad4bf`
(`f569cd1bda` + pinned main `7ead18eb06`) and `012e32ba7f`
(`06127ad4bf` + `6c7799c049`). Main's per-line pricing, atomic Quick Add and the
shared quote-to-contract builder survive alongside the cadence policy.
`origin/main` has since moved to `82cd4ac011`, whose 79 changed paths do not
intersect this card's files, so no further merge was taken. See
[the merge record](INTEGRATION.md) for the ancestry and scope checks. No push,
production access or new external resources in this round.
