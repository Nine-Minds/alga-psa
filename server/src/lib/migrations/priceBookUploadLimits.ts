/**
 * Price-book inspection and import still parse XLSX in the web request.
 * Preserve their 64 MiB source bound independently of streaming AMP imports,
 * whose stored sources and packages are bounded by the storage policy.
 */
export const MAX_PRICE_BOOK_UPLOAD_BYTES = 64 * 1024 * 1024;
