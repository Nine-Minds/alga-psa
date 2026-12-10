/**
 * The user-facing report catalog.
 *
 * Only the pure, client-safe halves are re-exported here: the definitions and the access filter the hub
 * renders from. The server-side enforcement (`assertReportAccess`, `resolveReportAccessSubject`) is imported
 * by its own subpath so no database or licensing code is dragged into the browser bundle.
 */
export * from './reportCatalog';
export * from './reportAccess';
