'use client';

import { useCallback, useMemo, useRef, useState } from 'react';
import {
  IContractLinePreset,
  IContractLinePresetFixedConfig,
  IContractLinePresetService,
} from '@alga-psa/types';
import {
  getContractLinePresets,
  getContractLinePresetServices,
  getContractLinePresetServiceCounts,
  getContractLinePresetFixedConfig,
} from '@alga-psa/billing/actions/contractLinePresetActions';
import { getServices } from '@alga-psa/billing/actions/serviceActions';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { DEFAULT_HOURLY_MINUTES } from '../../../constants/billing';
import {
  resolveCopiedRecurringLineCadenceOwner,
  resolveCopiedRecurringLineIntent,
  type ClientCadenceFrequencyIntent,
  type DivergentFrequencyResolution,
} from '@shared/billingClients/clientCadenceFrequencyRule';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';

const isReturnedActionError = (value: unknown) =>
  isActionMessageError(value) || isActionPermissionError(value);

export interface ContractLinePresetServiceWithName extends IContractLinePresetService {
  service_name?: string;
  default_rate?: number | null;
}

export interface PresetServiceOverrides {
  custom_rate?: number;
}

export interface ContractLinePresetOverrides {
  base_rate?: number | null;
  services?: Record<string, { custom_rate?: number }>;
  minimum_billable_time?: number;
  round_up_to_nearest?: number;
  divergent_frequency_resolution?: DivergentFrequencyResolution;
}

export type HourlyPresetField = 'minimum_billable_time' | 'round_up_to_nearest';

export interface UseContractLinePresetSelectionOptions {
  /** Destination identity and cycle for which a frequency choice was approved. */
  frequencyApprovalContext?: string;
  /** Surfaces expected (returned) action errors, e.g. permission failures. */
  onActionError: (message: string) => void;
  /** Surfaces unexpected failures while loading the preset list. */
  onLoadError?: (message: string) => void;
  /** Surfaces unexpected failures while loading one preset's details. */
  onDetailsError?: (message: string) => void;
}

/** Rate shown for a preset service: its custom rate when set, else the catalog default; null when neither exists. */
const serviceRateInCents = (service: ContractLinePresetServiceWithName): number | null => {
  const customRateValue = service.custom_rate !== undefined && service.custom_rate !== null
    ? (typeof service.custom_rate === 'string' ? parseFloat(service.custom_rate) : service.custom_rate)
    : null;

  return customRateValue !== null ? customRateValue : (service.default_rate ?? null);
};

const hourlyDefaults = (preset: IContractLinePreset | undefined) => ({
  minimum_billable_time: preset?.minimum_billable_time !== undefined && preset?.minimum_billable_time !== null
    ? preset.minimum_billable_time
    : DEFAULT_HOURLY_MINUTES,
  round_up_to_nearest: preset?.round_up_to_nearest !== undefined && preset?.round_up_to_nearest !== null
    ? preset.round_up_to_nearest
    : DEFAULT_HOURLY_MINUTES,
});

/**
 * One source of truth for picking contract line presets and editing the rates
 * they will be copied with. Both ContractDialog (create contract) and
 * AddContractLinesDialog (add lines to an existing contract) drive the same
 * state here so their preset editors cannot drift apart again.
 */
export function useContractLinePresetSelection({
  frequencyApprovalContext,
  onActionError,
  onLoadError,
  onDetailsError,
}: UseContractLinePresetSelectionOptions) {
  const { t } = useTranslation('msp/contracts');

  const [availablePresets, setAvailablePresets] = useState<IContractLinePreset[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [searchTerm, setSearchTerm] = useState('');
  const [typeFilter, setTypeFilter] = useState<string>('all');
  const [selectedPresetIds, setSelectedPresetIds] = useState<Set<string>>(new Set());
  const [expandedPresets, setExpandedPresets] = useState<Record<string, boolean>>({});
  const [presetServices, setPresetServices] = useState<Record<string, ContractLinePresetServiceWithName[]>>({});
  const [presetFixedConfigs, setPresetFixedConfigs] = useState<Record<string, IContractLinePresetFixedConfig | null>>({});
  const [presetDetailsLoaded, setPresetDetailsLoaded] = useState<Record<string, boolean>>({});
  const detailsInFlight = useRef(new Set<string>());
  const [presetServiceCounts, setPresetServiceCounts] = useState<Record<string, number>>({});

  // Rate overrides for presets (stores in cents)
  const [presetRateOverrides, setPresetRateOverrides] = useState<Record<string, number | null>>({});

  // Service overrides for each preset
  const [presetServiceOverrides, setPresetServiceOverrides] = useState<Record<string, Record<string, PresetServiceOverrides>>>({});

  // Hourly preset configuration overrides
  const [hourlyPresetOverrides, setHourlyPresetOverrides] = useState<Record<string, { minimum_billable_time?: number; round_up_to_nearest?: number }>>({});
  const [frequencyApprovals, setFrequencyApprovals] = useState<{
    context: string | undefined;
    resolutions: Record<string, DivergentFrequencyResolution>;
  }>({ context: frequencyApprovalContext, resolutions: {} });
  // Invalidate during render, before a submit can reuse a previous client's
  // approval. An effect would leave one render with stale financial consent.
  if (frequencyApprovals.context !== frequencyApprovalContext) {
    setFrequencyApprovals({ context: frequencyApprovalContext, resolutions: {} });
  }
  const divergentResolutions = frequencyApprovals.context === frequencyApprovalContext
    ? frequencyApprovals.resolutions : {};

  const loadPresets = useCallback(async () => {
    setIsLoading(true);
    try {
      // Service counts for every preset arrive in one round trip, alongside the
      // presets themselves rather than one fan-out request per preset.
      const [presets, counts] = await Promise.all([
        getContractLinePresets(),
        getContractLinePresetServiceCounts(),
      ]);
      if (isReturnedActionError(presets)) {
        onActionError(getErrorMessage(presets));
        return;
      }
      setAvailablePresets(presets);
      setPresetServiceCounts(isReturnedActionError(counts) ? {} : counts);
    } catch (error) {
      console.error('Error loading contract line presets:', error);
      onLoadError?.(t('addLines.errors.failedToLoadPresets', {
        defaultValue: 'Failed to load contract line presets.',
      }));
    } finally {
      setIsLoading(false);
    }
  }, [onActionError, onLoadError, t]);

  const filteredPresets = useMemo(() => availablePresets.filter((preset) => {
    // Search filter
    const matchesSearch = !searchTerm ||
      preset.preset_name?.toLowerCase().includes(searchTerm.toLowerCase()) ||
      preset.billing_frequency?.toLowerCase().includes(searchTerm.toLowerCase()) ||
      preset.contract_line_type?.toLowerCase().includes(searchTerm.toLowerCase());

    // Type filter
    const matchesType = typeFilter === 'all' || preset.contract_line_type === typeFilter;

    return matchesSearch && matchesType;
  }), [availablePresets, searchTerm, typeFilter]);

  const resetFilters = useCallback(() => {
    setSearchTerm('');
    setTypeFilter('all');
  }, []);

  const loadPresetDetails = useCallback(async (presetId: string) => {
    if (presetDetailsLoaded[presetId] || detailsInFlight.current.has(presetId)) return;
    detailsInFlight.current.add(presetId);

    const preset = availablePresets.find(p => p.preset_id === presetId);

    try {
      const services = await getContractLinePresetServices(presetId);
      if (isReturnedActionError(services)) {
        onActionError(getErrorMessage(services));
        return;
      }

      // Load all service details to get names and rates
      const allServices = await getServices(1, 999, { item_kind: 'any' });
      const serviceMap = new Map(allServices.services.map((s) => [s.service_id, s]));

      // Enhance services with names and default rates
      const enhancedServices: ContractLinePresetServiceWithName[] = services.map(service => {
        const serviceDetails = serviceMap.get(service.service_id);
        return {
          ...service,
          service_name: serviceDetails?.service_name || t('addLines.services.unknownService', {
            defaultValue: 'Unknown service',
          }),
          default_rate: serviceDetails?.default_rate ?? null,
        };
      });

      setPresetServices(prev => ({
        ...prev,
        [presetId]: enhancedServices,
      }));

      // Load config for type-specific presets
      if (preset?.contract_line_type === 'Fixed') {
        const fixedConfig = await getContractLinePresetFixedConfig(presetId);
        if (isReturnedActionError(fixedConfig)) {
          onActionError(getErrorMessage(fixedConfig));
          return;
        }
        setPresetFixedConfigs(prev => ({
          ...prev,
          [presetId]: fixedConfig,
        }));
      }
      setPresetDetailsLoaded(prev => ({ ...prev, [presetId]: true }));
    } catch (error) {
      console.error(`Error loading services for preset ${presetId}:`, error);
      onDetailsError?.(t('addLines.errors.failedToLoadPresetDetails', {
        defaultValue: 'Failed to load preset details.',
      }));
    } finally {
      detailsInFlight.current.delete(presetId);
    }
  }, [availablePresets, onActionError, onDetailsError, presetDetailsLoaded, t]);

  const toggleSelect = useCallback((presetId: string) => {
    const next = new Set(selectedPresetIds);
    if (next.has(presetId)) {
      next.delete(presetId);
      setFrequencyApprovals(prev => {
        const resolutions = { ...prev.resolutions };
        delete resolutions[presetId];
        return { ...prev, resolutions };
      });
    } else {
      next.add(presetId);
      void loadPresetDetails(presetId);
    }
    setSelectedPresetIds(next);
  }, [selectedPresetIds, loadPresetDetails]);

  const toggleExpand = useCallback(async (presetId: string) => {
    const isExpanded = expandedPresets[presetId];
    setExpandedPresets(prev => ({ ...prev, [presetId]: !isExpanded }));
    if (!isExpanded) await loadPresetDetails(presetId);
  }, [expandedPresets, loadPresetDetails]);

  /** Base rate the preset will be copied with, in cents: the user's override, otherwise its own rate. */
  const getPresetRate = useCallback((presetId: string): number | undefined => {
    const rate = presetRateOverrides[presetId] ?? presetFixedConfigs[presetId]?.base_rate;
    return rate == null ? undefined : Number(rate);
  }, [presetFixedConfigs, presetRateOverrides]);

  /** An emptied rate drops the override, so the preset's own rate applies again. */
  const setPresetRate = useCallback((presetId: string, cents: number | undefined) => {
    setPresetRateOverrides(prev => {
      const next = { ...prev };
      if (cents === undefined) delete next[presetId];
      else next[presetId] = cents;
      return next;
    });
  }, []);

  /** Service rate the preset will be copied with, in cents; undefined when neither preset nor catalog has one. */
  const getServiceRate = useCallback((presetId: string, service: ContractLinePresetServiceWithName): number | undefined =>
    presetServiceOverrides[presetId]?.[service.service_id]?.custom_rate ?? serviceRateInCents(service) ?? undefined,
  [presetServiceOverrides]);

  /** An emptied rate drops the override: ignoring it would keep the last digit left while backspacing. */
  const setServiceRate = useCallback((presetId: string, serviceId: string, cents: number | undefined) => {
    setPresetServiceOverrides(prev => {
      const next = { ...prev[presetId] };
      if (cents === undefined) delete next[serviceId];
      else next[serviceId] = { custom_rate: cents };
      return { ...prev, [presetId]: next };
    });
  }, []);

  /**
   * Minutes the preset will actually be copied with: the user's edit, otherwise
   * the preset's stored value, otherwise the shared default. The collapsed
   * preset row states this so selecting a preset never applies terms the user
   * was not shown.
   */
  const getEffectiveHourlyMinutes = useCallback(
    (preset: IContractLinePreset, field: HourlyPresetField): number =>
      hourlyPresetOverrides[preset.preset_id]?.[field] ?? hourlyDefaults(preset)[field],
    [hourlyPresetOverrides],
  );

  const setHourlyMinutes = useCallback((presetId: string, field: HourlyPresetField, minutes: number) => {
    setHourlyPresetOverrides(prev => ({
      ...prev,
      [presetId]: { ...(prev[presetId] || {}), [field]: minutes },
    }));
  }, []);

  /** Overrides to copy the preset with, or undefined when nothing was edited. */
  const buildPresetOverrides = useCallback((presetId: string): ContractLinePresetOverrides | undefined => {
    const overrides: ContractLinePresetOverrides = {};

    // Base rate override for Fixed type presets
    if (presetRateOverrides[presetId] !== undefined) {
      overrides.base_rate = presetRateOverrides[presetId];
    }

    // Hourly configuration overrides
    const hourlyConfig = hourlyPresetOverrides[presetId];
    if (hourlyConfig) {
      if (hourlyConfig.minimum_billable_time !== undefined) {
        overrides.minimum_billable_time = hourlyConfig.minimum_billable_time;
      }
      if (hourlyConfig.round_up_to_nearest !== undefined) {
        overrides.round_up_to_nearest = hourlyConfig.round_up_to_nearest;
      }
    }

    // How the user chose to copy a preset whose frequency is not the client's
    // billing cycle. Collected in the dialog BEFORE any write, so no header is
    // stranded and no partial set of presets is added.
    if (divergentResolutions[presetId]) {
      overrides.divergent_frequency_resolution = divergentResolutions[presetId];
    }

    // Service-level overrides (custom_rate)
    const serviceOverrides = presetServiceOverrides[presetId];
    if (serviceOverrides && Object.keys(serviceOverrides).length > 0) {
      overrides.services = {};
      for (const [serviceId, override] of Object.entries(serviceOverrides)) {
        overrides.services[serviceId] = { custom_rate: override.custom_rate };
      }
    }

    return Object.keys(overrides).length > 0 ? overrides : undefined;
  }, [divergentResolutions, hourlyPresetOverrides, presetRateOverrides, presetServiceOverrides]);

  /**
   * Clears every selection, cache and override map. Overrides keyed by preset id
   * would otherwise survive into the next contract edited in the same dialog.
   */
  const reset = useCallback(() => {
    setSearchTerm('');
    setTypeFilter('all');
    setSelectedPresetIds(new Set());
    setExpandedPresets({});
    setPresetServices({});
    setPresetFixedConfigs({});
    setPresetDetailsLoaded({});
    setPresetServiceCounts({});
    setPresetRateOverrides({});
    setPresetServiceOverrides({});
    setHourlyPresetOverrides({});
    setFrequencyApprovals((prev) => ({ ...prev, resolutions: {} }));
  }, []);

  /**
   * Selected presets the copy cannot carry out as stored, decided BEFORE the
   * first write — the dialogs copy each preset in its own transaction, so a
   * refusal discovered mid-copy would commit some presets and not others.
   *
   * Two kinds reach the user:
   *
   * - a client-cadence preset whose stored frequency is not the client's cycle:
   *   the engine would bill its full rate once per CLIENT period, so the user
   *   picks which they mean (`choice-required`);
   * - a CONTRACT-cadence preset whose frequency the contract's own schedule
   *   cannot materialize (weekly / bi-weekly): nothing can bill it here, and
   *   `resolveCopiedClientCadenceFrequency` refuses it server-side, so it is
   *   surfaced as the same `unsupported` refusal instead of being discovered
   *   after the first line is committed.
   *
   * Every other contract-cadence preset copies through with its authored
   * frequency and never appears here.
   */
  const divergentPresetIntents = useCallback(
    (clientBillingCycle: string | null | undefined): Array<{
      preset: IContractLinePreset;
      intent: Extract<ClientCadenceFrequencyIntent, { status: 'choice-required' } | { status: 'unsupported' }>;
    }> => {
      if (!clientBillingCycle) return [];
      return availablePresets
        .filter((preset) => selectedPresetIds.has(preset.preset_id))
        .map((preset) => ({
          preset,
          intent: resolveCopiedRecurringLineIntent({
            sourceCadenceOwner: preset.cadence_owner,
            sourceBillingFrequency: preset.billing_frequency,
            clientBillingCycle: clientBillingCycle,
          }),
        }))
        .filter((entry): entry is {
          preset: IContractLinePreset;
          intent: Extract<ClientCadenceFrequencyIntent, { status: 'choice-required' } | { status: 'unsupported' }>;
        } => entry.intent.status !== 'ok-client-cycle');
    },
    [availablePresets, selectedPresetIds],
  );

  /**
   * The selected presets grouped by the schedule they will actually bill on,
   * AFTER the user's divergent-frequency choices.
   *
   * A screen cannot read this off `preset.cadence_owner`: a quarterly
   * client-cadence preset the user sent to the contract's own schedule is copied
   * as a contract-cadence line, so saying it "follows the client's billing
   * schedule" would describe the opposite of what was asked for. `undecided`
   * holds the divergent presets whose choice is still open (or impossible), the
   * ones `divergentPresetFrequencyBlocker` holds the save for.
   */
  const selectedPresetCadence = useCallback(
    (clientBillingCycle: string | null | undefined): {
      clientCadence: IContractLinePreset[];
      contractCadence: IContractLinePreset[];
      undecided: IContractLinePreset[];
    } => {
      const grouped = {
        clientCadence: [] as IContractLinePreset[],
        contractCadence: [] as IContractLinePreset[],
        undecided: [] as IContractLinePreset[],
      };
      for (const preset of availablePresets) {
        if (!selectedPresetIds.has(preset.preset_id)) continue;
        const owner = resolveCopiedRecurringLineCadenceOwner({
          sourceCadenceOwner: preset.cadence_owner,
          sourceBillingFrequency: preset.billing_frequency,
          clientBillingCycle,
          resolution: divergentResolutions[preset.preset_id],
        });
        if (owner === 'contract') grouped.contractCadence.push(preset);
        else if (owner === 'client') grouped.clientCadence.push(preset);
        else grouped.undecided.push(preset);
      }
      return grouped;
    },
    [availablePresets, divergentResolutions, selectedPresetIds],
  );

  const setDivergentResolution = useCallback((presetId: string, resolution: DivergentFrequencyResolution) => {
    setFrequencyApprovals((prev) => ({
      context: frequencyApprovalContext,
      resolutions: {
        ...(prev.context === frequencyApprovalContext ? prev.resolutions : {}),
        [presetId]: resolution,
      },
    }));
  }, [frequencyApprovalContext]);

  return {
    availablePresets,
    divergentPresetIntents,
    divergentResolutions,
    selectedPresetCadence,
    setDivergentResolution,
    isLoading,
    searchTerm,
    setSearchTerm,
    typeFilter,
    setTypeFilter,
    filteredPresets,
    resetFilters,
    selectedPresetIds,
    toggleSelect,
    expandedPresets,
    toggleExpand,
    presetServices,
    presetFixedConfigs,
    presetDetailsLoaded,
    presetServiceCounts,
    getPresetRate,
    setPresetRate,
    getServiceRate,
    setServiceRate,
    getEffectiveHourlyMinutes,
    setHourlyMinutes,
    loadPresets,
    buildPresetOverrides,
    reset,
  };
}

export type ContractLinePresetSelection = ReturnType<typeof useContractLinePresetSelection>;
