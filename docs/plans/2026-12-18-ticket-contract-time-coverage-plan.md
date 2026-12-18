# Ticket Time & billing: show contract coverage only for covered time

## Problem

The ticket's Time & billing tile shows "Covered by contract" whenever the billing rollup has a contract name. A contract that only covers fixed charges or products can therefore make logged time look covered.

## Findings

- `packages/tickets/src/components/ticket/bento/dataTiles.tsx` uses `contractName` for both the Contract row and the coverage label.
- `packages/tickets/src/actions/ticketBentoActions.ts` supplies that name via the active contract lookup. The name is display data, not proof of time coverage.

## Design

1. Add an explicit coverage flag to the ticket billing rollup. Resolve it server-side in the ticket's tenant and client. An active hourly line qualifies because it does not draw from a finite allowance. Prepaid blocks and standalone grants qualify only while they are effective and have positive remaining minutes. A standalone grant can qualify without a named contract.
2. Count buckets attached to fixed product or service lines as available troubleshooting time only while their current weighted balance is positive (allotted minutes plus rollover, less minutes used). A fixed line without an open bucket does not qualify.
3. Use the existing effective-date and grant eligibility rules rather than inferring coverage from a contract name, a service display name, or a historical grant. The tile indicates client-level coverage and does not check the service on each entry. Return only the flag; do not broaden access to billing data.
4. Use the flag only for the existing localized "Covered by contract" label. Keep the Contract row independent and preserve the time totals, invoicing status, Quick invoice action, and billing behavior. This is a coverage indicator, not a guarantee that every entry is fully funded.

## Verification

- Rollup tests: active hourly line; prepaid and standalone grants with and without remaining time; fixed lines with open, exhausted, or absent buckets; expired coverage and wrong-client coverage.
- Tile tests: a named fixed-only contract still shows its Contract row without the label; an eligible grant shows the label even without a contract name.
- Check the existing loading and empty states, and verify the tile in light and dark themes.
