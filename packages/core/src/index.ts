/**
 * @alga-psa/core
 *
 * Shared infrastructure module for AlgaPSA.
 * Contains client-safe utilities.
 */

// Universal Logger (safe for both)
export { default as logger } from './lib/logger-universal';

// Secret Provider Types only
export type { ISecretProvider } from './lib/secrets/ISecretProvider';

// Date/time utilities
export * from './lib/dateTimeUtils';
export { parseCalendarDateTime, toIanaTimeZone } from './lib/calendarDateTime';
export { formatLocalizedCalendarDate } from './lib/calendarDate';

// Error utilities
export * from './lib/errors';

// Safe accounting-provider error serialization + log meta redaction
export * from './lib/providerErrors';

// Edition / feature gating
export * from './lib/features';

// Job enqueue DI seam (registerJobEnqueuer / enqueueImmediateJob)
export * from './lib/jobEnqueue';

// Version utilities
export * from './lib/version';

// Template utilities
export * from './lib/templateUtils';

// Quote line inclusion rule (required always; optional only while selected)
export * from './lib/quoteItemInclusion';
export * from './lib/quoteDiscountAllocation';
export * from './lib/quoteTotals';

// Formatting utilities
export * from './lib/formatters';

// Postal address formatting (skips empty components)
export * from './lib/address';
export * from './lib/fileNames';
export * from './lib/projectBillingStatus';
export * from './lib/appointmentRequestLinks';
export * from './lib/scheduleEntryLinks';

// Task → phase → project service fallback (shared by scheduling + projects)
export * from './lib/effectiveService';

// Time-entry worked duration (billability-independent)
export * from './lib/timeEntryDuration';

// Barcode / GTIN utilities
export * from './lib/gtin';

// UUID utilities
export { generateUUID } from './lib/uuid';

// CSV utilities
export * from './lib/csvParser';
export * from './lib/csvFile';
export * from './lib/csvValues';

// Validation utilities
export * from './lib/validation';

// Constants
export * from './constants/currency';

// Types barrel export
export * from './types/index';

export { isInlineTextDocumentMimeType, isPreviewableDocumentMimeType } from './lib/documentMimeType';
export { resolveDocumentServingPolicy, buildContentDisposition, buildDocumentPreviewHeaders, isRasterImageMime, RASTER_IMAGE_MIME_TYPES } from './lib/documentServingPolicy';
export type { DocumentServingPolicy, DocumentDisposition } from './lib/documentServingPolicy';
