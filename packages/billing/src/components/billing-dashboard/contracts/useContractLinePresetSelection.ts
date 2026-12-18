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

const formatRateInput = (cents: number | null): string =>
  cents === null ? '' : (cents / 100).toFixed(2);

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
  const [presetRateInputs, setPresetRateInputs] = useState<Record<string, string>>({});

  // Service overrides for each preset
  const [presetServiceOverrides, setPresetServiceOverrides] = useState<Record<string, Record<string, PresetServiceOverrides>>>({});
  const [presetServiceInputs, setPresetServiceInputs] = useState<Record<string, Record<string, { rate: string }>>>({});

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
  const [hourlyPresetInputs, setHourlyPresetInputs] = useState<Record<string, { minimum_billable_time: string; round_up_to_nearest: string }>>({});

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

  /** Idempotent: re-expanding a row must not discard terms the user already typed. */
  const initializeHourlyPreset = useCallback((presetId: string, preset: IContractLinePreset | undefined) => {
    const defaults = hourlyDefaults(preset);

    // Loading defaults populates the form; only user edits create copy overrides.
    setHourlyPresetInputs(prev => (prev[presetId] ? prev : {
      ...prev,
      [presetId]: {
        minimum_billable_time: defaults.minimum_billable_time.toString(),
        round_up_to_nearest: defaults.round_up_to_nearest.toString(),
      },
    }));
  }, []);

  const loadPresetDetails = useCallback(async (presetId: string) => {
    if (presetDetailsLoaded[presetId] || detailsInFlight.current.has(presetId)) return;
    detailsInFlight.current.add(presetId);

    const preset = availablePresets.find(p => p.preset_id === presetId);

    // Hourly terms are line-level, so they are seeded as soon as the row opens
    // rather than waiting on (or depending on) the service fetch below.
    if (preset?.contract_line_type === 'Hourly') {
      initializeHourlyPreset(presetId, preset);
    }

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
            defaultValue: 'Unknown Service',
          }),
          default_rate: serviceDetails?.default_rate ?? null,
        };
      });

      setPresetServices(prev => ({
        ...prev,
        [presetId]: enhancedServices,
      }));

      // Initialize service input states with current rates
      const serviceInputs: Record<string, { rate: string }> = {};
      enhancedServices.forEach(service => {
        serviceInputs[service.service_id] = {
          rate: formatRateInput(serviceRateInCents(service)),
        };
      });

      setPresetServiceInputs(prev => ({
        ...prev,
        [presetId]: serviceInputs,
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

        // Initialize preset rate input if it has a base_rate
        if (fixedConfig?.base_rate !== null && fixedConfig?.base_rate !== undefined) {
          setPresetRateInputs(prev => ({
            ...prev,
            [presetId]: (fixedConfig.base_rate! / 100).toFixed(2),
          }));
        }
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
  }, [availablePresets, initializeHourlyPreset, onActionError, onDetailsError, presetDetailsLoaded, t]);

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

  const getRateInput = useCallback(
    (presetId: string) => presetRateInputs[presetId] || '',
    [presetRateInputs],
  );

  const handleRateInputChange = useCallback((presetId: string, rawValue: string) => {
    const value = rawValue.replace(/[^0-9.]/g, '');
    const decimalCount = (value.match(/\./g) || []).length;
    if (decimalCount > 1) return;

    setPresetRateInputs(prev => ({ ...prev, [presetId]: value }));
  }, []);

  const handleRateInputBlur = useCallback((presetId: string) => {
    const inputValue = presetRateInputs[presetId] || '';

    if (inputValue.trim() === '' || inputValue === '.') {
      setPresetRateInputs(prev => {
        const next = { ...prev };
        delete next[presetId];
        return next;
      });
      setPresetRateOverrides(prev => {
        const next = { ...prev };
        delete next[presetId];
        return next;
      });
      return;
    }

    const dollars = parseFloat(inputValue) || 0;
    const cents = Math.round(dollars * 100);
    setPresetRateOverrides(prev => ({ ...prev, [presetId]: cents }));
    setPresetRateInputs(prev => ({ ...prev, [presetId]: (cents / 100).toFixed(2) }));
  }, [presetRateInputs]);

  const getServiceRateInput = useCallback((presetId: string, service: ContractLinePresetServiceWithName) => {
    const existing = presetServiceInputs[presetId]?.[service.service_id];
    return existing ? existing.rate : formatRateInput(serviceRateInCents(service));
  }, [presetServiceInputs]);

  const handleServiceRateChange = useCallback((presetId: string, serviceId: string, rawValue: string) => {
    const value = rawValue.replace(/[^0-9.]/g, '');
    const decimalCount = (value.match(/\./g) || []).length;
    if (decimalCount > 1) return;

    setPresetServiceInputs(prev => ({
      ...prev,
      [presetId]: {
        ...(prev[presetId] || {}),
        [serviceId]: { ...(prev[presetId]?.[serviceId] || {}), rate: value },
      },
    }));
  }, []);

  const handleServiceRateBlur = useCallback((presetId: string, service: ContractLinePresetServiceWithName) => {
    const serviceId = service.service_id;
    const input = getServiceRateInput(presetId, service).trim();
    // No catalog price and nothing typed: keep it unset rather than committing a 0 rate.
    if (input === '') return;
    const dollars = parseFloat(input) || 0;
    const cents = Math.round(dollars * 100);

    setPresetServiceOverrides(prev => ({
      ...prev,
      [presetId]: {
        ...(prev[presetId] || {}),
        [serviceId]: { ...(prev[presetId]?.[serviceId] || {}), custom_rate: cents },
      },
    }));
    setPresetServiceInputs(prev => ({
      ...prev,
      [presetId]: {
        ...(prev[presetId] || {}),
        [serviceId]: { ...(prev[presetId]?.[serviceId] || {}), rate: (cents / 100).toFixed(2) },
      },
    }));
  }, [getServiceRateInput]);

  // Nullish, not falsy: an edited "0" (or a field being cleared) must show as typed,
  // or the picker would display 15 while copying the preset with 0.
  const getHourlyInput = useCallback(
    (presetId: string, field: HourlyPresetField) =>
      hourlyPresetInputs[presetId]?.[field] ?? DEFAULT_HOURLY_MINUTES.toString(),
    [hourlyPresetInputs],
  );

  /**
   * Minutes the preset will actually be copied with: an edited input when one was
   * typed, otherwise the preset's stored value, otherwise the shared default. The
   * collapsed preset row states this so selecting a preset never applies terms the
   * user was not shown.
   */
  const getEffectiveHourlyMinutes = useCallback(
    (preset: IContractLinePreset, field: HourlyPresetField): number => {
      const typed = preset.preset_id ? hourlyPresetInputs[preset.preset_id]?.[field] : undefined;
      if (typed !== undefined && typed.trim() !== '') {
        return Math.max(0, parseInt(typed, 10) || 0);
      }
      return hourlyDefaults(preset)[field];
    },
    [hourlyPresetInputs],
  );

  const handleHourlyInputChange = useCallback((presetId: string, field: HourlyPresetField, value: string) => {
    setHourlyPresetInputs(prev => ({
      ...prev,
      [presetId]: {
        ...(prev[presetId] || {
          minimum_billable_time: DEFAULT_HOURLY_MINUTES.toString(),
          round_up_to_nearest: DEFAULT_HOURLY_MINUTES.toString(),
        }),
        [field]: value,
      },
    }));

    // The override follows the typed value immediately: a preset saved without
    // blurring the field must not be copied with the value it replaced. An empty
    // field waits for the blur that coerces it to 0.
    if (value.trim() !== '') {
      const minutes = Math.max(0, parseInt(value, 10) || 0);
      setHourlyPresetOverrides(prev => ({
        ...prev,
        [presetId]: { ...(prev[presetId] || {}), [field]: minutes },
      }));
    }
  }, []);

  const handleHourlyInputBlur = useCallback((presetId: string, field: HourlyPresetField) => {
    const value = Math.max(0, parseInt(getHourlyInput(presetId, field)) || 0);

    setHourlyPresetOverrides(prev => ({
      ...prev,
      [presetId]: { ...(prev[presetId] || {}), [field]: value },
    }));
    setHourlyPresetInputs(prev => ({
      ...prev,
      [presetId]: {
        ...(prev[presetId] || {
          minimum_billable_time: DEFAULT_HOURLY_MINUTES.toString(),
          round_up_to_nearest: DEFAULT_HOURLY_MINUTES.toString(),
        }),
        [field]: value.toString(),
      },
    }));
  }, [getHourlyInput]);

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
    setPresetRateInputs({});
    setPresetServiceOverrides({});
    setPresetServiceInputs({});
    setHourlyPresetOverrides({});
    setHourlyPresetInputs({});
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
    getRateInput,
    handleRateInputChange,
    handleRateInputBlur,
    getServiceRateInput,
    handleServiceRateChange,
    handleServiceRateBlur,
    getHourlyInput,
    getEffectiveHourlyMinutes,
    handleHourlyInputChange,
    handleHourlyInputBlur,
    loadPresets,
    buildPresetOverrides,
    reset,
  };
}

export type ContractLinePresetSelection = ReturnType<typeof useContractLinePresetSelection>;
