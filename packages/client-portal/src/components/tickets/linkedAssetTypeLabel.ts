/** Label for a built-in asset type ('features/tickets'). A tenant's own type is shown as stored. */
export function linkedAssetTypeLabel(
  assetType: string,
  t: (key: string, options: { defaultValue: string }) => string,
): string {
  const labels: Record<string, string> = {
    workstation: t('assetTypes.workstation', { defaultValue: 'Workstation' }),
    server: t('assetTypes.server', { defaultValue: 'Server' }),
    network_device: t('assetTypes.networkDevice', { defaultValue: 'Network device' }),
    mobile_device: t('assetTypes.mobileDevice', { defaultValue: 'Mobile device' }),
    printer: t('assetTypes.printer', { defaultValue: 'Printer' }),
    unknown: t('assetTypes.unknown', { defaultValue: 'Other' }),
  };
  return labels[assetType] ?? assetType;
}
