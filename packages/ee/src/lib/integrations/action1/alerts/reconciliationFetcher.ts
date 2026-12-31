/**
 * Community Edition stub. The Action1 condition-alert fetcher is
 * Enterprise-only; without it the rmm-alert-reconciliation job handler skips
 * Action1 integrations (which cannot be configured in CE anyway).
 *
 * Intentionally untyped (the EE export is an RmmActiveAlertFetcher):
 * importing the type from @alga-psa/shared would create an
 * ee-stubs -> shared project cycle.
 */

export const action1AlertFetcher = undefined;
