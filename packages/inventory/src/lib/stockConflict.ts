/**
 * Serializable stock-conflict result returned by material server actions when
 * recordStockConsumption refuses an add (B1). Pure types + guard — no imports, safe for
 * client components. Thrown error messages do not cross the server-action boundary, so
 * dialogs branch on this payload instead.
 */
export interface StockConflictCounts {
  /** on_hand - reserved - held at the consumed location (may be negative). */
  free: number;
  onHand: number;
  reserved: number;
  held: number;
  requested: number;
}

export interface StockConflictPayload extends Partial<StockConflictCounts> {
  /** 'reserved' is overrideable; 'held' and 'on_hand' never are. */
  reason: 'on_hand' | 'held' | 'reserved';
  overrideable: boolean;
  /** English fallback copy; redacted when caller lacks inventory:read. */
  message: string;
}

export interface StockConflictResult {
  stockConflict: StockConflictPayload;
}

export function isStockConflictResult(value: unknown): value is StockConflictResult {
  const c = (value as { stockConflict?: unknown } | null)?.stockConflict;
  return typeof value === 'object' && value !== null && typeof c === 'object' && c !== null
    && typeof (c as { reason?: unknown }).reason === 'string';
}

export function hasStockConflictCounts(
  conflict: StockConflictPayload,
): conflict is StockConflictPayload & StockConflictCounts {
  return (
    typeof conflict.free === 'number'
    && typeof conflict.onHand === 'number'
    && typeof conflict.reserved === 'number'
    && typeof conflict.held === 'number'
    && typeof conflict.requested === 'number'
  );
}
