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
  changes, including switching away and back. The shared copy resolver preserves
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

OpenAPI JSON/YAML variants and both MCP/chat registries were regenerated and committed
in earlier rounds. This review correction changes no REST schema or registry surface.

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

The previously observed wizard contracts-list refresh failure remains unattributed;
this PR does not claim to fix it.

[Option 2 follow-up](PRD.md) documents multiple-client-cycle service periods,
single invoice-window assignment, canonical timing selection, rollout parity,
gap repair, billed-through readers, anchors and cycle-change fallback rules.

## Validation

This correction round: **194 tests passed across 16 focused suites**. Coverage includes
attachment action/model refusals and both resolutions, approval invalidation through
the hook and real Quick Add dialog, copy decisions, authoring UI, atomic Quick Add,
and REST legacy editability. The added `saveContractLineEdit` tests execute the public
action's draft filtering, version checks, transaction boundary, real authoring policy
and returned-error mapping with mocked storage/side effects. They cover unrelated
invoice-text edits, member re-rating, repeated stored values, stale versions and
explicit frequency/cadence refusals. Billing and tooling TypeScript and `git diff --check` pass.

Earlier slot reproduction and DB evidence are retained: six monthly windows each
charged 900.00 for the quarterly fixed line and 12,000.00 for the annual line; MRR
agreed with each full monthly charge. Earlier headless browser evidence showed
900.00 in successive monthly previews. No new browser walkthrough, database,
container, production query, full-suite run or CI polling was performed this round.

## Git review scope

The file tree was previously reconciled with main at
`7ead18eb06fd7e4704e5caece1798688af21dcc7`, but ancestry was not recorded.
An ordinary content commit alone does not repair the three-dot diff. See
[the exact host handoff](INTEGRATION.md) for omitted main files, ancestry repair,
verification and commit messages. Approval of committed scope remains contingent
on completing those Git operations. The staging attempt was denied access to the
worktree's parent `index.lock`; no commit or ancestry repair could run in the sandbox.
Mission Control must complete the host handoff. Nothing has been pushed or merged
into main.


Rechecked on 2026-11-25 at `8e5b4a3cbd`: fetching main succeeded and confirmed
`7ead18eb06`; all 68 omitted main files match that commit byte-for-byte. The
three-dot diff remains 1,060 paths until the host records ancestry. The reviewed
tip-to-main delta is 231 paths after excluding those omissions (232 with the
integration record). Engine code, migrations and the deferred client-cycle writers
match main. Staging was again denied at the parent worktree's `index.lock`, so
this round cannot claim the blocking scope finding is resolved. The handoff now
pins the current HEAD, explicitly stages the preserved files and integration
record, and checks the final three-dot path set after the ancestry merge. No
runtime code changed, and existing test/browser evidence was reused.
