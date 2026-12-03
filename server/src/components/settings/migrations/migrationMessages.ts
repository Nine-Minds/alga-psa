/** Machine codes cross the server boundary; language is chosen at rendering. */
const messages: Record<string, string> = {
  "CONTACT_LOCATION_NOT_APPLIED": "Contact location {{locationId}} has not been imported. Resolve the location failure and retry the import.",
  "BOARD_REQUIRED": "Select a destination board in this tenant.",
  "BOARD_STATUS_INVALID": "The selected status is not valid for the destination board. Select it again.",
  "BOARD_PRIORITY_INVALID": "The selected priority is not valid for the destination board. Select it again.",
  "BOARD_CATEGORY_INVALID": "The selected category is not valid for the destination board. Select it again.",
  "BOARD_SUBCATEGORY_INVALID": "The selected subcategory must belong to the selected category on the destination board.",
  "TICKET_SOURCE_DATES_UNUSABLE": "Source ticket dates cannot be retained: they must be valid, not in the future, ordered from opening to closure, and consistent with the mapped open or closed status. The import uses the current time instead.",
  "COMMENT_SOURCE_DATE_UNUSABLE": "The source comment date cannot be retained: it must be valid, not in the future, and on or after the effective ticket opening date. The import uses the current time instead.",
  "SOURCE_NUMBER_CONFLICT": "The source ticket number conflicts with an existing link. The ticket was imported without that number."
};

export function translateMigrationMessage(message: string, t: (key: string, options: { defaultValue: string; locationId?: string }) => string): string {
  // Outcomes store strings for compatibility; parameterized failures carry a
  // code and structured context rather than server-selected English prose.
  if (message.startsWith('{')) {
    try {
      const detail = JSON.parse(message);
      if (detail?.code === 'CONTACT_LOCATION_NOT_APPLIED' && typeof detail.context?.locationId === 'string') {
        return t(`importExport.migration.messages.${detail.code}`, {
          defaultValue: messages[detail.code], locationId: detail.context.locationId,
        });
      }
    } catch { /* Older outcomes may contain arbitrary text. */ }
  }
  if (messages[message]) return t(`importExport.migration.messages.${message}`, { defaultValue: messages[message] });
  // A save may return several invalid selections in one error.
  const codes = message.split(' ');
  if (codes.every((code) => Boolean(messages[code]))) return codes.map((code) => translateMigrationMessage(code, t)).join(' ');
  return message;
}
