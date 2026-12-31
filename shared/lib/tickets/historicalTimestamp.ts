// Implementation lives in `@alga-psa/formatting` (not here) because
// `@alga-psa/ui` also needs it and cannot depend on `@alga-psa/shared`
// without creating a `ee-stubs -> ui -> shared -> ee-stubs` build cycle
// (shared dynamically imports `@ee/...` modules for EE feature loading).
// Re-exported here so existing `@alga-psa/shared/lib/tickets/historicalTimestamp`
// imports keep working.
export { historicalTimestamp, compareHistoricalTimestamps } from '@alga-psa/formatting/historicalTimestamp';
