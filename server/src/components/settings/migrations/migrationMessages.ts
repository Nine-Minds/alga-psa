/** Machine codes cross the server boundary; language is chosen at rendering. */
const messages: Record<string, string> = {
  "AMP_PERMISSION_DENIED": "You need the {{permission}} permission to apply this import.",
  "TIME_ENTRY_SCOPE_DENIED": "You cannot log time for this technician on this ticket.",
  "CONTRACT_OWNER_UNAVAILABLE": "The contract’s organization was not imported.",
  "TIME_ENTRY_TICKET_UNAVAILABLE": "The time entry’s ticket was not imported.",
  "TIME_ENTRY_TECHNICIAN_UNMAPPED": "The time entry was skipped because the technician has no active MSP user mapping.",
  "CATALOG_PRICES_DEFERRED": "Prices were left for separate review in Price books.",
  "MIGRATION_DIRECT_DATABASE_REQUIRED": "Migration apply requires a direct PostgreSQL connection. Ask your administrator to configure DB_HOST_ADMIN and DB_PORT_ADMIN for PostgreSQL, not PgBouncer.",
  "COMMENT_AUTHOR_CONTACT_UNRESOLVED": "The source contact was not imported. The comment keeps the source author name as text.",
  "COMMENT_AUTHOR_UNAVAILABLE": "The source contact was not imported and no source author name was provided. The comment has no author attribution.",
  "CONTACT_LOCATION_NOT_APPLIED": "Contact location {{locationId}} was not imported. The contact was imported without it.",
  "BOARD_REQUIRED": "Select a destination board in this tenant.",
  "BOARD_STATUS_INVALID": "The selected status is not valid for the destination board. Select it again.",
  "BOARD_PRIORITY_INVALID": "The selected priority is not valid for the destination board. Select it again.",
  "BOARD_CATEGORY_INVALID": "The selected category is not valid for the destination board. Select it again.",
  "INTERACTION_TYPE_MISSING": "The mapped interaction type no longer exists in this tenant.",
  "BOARD_SUBCATEGORY_INVALID": "The selected subcategory must belong to the selected category on the destination board.",
  "TICKET_SOURCE_DATES_UNUSABLE": "Source ticket dates cannot be retained: they must be valid, not in the future, ordered from opening to closure, and consistent with the mapped open or closed status. The import uses the current time instead.",
  "TICKET_REQUESTER_DROPPED": "The source requester belongs to another client. The ticket was imported without a requester.",
  "COMMENT_SOURCE_DATE_UNUSABLE": "The source comment date cannot be retained: it must be valid, not in the future, and on or after the effective ticket opening date. The import uses the current time instead.",
  "SOURCE_NUMBER_CONFLICT": "The source ticket number conflicts with an existing link. The ticket was imported without that number.",
  "PRODUCT_SKU_MATCHED": "Matched the existing product \"{{productName}}\" by SKU {{sku}}; it was left unchanged.",
  "RECORD_CARRIED_NOT_APPLIED": "Billing records are carried for reference and are not created. This is a partial import, not a complete tenant transfer. Keep the source installation available; use a destination with billing restoration support before transferring the tenant.",
  "CONTRACT_BILLING_FREQUENCY_DEFAULTED": "The billing frequency \"{{frequency}}\" is not supported. The draft contract was set to monthly. Review it before activation."
};

/** Context keys the messages above interpolate. */
type MessageContext = Partial<Record<'permission' | 'locationId' | 'productName' | 'sku' | 'frequency', string>>;

/**
 * Outcomes written before the SKU match became a code hold one English
 * sentence, always this one. Reading its two values back is what lets an older
 * import's warnings render in the operator's language too.
 */
const LEGACY_SKU_MATCH = /^sku_match: Matched existing product "(.*)" by SKU (.+); it was left unchanged\.$/;

/** The closed code set, so a code cannot ship without copy in every locale. */
export const MIGRATION_MESSAGE_CODES = Object.keys(messages);

export function translateMigrationMessage(message: string, t: (key: string, options: { defaultValue: string } & MessageContext) => string): string {
  const permission = /^AMP_PERMISSION_DENIED:([a-z_]+:[a-z_]+)$/.exec(message);
  if (permission) {
    return t('importExport.migration.messages.AMP_PERMISSION_DENIED', {
      defaultValue: messages.AMP_PERMISSION_DENIED, permission: permission[1],
    });
  }
  // Outcomes store strings for compatibility; parameterized failures carry a
  // code and structured context rather than server-selected English prose.
  if (message.startsWith('{')) {
    try {
      const detail = JSON.parse(message);
      const context = parameters(detail?.code, detail?.context);
      if (context) {
        return t(`importExport.migration.messages.${detail.code}`, { defaultValue: messages[detail.code], ...context });
      }
    } catch { /* Older outcomes may contain arbitrary text. */ }
  }
  const legacySkuMatch = LEGACY_SKU_MATCH.exec(message);
  if (legacySkuMatch) {
    return t('importExport.migration.messages.PRODUCT_SKU_MATCHED', {
      defaultValue: messages.PRODUCT_SKU_MATCHED, productName: legacySkuMatch[1], sku: legacySkuMatch[2],
    });
  }
  if (messages[message]) return t(`importExport.migration.messages.${message}`, { defaultValue: messages[message] });
  // A save may return several invalid selections in one error.
  const codes = message.split(' ');
  if (codes.every((code) => Boolean(messages[code]))) return codes.map((code) => translateMigrationMessage(code, t)).join(' ');
  return message;
}

/**
 * The interpolation values a code needs, or null when the stored context does
 * not carry them — a half-filled sentence is worse than the raw outcome.
 */
function parameters(code: unknown, context: unknown): MessageContext | null {
  const values = (context ?? {}) as Record<string, unknown>;
  const text = (key: string): string | null => (typeof values[key] === 'string' && values[key] ? values[key] as string : null);
  if (code === 'CONTACT_LOCATION_NOT_APPLIED') {
    const locationId = text('locationId');
    return locationId ? { locationId } : null;
  }
  if (code === 'CONTRACT_BILLING_FREQUENCY_DEFAULTED') {
    const frequency = text('frequency');
    return frequency ? { frequency } : null;
  }
  if (code === 'PRODUCT_SKU_MATCHED') {
    const productName = text('productName');
    const sku = text('sku');
    return productName && sku ? { productName, sku } : null;
  }
  return null;
}
