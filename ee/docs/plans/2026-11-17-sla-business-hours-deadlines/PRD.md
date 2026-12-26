# Fix SLA deadlines that cross business closing time

## Problem

Tickets with multi-day targets can breach at the first closing time. Both the application and the SLA worker consume database time values that include seconds. At closing, a text comparison can classify the boundary as open, consume zero minutes, and exhaust the loop.

## Product behavior

Use one interpretation of schedule boundaries for deadline and threshold calculations. Count elapsed business time across enabled local-day intervals and holidays in the policy timezone. Opening is inclusive and closing exclusive. A target exhausted exactly at close is due at close. Preserve 24/7 elapsed-time behavior. Handle unusable schedules explicitly so a partial calculation cannot become a deadline.

## Integration and release

packages/sla/src/services/businessHoursCalculator.ts. shared/lib/businessHours/businessHoursSegmentation.ts. ee/temporal-workflows/src/activities/sla-activities.ts. The workflow records activity results in history. Shipping new math fixes future calculations. existing stored deadlines and completed runs require a correction.

This fix can ship immediately. Verify the application deadline and worker wake time against the same fixtures. Customer data repair is a separate operation.

## Acceptance criteria

- Interpret supported stored time formats consistently and guarantee progress at closing boundaries.
- Use enabled days, holidays and timezone-aware intervals for ticket deadlines and threshold wake times.
- Keep 24/7 calculations correct and surface schedules with no reachable time.
