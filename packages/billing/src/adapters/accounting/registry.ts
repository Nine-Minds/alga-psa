import { AccountingExportAdapter } from '@alga-psa/types';
import { QuickBooksOnlineAdapter } from './quickBooksOnlineAdapter';
import { QuickBooksDesktopAdapter } from './quickBooksDesktopAdapter';
import { QuickBooksCSVAdapter } from './quickBooksCSVAdapter';
import { XeroAdapter } from './xeroAdapter';
import { XeroCsvAdapter } from './xeroCsvAdapter';

export const ADAPTER_EXPORT_CAPABILITIES = {
  quickbooks_online: ['invoice', 'vendor_bill'],
  quickbooks_desktop: ['invoice'],
  quickbooks_csv: ['invoice'],
  xero: ['invoice'],
  xero_csv: ['invoice']
} as const satisfies Record<string, readonly string[]>;

/**
 * Outbound remote-operation support per adapter, for producers that enqueue
 * work at the billing-event boundary. Mirrors the adapter capabilities; the
 * appliers remain the authoritative capability gate.
 */
export const ADAPTER_OUTBOUND_CAPABILITIES = {
  quickbooks_online: { payment: true, credit: true, void: true },
  quickbooks_desktop: { payment: false, credit: false, void: false },
  quickbooks_csv: { payment: false, credit: false, void: false },
  xero: { payment: false, credit: false, void: false },
  xero_csv: { payment: false, credit: false, void: false }
} as const satisfies Record<string, { payment: boolean; credit: boolean; void: boolean }>;

export function adapterSupportsOutboundOperation(
  adapterType: string,
  operation: 'payment' | 'credit' | 'void'
): boolean {
  const caps = ADAPTER_OUTBOUND_CAPABILITIES as Record<string, { payment: boolean; credit: boolean; void: boolean } | undefined>;
  return Boolean(caps[adapterType]?.[operation]);
}

/**
 * Delegated-tax behaviour per adapter. Both flags are opt-in per provider so a
 * new provider (QuickBooks included) keeps main's behaviour until its own
 * delegated-tax lifecycle is built and verified, at which point flipping its
 * value here is the whole switch.
 *
 * - `autoExportsTaxPendingDrafts`: a draft whose tax is pending the provider's
 *   calculation (`tax_source = 'pending_external'`) is auto-exported by the
 *   event-time producer and the scheduled cycle, so the provider can return the
 *   tax before finalization. Finalized-invoice auto-export is unaffected.
 * - `taxesUnratedDelegatedLines`: on an invoice that delegates tax, a charge
 *   with no internal tax rate is persisted as taxable (the provider applies its
 *   realm-scoped mapping) and a charge without its own region takes the client's
 *   `region_code` first. Otherwise charges keep the internal-tax rules.
 */
export const ADAPTER_DELEGATED_TAX_CAPABILITIES = {
  quickbooks_online: { autoExportsTaxPendingDrafts: false, taxesUnratedDelegatedLines: false },
  quickbooks_desktop: { autoExportsTaxPendingDrafts: false, taxesUnratedDelegatedLines: false },
  quickbooks_csv: { autoExportsTaxPendingDrafts: false, taxesUnratedDelegatedLines: false },
  xero: { autoExportsTaxPendingDrafts: true, taxesUnratedDelegatedLines: true },
  xero_csv: { autoExportsTaxPendingDrafts: false, taxesUnratedDelegatedLines: false }
} as const satisfies Record<string, { autoExportsTaxPendingDrafts: boolean; taxesUnratedDelegatedLines: boolean }>;

type DelegatedTaxCapability = keyof (typeof ADAPTER_DELEGATED_TAX_CAPABILITIES)['xero'];

function adapterHasDelegatedTaxCapability(
  adapterType: string | null | undefined,
  capability: DelegatedTaxCapability
): boolean {
  if (!adapterType) return false;
  const caps = ADAPTER_DELEGATED_TAX_CAPABILITIES as Record<
    string,
    Record<DelegatedTaxCapability, boolean> | undefined
  >;
  return caps[adapterType]?.[capability] === true;
}

/** Whether `pending_external` drafts auto-export for this adapter (Xero only today). */
export function adapterAutoExportsTaxPendingDrafts(adapterType: string | null | undefined): boolean {
  return adapterHasDelegatedTaxCapability(adapterType, 'autoExportsTaxPendingDrafts');
}

/** Whether delegated invoices treat no-rate charges as provider-taxable (Xero only today). */
export function adapterTaxesUnratedDelegatedLines(adapterType: string | null | undefined): boolean {
  return adapterHasDelegatedTaxCapability(adapterType, 'taxesUnratedDelegatedLines');
}

export class AccountingAdapterRegistry {
  private readonly adapters = new Map<string, AccountingExportAdapter>();

  constructor(initialAdapters: AccountingExportAdapter[] = []) {
    initialAdapters.forEach((adapter) => this.register(adapter));
  }

  register(adapter: AccountingExportAdapter) {
    this.adapters.set(adapter.type, adapter);
  }

  get(adapterType: string): AccountingExportAdapter | undefined {
    return this.adapters.get(adapterType);
  }

  list(): string[] {
    return Array.from(this.adapters.keys());
  }

  static async createDefault(): Promise<AccountingAdapterRegistry> {
    const adapters = await Promise.all([
      QuickBooksOnlineAdapter.create(),
      QuickBooksDesktopAdapter.create(),
      QuickBooksCSVAdapter.create(),
      XeroAdapter.create(),
      XeroCsvAdapter.create()
    ]);
    return new AccountingAdapterRegistry(adapters);
  }
}
