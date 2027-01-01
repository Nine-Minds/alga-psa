"use client";

import { assignLineServiceTimings, buildInvoicePeriods, resolveLineActivityWindow } from "../../../lib/billing/simulator/hypotheticalPeriods";
import { lineOwnedBucketPoolForService, lineOwnedBucketPools } from "../../../lib/billing/simulator/scenarioPoolCoverage";
import { hasDatedScenarioServicePricing } from "../../../lib/billing/simulator/scenarioServicePricing";
import { setHourlyCustomRate, setUsageCustomRate } from "../../../lib/billing/simulator/syntheticActivity";
import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Info,
  Loader2,
  Pencil,
  Play,
} from "lucide-react";
import { Alert, AlertDescription } from "@alga-psa/ui/components/Alert";
import { Button } from "@alga-psa/ui/components/Button";
import CustomSelect from "@alga-psa/ui/components/CustomSelect";
import LoadingIndicator from "@alga-psa/ui/components/LoadingIndicator";
import { SwitchWithLabel } from "@alga-psa/ui/components/SwitchWithLabel";
import { fromMinorUnits } from "@alga-psa/core";
import { useFormatters, useTranslation } from "@alga-psa/ui/lib/i18n/client";
import type {
  ContractScenario,
  ContractSimulationResult,
  IInvoiceTemplate,
  ScenarioAssumptionPrefill,
  ScenarioReplayInvoice,
  ScenarioLineService,
  SimulatedInvoiceLine,
} from "@alga-psa/types";
import {
  FEATURE_MINIMUM_TIER,
  TIER_FEATURES,
  blockingDiagnostics,
  isContractSimulationRefusal,
  isContractSimulationUnavailable,
  isSimulationBlocked,
} from "@alga-psa/types";
import { FeatureUpgradeNotice } from "@alga-psa/ui/components/tier-gating/FeatureUpgradeNotice";
import {
  SimulationBlockedCallout,
  useBlockingDiagnosticMessage,
} from "./SimulationBlockedCallout";
import { useTierFeature } from "server/src/context/TierContext";
import {
  getContractScenarioSnapshot,
  getContractSimulationReplayAssumptions,
  getRecentContractSimulationAssumptions,
  runContractSimulation,
} from "@alga-psa/billing/actions/contractSimulationActions";
import type { ActivityShapeField } from "../../../lib/billing/simulator/activityShape";
import { readScenarioSession, scenarioSessionKey } from "../../../lib/billing/simulator/scenarioSession";
import ScenarioPanel from "./ScenarioPanel";
import AssumptionsPanel, {
  type AssumptionPrefillFeedback,
} from "./AssumptionsPanel";
import SimulationTimeline from "./SimulationTimeline";
import SimulatedInvoiceDetail from "./SimulatedInvoiceDetail";
import ChargeExplanationPanel from "./ChargeExplanationPanel";
import { buildBaselineScenario } from "../../../lib/billing/simulator/baselineScenario";
import { compareSimulations } from "@ee/lib/billing/simulator/compareSimulations";
import { BillingTermsSection } from "@alga-psa/billing/components/billing-dashboard/contracts/BillingTermsSection";
import { getClientInvoiceTemplate } from "@alga-psa/billing/actions/invoiceTemplates";
import { isActionPermissionError } from "@alga-psa/ui/lib/errorHandling";

interface ContractSimulatorWorkspaceProps {
  contractId?: string;
  clientContractId?: string | null;
  /** Reserved for replay/prefill entry points; snapshot resolves the binding server-side. */
  clientId?: string | null;
  initialScenario?: ContractScenario | null;
  /** A replacement `initialScenario` is being loaded: any projection on screen already describes an older draft. */
  scenarioReloading?: boolean;
  readOnlyScenario?: boolean;
  forceProfile?: boolean;
}

const HORIZON_OPTIONS = [3, 6, 12];

function dayAfter(date: string): string {
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() + 1);
  return value.toISOString().slice(0, 10);
}

const ContractSimulatorWorkspace: React.FC<ContractSimulatorWorkspaceProps> = ({
  contractId,
  clientContractId = null,
  clientId = null,
  initialScenario = null,
  scenarioReloading = false,
  readOnlyScenario = false,
  forceProfile = false,
}) => {
  const { t } = useTranslation("msp/contracts");
  const { formatCurrency } = useFormatters();
  const hasSimulatorAccess = useTierFeature(TIER_FEATURES.CONTRACT_SIMULATOR);
  const workspaceRef = useRef<HTMLDivElement>(null);
  const scenarioRevisionRef = useRef(0);
  const lastProjectedScenarioRef = useRef<string | null>(null);
  const appliedScenarioRef = useRef<string | null>(null);

  const [pristine, setPristine] = useState<ContractScenario | null>(null);
  const [working, setWorking] = useState<ContractScenario | null>(null);
  const [isLoadingSnapshot, setIsLoadingSnapshot] = useState(true);
  const [unavailable, setUnavailable] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const describeBlocking = useBlockingDiagnosticMessage();
  // The message hook returns a fresh closure per render; effects and callbacks
  // read it through a ref so a refusal is described in the current language
  // without re-running the load.
  const describeBlockingRef = useRef(describeBlocking);
  describeBlockingRef.current = describeBlocking;
  // Fallback for a thrown error: its message is redacted in production builds,
  // so show a localized sentence and never error.message.
  const genericFailureRef = useRef("");
  genericFailureRef.current = t("contractSimulator.errors.genericFailure", {
    defaultValue:
      "The simulator couldn't complete that request. Try again; if it keeps happening, contact support.",
  });

  const [horizonCount, setHorizonCount] = useState(6);
  const [compareEnabled, setCompareEnabled] = useState(false);
  const [isSimulating, setIsSimulating] = useState(false);
  const [scenarioEpoch, setScenarioEpoch] = useState(0);
  const [scenarioSessionFeedback, setScenarioSessionFeedback] = useState<{ error: boolean; message: string } | null>(null);
  const [runError, setRunError] = useState<string | null>(null);
  const [result, setResult] = useState<ContractSimulationResult | null>(null);
  const [baselineResult, setBaselineResult] =
    useState<ContractSimulationResult | null>(null);
  const [lastRunAt, setLastRunAt] = useState<Date | null>(null);
  const [isStale, setIsStale] = useState(false);
  const [pendingScenarioRun, setPendingScenarioRun] = useState(false);
  const [isPrefilling, setIsPrefilling] = useState(false);
  const [prefillError, setPrefillError] = useState<string | null>(null);
  const [prefillFeedback, setPrefillFeedback] =
    useState<AssumptionPrefillFeedback | null>(null);
  const [prefillPeriodLabels, setPrefillPeriodLabels] = useState<string[]>([]);
  const [invoiceTemplate, setInvoiceTemplate] =
    useState<IInvoiceTemplate | null>(null);
  const [actualReplayInvoices, setActualReplayInvoices] = useState<
    ScenarioReplayInvoice[]
  >([]);
  const [focusedLineKey, setFocusedLineKey] = useState<string | null>(null);

  const [selectedPeriodIndex, setSelectedPeriodIndex] = useState<number | null>(
    null,
  );
  const [explanationLine, setExplanationLine] =
    useState<SimulatedInvoiceLine | null>(null);

  useEffect(() => {
    if (!hasSimulatorAccess) return;
    let cancelled = false;

    const loadSnapshot = async () => {
      setIsLoadingSnapshot(true);
      setLoadError(null);
      try {
        if (initialScenario) {
          // A draft scenario is rebuilt by its owner on every edit, so compare
          // content: an identical rebuild must not discard assumptions typed
          // here, and a genuine replacement must not inherit the run bar's
          // "current" verdict from a scenario it no longer describes.
          const incoming = JSON.stringify(initialScenario);
          if (appliedScenarioRef.current === incoming) return;
          const replacesApplied = appliedScenarioRef.current !== null;
          appliedScenarioRef.current = incoming;
          setPristine(structuredClone(initialScenario));
          setWorking(structuredClone(initialScenario));
          if (HORIZON_OPTIONS.includes(initialScenario.horizon.period_count)) {
            setHorizonCount(initialScenario.horizon.period_count);
          }
          if (replacesApplied) {
            scenarioRevisionRef.current += 1;
            setScenarioEpoch((epoch) => epoch + 1);
            const hasProjection = lastProjectedScenarioRef.current !== null;
            lastProjectedScenarioRef.current = null;
            setExplanationLine(null);
            if (hasProjection) {
              setIsStale(true);
              setPendingScenarioRun(true);
            }
          }
          return;
        }
        if (!contractId) {
          throw new Error("A contract is required to load the simulator");
        }
        const snapshot = await getContractScenarioSnapshot(
          contractId,
          clientContractId,
          clientId,
          forceProfile,
        );
        if (cancelled) return;
        if (isContractSimulationUnavailable(snapshot)) {
          setUnavailable(true);
          return;
        }
        if (isContractSimulationRefusal(snapshot)) {
          setLoadError(describeBlockingRef.current(snapshot.diagnostic));
          return;
        }
        setPristine(snapshot);
        setWorking(structuredClone(snapshot));
        if (HORIZON_OPTIONS.includes(snapshot.horizon.period_count)) {
          setHorizonCount(snapshot.horizon.period_count);
        }
      } catch (error) {
        console.error("[ContractSimulatorWorkspace] snapshot load failed", error);
        if (!cancelled) {
          setLoadError(genericFailureRef.current);
        }
      } finally {
        if (!cancelled) {
          setIsLoadingSnapshot(false);
        }
      }
    };

    void loadSnapshot();

    return () => {
      cancelled = true;
    };
  }, [
    contractId,
    clientContractId,
    clientId,
    forceProfile,
    initialScenario,
    hasSimulatorAccess,
  ]);

  // The preview uses the layout the scenario's client is invoiced with.
  const hasScenario = working !== null;
  const layoutClientId =
    working?.client_binding.kind === "client"
      ? working.client_binding.client_id
      : null;

  useEffect(() => {
    if (!hasSimulatorAccess || !hasScenario) return;
    let cancelled = false;
    setInvoiceTemplate(null);
    void getClientInvoiceTemplate(layoutClientId).then((template) => {
      if (cancelled || !template || isActionPermissionError(template)) return;
      setInvoiceTemplate(template);
    });
    return () => {
      cancelled = true;
    };
  }, [hasSimulatorAccess, hasScenario, layoutClientId]);

  const updateWorking = useCallback(
    (mutate: (draft: ContractScenario) => void) => {
      scenarioRevisionRef.current += 1;
      setExplanationLine(null);
      setWorking((prev) => {
        if (!prev) return prev;
        const draft = structuredClone(prev);
        mutate(draft);
        return draft;
      });
      setIsStale(true);
    },
    [],
  );

  const handleRateChange = useCallback(
    (
      lineKey: string,
      serviceId: string | null,
      configurationType:
        | ScenarioLineService["configuration"]["configuration_type"]
        | null,
      cents: number | null,
    ) => {
      updateWorking((draft) => {
        const line = draft.lines.find((candidate) => candidate.key === lineKey);
        if (!line) return;
        if (serviceId === null) {
          line.custom_rate = cents;
          return;
        }
        const service = line.services.find(
          (candidate) =>
            candidate.service_id === serviceId &&
            candidate.configuration.configuration_type === configurationType,
        );
        if (!service) return;
        const configuration = service.configuration;
        if (configuration.configuration_type === "Hourly") {
          setHourlyCustomRate(service, cents);
        } else if (configuration.configuration_type === "Fixed") {
          configuration.base_rate = cents;
          if (service.unit_pricing) service.unit_pricing.rate_edited = true;
        } else if (configuration.configuration_type === "Usage") {
          setUsageCustomRate(service, cents);
        } else if (configuration.configuration_type === "Bucket") {
          if (lineOwnedBucketPools(line) === undefined) {
            configuration.overage_rate = cents ?? 0;
          } else {
            const pool = lineOwnedBucketPoolForService(line, service);
            if (pool) pool.overage_rate = cents ?? 0;
          }
        }
      });
    },
    [updateWorking],
  );

  const handleFlatAssumptionChange = useCallback(
    (assumptionKey: string, value: number) => {
      setPrefillFeedback(null);
      updateWorking((draft) => {
        const existing = draft.assumptions[assumptionKey];
        draft.assumptions[assumptionKey] = { ...existing, flat: value };
      });
    },
    [updateWorking],
  );

  const handleOverrideChange = useCallback(
    (assumptionKey: string, periodIndex: number, value: number | null) => {
      setPrefillFeedback(null);
      updateWorking((draft) => {
        const existing = draft.assumptions[assumptionKey] ?? { flat: 0 };
        const overrides = { ...(existing.overrides ?? {}) };
        if (value === null) {
          delete overrides[periodIndex];
        } else {
          overrides[periodIndex] = value;
        }
        draft.assumptions[assumptionKey] = { ...existing, overrides };
      });
    },
    [updateWorking],
  );

  const handleShapeChange = useCallback(
    (key: string, field: ActivityShapeField, value: number | undefined) => {
      setPrefillFeedback(null);
      updateWorking((draft) => {
        const assumption = draft.assumptions[key] ?? { flat: 0 };
        if (value === undefined) delete assumption[field];
        else assumption[field] = value;
        draft.assumptions[key] = assumption;
      });
    },
    [updateWorking],
  );

  const validateShapeInputs = useCallback(() => {
    const invalid = workspaceRef.current?.querySelector<HTMLInputElement>(
      '[data-activity-shape][aria-invalid="true"]',
    );
    invalid?.focus();
    return !invalid;
  }, []);

  const saveScenario = () => {
    if (!working || !pristine || !validateShapeInputs()) return;
    try {
      window.sessionStorage.setItem(
        scenarioSessionKey(pristine, clientContractId),
        JSON.stringify({ ...working, horizon: { ...working.horizon, period_count: horizonCount } }),
      );
      setScenarioSessionFeedback({
        error: false,
        message: t("contractSimulator.scenario.savedInTab", { defaultValue: "Scenario saved in this tab." }),
      });
    } catch {
      setScenarioSessionFeedback({
        error: true,
        message: t("contractSimulator.scenario.saveFailed", { defaultValue: "This browser couldn’t save the scenario." }),
      });
    }
  };

  const reloadScenario = () => {
    if (!pristine) return;
    try {
      const json = window.sessionStorage.getItem(scenarioSessionKey(pristine, clientContractId));
      if (!json) {
        setScenarioSessionFeedback({
          error: true,
          message: t("contractSimulator.scenario.noSavedScenario", { defaultValue: "There’s no saved scenario for this contract in this tab." }),
        });
        return;
      }
      const saved = readScenarioSession(json, pristine);
      updateWorking((draft) => {
        if (readOnlyScenario) {
          // The wizard owns the current draft's contract terms.
          for (const key of Object.keys(draft.assumptions)) {
            if (saved.assumptions[key]) draft.assumptions[key] = saved.assumptions[key];
          }
          // That includes the start date the horizon follows; only a saved
          // replay carries a start of its own.
          draft.horizon =
            saved.horizon.start_date === saved.contract_start_date
              ? { ...pristine.horizon, period_count: saved.horizon.period_count }
              : saved.horizon;
        } else {
          Object.assign(draft, saved);
        }
      });
      setScenarioEpoch((epoch) => epoch + 1);
      setHorizonCount(saved.horizon.period_count);
      setPrefillFeedback(null);
      setPrefillPeriodLabels([]);
      setActualReplayInvoices([]);
      setScenarioSessionFeedback({
        error: false,
        message: t("contractSimulator.scenario.reloaded", { defaultValue: "Saved scenario loaded." }),
      });
    } catch {
      setScenarioSessionFeedback({
        error: true,
        message: t("contractSimulator.scenario.reloadFailed", { defaultValue: "This browser couldn’t load the saved scenario." }),
      });
    }
  };

  const handleResetAll = useCallback(() => {
    if (!pristine) return;
    scenarioRevisionRef.current += 1;
    setScenarioEpoch((epoch) => epoch + 1);
    setWorking(structuredClone(pristine));
    setPrefillFeedback(null);
    setPrefillPeriodLabels([]);
    setExplanationLine(null);
    setIsStale(true);
  }, [pristine]);

  const handleLinesChange = useCallback(
    (lines: ContractScenario["lines"]) => {
      updateWorking((draft) => {
        draft.lines = lines;
      });
    },
    [updateWorking],
  );

  const handlePricingSchedulesChange = useCallback(
    (pricingSchedules: ContractScenario["pricing_schedules"]) => {
      updateWorking((draft) => {
        draft.pricing_schedules = pricingSchedules;
      });
    },
    [updateWorking],
  );

  const handleDiscountsChange = useCallback(
    (discounts: NonNullable<ContractScenario["discounts"]>) => {
      updateWorking((draft) => {
        draft.discounts = discounts;
      });
    },
    [updateWorking],
  );

  const handleAdjustmentsChange = useCallback(
    (adjustments: NonNullable<ContractScenario["adjustments"]>) => {
      updateWorking((draft) => {
        draft.adjustments = adjustments;
      });
    },
    [updateWorking],
  );

  const applyPrefill = useCallback(
    (
      prefill: ScenarioAssumptionPrefill,
      kind: AssumptionPrefillFeedback["kind"],
    ) => {
      const before = working?.assumptions ?? {};
      const prefills = Object.fromEntries(
        Object.entries(prefill.assumptions).map(([key, value]) => [key, {
          entries_per_period: before[key]?.entries_per_period,
          after_hours_percent: before[key]?.after_hours_percent,
          overrides: undefined,
          ...value,
        }]),
      );
      const changed = Object.fromEntries(
        Object.entries(prefills)
          .filter(
            ([key, value]) => {
              const prior = before[key];
              return (prior?.flat ?? 0) !== value.flat ||
                prior?.entries_per_period !== value.entries_per_period ||
                prior?.after_hours_percent !== value.after_hours_percent ||
                JSON.stringify(prior?.overrides ?? {}) !== JSON.stringify(value.overrides ?? {});
            },
          )
          .map(([key, value]) => [
            key,
            {
              before: before[key] ?? { flat: 0 },
              after: value,
            },
          ]),
      );
      const horizonChanged = Boolean(
        prefill.horizon &&
        JSON.stringify(prefill.horizon) !== JSON.stringify(working?.horizon),
      );
      const requiresProjectionUpdate =
        Object.keys(changed).length > 0 || horizonChanged;
      if (requiresProjectionUpdate) {
        updateWorking((draft) => {
          draft.assumptions = {
            ...draft.assumptions,
            ...prefills,
          };
          if (prefill.horizon) draft.horizon = prefill.horizon;
        });
      }
      setScenarioEpoch((epoch) => epoch + 1);
      if (prefill.horizon) setHorizonCount(prefill.horizon.period_count);
      setPrefillPeriodLabels(prefill.horizon ? prefill.period_labels : []);
      setActualReplayInvoices(prefill.actual_invoices ?? []);
      setPrefillFeedback({
        kind,
        periodLabels: prefill.period_labels,
        actualInvoiceCount: prefill.actual_invoices?.length ?? 0,
        requiresProjectionUpdate,
        changed,
      });
    },
    [updateWorking, working],
  );

  const handleUseRecentAverages = useCallback(async () => {
    if (!working) return;
    setIsPrefilling(true);
    setPrefillError(null);
    try {
      const outcome = await getRecentContractSimulationAssumptions(working, 3);
      if (isContractSimulationUnavailable(outcome)) {
        setUnavailable(true);
        return;
      }
      if (isContractSimulationRefusal(outcome)) {
        setPrefillError(describeBlockingRef.current(outcome.diagnostic));
        return;
      }
      applyPrefill(outcome, "recent_average");
    } catch (error) {
      console.error("[ContractSimulatorWorkspace] recent-average prefill failed", error);
      setPrefillError(genericFailureRef.current);
    } finally {
      setIsPrefilling(false);
    }
  }, [working, applyPrefill]);

  const handleReplay = useCallback(
    async (startDate: string, endDateInclusive: string) => {
      if (!working) return;
      setIsPrefilling(true);
      setPrefillError(null);
      try {
        const outcome = await getContractSimulationReplayAssumptions(
          working,
          `${startDate}T00:00:00Z`,
          `${dayAfter(endDateInclusive)}T00:00:00Z`,
        );
        if (isContractSimulationUnavailable(outcome)) {
          setUnavailable(true);
          return;
        }
        if (isContractSimulationRefusal(outcome)) {
          setPrefillError(describeBlockingRef.current(outcome.diagnostic));
          return;
        }
        applyPrefill(outcome, "replay");
      } catch (error) {
        console.error("[ContractSimulatorWorkspace] replay prefill failed", error);
        setPrefillError(genericFailureRef.current);
      } finally {
        setIsPrefilling(false);
      }
    },
    [working, applyPrefill],
  );

  const handleSimulate = useCallback(async () => {
    if (!working || !pristine || !validateShapeInputs()) return;
    const revisionAtStart = scenarioRevisionRef.current;
    setIsSimulating(true);
    setRunError(null);
    try {
      const horizon = { ...working.horizon, period_count: horizonCount };
      const scenarioForRun: ContractScenario = { ...working, horizon };

      const [scenarioOutcome, baselineOutcome] = await Promise.all([
        runContractSimulation(scenarioForRun),
        compareEnabled
          ? runContractSimulation(buildBaselineScenario(pristine, scenarioForRun))
          : Promise.resolve(null),
      ]);

      if (isContractSimulationUnavailable(scenarioOutcome)) {
        setUnavailable(true);
        return;
      }
      const resolvedBaseline =
        baselineOutcome && !isContractSimulationUnavailable(baselineOutcome)
          ? baselineOutcome
          : null;
      setResult(scenarioOutcome);
      lastProjectedScenarioRef.current = JSON.stringify(scenarioForRun);
      setBaselineResult(resolvedBaseline);
      setLastRunAt(new Date());
      setIsStale(scenarioRevisionRef.current !== revisionAtStart);
      // A blocked side has no periods to compare against or to select.
      const comparable =
        resolvedBaseline && !isSimulationBlocked(resolvedBaseline)
          ? resolvedBaseline
          : null;
      const firstChangedPeriod = comparable
        ? scenarioOutcome.periods.findIndex(
            (period, index) =>
              period.total !== comparable.periods[index]?.total,
          )
        : scenarioOutcome.periods.findIndex(
            (period, index, periods) =>
              index > 0 && period.total !== periods[index - 1]?.total,
          );
      setSelectedPeriodIndex(firstChangedPeriod >= 0 ? firstChangedPeriod : 0);
      setExplanationLine(null);
    } catch (error) {
      console.error("[ContractSimulatorWorkspace] simulation run failed", error);
      setRunError(genericFailureRef.current);
    } finally {
      setIsSimulating(false);
    }
  }, [working, pristine, horizonCount, compareEnabled, validateShapeInputs]);

  // A replacement scenario arrived while a projection was on screen: re-run it
  // so the totals describe the scenario in hand instead of waiting for someone
  // to notice the stale banner.
  useEffect(() => {
    if (!pendingScenarioRun) return;
    if (!working || !pristine || isSimulating) return;
    setPendingScenarioRun(false);
    void handleSimulate();
  }, [pendingScenarioRun, working, pristine, isSimulating, handleSimulate]);

  const pristineLineJsonByKey = useMemo(() => {
    const map = new Map<string, string>();
    for (const line of pristine?.lines ?? []) {
      map.set(line.key, JSON.stringify(line));
    }
    return map;
  }, [pristine]);

  const modifiedLineKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const line of working?.lines ?? []) {
      if (pristineLineJsonByKey.get(line.key) !== JSON.stringify(line)) {
        keys.add(line.key);
      }
    }
    return keys;
  }, [working, pristineLineJsonByKey]);

  const hasModifications = useMemo(() => {
    if (!working || !pristine) return false;
    return JSON.stringify(working) !== JSON.stringify(pristine);
  }, [working, pristine]);

  // What the operator is looking at: a projection is only current when nothing
  // has changed under it, including the draft the scenario itself came from.
  const projectionStale = isStale || scenarioReloading;

  const periodLabels = useMemo(() => {
    return Array.from({ length: horizonCount }, (_, index) => {
      const fromResult = projectionStale ? null : result?.periods[index]?.label;
      return (
        fromResult ??
        prefillPeriodLabels[index] ??
        t("contractSimulator.assumptions.periodLabel", {
          defaultValue: "P{{number}}",
          number: index + 1,
        })
      );
    });
  }, [horizonCount, projectionStale, prefillPeriodLabels, result, t]);

  const ratePeriodStarts = useMemo(() => {
    const startsByLine = new Map<string, string[]>();
    if (!working || readOnlyScenario) return startsByLine;
    const datedLines = working.lines.filter((line) => line.services.some(hasDatedScenarioServicePricing));
    if (datedLines.length === 0) return startsByLine;

    const horizon = { ...working.horizon, period_count: horizonCount };
    const invoicePeriods = buildInvoicePeriods(horizon, working.invoice_schedule);
    for (const line of datedLines) {
      const stream = assignLineServiceTimings({
        line,
        horizon,
        invoiceSchedule: working.invoice_schedule,
        contractStartDate: working.contract_start_date,
        contractEndDate: working.contract_end_date,
        activityWindow: resolveLineActivityWindow(
          working.contract_start_date,
          working.contract_end_date,
          line,
        ).activityWindow,
        scenarioId: working.scenario_id,
        invoicePeriods,
      }).find(({ stream }) => stream === "line");
      const due = (stream?.assignments ?? []).filter(({ timing }) => timing !== null);
      const selectedIndex = selectedPeriodIndex !== null && selectedPeriodIndex < horizonCount
        ? selectedPeriodIndex
        : due[0]?.periodIndex;
      startsByLine.set(line.key, due.flatMap(({ periodIndex, timing }) =>
        periodIndex === selectedIndex && timing ? [timing.servicePeriodStart] : [],
      ));
    }
    return startsByLine;
  }, [working, readOnlyScenario, horizonCount, selectedPeriodIndex]);

  const horizonOptions = useMemo(
    () =>
      Array.from(new Set([...HORIZON_OPTIONS, horizonCount]))
        .sort((a, b) => a - b)
        .map((count) => ({
          value: String(count),
          label: t("contractSimulator.runBar.horizonOption", {
            defaultValue: "{{count}} billing periods",
            count,
          }),
        })),
    [t, horizonCount],
  );

  const selectedPeriod =
    selectedPeriodIndex !== null
      ? (result?.periods[selectedPeriodIndex] ?? null)
      : null;
  // A blocked result has a blocking diagnostic and no periods, so it never
  // shows totals; a blocked baseline is never compared against (compareSimulations
  // returns null) and never handed to the timeline as a baseline.
  const resultBlocked = result ? isSimulationBlocked(result) : false;
  const baselineBlocked = baselineResult
    ? isSimulationBlocked(baselineResult)
    : false;
  const comparison = useMemo(
    () =>
      compareEnabled && result && baselineResult
        ? compareSimulations(baselineResult, result)
        : null,
    [compareEnabled, baselineResult, result],
  );

  if (!hasSimulatorAccess) {
    return (
      <FeatureUpgradeNotice
        featureName={t("contractSimulator.featureName", {
          defaultValue: "Contract simulator",
        })}
        requiredTier={FEATURE_MINIMUM_TIER[TIER_FEATURES.CONTRACT_SIMULATOR]}
      />
    );
  }

  if (isLoadingSnapshot) {
    return (
      <div className="py-empty">
        <LoadingIndicator
          layout="stacked"
          text={t("contractSimulator.loadingSnapshot", {
            defaultValue: "Loading scenario…",
          })}
          spinnerProps={{ size: "sm" }}
        />
      </div>
    );
  }

  if (unavailable) {
    return (
      <div className="rounded-xl border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] p-empty text-center">
        <p className="text-lg font-medium text-[rgb(var(--color-text-900))]">
          {t("contractSimulator.unavailable.title", {
            defaultValue: "Pro feature",
          })}
        </p>
        <p className="mt-fact text-sm text-[rgb(var(--color-text-500))]">
          {t("contractSimulator.unavailable.description", {
            defaultValue:
              "The contract simulator is available in AlgaPSA Pro.",
          })}
        </p>
      </div>
    );
  }

  if (loadError || !working || !pristine) {
    return (
      <Alert variant="destructive">
        <AlertDescription>
          {loadError ??
            t("contractSimulator.loadFailed", {
              defaultValue: "Failed to load the contract scenario.",
            })}
        </AlertDescription>
      </Alert>
    );
  }

  return (
    <div ref={workspaceRef} className="relative overflow-hidden">
      <div className="grid grid-cols-1 items-start gap-field xl:grid-cols-[390px_minmax(0,1fr)]">
        <div className="flex flex-col gap-block">
          {/* Absent on scenarios persisted before billing_identity existed. */}
          {working.billing_identity && (
            <BillingTermsSection trace={working.billing_identity} variant="simulation" />
          )}
          <AssumptionsPanel
            scenario={working}
            periodCount={horizonCount}
            periodLabels={periodLabels}
            onFlatChange={handleFlatAssumptionChange}
            onShapeChange={handleShapeChange}
            onOverrideChange={handleOverrideChange}
            onUseRecentAverages={() => void handleUseRecentAverages()}
            onReplay={(start, end) => void handleReplay(start, end)}
            isPrefilling={isPrefilling}
            prefillError={prefillError}
            prefillFeedback={prefillFeedback}
            scenarioEpoch={scenarioEpoch}
          />
          {!readOnlyScenario && (
            <ScenarioPanel
              lines={working.lines}
              pristineLines={pristine.lines}
              availableServices={working.available_services ?? []}
              pricingSchedules={working.pricing_schedules}
              discounts={working.discounts ?? []}
              adjustments={working.adjustments ?? []}
              currencyCode={working.currency_code}
              clientBillingCycle={working.invoice_schedule?.billing_cycle ?? null}
              ratePeriodStarts={ratePeriodStarts}
              modifiedLineKeys={modifiedLineKeys}
              hasModifications={hasModifications}
              focusedLineKey={focusedLineKey}
              onRateChange={handleRateChange}
              onResetAll={handleResetAll}
              onLinesChange={handleLinesChange}
              onPricingSchedulesChange={handlePricingSchedulesChange}
              onDiscountsChange={handleDiscountsChange}
              onAdjustmentsChange={handleAdjustmentsChange}
            />
          )}
        </div>

        <div className="min-w-0 space-y-field">
          <div className="flex flex-wrap items-center gap-toolbar rounded-xl border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] px-tile-x py-tile-y">
            <Button
              id="simulate-scenario-button"
              onClick={() => void handleSimulate()}
              disabled={isSimulating}
              className="gap-toolbar"
            >
              {isSimulating ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Play className="h-4 w-4" />
              )}
              {isSimulating
                ? t("contractSimulator.runBar.simulating", {
                    defaultValue: "Simulating…",
                  })
                : projectionStale && result
                  ? t("contractSimulator.runBar.updateSimulation", {
                      defaultValue: "Update simulation",
                    })
                  : t("contractSimulator.runBar.simulate", {
                      defaultValue: "Simulate",
                    })}
            </Button>
            <CustomSelect
              id="simulation-horizon-select"
              options={horizonOptions}
              value={String(horizonCount)}
              onValueChange={(value) => {
                scenarioRevisionRef.current += 1;
                setHorizonCount(Number(value));
                setPrefillPeriodLabels([]);
                setIsStale(true);
              }}
            />
            {!readOnlyScenario && (
              <SwitchWithLabel
                data-automation-id="compare-to-live-toggle"
                label={t("contractSimulator.runBar.compareToggle", {
                  defaultValue: "Show changes from current contract",
                })}
                checked={compareEnabled}
                disabled={isSimulating}
                onCheckedChange={(checked) => {
                  setCompareEnabled(checked);
                  if (checked) {
                    setIsStale(true);
                  } else {
                    setBaselineResult(null);
                    setIsStale(
                      Boolean(
                        result &&
                        lastProjectedScenarioRef.current !==
                          JSON.stringify({
                            ...working,
                            horizon: {
                              ...working.horizon,
                              period_count: horizonCount,
                            },
                          }),
                      ),
                    );
                  }
                }}
              />
            )}
            <Button id="save-simulator-scenario" variant="outline" size="sm" onClick={saveScenario}>
              {t("contractSimulator.scenario.saveScenario", { defaultValue: "Save scenario" })}
            </Button>
            <Button id="reload-simulator-scenario" variant="ghost" size="sm" onClick={reloadScenario}>
              {t("contractSimulator.scenario.reloadScenario", { defaultValue: "Load saved scenario" })}
            </Button>
            <div className="ml-auto flex items-center gap-1.5 text-xs text-[rgb(var(--color-text-400))]">
              {projectionStale ? (
                <>
                  <Pencil className="h-3.5 w-3.5 text-[rgb(var(--color-primary-500))]" />
                  {t("contractSimulator.runBar.stale", {
                    defaultValue: "Changes not simulated",
                  })}
                </>
              ) : resultBlocked ? (
                <>
                  <AlertTriangle className="h-3.5 w-3.5 text-amber-500" />
                  {t("contractSimulator.runBar.blocked", {
                    defaultValue: "Simulation can't run",
                  })}
                </>
              ) : lastRunAt ? (
                <>
                  <CheckCircle2 className="h-3.5 w-3.5" />
                  {t("contractSimulator.runBar.lastRun", {
                    defaultValue:
                      "Simulation current · {{count}} billing periods",
                    count: result?.periods.length ?? horizonCount,
                  })}
                </>
              ) : (
                t("contractSimulator.runBar.neverRun", {
                  defaultValue: "Not simulated yet",
                })
              )}
            </div>
          </div>

          {scenarioSessionFeedback && (
            <p role={scenarioSessionFeedback.error ? "alert" : "status"} className="text-xs text-[rgb(var(--color-text-600))]">
              {scenarioSessionFeedback.message}
            </p>
          )}
          {runError && (
            <Alert variant="destructive">
              <AlertDescription>{runError}</AlertDescription>
            </Alert>
          )}

          {result && resultBlocked ? (
            <>
              {projectionStale && (
                <Alert variant="warning">
                  <Pencil className="h-4 w-4" />
                  <AlertDescription>
                    {t("contractSimulator.runBar.staleBlockedBanner", {
                      defaultValue:
                        "This message is from the previous simulation. Update the simulation to include your latest changes.",
                    })}
                  </AlertDescription>
                </Alert>
              )}
              <SimulationBlockedCallout
                diagnostics={blockingDiagnostics(result)}
                onFocusLine={setFocusedLineKey}
              />
            </>
          ) : result ? (
            <>
              {projectionStale && (
                <Alert variant="warning">
                  <Pencil className="h-4 w-4" />
                  <AlertDescription>
                    {t("contractSimulator.runBar.staleBanner", {
                      defaultValue:
                        "These amounts are from the previous simulation. Update the simulation to include your latest changes.",
                    })}
                  </AlertDescription>
                </Alert>
              )}
              {compareEnabled && baselineResult && baselineBlocked && (
                <SimulationBlockedCallout
                  title={t("contractSimulator.errors.baselineTitle", {
                    defaultValue:
                      "The current contract can't be simulated, so there is nothing to compare with",
                  })}
                  diagnostics={blockingDiagnostics(baselineResult)}
                />
              )}
              {comparison && (
                <div className="flex items-center justify-between rounded-xl border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] px-tile-x py-tile-y">
                  <div>
                    <div className="text-xs font-medium text-[rgb(var(--color-text-600))]">
                      {t("contractSimulator.compare.horizonImpact", {
                        defaultValue:
                          "Total change over {{count}} billing periods",
                        count: result.periods.length,
                      })}
                    </div>
                    <div className="text-xs text-[rgb(var(--color-text-400))]">
                      {t("contractSimulator.compare.horizonImpactHint", {
                        defaultValue: "Compared with the current contract",
                      })}
                    </div>
                  </div>
                  <div className="tabular-nums text-lg font-semibold text-[rgb(var(--color-text-900))]">
                    {comparison.horizon_total_delta === 0
                      ? t("contractSimulator.compare.noChange", {
                          defaultValue: "No simulated change",
                        })
                      : `${
                          comparison.horizon_total_delta > 0 ? "+" : "−"
                        }${formatCurrency(
                          fromMinorUnits(
                            Math.abs(comparison.horizon_total_delta),
                            undefined,
                            result.currency_code,
                          ),
                          result.currency_code,
                        )}`}
                  </div>
                </div>
              )}
              {result.diagnostics.some((d) => d.severity !== "error") && (
                <ul
                  aria-live="polite"
                  aria-label={t("contractSimulator.diagnostics.title", {
                    defaultValue: "Simulation notes",
                  })}
                  className="space-y-fact rounded-xl border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] px-tile-x py-tile-y"
                >
                  <li className="pb-1 text-xs font-semibold text-[rgb(var(--color-text-700))]">
                    {t("contractSimulator.diagnostics.title", {
                      defaultValue: "Simulation notes",
                    })}
                  </li>
                  {result.diagnostics
                    .filter((d) => d.severity !== "error")
                    .map((diagnostic, index) => (
                    <li
                      key={`${diagnostic.message}-${index}`}
                      className="flex items-start gap-toolbar text-xs text-[rgb(var(--color-text-600))]"
                    >
                      {diagnostic.severity === "warning" ? (
                        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-500" />
                      ) : (
                        <Info className="mt-0.5 h-4 w-4 shrink-0 text-[rgb(var(--color-text-400))]" />
                      )}
                      {diagnostic.line_key ? (
                        <button
                          type="button"
                          className="text-left underline decoration-dotted underline-offset-2"
                          onClick={() =>
                            setFocusedLineKey(diagnostic.line_key!)
                          }
                        >
                          <span className="font-medium">
                            {working.lines.find(
                              (line) => line.key === diagnostic.line_key,
                            )?.contract_line_name ??
                              t("contractSimulator.diagnostics.unnamedLine", { defaultValue: "Contract line" })}
                            {": "}
                          </span>
                          {describeBlocking(diagnostic)}
                        </button>
                      ) : (
                        describeBlocking(diagnostic)
                      )}
                    </li>
                  ))}
                </ul>
              )}
              <div>
                <SimulationTimeline
                  periods={result.periods}
                  baselinePeriods={
                    compareEnabled && !baselineBlocked
                      ? (baselineResult?.periods ?? null)
                      : null
                  }
                  currencyCode={result.currency_code}
                  selectedIndex={selectedPeriodIndex}
                  onSelectPeriod={(index) => setSelectedPeriodIndex(index)}
                />
              </div>
              {selectedPeriod && (
                <div>
                  <SimulatedInvoiceDetail
                    period={selectedPeriod}
                    currencyCode={result.currency_code}
                    selectedChargeKey={
                      explanationLine?.explanation?.chargeKey ?? null
                    }
                    lineDeltas={
                      comparison?.periods.find(
                        (period) => period.index === selectedPeriod.index,
                      )?.lines ?? []
                    }
                    template={invoiceTemplate}
                    actualInvoice={
                      actualReplayInvoices.find(
                        (invoice) =>
                          invoice.period_start.slice(0, 10) ===
                          selectedPeriod.period_start.slice(0, 10),
                      ) ?? null
                    }
                    onExplainLine={setExplanationLine}
                  />
                </div>
              )}
            </>
          ) : (
            <div className="rounded-xl border border-dashed border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] p-empty text-center text-sm text-[rgb(var(--color-text-500))]">
              {t("contractSimulator.timeline.empty", {
                defaultValue:
                  "Simulate to see upcoming billing periods and inspect each charge.",
              })}
            </div>
          )}
        </div>
      </div>

      <ChargeExplanationPanel
        line={explanationLine}
        currencyCode={result?.currency_code ?? working.currency_code}
        onClose={() => setExplanationLine(null)}
      />
    </div>
  );
};

export default ContractSimulatorWorkspace;
