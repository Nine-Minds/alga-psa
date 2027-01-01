# Plan: one authorized read path for RMA cases

- Ticket: alga-2026-0003786. Finding: `deadUnitsOwedReport` (authz, high), from the review of PR #4134.

## Problem

`deadUnitsOwedReport` checked `inventory:read` and nothing else, so it returned every client's dead-unit
cases. Other RMA reads applied only an asset record check, which does not cover a case without an asset.

## Design

`packages/inventory/src/lib/rma/rmaReadAccess.ts` owns the read gate:

- `readRmaCases` starts from the shared case query, narrows it in SQL, then checks each asset record.
- `createRmaReadNarrowing` applies the warranty-only rule, client scope (bundle rules and co-managed seats),
  and client rules on `asset`.
- The asset check uses the client that owns the asset now.
- A scope that cannot be resolved throws; it never means "unrestricted".
- Callers must not add `limit` or `first`, because rows are still dropped after the query.

The dead-units report, list, detail, events, print data and client Equipment tab read through it.

The inventory dashboard's RMA rows and numbers use the same scope: dead units owed (the same read as the
report), receivables, overdue vendor returns and the weekly RMA count.
No migration, UI change or new permission is needed.

## Behaviour for restricted users

- A hidden case looks like a missing one.
- A client-restricted user does not see cases with no client, including RMAs for unassigned stock.
- A user restricted by asset rules alone does not see other clients' cases that have no asset.
- Unrestricted users see the same rows as before.

## Tests

`packages/inventory/src/actions/rmaReadAuthorization.db.test.ts` runs on real Postgres with real bundle rows.
The `deadUnitsOwedReport` entry is removed from the pinned read-coverage exceptions.
