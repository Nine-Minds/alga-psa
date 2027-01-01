'use client';

import { Form } from '@alga-psa/ui/components/Form';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { FormField } from '@alga-psa/ui/components/FormField';
import React, { useState, useCallback, useEffect, useMemo, useRef } from 'react';
import { useRouter, useSearchParams, usePathname } from 'next/navigation';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { Button } from '@alga-psa/ui/components/Button';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Dialog } from '@alga-psa/ui/components/Dialog';
import { NumericInput } from '@alga-psa/ui/components/NumericInput';
import { numberToText, textToNumber } from '@alga-psa/ui/lib/numberText';
import { CurrencyInput } from '@alga-psa/ui/components/CurrencyInput';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { ClientNameCell } from '@alga-psa/ui/components/ClientNameCell';
import { ClientPicker } from '@alga-psa/ui/components/ClientPicker';
import { EmptyState } from '@alga-psa/ui/components/EmptyState';
import { AsyncSearchableSelect, type SelectOption } from '@alga-psa/ui/components/AsyncSearchableSelect';
import {
  ListCard,
  ListCardBody,
  ListPage,
  ListPageActions,
  ListPageHeading,
  ListToolbarSurface,
} from '@alga-psa/ui/components/ListToolbar';
import { PackageSearch } from 'lucide-react';
import { stockUnitCsvHeaders } from './stockUnitsCsv';
import { UnitHistoryDialog, type UnitDetail } from './UnitHistoryDialog';
import { useCurrencyFormat } from '@alga-psa/ui/lib';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { getErrorMessage, isActionMessageError, isActionPermissionError, type ActionMessageError, type ActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { toast } from 'react-hot-toast';
import { toMinorUnits } from '@alga-psa/core';
import type { ColumnDefinition, IStockLocation, IStockMovement, IStockUnit } from '@alga-psa/types';
import {
  getUnitDetail,
  listInventoryProducts,
  listStockLocations,
  listStockUnits,
  searchUnitsByMac,
  searchUnitsBySerial,
} from '../actions';
import { ListFilterToolbar } from '@alga-psa/ui/components/ListFilterToolbar';
import { selectFilter } from '@alga-psa/ui/components/ListFilters';
import { useListController } from '@alga-psa/ui/hooks/useListController';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isReturnedActionError = (value: unknown) => isActionMessageError(value) || isActionPermissionError(value);

// Restock-to-sellable + restocking-fee is a billing composite (billing → inventory), so the
// inventory component can't import it. The page passes it in as a typed prop (plan §W3).
export interface RestockReturnWithFeeResult {
  movement: IStockMovement;
  restocking_fee_cents: number | null;
  fee_invoice?: { invoice_id: string; invoice_number: string | null };
  fee_invoice_error?: string;
}
export type RestockReturnWithFeeAction = (input: {
  unit_id?: string;
  service_id?: string;
  location_id?: string;
  quantity?: number;
  restocking_fee_cents?: number | null;
  client_id?: string;
}) => Promise<RestockReturnWithFeeResult | ActionMessageError | ActionPermissionError>;

type RestockMode = 'unit' | 'quantity';
interface InventoryProduct {
  service_id: string;
  service_name: string | null;
  sku: string | null;
  is_serialized?: boolean;
}

function fmtDate(v?: string | Date | null): string {
  if (!v) return '';
  const d = new Date(v);
  return isNaN(d.getTime()) ? '' : d.toLocaleDateString();
}

/** Normalize a MAC to canonical upper-case, colon-grouped form for display. */
function fmtMac(v?: string | null): string {
  if (!v) return '';
  const hex = v.replace(/[^0-9a-fA-F]/g, '').toUpperCase();
  if (hex.length !== 12) return v.toUpperCase(); // leave unexpected shapes as-is
  return hex.match(/.{2}/g)!.join(':');
}


function csvValue(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (v instanceof Date) return v.toISOString();
  return String(v);
}

function csvEscape(v: unknown): string {
  const s = csvValue(v).replace(/"/g, '""');
  return /[",\n\r]/.test(s) ? `"${s}"` : s;
}

// A distinct, semantic variant for every one of the 8 unit statuses, so the
// status color is a reliable scan signal. The old map colored only 4 and let
// the other 4 (allocated/in_transit/on_loan/returned) silently share retired's
// grey. `default` is a visibly-neutral catch-all so a new status can never
// masquerade as an existing one.
function statusVariant(v?: string | null) {
  switch (v) {
    case 'in_stock':
      return 'info' as const; // available at a location
    case 'allocated':
      return 'primary' as const; // reserved to an order
    case 'in_transit':
      return 'outline' as const; // moving between locations
    case 'on_loan':
      return 'warning' as const; // out with a client, due back
    case 'delivered':
      return 'success' as const; // shipped to the client
    case 'returned':
      return 'secondary' as const; // came back from the client
    case 'in_rma':
      return 'error' as const; // out for repair/replacement
    case 'retired':
      return 'default-muted' as const; // end of life
    default:
      return 'default-muted' as const;
  }
}

export function StockUnitsManager({
  initialUnits,
  defaultCurrencyCode = 'USD',
  restockReturnWithFee,
}: {
  initialUnits: IStockUnit[];
  defaultCurrencyCode?: string;
  restockReturnWithFee?: RestockReturnWithFeeAction;
}) {
  const { t } = useTranslation('features/inventory');
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const unitIdParam = searchParams?.get('unitId') ?? null;
  const { money } = useCurrencyFormat();

  // Render blank — not a misleading "$0.00" — when a unit has no recorded cost.
  // pg returns bigint columns as strings, so coerce before handing minor units
  // to `money`, which applies the tenant locale and the unit's own currency.
  const fmtCost = useCallback(
    (v?: number | string | null, currency?: string | null): string => {
      if (v === null || v === undefined || v === '') return '';
      const n = Number(v);
      return Number.isFinite(n) ? money(n, currency ?? undefined) : '';
    },
    [money],
  );

  // Localized display label per raw unit status (statusVariant still keys off the raw value).
  // Unknown values fall back to the humanized raw string so behavior never regresses.
  const UNIT_STATUS_LABELS: Record<string, string> = {
    in_stock: t('stockUnits.status.inStock', 'In stock'),
    allocated: t('stockUnits.status.allocated', 'Allocated'),
    in_transit: t('stockUnits.status.inTransit', 'In transit'),
    on_loan: t('stockUnits.status.onLoan', 'On loan'),
    delivered: t('stockUnits.status.delivered', 'Delivered'),
    returned: t('stockUnits.status.returned', 'Returned'),
    in_rma: t('stockUnits.status.inRma', 'In RMA'),
    retired: t('stockUnits.status.retired', 'Retired'),
  };
  const humanizeStatus = (v?: string | null): string => {
    if (!v) return t('common.emptyValue', '—');
    return UNIT_STATUS_LABELS[v] ?? v.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());
  };

  const [units, setUnits] = useState<IStockUnit[]>(initialUnits || []);
  const [loading, setLoading] = useState(false);
  const [locations, setLocations] = useState<IStockLocation[] | null>(null);
  const [historyDetail, setHistoryDetail] = useState<UnitDetail | null>(null);
  const [historyLoadingUnitId, setHistoryLoadingUnitId] = useState<string | null>(null);
  const [unitUnavailable, setUnitUnavailable] = useState(false);

  // Restock-a-return dialog (returns opened-but-unused good stock to sellable, with fee).
  const [restockOpen, setRestockOpen] = useState(false);
  const [restockMode, setRestockMode] = useState<RestockMode>('unit');
  const [restockUnitId, setRestockUnitId] = useState('');
  const [restockUnitLabel, setRestockUnitLabel] = useState('');
  const [restockServiceId, setRestockServiceId] = useState('');
  const [restockLocationId, setRestockLocationId] = useState('');
  const [restockQuantity, setRestockQuantity] = useState('');
  const [restockFee, setRestockFee] = useState<string>('');
  const [restockClientId, setRestockClientId] = useState<string | null>(null);
  const [restockClientFilter, setRestockClientFilter] = useState<'all' | 'active' | 'inactive'>('active');
  const [restockClientType, setRestockClientType] = useState<'all' | 'company' | 'individual'>('all');
  const [restockSaving, setRestockSaving] = useState(false);
  const [products, setProducts] = useState<InventoryProduct[]>([]);

  // Client options built from the clients actually present in the loaded units,
  // so the filter only offers clients that have gear.
  const clientNames = useMemo(
    () => Array.from(new Set(units.map((u) => u.client_name).filter((n): n is string => !!n))).sort((a, b) => a.localeCompare(b)),
    [units],
  );

  const list = useListController({
    id: 'stock-units',
    search: { placeholder: t('stockUnits.searchPlaceholder.serial', 'e.g. SSD990-0007') },
    filters: [
      selectFilter({
        key: 'searchBy',
        name: t('stockUnits.searchBy', 'Search by'),
        defaultValue: 'serial',
        options: [
          { value: 'serial', label: t('stockUnits.searchMode.serial', 'Serial number') },
          { value: 'mac', label: t('stockUnits.searchMode.mac', 'MAC address') },
        ],
      }),
      selectFilter({
        key: 'status',
        name: t('stockUnits.filter.status', 'Status'),
        all: '',
        options: [
          { value: '', label: t('stockUnits.filter.allStatuses', 'All statuses') },
          ...Object.entries(UNIT_STATUS_LABELS).map(([value, label]) => ({ value, label })),
        ],
      }),
      selectFilter({
        key: 'client',
        name: t('stockUnits.filter.client', 'Client'),
        all: '',
        // A search narrows the units, and with them the clients; the chosen one stays.
        optionsLoadLater: true,
        options: [
          { value: '', label: t('stockUnits.filter.allClients', 'All clients') },
          ...clientNames.map((name) => ({ value: name, label: name })),
        ],
      }),
    ],
  });
  const { searchBy: searchMode, status: statusFilter, client: clientFilter } = list.query.values;
  const term = list.query.search.trim();
  const toolbar = searchMode === 'mac' && list.search
    ? { ...list, search: { ...list.search, placeholder: t('stockUnits.searchPlaceholder.mac', 'e.g. AA:BB:CC:00:00:01') } }
    : list;

  // Status/client filters apply client-side over the loaded set (the reader
  // loads all units for the tenant, so this narrows without another round-trip).
  const visibleUnits = useMemo(
    () =>
      units.filter(
        (u) =>
          (!statusFilter || u.status === statusFilter) &&
          (!clientFilter || (u.client_name || '') === clientFilter),
      ),
    [units, statusFilter, clientFilter],
  );
  const totalValueCents = useMemo(
    () => visibleUnits.reduce((sum, u) => sum + (Number(u.unit_cost) || 0), 0),
    [visibleUnits],
  );

  const lastRequest = useRef(0);
  const reload = useCallback(async () => {
    const request = ++lastRequest.current;
    setLoading(true);
    try {
      const result = !term
        ? await listStockUnits({})
        : searchMode === 'serial'
          ? await searchUnitsBySerial(term)
          : await searchUnitsByMac(term);
      if (request !== lastRequest.current) return;
      if (isReturnedActionError(result)) {
        setUnits([]);
        toast.error(getErrorMessage(result));
        return;
      }
      setUnits(result);
    } catch (e: any) {
      if (request !== lastRequest.current) return;
      console.error(e);
      toast.error(e?.message || (term
        ? t('stockUnits.searchFailed', "Couldn't run that search. Check the serial or MAC address and try again.")
        : t('stockUnits.loadFailed', "Couldn't load stock units. Try Refresh.")));
    } finally {
      if (request === lastRequest.current) setLoading(false);
    }
  }, [searchMode, t, term]);

  // The page came with every unit; from then on each search asks the server.
  const loadedSearch = useRef('');
  useEffect(() => {
    const wanted = term && `${searchMode}:${term}`;
    if (loadedSearch.current === wanted) return;
    loadedSearch.current = wanted;
    void reload();
  }, [reload, searchMode, term]);

  // The unit dialog is driven by `?unitId=` so a scanned label (and the row "History" action)
  // land on the same, linkable view. Opening/closing only rewrites that one param.
  const setUnitIdParam = useCallback(
    (unitId: string | null) => {
      const next = new URLSearchParams(searchParams?.toString() ?? '');
      if (unitId) next.set('unitId', unitId);
      else next.delete('unitId');
      const qs = next.toString();
      router.replace(qs ? `${pathname}?${qs}` : pathname);
    },
    [pathname, router, searchParams],
  );
  const openHistory = useCallback((unitId: string) => setUnitIdParam(unitId), [setUnitIdParam]);
  const closeUnitDialog = useCallback(() => {
    setHistoryDetail(null);
    setUnitUnavailable(false);
    setUnitIdParam(null);
  }, [setUnitIdParam]);

  useEffect(() => {
    if (!unitIdParam) {
      setHistoryDetail(null);
      setUnitUnavailable(false);
      return;
    }
    let cancelled = false;
    setHistoryLoadingUnitId(unitIdParam);
    (async () => {
      try {
        const [detail, loadedLocations] = await Promise.all([
          UUID_RE.test(unitIdParam) ? getUnitDetail(unitIdParam) : Promise.resolve(null),
          locations === null ? listStockLocations() : Promise.resolve(locations),
        ]);
        if (cancelled) return;
        // Missing, cross-tenant and permission-denied are deliberately one state.
        if (!detail || isReturnedActionError(detail)) {
          setHistoryDetail(null);
          setUnitUnavailable(true);
          return;
        }
        if (locations === null && !isReturnedActionError(loadedLocations)) {
          setLocations(loadedLocations as IStockLocation[]);
        }
        setUnitUnavailable(false);
        setHistoryDetail(detail as UnitDetail);
      } catch (e: any) {
        if (cancelled) return;
        console.error(e);
        setHistoryDetail(null);
        setUnitUnavailable(true);
      } finally {
        if (!cancelled) setHistoryLoadingUnitId(null);
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [unitIdParam]);

  // Locations are loaded lazily (history/restock both need them); load once on demand.
  const ensureLocations = useCallback(async () => {
    if (locations !== null) return;
    const loaded = await listStockLocations();
    if (isReturnedActionError(loaded)) {
      toast.error(getErrorMessage(loaded));
      return;
    }
    setLocations(loaded);
  }, [locations]);

  const loadProducts = useCallback(async () => {
    const result = await listInventoryProducts();
    if (isReturnedActionError(result)) {
      toast.error(getErrorMessage(result));
      return;
    }
    // Non-serialized products only — serialized stock is restocked by unit, not quantity.
    setProducts((result as InventoryProduct[]).filter((p) => !p.is_serialized));
  }, []);

  const resetRestockForm = useCallback(() => {
    setRestockUnitId('');
    setRestockUnitLabel('');
    setRestockServiceId('');
    setRestockLocationId('');
    setRestockQuantity('');
    setRestockFee('');
    setRestockClientId(null);
    setRestockClientFilter('active');
    setRestockClientType('all');
    setRestockSaving(false);
  }, []);

  // Header entry: pick any delivered/returned unit (or a product quantity) to restock.
  const openRestock = useCallback(() => {
    resetRestockForm();
    setRestockMode('unit');
    setRestockOpen(true);
    void ensureLocations();
    void loadProducts();
  }, [resetRestockForm, ensureLocations, loadProducts]);

  // Row entry: the unit is already known, so prefill it and skip the lookup.
  const openRestockForUnit = useCallback(
    (unit: IStockUnit) => {
      resetRestockForm();
      setRestockMode('unit');
      setRestockUnitId(unit.unit_id);
      setRestockUnitLabel(unit.serial_number || unit.unit_id);
      setRestockOpen(true);
      void ensureLocations();
    },
    [resetRestockForm, ensureLocations],
  );

  // Typeahead for the serialized restock path: only delivered/returned units qualify.
  const loadRestockUnitOptions = useCallback(
    async ({ search }: { search: string; page: number; limit: number }): Promise<{ options: SelectOption[]; total: number }> => {
      const term = search.trim();
      if (!term) return { options: [], total: 0 };
      const bySerial = await searchUnitsBySerial(term);
      const serialUnits = isReturnedActionError(bySerial) ? [] : bySerial;
      const byMac = await searchUnitsByMac(term);
      const macUnits = isReturnedActionError(byMac) ? [] : byMac;
      const merged = new Map<string, IStockUnit>();
      for (const u of [...serialUnits, ...macUnits]) {
        if (u.status === 'delivered' || u.status === 'returned') merged.set(u.unit_id, u);
      }
      const options: SelectOption[] = Array.from(merged.values()).map((u) => ({
        value: u.unit_id,
        label: u.product_name ? `${u.serial_number} — ${u.product_name}` : u.serial_number,
      }));
      return { options, total: options.length };
    },
    [],
  );

  const submitRestock = useCallback(async () => {
    if (!restockReturnWithFee) return;
    // Parse the optional fee (dollars → integer minor units in the tenant currency).
    const feeText = restockFee.trim();
    let feeCents: number | null = null;
    if (feeText) {
      const parsed = Number(feeText);
      if (!Number.isFinite(parsed) || parsed < 0) {
        toast.error(t('stockUnits.restock.feeInvalid', 'Restocking fee must be a non-negative amount.'));
        return;
      }
      feeCents = toMinorUnits(parsed, undefined, defaultCurrencyCode);
    }

    const input: Parameters<RestockReturnWithFeeAction>[0] = { restocking_fee_cents: feeCents };
    if (restockMode === 'unit') {
      if (!restockUnitId) {
        toast.error(t('stockUnits.restock.chooseUnit', 'Choose a unit to restock.'));
        return;
      }
      input.unit_id = restockUnitId;
      // Empty = use the unit's current location (a meaningful default, not arbitrary).
      if (restockLocationId) input.location_id = restockLocationId;
    } else {
      if (!restockServiceId) {
        toast.error(t('stockUnits.restock.chooseProduct', 'Choose a product to restock.'));
        return;
      }
      if (!restockLocationId) {
        toast.error(t('stockUnits.restock.chooseLocation', 'Choose a location to restock into.'));
        return;
      }
      const qty = Number(restockQuantity);
      if (!Number.isFinite(qty) || qty <= 0) {
        toast.error(t('stockUnits.restock.quantityInvalid', 'Enter a quantity greater than zero.'));
        return;
      }
      input.service_id = restockServiceId;
      input.location_id = restockLocationId;
      input.quantity = qty;
      // A non-serialized fee needs a client to bill — the serialized path derives it from the unit.
      if (feeCents && feeCents > 0) {
        if (!restockClientId) {
          toast.error(t('stockUnits.restock.chooseClient', 'Choose the client to bill the restocking fee to.'));
          return;
        }
        input.client_id = restockClientId;
      }
    }

    setRestockSaving(true);
    try {
      const result = await restockReturnWithFee(input);
      if (isReturnedActionError(result)) {
        toast.error(getErrorMessage(result));
        return;
      }
      // Never silent about money: report the fee invoice, or exactly why it wasn't created.
      const productName =
        restockMode === 'quantity'
          ? products.find((p) => p.service_id === restockServiceId)?.service_name ?? t('stockUnits.restock.theProduct', 'the product')
          : restockUnitLabel;
      if (result.fee_invoice) {
        const amount = feeCents != null ? money(feeCents, defaultCurrencyCode) : '';
        toast.success(
          t('stockUnits.restock.doneWithInvoice', 'Unit restocked. Draft invoice {{number}} created for the {{amount}} restocking fee.', {
            number: result.fee_invoice.invoice_number ?? result.fee_invoice.invoice_id,
            amount,
          }),
        );
      } else if (result.fee_invoice_error) {
        toast(
          t('stockUnits.restock.doneFeeFailed', 'Unit restocked, but the restocking fee wasn\'t billed: {{reason}} Create it manually.', {
            reason: result.fee_invoice_error,
          }),
          { icon: '⚠️' },
        );
      } else if (restockMode === 'quantity') {
        toast.success(
          t('stockUnits.restock.doneQuantity', '{{qty}} × {{product}} restocked.', { qty: restockQuantity, product: productName }),
        );
      } else {
        toast.success(t('stockUnits.restock.done', 'Unit restocked.'));
      }
      setRestockOpen(false);
      await reload();
    } catch (e: any) {
      toast.error(e?.message || t('stockUnits.restock.failed', "Couldn't restock the return."));
    } finally {
      setRestockSaving(false);
    }
  }, [
    restockReturnWithFee, restockFee, restockMode, restockUnitId, restockUnitLabel, restockServiceId,
    restockLocationId, restockQuantity, restockClientId, products, defaultCurrencyCode, money, reload, t,
  ]);

  const exportCsv = useCallback(() => {
    // Export exactly what the table shows: resolved names, humanized status —
    // not raw FK UUIDs or enum values.
    const headers = stockUnitCsvHeaders(t);
    const rows = visibleUnits.map((unit) => [
      unit.serial_number,
      unit.product_name,
      fmtMac(unit.mac_address),
      humanizeStatus(unit.status),
      unit.location_name,
      unit.client_name,
      fmtDate(unit.warranty_expires_at),
      fmtCost(unit.unit_cost, unit.cost_currency),
    ]);
    const csv = [headers, ...rows].map((row) => row.map(csvEscape).join(',')).join('\n');
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
    const link = document.createElement('a');
    link.id = 'stock-units-export-csv-download';
    link.href = url;
    link.download = 'stock-units.csv';
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  }, [visibleUnits, t, fmtCost]);

  const emptyCell = <span className="text-[rgb(var(--color-text-400))]">{t('common.emptyValue', '—')}</span>;

  const columns: ColumnDefinition<IStockUnit>[] = [
    {
      title: t('stockUnits.columns.serialNumber', 'Serial number'),
      dataIndex: 'serial_number',
      kind: 'identifier',
      render: (value: string | null | undefined) =>
        value ? <span className="font-identifier">{value}</span> : emptyCell,
    },
    {
      title: t('stockUnits.columns.product', 'Product'),
      dataIndex: 'product_name',
      kind: 'text',
      keep: 1,
      render: (_value: unknown, record: IStockUnit) =>
        record.product_name ? <span>{record.product_name}</span> : emptyCell,
    },
    {
      title: t('stockUnits.columns.macAddress', 'MAC address'),
      dataIndex: 'mac_address',
      kind: 'identifier',
      keep: 7,
      render: (value: string | null | undefined) => {
        const mac = fmtMac(value);
        return mac ? <span className="font-identifier">{mac}</span> : emptyCell;
      },
    },
    {
      title: t('common.status', 'Status'),
      dataIndex: 'status',
      kind: 'status',
      keep: 2,
      render: (v: any, record: IStockUnit) => (
        <div className="flex flex-col items-start gap-0.5">
          <Badge variant={statusVariant(v)} size="sm">
            {humanizeStatus(v)}
          </Badge>
          {v === 'allocated' && (record.allocated_project_number || record.allocated_so_number) && (
            <span className="text-xs text-muted-foreground" id={`stock-unit-claimant-${record.unit_id}`}>
              {record.allocated_project_number
                ? t('stockUnits.claimant.project', 'Project {{number}}', { number: record.allocated_project_number })
                : t('stockUnits.claimant.salesOrder', 'Sales order {{number}}', { number: record.allocated_so_number })}
            </span>
          )}
        </div>
      ),
    },
    {
      title: t('stockUnits.columns.location', 'Location'),
      dataIndex: 'location_id',
      kind: 'text',
      keep: 3,
      render: (_value: unknown, record: IStockUnit) =>
        record.location_name ? <span>{record.location_name}</span> : emptyCell,
    },
    {
      title: t('stockUnits.columns.client', 'Client'),
      dataIndex: 'client_id',
      kind: 'person',
      keep: 4,
      render: (_value: unknown, record: IStockUnit) => (
        <ClientNameCell clientId={record.client_id} clientName={record.client_name} />
      ),
    },
    {
      title: t('stockUnits.columns.warrantyExpires', 'Warranty expires'),
      dataIndex: 'warranty_expires_at',
      kind: 'date',
      keep: 5,
      render: (value: string | Date | null | undefined) => {
        const d = fmtDate(value);
        return d ? <span>{d}</span> : emptyCell;
      },
    },
    {
      title: t('stockUnits.columns.unitCost', 'Unit cost'),
      dataIndex: 'unit_cost',
      kind: 'number',
      keep: 6,
      headerClassName: 'text-right',
      cellClassName: 'text-right tabular-nums',
      render: (value: number | string | null | undefined, record: IStockUnit) => {
        const c = fmtCost(value, record.cost_currency);
        return c ? <span className="font-identifier">{c}</span> : emptyCell;
      },
    },
    {
      title: t('common.actions', 'Actions'),
      dataIndex: 'unit_id',
      kind: 'actions',
      keep: 'always',
      // Row buttons cannot end in "…": wide enough for them in every language.
      minWidth: '500px',
      headerClassName: 'text-right',
      sortable: false,
      render: (_value: unknown, rec: IStockUnit) => (
        <div className="flex justify-end gap-1">
          {restockReturnWithFee && (rec.status === 'delivered' || rec.status === 'returned') && (
            <Button
              id={`unit-restock-${rec.unit_id}`}
              variant="outline"
              size="sm"
              onClick={() => openRestockForUnit(rec)}
            >
              {t('stockUnits.restock.action', 'Restock')}
            </Button>
          )}
          {rec.asset_id && (
            <Button
              id={`unit-asset-${rec.unit_id}`}
              variant="ghost"
              size="sm"
              onClick={() => router.push(`/msp/assets/${rec.asset_id}`)}
            >
              {t('stockUnits.viewAsset', 'View asset')}
            </Button>
          )}
          <Button
            id={`unit-history-${rec.unit_id}`}
            variant="ghost"
            size="sm"
            onClick={() => openHistory(rec.unit_id)}
            disabled={historyLoadingUnitId !== null}
          >
            {historyLoadingUnitId === rec.unit_id ? t('common.loading', 'Loading…') : t('stockUnits.history', 'History')}
          </Button>
        </div>
      ),
    },
  ];

  return (
    <ListPage edge="shell" id="stock-units-page">
      <ListPageHeading
        title={t('stockUnits.title', 'Stock units')}
        summary={
          <>
            {visibleUnits.length === 1
              ? t('stockUnits.summary.one', '{{n}} unit', { n: visibleUnits.length })
              : t('stockUnits.summary.many', '{{n}} units', { n: visibleUnits.length })}
            {totalValueCents > 0 && (
              <span>{t('stockUnits.summary.valueSuffix', ' · {{value}} value', { value: fmtCost(totalValueCents) })}</span>
            )}
          </>
        }
        actions={
          <ListPageActions
            id="stock-units"
            secondary={[
              ...(restockReturnWithFee
                ? [{ id: 'stock-units-restock-button', label: t('stockUnits.restock.headerAction', 'Restock a return'), onSelect: openRestock }]
                : []),
              { id: 'stock-units-refresh-button', label: t('common.refresh', 'Refresh'), onSelect: reload, disabled: loading },
            ]}
          />
        }
      />

      <ListCard>
        <ListToolbarSurface>
          <ListFilterToolbar
            controller={toolbar}
            end={
              <Button id="stock-units-export-csv" variant="outline" onClick={exportCsv} disabled={visibleUnits.length === 0}>
                {t('stockUnits.exportCsv', 'Export CSV')}
              </Button>
            }
          />
        </ListToolbarSurface>
        <ListCardBody>
          {!loading && visibleUnits.length === 0 ? (
            list.isFiltered ? (
              <EmptyState
                icon={<PackageSearch size={20} />}
                title={
                  term
                    ? t('stockUnits.empty.noMatchTitle', 'No units match "{{term}}"', { term })
                    : t('stockUnits.empty.noFilterMatchTitle', 'No units match this filter')
                }
                description={t('stockUnits.empty.noMatchDescription', 'Clear the search and filters to see all units.')}
                action={
                  <Button id="stock-units-empty-clear" variant="link" onClick={list.reset}>
                    {t('stockUnits.empty.clearFilters', 'Clear filters')}
                  </Button>
                }
              />
            ) : (
              <EmptyState
                icon={<PackageSearch size={20} />}
                title={t('stockUnits.empty.noUnitsTitle', 'No stock units yet')}
                description={t('stockUnits.empty.noUnitsDescription', 'Serialized units appear here once stock is received against a serialized product.')}
              />
            )
          ) : (
            <DataTable id="stock-units-table" data={visibleUnits} columns={columns} {...list.paging} />
          )}
        </ListCardBody>
      </ListCard>

      {restockReturnWithFee && (
        <Dialog
          isOpen={restockOpen}
          onClose={() => setRestockOpen(false)}
          title={t('stockUnits.restock.dialogTitle', 'Restock a returned unit')}
          id="stock-units-restock-dialog"
          footer={
            <FormActions
              id="stock-units-manager"
              form="stock-units-manager-form"
              mode="create"
              cancelId="restock-cancel"
              saveId="restock-save"
              saveLabel={restockSaving ? t('stockUnits.restock.restocking', 'Restocking…') : t('stockUnits.restock.submit', 'Restock')}
              onCancel={() => setRestockOpen(false)}
              isSaving={restockSaving}
            />
          }
        >
          <Form id="stock-units-manager-form" onSubmit={() => { if (restockSaving) return; void submitRestock(); }}>
            <FormField label={t('stockUnits.restock.mode', 'What are you restocking?')}>
              <CustomSelect
              id="restock-mode"
              options={[
                { value: 'unit', label: t('stockUnits.restock.modeUnit', 'A specific returned unit') },
                { value: 'quantity', label: t('stockUnits.restock.modeQuantity', 'A quantity of a product') },
              ]}
              value={restockMode}
              onValueChange={(v) => setRestockMode(v as RestockMode)}
            />
            </FormField>

            {restockMode === 'unit' ? (
              <>
                <FormField label={t('stockUnits.restock.unit', 'Unit')} required error={String((restockUnitId) ?? '').trim() ? null : t('common:form.missing.enterValue')}>
                  <AsyncSearchableSelect
                  id="restock-unit"
                  value={restockUnitId}
                  selectedLabel={restockUnitLabel || undefined}
                  loadOptions={loadRestockUnitOptions}
                  dropdownMode="overlay"
                  placeholder={t('stockUnits.restock.unitPlaceholder', 'Search a delivered or returned unit…')}
                  emptyMessage={t('stockUnits.restock.noUnits', 'No delivered or returned units match')}
                  onChange={(value, option) => {
                    setRestockUnitId(value);
                    setRestockUnitLabel(option?.label ?? '');
                  }}
                />
                </FormField>
                <FormField label={t('stockUnits.restock.location', 'Restock to location')}>
                  <CustomSelect
                  id="restock-unit-location"
                  value={restockLocationId}
                  options={[
                    { value: '', label: t('stockUnits.restock.useCurrentLocation', "Use unit's current location") },
                    ...(locations || []).map((loc) => ({ value: loc.location_id, label: loc.name })),
                  ]}
                  onValueChange={(v) => setRestockLocationId(v)}
                />
                </FormField>
              </>
            ) : (
              <>
                <FormField label={t('stockUnits.restock.product', 'Product')} required error={String((restockServiceId) ?? '').trim() ? null : t('common:form.missing.enterValue')}>
                  <CustomSelect
                  id="restock-product"
                  value={restockServiceId}
                  placeholder={t('stockUnits.restock.productPlaceholder', 'Select a product…')}
                  options={products.map((p) => ({
                    value: p.service_id,
                    label: p.sku ? `${p.service_name ?? p.service_id} · ${p.sku}` : p.service_name ?? p.service_id,
                  }))}
                  onValueChange={(v) => setRestockServiceId(v)}
                />
                </FormField>
                <FormField label={t('stockUnits.restock.location', 'Restock to location')} required error={String((restockLocationId) ?? '').trim() ? null : t('common:form.missing.enterValue')}>
                  <CustomSelect
                  id="restock-quantity-location"
                  value={restockLocationId}
                  placeholder={t('stockUnits.restock.locationPlaceholder', 'Select a location…')}
                  options={(locations || []).map((loc) => ({ value: loc.location_id, label: loc.name }))}
                  onValueChange={(v) => setRestockLocationId(v)}
                />
                </FormField>
                <FormField required error={Number.isFinite(Number(restockQuantity)) && Number(restockQuantity) > 0 ? null : t('stockUnits.restock.quantityInvalid', 'Enter a quantity greater than zero.')} label={t('stockUnits.restock.quantity', 'Quantity')}>
                  <NumericInput
                  id="restock-quantity"
                  maxDecimals={0}
                  min={1}
                  value={textToNumber(restockQuantity)}
                  onChange={(value) => setRestockQuantity(numberToText(value))}
                />
                </FormField>
              </>
            )}

            <FormField error={Number.isFinite(Number(restockFee)) && Number(restockFee) >= 0 ? null : t('stockUnits.restock.feeInvalid', 'Restocking fee must be a non-negative amount.')} label={t('stockUnits.restock.fee', 'Restocking fee')}>
              <CurrencyInput
              id="restock-fee"
              currencyCode={defaultCurrencyCode}
              value={restockFee ? Number(restockFee) : undefined}
              onChange={(value) => setRestockFee(value == null ? '' : String(value))}
            />
            </FormField>

            {/* A non-serialized fee needs a client to bill; the serialized path derives it from the unit. */}
            {restockMode === 'quantity' && Number.isFinite(Number(restockFee)) && toMinorUnits(Number(restockFee), undefined, defaultCurrencyCode) > 0 && (
              <FormField required error={restockClientId ? null : t('stockUnits.restock.chooseClient', 'Choose the client to bill the restocking fee to.')} label={t('stockUnits.restock.feeClient', 'Bill restocking fee to')}>
                <ClientPicker
                  id="restock-client"
                  selectedClientId={restockClientId}
                  onSelect={(id) => setRestockClientId(id)}
                  filterState={restockClientFilter}
                  onFilterStateChange={setRestockClientFilter}
                  clientTypeFilter={restockClientType}
                  onClientTypeFilterChange={setRestockClientType}
                />
              </FormField>
            )}

          </Form>
        </Dialog>
      )}

      <UnitHistoryDialog
        detail={historyDetail}
        unavailable={unitUnavailable}
        onClose={closeUnitDialog}
        locations={locations || []}
      />
    </ListPage>
  );
}
