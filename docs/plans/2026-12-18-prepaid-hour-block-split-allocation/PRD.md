# Prepaid time: allocate one entry across eligible grants

## Problem

A 60-minute remote-support entry can use 60 minutes from a newer grant while an older eligible grant still has 30 minutes available. When the older grant expires first, the expected result is 30 minutes on that grant and 30 on the next eligible grant. The engineer should still see one time entry.

## Required behavior

1. Reproduce the reported save with a 30-minute older balance and a newer balance of at least 60 minutes. Inspect both blocks' eligibility, allocations, and remaining balances. Cover identical service scopes and an all-services grant. If the rows split correctly, trace the incorrect read or rendering instead of changing the allocator.
2. For time assigned to a prepaid contract line, including a unique inferred match with no saved line, let paid standalone grants and paid blocks owned by that line compete in one ordered list. Use the sooner-expiring grant first, then the oldest for expiry ties. Do not admit unrelated contract blocks or let this change the treatment of non-prepaid contract lines. Preserve service scope, work-date, paid-versus-pending, and tenant eligibility.
3. Keep funding attributed to the actual block. Include eligible standalone draws in the existing prepaid coverage calculation so those minutes are not charged again as overage. Do not turn them into a second standalone invoice item for the same entry.
4. Keep one time-entry row. Preserve normal billing for uncovered minutes, canonical transactional locking, and edit/delete reversal and reconciliation behavior. Do not silently rewrite past invoice or allocation history in a migration.

## Acceptance criteria

- Save one 60-minute entry against eligible blocks with 30 and 90 minutes available. Verify one entry, exactly two 30-minute ledger draws, remaining balances of 0 and 60, and matching UI balances.
- Verify identical and all-services scope, a newer block that expires sooner, oldest-first expiry ties, and exclusion of expired or unrelated scopes. Verify saved and uniquely inferred prepaid matches. Verify that insufficient total capacity leaves only the uncovered minutes unallocated.
- Edit and delete the entry and run reconciliation twice. Verify no duplicate allocations, lost minutes, or negative balances.
- Invoice an approved mixed-funded entry. Verify both draws are counted once and only uncovered minutes can become prepaid overage.

See [features](features.json), [test cases](tests.json), and [implementation notes](SCRATCHPAD.md).
