/** Resolve a line's region using a map that contains only locations owned by the quote's client. */
export function resolveQuoteItemTaxRegion(
  item: { location_id?: string | null; tax_region?: string | null },
  ownedLocationRegions: ReadonlyMap<string, string | null>,
  clientRegion?: string | null,
): string | null {
  const locationRegion = item.location_id ? ownedLocationRegions.get(item.location_id) : null;
  if (locationRegion === undefined) {
    // Older calculations persisted the resolved location region in tax_region.
    // With an unresolved location, the stored region has no reliable provenance.
    return clientRegion ?? null;
  }

  return item.tax_region ?? locationRegion ?? clientRegion ?? null;
}
