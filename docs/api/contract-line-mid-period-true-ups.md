# Mid-period quantity true-ups (REST)

`PUT /api/v1/contract-lines/{id}/services/{serviceId}` can record a dated, quantity-only change inside an unbilled service period. It uses the same scheduling path as the web app, so both produce the same one-time charge or credit (date through period end). The standing quantity changes at the period end.

Without `allow_mid_period: true` the request behaves as before: the change takes effect at the next unbilled boundary.

## Request fields

| Field | Type | Notes |
| --- | --- | --- |
| `allow_mid_period` | boolean | Opt in. Requires `quantity` and `mid_period_effective_date`. |
| `quantity` | integer ≥ 0 | New quantity. |
| `mid_period_effective_date` | `YYYY-MM-DD` | Must fall inside an unbilled service period of the line. |
| `effective_period_start` | `YYYY-MM-DD`, optional | Guard: the end of the period containing the date (where the standing quantity changes). Mismatch is rejected. |
| `expected_version` | integer, optional | Version of the revision to replace. |
| `idempotency_key` | string, optional | Retry key, scoped to (contract line, service, config). |

Price fields (`custom_rate`, `type_config`, `rate_tiers`, `user_type_rates`) are rejected with `400 VALIDATION_ERROR` on a mid-period request.

## Errors

| Status | Code | When |
| --- | --- | --- |
| 400 | `VALIDATION_ERROR` | Bad date format; `quantity` or date missing; price fields sent. |
| 422 | `MID_PERIOD_DATE_NOT_ELIGIBLE` | Date is not in an eligible unbilled period. |
| 422 | `MID_PERIOD_BOUNDARY_MISMATCH` | `effective_period_start` differs from the period end (`details.expected_effective_period_start`). |
| 422 | `TRUE_UP_NOT_ELIGIBLE` | The item cannot take a true-up (not a recurring unit-priced item, or the scheduler refused). |
| 409 | `REVISION_EXISTS` | A different change exists at the boundary and no `expected_version` was sent; `details.current_revision` holds it. |
| 409 | `REVISION_VERSION_CONFLICT` | `expected_version` is stale. |
| 409 | `IDEMPOTENCY_KEY_REUSED` | Same key, different request. |

Every error rolls back; no billing state changes.

## Retries and conflicts

One revision exists per boundary (contract line, service, config, period end).

1. Same `idempotency_key` and same request: `200` with `replayed: true`; no new charge.
2. No key, values identical to the existing revision: `200` with `unchanged: true`.
3. Different change at the same boundary: `409 REVISION_EXISTS`, unless `expected_version` matches, in which case the revision is replaced in place (version + 1, a history row, and the same adjustment rewritten, not duplicated). A stale version returns `409 REVISION_VERSION_CONFLICT`.

The key is stored on the revision. A replace stamps the replacing request's key (or clears it if that request had none), so the original key is forgotten. A late retry of the original request then gets `409 REVISION_EXISTS` instead of a `200` replay. It never double-charges.

REST never overwrites a revision unconditionally. An editable draft invoice holding the true-up is recalculated in the same transaction.
