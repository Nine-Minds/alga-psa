/**
 * @alga-psa/assets - Components
 */

export { default as AssetDashboard } from './AssetDashboard';
export { AssetDetailView } from './AssetDetailView';
export { QuickAddAsset } from './QuickAddAsset';
export { default as AssetForm } from './AssetForm';
export { default as AssetFormClient } from './AssetFormClient';
export { default as AssociatedAssets } from './AssociatedAssets';
export { ClientAssetMultiSelect } from './ClientAssetMultiSelect';
export type { ClientAssetMultiSelectProps } from './ClientAssetMultiSelect';

export * from './AssetDetailDrawer.types';
export { AssetDetailDrawerClient } from './AssetDetailDrawerClient';
export { MaintenanceCommandCenter } from './MaintenanceCommandCenter';
export { AssetAuditsList } from './audits/AssetAuditsList';
export { AssetAuditDetail } from './audits/AssetAuditDetail';
export { StartAuditDialog } from './audits/StartAuditDialog';
export { default as AssetTypesManager } from './settings/AssetTypesManager';
export {
  CheckoutHolderChip,
  AssetHolderRow,
  CheckOutDialog,
  CheckInDialog,
  AssetCheckoutsPanel,
} from './checkouts';
export type {
  CheckoutHolderChipProps,
  AssetHolderRowProps,
  CheckOutConfirmPayload,
  CheckOutDialogProps,
  CheckInDialogProps,
  AssetCheckoutsPanelProps,
} from './checkouts';
export {
  HolderEquipmentSection,
  HolderEquipmentSheet,
  buildEquipmentSheetHref,
} from './equipment';
export type {
  HolderEquipmentSectionProps,
  HolderEquipmentSheetProps,
} from './equipment';
