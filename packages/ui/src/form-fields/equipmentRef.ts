/**
 * The stored answer of an Equipment field: a reference to one requestable item.
 * `asset:<asset_id>` or `product:<service_id>`. Pure, so the portal, the server validator and
 * the mapping destination all parse it the same way.
 */
export type EquipmentItemKind = 'asset' | 'product';

export interface EquipmentRef {
  kind: EquipmentItemKind;
  id: string;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function formatEquipmentRef(ref: EquipmentRef): string {
  return `${ref.kind}:${ref.id}`;
}

/** Parses a stored answer; null for anything that is not a well-formed reference. */
export function parseEquipmentRef(value: unknown): EquipmentRef | null {
  if (typeof value !== 'string') return null;
  const separator = value.indexOf(':');
  if (separator < 0) return null;
  const kind = value.slice(0, separator);
  const id = value.slice(separator + 1).trim();
  if ((kind !== 'asset' && kind !== 'product') || !UUID_PATTERN.test(id)) return null;
  return { kind, id: id.toLowerCase() };
}
