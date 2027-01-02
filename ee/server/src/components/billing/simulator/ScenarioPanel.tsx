"use client";

import { lineOwnedBucketPoolForService, lineOwnedBucketPools } from "../../../lib/billing/simulator/scenarioPoolCoverage";
import { resolveScenarioServiceRateDisplay } from "../../../lib/billing/simulator/scenarioServicePricing";
import { isSupportedContractCadenceFrequency } from "@alga-psa/shared/billingClients/clientCadenceFrequencyRule";

import React, { useEffect, useRef, useState } from "react";
import { ChevronRight } from "lucide-react";
import { CurrencyInput } from "@alga-psa/ui/components/CurrencyInput";
import { NumericInput } from "@alga-psa/ui/components/NumericInput";
import { Badge } from "@alga-psa/ui/components/Badge";
import { Label } from "@alga-psa/ui/components/Label";
import { Button } from "@alga-psa/ui/components/Button";
import { Dialog, DialogContent } from "@alga-psa/ui/components/Dialog";
import { FormActions } from "@alga-psa/ui/components/FormActions";
import { Alert, AlertDescription } from "@alga-psa/ui/components/Alert";
import { Checkbox } from "@alga-psa/ui/components/Checkbox";
import { CreateButton } from "@alga-psa/ui/components/CreateButton";
import { DatePicker } from "@alga-psa/ui/components/DatePicker";
import { UnitOfMeasureInput } from "@alga-psa/ui/components/UnitOfMeasureInput";
import {
  currencyFractionDigits,
  fromMinorUnits,
  toCalendarDateString,
  toMinorUnits,
} from "@alga-psa/core";
import { labelForUnitCode } from "@alga-psa/core/unitOfMeasure";
import { dateFromString, dateToString } from "@alga-psa/ui/lib/dateInput";
import { cn } from "@alga-psa/ui/lib/utils";
import {
  isAdvanceTimingAllowedForLineType,
  resolveEffectiveBillingTiming,
} from "@alga-psa/shared/billingClients/contractLineTimingRule";
import { resolveCadenceOwner } from "@alga-psa/shared/billingClients/recurringTiming";
import { useFormatClientBillingCycleLabel } from "@alga-psa/billing/components/billing-dashboard/contracts/ClientCadenceFrequencyNotice";
import { hourlyMinutesOrNull } from "@alga-psa/billing/lib/billing/compute/hourlyTerms";
import { useFormatters, useTranslation } from "@alga-psa/ui/lib/i18n/client";
import { useCurrencyFormat } from "@alga-psa/ui/lib";
import type {
  ScenarioCatalogService,
  ScenarioAdjustment,
  ScenarioDiscount,
  ScenarioLine,
  ScenarioLineService,
  ScenarioPricingSchedule,
  ScenarioServiceConfig,
} from "@alga-psa/types";
import {
  baselineFixedRateCents,
  resolveScenarioUnitPricing,
  scenarioUsageRateCents,
} from "../../../lib/billing/simulator/scenarioUnitPricing";

import {
  lineOwnedPoolEditTarget,
  updateLineOwnedPool,
  type ScenarioPoolTerms,
} from "../../../lib/billing/simulator/scenarioPools";

interface ScenarioPanelProps {
  lines: ScenarioLine[];
  pristineLines: ScenarioLine[];
  availableServices: ScenarioCatalogService[];
  pricingSchedules: ScenarioPricingSchedule[];
  discounts: ScenarioDiscount[];
  adjustments: ScenarioAdjustment[];
  currencyCode: string;
  /**
   * The scenario's client billing cycle (`invoice_schedule.billing_cycle`),
   * unless a line carries its own `billing_schedule`.
   * A line that invoices on the client's schedule is simulated on this cycle,
   * exactly as the engine bills it, so the panel states the cycle instead of
   * offering a frequency the simulation will not use.
   */
  clientBillingCycle?: string | null;
  /** Covered service-period starts billed on the selected invoice, per dated line. */
  ratePeriodStarts?: ReadonlyMap<string, readonly string[]>;
  modifiedLineKeys: Set<string>;
  hasModifications: boolean;
  focusedLineKey: string | null;
  onRateChange: (
    lineKey: string,
    serviceId: string | null,
    configurationType:
      | ScenarioLineService["configuration"]["configuration_type"]
      | null,
    cents: number | null,
  ) => void;
  onResetAll: () => void;
  onLinesChange: (lines: ScenarioLine[]) => void;
  onPricingSchedulesChange: (schedules: ScenarioPricingSchedule[]) => void;
  onDiscountsChange: (discounts: ScenarioDiscount[]) => void;
  onAdjustmentsChange: (adjustments: ScenarioAdjustment[]) => void;
}

const TYPE_BADGE_CLASSES: Record<string, string> = {
  Fixed: "bg-blue-50 text-blue-700 dark:bg-blue-500/20 dark:text-blue-300",
  Hourly: "bg-cyan-50 text-cyan-700 dark:bg-cyan-500/20 dark:text-cyan-300",
  Usage: "bg-amber-50 text-amber-700 dark:bg-amber-500/20 dark:text-amber-300",
  Bucket:
    "chip-primary",
};

const TypeBadge: React.FC<{ type: string }> = ({ type }) => {
  const { t } = useTranslation("msp/contracts");
  return (
    <Badge size="sm"
      className={cn(
        "lowercase tracking-wide border-transparent",
        TYPE_BADGE_CLASSES[type] ??
          "bg-[rgb(var(--color-border-100))] text-[rgb(var(--color-text-600))]",
      )}
    >
      {t(`contractSimulator.scenario.types.${type.toLowerCase()}`, {
        defaultValue: type,
      })}
    </Badge>
  );
};

interface InlineRateEditorProps {
  id: string;
  label: string;
  cents: number | null;
  suffix?: string;
  emptyLabel?: string;
  currencyCode: string;
  onCommit: (cents: number | null) => void;
}

/** Click-to-edit rate: text button that swaps to a number input, edited in major currency units. */
const InlineRateEditor: React.FC<InlineRateEditorProps> = ({
  id,
  label,
  cents,
  suffix,
  emptyLabel,
  currencyCode,
  onCommit,
}) => {
  const { t } = useTranslation("msp/contracts");
  const { formatCurrency } = useFormatters();
  const { symbol } = useCurrencyFormat();
  const [edit, setEdit] = useState<{ initialCents: number | null; amount: number | undefined } | null>(null);

  const commit = () => {
    if (!edit) return;
    setEdit(null);
    const rate = edit.amount === undefined ? null : toMinorUnits(edit.amount, undefined, currencyCode);
    // Compare against what opened in the input, even if invoice selection or
    // scenario pricing changed while it was open.
    if (rate !== edit.initialCents) onCommit(rate);
  };

  if (!edit) {
    return (
      <button
        id={id}
        type="button"
        aria-label={label}
        onClick={() => {
          setEdit({
            initialCents: cents,
            amount: cents !== null ? fromMinorUnits(cents, undefined, currencyCode) : undefined,
          });
        }}
        className="ml-auto rounded border border-dashed border-transparent px-fact py-px tabular-nums text-xs text-[rgb(var(--color-text-800))] hover:border-[rgb(var(--color-primary-300))] hover:bg-[rgb(var(--color-primary-50))] dark:hover:bg-[rgb(var(--color-primary-400)/0.15)]"
      >
        {cents !== null
          ? formatCurrency(fromMinorUnits(cents, undefined, currencyCode), currencyCode)
          : (emptyLabel ??
            t("contractSimulator.scenario.catalogRate", {
              defaultValue: "Catalog rate",
            }))}
        {suffix && (
          <span className="text-[rgb(var(--color-text-400))]">{suffix}</span>
        )}
      </button>
    );
  }

  return (
    <span className="ml-auto inline-flex items-center gap-toolbar">
      <NumericInput
        id={`${id}-input`}
        aria-label={label}
        autoFocus
        size="sm"
        containerClassName="w-28"
        min={0}
        precision={currencyFractionDigits(currencyCode)}
        leadingAdornment={symbol(currencyCode)}
        value={edit.amount}
        onChange={(amount) => setEdit({ ...edit, amount })}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            commit();
          }
          if (event.key === "Escape") setEdit(null);
        }}
      />
      {suffix && (
        <span className="text-[10px] text-[rgb(var(--color-text-400))]">
          {suffix.replace("/", "")}
        </span>
      )}
    </span>
  );
};

/** The saved terms the editor shows; null when the baseline fields apply. */
const shownUnitPricing = (service: ScenarioLineService, currencyCode: string) =>
  service.unit_pricing
    ? resolveScenarioUnitPricing(service, service.unit_pricing.display_date, currencyCode)
    : null;

const isUnitService = (service: ScenarioLineService) =>
  service.configuration.configuration_type === "Fixed" &&
  service.configuration.pricing_basis === "unit";

/** What a per-unit service bills per unit; null when nothing prices it. */
const unitRateCents = (service: ScenarioLineService, currencyCode: string) => {
  const effective = shownUnitPricing(service, currencyCode);
  return effective ? effective.rateCents : baselineFixedRateCents(service);
};

/** The terms a service bills on while it is part of the bundle. */
type BundleTerms = Pick<
  ScenarioLineService,
  "configuration" | "quantity" | "configuration_quantity"
>;

/** Drops the per-unit quantity and saved unit schedule from a service leaving per-unit pricing. */
const leaveUnitPricing = (service: ScenarioLineService, terms: BundleTerms) => {
  service.quantity = terms.quantity;
  service.configuration_quantity = terms.configuration_quantity;
  delete service.unit_pricing;
};

function serviceRateEditor(
  line: ScenarioLine,
  service: ScenarioLineService,
  currencyCode: string,
  onRateChange: ScenarioPanelProps["onRateChange"],
  label: string,
  labels: { unavailable: string; varies: string },
  ratePeriodStarts: readonly string[] | undefined,
): React.ReactNode {
  const configuration = service.configuration;
  const type = configuration.configuration_type;
  const editorProps = {
    id: `edit-rate-${line.key}-${service.service_id}`,
    label,
    currencyCode,
    onCommit: (cents: number | null) => onRateChange(line.key, service.service_id, type, cents),
  };

  if (type === "Bucket") {
    const cents = lineOwnedBucketPools(line) === undefined
      ? configuration.overage_rate
      : lineOwnedBucketPoolForService(line, service)?.overage_rate;
    if (cents === undefined) return <span>{labels.unavailable}</span>;
    return <InlineRateEditor {...editorProps} cents={cents} suffix="/hr" />;
  }

  const { rate, varies } = resolveScenarioServiceRateDisplay(service, currencyCode, ratePeriodStarts);
  return (
    <InlineRateEditor
      {...editorProps}
      cents={rate}
      emptyLabel={varies ? labels.varies : labels.unavailable}
      suffix={varies ? undefined : type === "Hourly" ? "/hr" : type === "Usage" ? `/${configuration.unit_of_measure}` : undefined}
    />
  );
}

function defaultConfiguration(
  type: ScenarioServiceConfig["configuration_type"],
): ScenarioServiceConfig {
  if (type === "Hourly") {
    return {
      configuration_type: "Hourly",
      hourly_rate: null,
      minimum_billable_time: 0,
      round_up_to_nearest: 0,
      user_type_rates: [],
    };
  }
  if (type === "Usage") {
    return {
      configuration_type: "Usage",
      unit_of_measure: labelForUnitCode("C62"),
      enable_tiered_pricing: false,
      minimum_usage: null,
      base_rate: null,
      tiers: [],
    };
  }
  if (type === "Bucket") {
    return {
      configuration_type: "Bucket",
      total_minutes: 0,
      billing_period: "monthly",
      overage_rate: 0,
      allow_rollover: false,
    };
  }
  return { configuration_type: "Fixed", base_rate: null };
}

const fieldClass =
  "min-w-0 rounded border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] h-control px-control-x text-xs text-[rgb(var(--color-text-800))]";
const fieldLabelClass =
  "flex min-w-0 flex-col gap-label text-[11px] font-medium text-[rgb(var(--color-text-500))]";

function PoolTermsEditor({ pool, isUsage, currencyCode, onClose, onApply }: {
  pool: ScenarioPoolTerms & { pool_name: string | null };
  isUsage: boolean;
  currencyCode: string;
  onClose: () => void;
  onApply: (terms: ScenarioPoolTerms) => void;
}) {
  const { t } = useTranslation("msp/contracts");
  const factor = isUsage ? 1 : 60;
  const [quantity, setQuantity] = useState<number | undefined>(pool.total_minutes / factor);
  const [overage, setOverage] = useState<number | undefined>(pool.overage_rate / 100);
  const [rollover, setRollover] = useState(pool.allow_rollover);
  const title = t("contractSimulator.scenario.editPool", { defaultValue: "Edit included pool" });
  const formId = "scenario-pool-terms-form";

  return (
    <Dialog
      id="scenario-pool-editor"
      isOpen
      onClose={onClose}
      title={pool.pool_name || title}
      className="max-w-sm"
      footer={
        <FormActions
          mode="edit"
          id="scenario-pool-edit"
          cancelId="cancel-scenario-pool-edit"
          saveId="apply-scenario-pool-edit"
          form={formId}
          onCancel={onClose}
          saveLabel={t("contractSimulator.scenario.applyPoolEdit", { defaultValue: "Apply to simulation" })}
        />
      }
    >
      <DialogContent>
        <form
          id={formId}
          className="space-y-field"
          onSubmit={(event) => {
            event.preventDefault();
            if (quantity === undefined || overage === undefined) return;
            onApply({
              total_minutes: Math.round(quantity * factor),
              overage_rate: Math.round(overage * 100),
              allow_rollover: rollover,
            });
          }}
        >
          <p className="text-sm text-[rgb(var(--color-text-600))]">
            {t("contractSimulator.scenario.sharedPoolHint", {
              defaultValue: "These terms apply to every service in this pool.",
            })}
          </p>
          <NumericInput
            id="scenario-pool-allowance"
            label={isUsage
              ? t("contractSimulator.scenario.fields.includedUnits", { defaultValue: "Included units" })
              : t("contractSimulator.scenario.fields.includedHours", { defaultValue: "Included hours" })}
            min={0}
            max={Number.MAX_SAFE_INTEGER / factor}
            maxDecimals={6}
            required
            value={quantity}
            onChange={setQuantity}
          />
          <CurrencyInput
            id="scenario-pool-overage-rate"
            label={isUsage
              ? t("contractSimulator.scenario.poolOveragePerUnit", { defaultValue: "Overage per unit ({{currency}})", currency: currencyCode })
              : t("contractSimulator.scenario.poolOveragePerHour", { defaultValue: "Overage per hour ({{currency}})", currency: currencyCode })}
            currencyCode={currencyCode}
            min={0}
            max={Number.MAX_SAFE_INTEGER / 100}
            required
            value={overage}
            onChange={setOverage}
          />
          <Checkbox
            id="scenario-pool-rollover"
            label={t("contractSimulator.scenario.poolRollover", { defaultValue: "Roll over unused allowance" })}
            checked={rollover}
            onChange={(event) => setRollover(event.target.checked)}
          />
        </form>
      </DialogContent>
    </Dialog>
  );
}

const ScenarioPanel: React.FC<ScenarioPanelProps> = ({
  lines,
  pristineLines,
  availableServices,
  pricingSchedules,
  discounts,
  adjustments,
  currencyCode,
  clientBillingCycle = null,
  ratePeriodStarts,
  modifiedLineKeys,
  hasModifications,
  focusedLineKey,
  onRateChange,
  onResetAll,
  onLinesChange,
  onPricingSchedulesChange,
  onDiscountsChange,
  onAdjustmentsChange,
}) => {
  const { t } = useTranslation("msp/contracts");
  const { t: tCatalog } = useTranslation("msp/service-catalog");
  const formatClientBillingCycleLabel = useFormatClientBillingCycleLabel();
  const { money } = useCurrencyFormat();
  const scheduleRateFactor = 10 ** currencyFractionDigits(currencyCode);
  const eligibleScheduleLines = lines.filter((line) => {
    if (line.contract_line_type !== "Fixed") return false;
    const services = line.services.filter((service) =>
      service.item_kind != null && service.item_kind !== "product",
    );
    const fixedServices = services.filter((service) =>
      service.configuration.configuration_type === "Fixed",
    );
    // Match live billing and the action guard: a non-product fallback bills
    // the fixed fee only when no Fixed services exist. Unit members suppress it.
    return fixedServices.length === 0
      ? services.length > 0
      : fixedServices.some((service) =>
          service.configuration.configuration_type === "Fixed" &&
          service.configuration.pricing_basis !== "unit",
        );
  });
  // Keep inactive lines available for historical bindings; only the warning
  // counts active lines. Older snapshots and scenario-added lines omit status.
  const activeScheduleLineCount = eligibleScheduleLines.filter((line) => line.is_active !== false).length;
  const [poolEditor, setPoolEditor] = useState<{ lineKey: string; serviceId: string; poolId: string } | null>(null);
  const [poolEditError, setPoolEditError] = useState(false);
  const poolLine = lines.find((line) => line.key === poolEditor?.lineKey);
  const editingPool = poolLine?.pools?.find((pool) => pool.pool_id === poolEditor?.poolId);
  const [newScheduleLineKey, setNewScheduleLineKey] = useState("");
  const selectedScheduleLineKey = eligibleScheduleLines.some((line) => line.key === newScheduleLineKey)
    ? newScheduleLineKey
    : eligibleScheduleLines.length === 1 ? eligibleScheduleLines[0].key : "";
  const hasUnitPricedLines = lines.some((line) =>
    !eligibleScheduleLines.some((eligible) => eligible.key === line.key) &&
    line.contract_line_type === "Fixed" && line.services.some((service) =>
      service.item_kind !== "product" && service.configuration.configuration_type === "Fixed" &&
      service.configuration.pricing_basis === "unit",
    ),
  );
  const [expandedLineKeys, setExpandedLineKeys] = useState<Set<string>>(
    new Set(),
  );

  useEffect(() => {
    if (!focusedLineKey) return;
    setExpandedLineKeys((previous) => {
      const next = new Set(previous);
      next.add(focusedLineKey);
      return next;
    });
    requestAnimationFrame(() => {
      document
        .getElementById(`scenario-line-${focusedLineKey}`)
        ?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    });
  }, [focusedLineKey]);

  const toggleLine = (lineKey: string) => {
    setExpandedLineKeys((previous) => {
      const next = new Set(previous);
      if (next.has(lineKey)) next.delete(lineKey);
      else next.add(lineKey);
      return next;
    });
  };

  // What each service billed before it was switched to per unit, so switching
  // back simulates as if it had never been switched. Reset all clears it, and so
  // does a new scenario: the workspace keeps `pristineLines` identical until then.
  const bundleTermsRef = useRef(new Map<string, BundleTerms>());
  useEffect(() => {
    bundleTermsRef.current.clear();
  }, [pristineLines]);
  const termsKey = (lineKey: string, service: ScenarioLineService) =>
    `${lineKey}:${service.configuration_id ?? service.service_id}`;
  const savedFixedService = (lineKey: string, service: ScenarioLineService) =>
    pristineLines
      .find((line) => line.key === lineKey)
      ?.services.find(
        (candidate) =>
          candidate.configuration.configuration_type === "Fixed" &&
          (service.configuration_id
            ? candidate.configuration_id === service.configuration_id
            : candidate.service_id === service.service_id),
      );

  const bundleTerms = (lineKey: string, service: ScenarioLineService): BundleTerms => {
    const remembered = bundleTermsRef.current.get(termsKey(lineKey, service));
    if (remembered) return structuredClone(remembered);
    const saved = savedFixedService(lineKey, service);
    if (saved && !isUnitService(saved)) return structuredClone(saved);
    // No bundle terms ever existed: a plain member following the catalog.
    const quantity = Math.max(1, saved?.quantity ?? 1);
    return {
      configuration: defaultConfiguration("Fixed"),
      quantity,
      configuration_quantity: quantity,
    };
  };

  const setPricingBasis = (
    lineKey: string,
    serviceIndex: number,
    basis: "bundle" | "unit",
  ) => {
    updateLine(lineKey, (draft) => {
      const service = draft.services[serviceIndex];
      const configuration = service.configuration;
      if (configuration.configuration_type !== "Fixed") return;
      if (basis === "bundle") {
        const terms = bundleTerms(lineKey, service);
        service.configuration = terms.configuration;
        leaveUnitPricing(service, terms);
        return;
      }
      bundleTermsRef.current.set(
        termsKey(lineKey, service),
        structuredClone({
          configuration,
          quantity: service.quantity,
          configuration_quantity: service.configuration_quantity,
        }),
      );
      const saved = savedFixedService(lineKey, service);
      if (saved && isUnitService(saved)) {
        draft.services[serviceIndex] = structuredClone(saved);
        return;
      }
      // A share is a slice of the line fee, never a price per unit.
      const ownRate =
        configuration.base_rate_basis === "share" ? null : configuration.base_rate;
      service.configuration = {
        ...configuration,
        pricing_basis: "unit",
        base_rate_basis: "per_unit",
        base_rate: ownRate ?? service.default_rate,
      };
    });
  };

  const updateLine = (
    lineKey: string,
    update: (line: ScenarioLine) => void,
  ) => {
    const next = structuredClone(lines);
    const line = next.find((candidate) => candidate.key === lineKey);
    if (!line) return;
    update(line);
    onLinesChange(next);
  };

  const addLine = () => {
    const index = lines.length + 1;
    onLinesChange([
      ...lines,
      {
        key: `scenario-${Date.now()}-${index}`,
        origin_contract_line_id: null,
        contract_line_name: t("contractSimulator.scenario.newLineName", {
          defaultValue: "Scenario line {{number}}",
          number: index,
        }).replace("{{number}}", String(index)),
        contract_line_type: "Fixed",
        billing_frequency: "monthly",
        billing_timing: "advance",
        cadence_owner: "contract",
        custom_rate: null,
        enable_proration: false,
        location_id: null,
        enable_overtime: false,
        overtime_threshold: null,
        overtime_rate: null,
        services: [],
      },
    ]);
  };

  const addService = (lineKey: string, catalogId: string) => {
    const catalog = availableServices.find(
      (service) => service.service_id === catalogId,
    );
    const line = lines.find((candidate) => candidate.key === lineKey);
    if (!catalog || !line) return;
    const configType =
      catalog.item_kind === "product" ? "Fixed" : line.contract_line_type;
    updateLine(lineKey, (draft) => {
      if (
        draft.services.some(
          (service) =>
            service.service_id === catalogId &&
            service.configuration.configuration_type !== "Bucket",
        )
      )
        return;
      draft.services.push({
        configuration_id: `scenario-config-${Date.now()}`,
        service_id: catalog.service_id,
        service_name: catalog.service_name,
        quantity: 1,
        custom_rate: null,
        default_rate: catalog.currency_rate,
        legacy_default_rate: catalog.legacy_default_rate,
        service_quantity: 1,
        service_custom_rate: null,
        configuration_quantity: 1,
        configuration_custom_rate: null,
        tax_rate_id: catalog.tax_rate_id,
        item_kind: catalog.item_kind,
        is_license: catalog.is_license,
        ...(configType === "Bucket" ? { bucket_membership_only: true } : {}),
        unit_code: catalog.unit_code,
        unit_of_measure: catalog.unit_of_measure,
        configuration: defaultConfiguration(configType),
      });
    });
  };

  return (
    <section className="overflow-hidden rounded-xl border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))]">
      {poolEditError && (
        <Alert variant="destructive">
          <AlertDescription>
            {t("contractSimulator.scenario.poolEditChanged", {
              defaultValue: "The selected service’s pool changed. Open the pool editor again.",
            })}
          </AlertDescription>
        </Alert>
      )}
      {editingPool && poolLine && poolEditor && (
        <PoolTermsEditor
          key={editingPool.pool_id}
          pool={editingPool}
          isUsage={poolLine.contract_line_type === "Usage"}
          currencyCode={currencyCode}
          onClose={() => setPoolEditor(null)}
          onApply={(terms) => {
            const next = updateLineOwnedPool(poolLine, poolEditor.serviceId, poolEditor.poolId, terms);
            setPoolEditor(null);
            if (!next) {
              setPoolEditError(true);
              return;
            }
            onLinesChange(lines.map((line) => line === poolLine ? next : line));
          }}
        />
      )}
      <div className="flex items-center gap-toolbar border-b border-[rgb(var(--color-border-200))] px-tile-x py-tile-y">
        <h3 className="text-sm font-semibold text-[rgb(var(--color-text-900))]">
          {t("contractSimulator.scenario.title", {
            defaultValue: "Contract changes",
          })}
        </h3>
        <span className="text-xs text-[rgb(var(--color-text-400))]">
          {t("contractSimulator.scenario.lineCount", {
            defaultValue: "{{count}} lines",
            count: lines.length,
          })}
        </span>
        <CreateButton
          id="add-scenario-line-button"
          variant="outline"
          size="xs"
          onClick={addLine}
          label={t("contractSimulator.scenario.addLine", { defaultValue: "Add line" })}
        />
        <Button
          id="reset-scenario-button"
          variant="ghost"
          size="xs"
          className="ml-auto"
          onClick={() => {
            bundleTermsRef.current.clear();
            onResetAll();
          }}
          disabled={!hasModifications}
        >
          {t("contractSimulator.scenario.resetAll", {
            defaultValue: "Reset all",
          })}
        </Button>
      </div>

      <div className="space-y-field p-inset">
        {lines.map((line) => {
          const modified = modifiedLineKeys.has(line.key);
          const expanded = expandedLineKeys.has(line.key);
          const pristine = pristineLines.find(
            (candidate) => candidate.key === line.key,
          );
          const inactiveBadge = line.is_active === false && (
            <Badge
              variant="default-muted"
              className="shrink-0 text-xs"
              data-testid={`scenario-line-inactive-${line.key}`}
            >
              {t("contractLines.inactive", { defaultValue: "Inactive" })}
            </Badge>
          );
          return (
            <div
              key={line.key}
              id={`scenario-line-${line.key}`}
              className={cn(
                "rounded-lg border p-inset",
                modified
                  ? "border-[rgb(var(--color-primary-300))] bg-[rgb(var(--color-primary-50))] dark:bg-[rgb(var(--color-primary-400)/0.10)]"
                  : "border-[rgb(var(--color-border-200))]",
              )}
            >
              {!expanded && (
                <Button
                  id={`simulator-line-expand-${line.key}`}
                  aria-expanded={false}
                  onClick={() => toggleLine(line.key)}
                  variant="ghost"
                  size="row"
                  className="items-start bg-[rgb(var(--color-background))] font-normal"
                >
                  <ChevronRight className="mt-title h-4 w-4 shrink-0 text-[rgb(var(--color-text-500))]" />
                  <span className="min-w-0 flex-1">
                    <span className="block break-words text-xs font-semibold text-[rgb(var(--color-text-800))]">
                      {line.contract_line_name}
                    </span>
                    <span className="mt-title block text-[11px] text-[rgb(var(--color-text-500))]">
                      {t("contractSimulator.scenario.lineSummary", {
                        defaultValue:
                          "{{type}} · {{frequency}} · {{timing}} · {{services}}",
                        type: line.contract_line_type,
                        frequency: formatClientBillingCycleLabel(
                          (line.cadence_owner ?? "client") === "client"
                            ? line.billing_schedule?.billing_cycle ?? clientBillingCycle ?? line.billing_frequency
                            : line.billing_frequency,
                        ),
                        timing:
                          resolveEffectiveBillingTiming(
                            line.contract_line_type,
                            line.billing_timing,
                          ) === "advance"
                            ? t("contractSimulator.scenario.timing.advance", {
                                defaultValue: "Bill in advance",
                              })
                            : !isAdvanceTimingAllowedForLineType(
                                  line.contract_line_type,
                                )
                              ? t(
                                  "contractSimulator.scenario.timing.arrearsOnly",
                                  { defaultValue: "Billed in arrears" },
                                )
                              : t("contractSimulator.scenario.timing.arrears", {
                                  defaultValue: "Bill in arrears",
                                }),
                        services:
                          line.services.length === 1
                            ? t("contractSimulator.scenario.oneService", {
                                defaultValue: "1 service",
                              })
                            : t("contractSimulator.scenario.serviceCount", {
                                defaultValue: "{{count}} services",
                                count: line.services.length,
                              }),
                      })}
                    </span>
                  </span>
                  {inactiveBadge}
                  <span className="shrink-0 text-[11px] font-medium text-[rgb(var(--color-primary-600))]">
                    {t("contractSimulator.scenario.editDetails", {
                      defaultValue: "Edit rules",
                    })}
                  </span>
                </Button>
              )}

              {expanded && (
                <>
                  <div className="flex items-center gap-toolbar">
                    <Button
                      id={`simulator-line-collapse-${line.key}`}
                      aria-expanded={true}
                      aria-label={t(
                        "contractSimulator.scenario.collapseDetailsFor",
                        {
                          defaultValue: "Collapse details for {{line}}",
                          line: line.contract_line_name,
                        },
                      )}
                      onClick={() => toggleLine(line.key)}
                      variant="ghost"
                      size="icon-xs"
                    >
                      <ChevronRight className="h-4 w-4 rotate-90" />
                    </Button>
                    <input
                      aria-label={t(
                        "contractSimulator.scenario.fields.lineName",
                        { defaultValue: "Contract line name" },
                      )}
                      value={line.contract_line_name}
                      onChange={(event) =>
                        updateLine(line.key, (draft) => {
                          draft.contract_line_name = event.target.value;
                        })
                      }
                      className={`${fieldClass} min-w-0 flex-1 font-semibold`}
                    />
                    {inactiveBadge}
                    {modified && (
                      <span
                        className="h-1.5 w-1.5 rounded-full bg-[rgb(var(--color-primary-500))]"
                        title={t("contractSimulator.scenario.modified", {
                          defaultValue: "Modified",
                        })}
                      />
                    )}
                    <Button
                      id={`reset-line-${line.key}`}
                      variant="ghost"
                      size="xs"
                      disabled={!modified}
                      onClick={() =>
                        onLinesChange(
                          pristine
                            ? lines.map((candidate) =>
                                candidate.key === line.key
                                  ? structuredClone(pristine)
                                  : candidate,
                              )
                            : lines.filter(
                                (candidate) => candidate.key !== line.key,
                              ),
                        )
                      }
                    >
                      {t("contractSimulator.scenario.resetLine", {
                        defaultValue: "Reset",
                      })}
                    </Button>
                    <Button
                      id={`remove-line-${line.key}`}
                      variant="ghost"
                      size="xs"
                      onClick={() =>
                        onLinesChange(
                          lines.filter(
                            (candidate) => candidate.key !== line.key,
                          ),
                        )
                      }
                    >
                      {t("contractSimulator.scenario.removeLine", {
                        defaultValue: "Remove",
                      })}
                    </Button>
                  </div>
                  <div className="mt-head grid grid-cols-2 gap-fact">
                    <label className={fieldLabelClass}>
                      {t("contractSimulator.scenario.fields.lineType", {
                        defaultValue: "Line type",
                      })}
                      <select
                        aria-label={t(
                          "contractSimulator.scenario.fields.lineType",
                          {
                            defaultValue: "Line type",
                          },
                        )}
                        className={fieldClass}
                        value={line.contract_line_type}
                        onChange={(event) =>
                          updateLine(line.key, (draft) => {
                            const type = event.target
                              .value as ScenarioLine["contract_line_type"];
                            draft.contract_line_type = type;
                            draft.billing_timing = resolveEffectiveBillingTiming(
                              type,
                              draft.billing_timing,
                            );
                            draft.services = draft.services.map((service) => {
                              if (
                                service.item_kind === "product" ||
                                service.configuration.configuration_type ===
                                  "Bucket"
                              )
                                return service;
                              if (isUnitService(service)) {
                                leaveUnitPricing(service, bundleTerms(line.key, service));
                              }
                              return {
                                ...service,
                                configuration: defaultConfiguration(type),
                              };
                            });
                          })
                        }
                      >
                        <option value="Fixed">
                          {t("contractSimulator.scenario.types.fixed", {
                            defaultValue: "Fixed",
                          })}
                        </option>
                        <option value="Hourly">
                          {t("contractSimulator.scenario.types.hourly", {
                            defaultValue: "Hourly",
                          })}
                        </option>
                        <option value="Usage">
                          {t("contractSimulator.scenario.types.usage", {
                            defaultValue: "Usage",
                          })}
                        </option>
                        {line.contract_line_type === "Bucket" && (
                          <option value="Bucket" disabled>{t("contractSimulator.invoiceDetail.chargeTypes.bucket", { defaultValue: "Bucket" })}</option>
                        )}
                      </select>
                    </label>
                    {resolveCadenceOwner(line.cadence_owner) === "client" ? (
                      // The simulation bills this line once per CLIENT billing
                      // period and never reads its frequency, so the panel
                      // states the cycle and points at the control that does
                      // let a frequency be chosen.
                      <div className={fieldLabelClass}>
                        {t("contractSimulator.scenario.fields.billingFrequency", {
                          defaultValue: "Billing frequency",
                        })}
                        <span
                          className="mt-fact block text-sm text-[rgb(var(--color-text-700))]"
                          data-testid={`scenario-line-client-cycle-${line.key}`}
                        >
                          {line.billing_schedule?.billing_cycle ?? clientBillingCycle
                            ? formatClientBillingCycleLabel((line.billing_schedule?.billing_cycle ?? clientBillingCycle)!)
                            : t("contractSimulator.scenario.cadence.client", {
                                defaultValue: "Use client billing schedule",
                              })}
                        </span>
                        <span className="block font-normal text-[10px] text-[rgb(var(--color-text-500))]">
                          {t("clientCadenceFrequency.pointerCadenceField", {
                            defaultValue:
                              'To bill on a different frequency, set "{{field}}" to "{{option}}".',
                            field: t(
                              "contractSimulator.scenario.fields.cadenceOwner",
                              { defaultValue: "Billing schedule" },
                            ),
                            option: t(
                              "contractSimulator.scenario.cadence.contract",
                              { defaultValue: "Use contract line schedule" },
                            ),
                          })}
                        </span>
                      </div>
                    ) : (
                      <label className={fieldLabelClass}>
                        {t("contractSimulator.scenario.fields.billingFrequency", {
                          defaultValue: "Billing frequency",
                        })}
                        <select
                          aria-label={t(
                            "contractSimulator.scenario.fields.billingFrequency",
                            {
                              defaultValue: "Billing frequency",
                            },
                          )}
                          className={fieldClass}
                          value={line.billing_frequency}
                          onChange={(event) =>
                            updateLine(line.key, (draft) => {
                              draft.billing_frequency = event.target.value;
                            })
                          }
                        >
                          {[
                            "monthly",
                            "quarterly",
                            "semi-annually",
                            "annually",
                          ].map((value) => (
                            <option key={value} value={value}>
                              {t(
                                `contractSimulator.scenario.frequencies.${value}`,
                                {
                                  defaultValue: value,
                                },
                              )}
                            </option>
                          ))}
                        </select>
                      </label>
                    )}
                    {isAdvanceTimingAllowedForLineType(line.contract_line_type) ? (
                      <label className={fieldLabelClass}>
                        {t("contractSimulator.scenario.fields.billingTiming", {
                          defaultValue: "Billing timing",
                        })}
                        <select
                          aria-label={t(
                            "contractSimulator.scenario.fields.billingTiming",
                            {
                              defaultValue: "Billing timing",
                            },
                          )}
                          className={fieldClass}
                          value={line.billing_timing}
                          onChange={(event) =>
                            updateLine(line.key, (draft) => {
                              draft.billing_timing = event.target.value as
                                | "arrears"
                                | "advance";
                            })
                          }
                        >
                          <option value="advance">
                            {t("contractSimulator.scenario.timing.advance", {
                              defaultValue: "Bill in advance",
                            })}
                          </option>
                          <option value="arrears">
                            {t("contractSimulator.scenario.timing.arrears", {
                              defaultValue: "Bill in arrears",
                            })}
                          </option>
                        </select>
                      </label>
                    ) : (
                      <div className={fieldLabelClass}>
                        {t("contractSimulator.scenario.fields.billingTiming", {
                          defaultValue: "Billing timing",
                        })}
                        <span className="mt-fact block text-sm text-[rgb(var(--color-text-700))]">
                          {t("contractSimulator.scenario.timing.arrears", {
                            defaultValue: "Bill in arrears",
                          })}
                        </span>
                      </div>
                    )}
                    <label className={fieldLabelClass}>
                      {t("contractSimulator.scenario.fields.cadenceOwner", {
                        defaultValue: "Billing schedule",
                      })}
                      <select
                        aria-label={t(
                          "contractSimulator.scenario.fields.cadenceOwner",
                          {
                            defaultValue: "Billing schedule",
                          },
                        )}
                        className={fieldClass}
                        value={line.cadence_owner}
                        onChange={(event) =>
                          updateLine(line.key, (draft) => {
                            const owner = event.target.value as
                              | "client"
                              | "contract";
                            draft.cadence_owner = owner;
                            if (owner === "contract" && !isSupportedContractCadenceFrequency(draft.billing_frequency)) {
                              draft.billing_frequency = "monthly";
                            }
                            // Moving onto the client's schedule stores that
                            // cycle, like the contract line editor does, so the
                            // line never carries a frequency the simulation
                            // (and the engine) would ignore.
                            const lineCycle = draft.billing_schedule?.billing_cycle ?? clientBillingCycle;
                            if (owner === "client" && lineCycle) {
                              draft.billing_frequency = lineCycle;
                            }
                          })
                        }
                      >
                        <option value="contract">
                          {t("contractSimulator.scenario.cadence.contract", {
                            defaultValue: "Use contract line schedule",
                          })}
                        </option>
                        <option value="client">
                          {t("contractSimulator.scenario.cadence.client", {
                            defaultValue: "Use client billing schedule",
                          })}
                        </option>
                      </select>
                    </label>
                  </div>
                  <div className="mt-fact flex flex-wrap items-center gap-toolbar text-[11px] text-[rgb(var(--color-text-600))]">
                    <label className="flex items-center gap-toolbar">
                      <Checkbox
                        id={`scenario-proration-${line.key}`}
                        size="sm"
                        checked={line.enable_proration}
                        onChange={(event) =>
                          updateLine(line.key, (draft) => {
                            draft.enable_proration = event.target.checked;
                          })
                        }
                      />
                      {t("contractSimulator.scenario.proration", {
                        defaultValue: "proration",
                      })}
                    </label>
                    {line.contract_line_type === "Hourly" && (
                      <label className="flex items-center gap-toolbar">
                        <Checkbox
                          id={`scenario-overtime-${line.key}`}
                          size="sm"
                          checked={line.enable_overtime}
                          onChange={(event) =>
                            updateLine(line.key, (draft) => {
                              draft.enable_overtime = event.target.checked;
                            })
                          }
                        />
                        {t("contractSimulator.scenario.overtime", {
                          defaultValue: "overtime",
                        })}
                      </label>
                    )}
                    {line.contract_line_type === "Fixed" && (
                      <span className="ml-auto inline-flex items-center gap-toolbar text-[11px]">
                        {t("contractSimulator.scenario.recurringLinePrice", {
                          defaultValue: "Recurring line price",
                        })}
                        <InlineRateEditor
                          id={`edit-rate-${line.key}`}
                          label={t(
                            "contractSimulator.scenario.recurringLinePrice",
                            { defaultValue: "Recurring line price" },
                          )}
                          cents={line.custom_rate}
                          emptyLabel={t(
                            "contractSimulator.scenario.fromServiceRates",
                            { defaultValue: "From service rates" },
                          )}
                          currencyCode={currencyCode}
                          onCommit={(cents) =>
                            onRateChange(line.key, null, null, cents)
                          }
                        />
                      </span>
                    )}
                  </div>
                  {line.contract_line_type === "Hourly" && (
                    <>
                      <div className="mt-fact grid grid-cols-2 gap-field">
                        <label className={fieldLabelClass}>
                          {t(
                            "contractSimulator.scenario.fields.lineMinimumBillableMinutes",
                            {
                              defaultValue: "Line minimum billable minutes",
                            },
                          )}
                          <NumericInput
                            aria-label={t(
                              "contractSimulator.scenario.fields.lineMinimumBillableMinutes",
                              {
                                defaultValue: "Line minimum billable minutes",
                              },
                            )}
                            placeholder={t(
                              "contractSimulator.scenario.placeholders.fromServiceTerms",
                              { defaultValue: "from services" },
                            )}
                            maxDecimals={0}
                            min={0}
                            size="sm"
                            containerClassName="min-w-0"
                            value={line.minimum_billable_time}
                            onChange={(value) =>
                              updateLine(line.key, (draft) => {
                                draft.minimum_billable_time = value ?? null;
                              })}
                          />
                        </label>
                        <label className={fieldLabelClass}>
                          {t(
                            "contractSimulator.scenario.fields.lineRoundUpMinutes",
                            { defaultValue: "Line round up to minutes" },
                          )}
                          <NumericInput
                            aria-label={t(
                              "contractSimulator.scenario.fields.lineRoundUpMinutes",
                              { defaultValue: "Line round up to minutes" },
                            )}
                            placeholder={t(
                              "contractSimulator.scenario.placeholders.fromServiceTerms",
                              { defaultValue: "from services" },
                            )}
                            maxDecimals={0}
                            min={0}
                            size="sm"
                            containerClassName="min-w-0"
                            value={line.round_up_to_nearest}
                            onChange={(value) =>
                              updateLine(line.key, (draft) => {
                                draft.round_up_to_nearest = value ?? null;
                              })}
                          />
                        </label>
                      </div>
                      <p className="mt-fact text-[10px] text-[rgb(var(--color-text-400))]">
                        {t("contractSimulator.scenario.lineHourlyTermsHint", {
                          defaultValue:
                            "These bill the whole line. Leave blank to use each service's own terms; 0 means no minimum or no rounding.",
                        })}
                      </p>
                    </>
                  )}
                  {line.enable_overtime && (
                    <div className="mt-fact grid grid-cols-2 gap-field">
                      <label className={fieldLabelClass}>
                        {t(
                          "contractSimulator.scenario.fields.overtimeThreshold",
                          { defaultValue: "Overtime threshold (hours)" },
                        )}
                        <NumericInput
                          aria-label={t(
                            "contractSimulator.scenario.fields.overtimeThreshold",
                            { defaultValue: "Overtime threshold (hours)" },
                          )}
                          maxDecimals={0}
                          size="sm"
                          containerClassName="min-w-0"
                          value={line.overtime_threshold}
                          onChange={(value) =>
                            updateLine(line.key, (draft) => {
                              draft.overtime_threshold = value ?? null;
                            })}
                        />
                      </label>
                      <label className={fieldLabelClass}>
                        {t("contractSimulator.scenario.fields.overtimeRate", {
                          defaultValue: "Overtime rate per hour",
                        })}
                        <CurrencyInput
                          aria-label={t(
                            "contractSimulator.scenario.fields.overtimeRate",
                            { defaultValue: "Overtime rate per hour" },
                          )}
                          currencyCode={currencyCode}
                          size="sm"
                          containerClassName="min-w-0"
                          value={line.overtime_rate == null ? undefined : line.overtime_rate / 100}
                          onChange={(value) =>
                            updateLine(line.key, (draft) => {
                              draft.overtime_rate = value === undefined ? null : Math.round(value * 100);
                            })}
                        />
                      </label>
                    </div>
                  )}

                  {line.services.map((service, serviceIndex) => {
                    const config = service.configuration;
                    const poolTarget = service.item_kind !== "product"
                      ? lineOwnedPoolEditTarget(line, service.service_id)
                      : null;
                    const shadowedBucket = config.configuration_type === "Bucket" && (
                      poolTarget?.kind === "line-pool" ||
                      poolTarget?.kind === "unsupported" ||
                      (poolTarget?.kind === "service-pool" &&
                        poolTarget.pool.pool_id !== (config.pool_id ?? `${line.key}:${service.service_id}`))
                    );
                    const updateService = (
                      update: (draft: ScenarioLineService) => void,
                    ) =>
                      updateLine(line.key, (draft) => {
                        const edited = draft.services[serviceIndex];
                        update(edited);
                        const editedConfig = edited.configuration;
                        if (config.configuration_type !== "Usage" || editedConfig.configuration_type !== "Usage") return;
                        const changedTiers = JSON.stringify(config.tiers) !== JSON.stringify(editedConfig.tiers);
                        for (const revision of editedConfig.pricing_revisions ?? []) {
                          if (config.minimum_usage !== editedConfig.minimum_usage) delete revision.terms.minimum_usage;
                          if (config.enable_tiered_pricing !== editedConfig.enable_tiered_pricing) delete revision.terms.enable_tiered_pricing;
                          if (config.unit_of_measure !== editedConfig.unit_of_measure) delete revision.terms.unit_of_measure;
                          if (changedTiers) delete revision.terms.tiers;
                        }
                      });
                                    // Per-unit pricing only bills on a Fixed line.
                    const offersPricingBasis =
                      service.item_kind !== "product" &&
                      config.configuration_type === "Fixed" &&
                      line.contract_line_type === "Fixed";
                    const billsPerUnit = offersPricingBasis && isUnitService(service);
                    const rateLabel = billsPerUnit
                      ? tCatalog("fixedConfig.fields.unitRate.label", {
                          defaultValue: "Unit rate",
                        })
                      : service.item_kind === "product"
                        ? t("contractSimulator.scenario.productUnitPrice", {
                            defaultValue: "Unit price",
                          })
                        : config.configuration_type === "Hourly"
                          ? t("contractSimulator.scenario.hourlyRate", {
                              defaultValue: "Hourly rate",
                            })
                          : config.configuration_type === "Usage"
                            ? t("contractSimulator.scenario.usageRate", {
                                defaultValue: "Usage rate",
                              })
                            : config.configuration_type === "Bucket"
                              ? t("contractSimulator.scenario.overageRate", {
                                  defaultValue: "Overage rate",
                                })
                              : t(
                                  "contractSimulator.scenario.serviceBaseRate",
                                  { defaultValue: "Service base rate" },
                                );
                    const fixedServiceRateIsOverridden =
                      service.item_kind !== "product" &&
                      config.configuration_type === "Fixed" &&
                      config.pricing_basis !== "unit" &&
                      line.contract_line_type === "Fixed" &&
                      line.custom_rate !== null;
                    const effective = shownUnitPricing(service, currencyCode);
                    const unitQuantity =
                      effective?.quantity ??
                      service.configuration_quantity ??
                      service.quantity;
                    const shownProductRate = effective
                      ? effective.rateCents
                      : (service.custom_rate ?? service.default_rate);
                    // A legacy Bucket line that owns its pools keeps the inline overage
                    // rate of the pool that covers this service.
                    const lineOwnedPoolRateEditable =
                      config.configuration_type === "Bucket" &&
                      lineOwnedBucketPoolForService(line, service) !== undefined;
                    const editor =
                      fixedServiceRateIsOverridden || (shadowedBucket && !lineOwnedPoolRateEditable) ? null : service.item_kind ===
                        "product" ? (
                        <InlineRateEditor
                          id={`edit-rate-${line.key}-${service.service_id}`}
                          label={rateLabel}
                          cents={shownProductRate}
                          currencyCode={currencyCode}
                          onCommit={(cents) => {
                            if (service.unit_pricing && cents === shownProductRate) return;
                            updateService((draft) => {
                              draft.custom_rate = cents;
                              draft.configuration_custom_rate = cents;
                              if (draft.unit_pricing) draft.unit_pricing.rate_edited = true;
                            });
                          }}
                        />
                      ) : (
                        serviceRateEditor(
                          line,
                          service,
                          currencyCode,
                          onRateChange,
                          rateLabel,
                          {
                            unavailable: t("common.empty.notAvailable", { defaultValue: "N/A" }),
                            varies: t("contractSimulator.scenario.rateVariesByServicePeriod", {
                              defaultValue: "Varies by service period",
                            }),
                          },
                          ratePeriodStarts?.get(line.key),
                        )
                      );
                    return (
                      <div
                        key={`${service.configuration_id ?? service.service_id}:${config.configuration_type}:${serviceIndex}`}
                        className="mt-head border-t border-[rgb(var(--color-border-200))] pt-line"
                      >
                        <div className="flex items-center gap-toolbar">
                          <span className="min-w-0 flex-1 truncate text-[11px] font-medium text-[rgb(var(--color-text-700))]">
                            {service.service_name}
                          </span>
                          <TypeBadge type={config.configuration_type} />
                          <span className="text-[10px] text-[rgb(var(--color-text-400))]">
                            {fixedServiceRateIsOverridden
                              ? t(
                                  "contractSimulator.scenario.rateOverriddenByLine",
                                  {
                                    defaultValue:
                                      "Rate replaced by recurring line price",
                                  },
                                )
                              : service.bucket_membership_only ? null : rateLabel}
                          </span>
                          {!service.bucket_membership_only && editor}
                          <button
                            type="button"
                            className="text-[10px] text-red-600"
                            onClick={() =>
                              updateLine(line.key, (draft) => {
                                draft.services.splice(serviceIndex, 1);
                              })
                            }
                          >
                            {t("contractSimulator.scenario.removeService", {
                              defaultValue: "remove",
                            })}
                          </button>
                        </div>
                        <div
                          className={cn(
                            "mt-fact grid gap-field",
                            // Pricing basis labels are too long to share a row.
                            service.item_kind === "product"
                              ? "grid-cols-2"
                              : "grid-cols-1",
                          )}
                        >
                          <label className={fieldLabelClass}>
                            {t(
                              "contractSimulator.scenario.fields.configurationType",
                              { defaultValue: "Service billing method" },
                            )}
                            <select
                              aria-label={t(
                                "contractSimulator.scenario.fields.configurationType",
                                { defaultValue: "Service billing method" },
                              )}
                              disabled={service.item_kind === "product" || service.bucket_membership_only}
                              className={fieldClass}
                              value={config.configuration_type}
                              onChange={(event) =>
                                updateService((draft) => {
                                  if (isUnitService(draft)) {
                                    leaveUnitPricing(draft, bundleTerms(line.key, draft));
                                  }
                                  draft.configuration = defaultConfiguration(
                                    event.target
                                      .value as ScenarioServiceConfig["configuration_type"],
                                  );
                                })
                              }
                            >
                              <option value="Fixed">
                                {t("contractSimulator.scenario.types.fixed", {
                                  defaultValue: "Fixed",
                                })}
                              </option>
                              <option value="Hourly">
                                {t("contractSimulator.scenario.types.hourly", {
                                  defaultValue: "Hourly",
                                })}
                              </option>
                              <option value="Usage">
                                {t("contractSimulator.scenario.types.usage", {
                                  defaultValue: "Usage",
                                })}
                              </option>
                              <option value="Bucket">
                                {t("contractSimulator.scenario.types.bucket", {
                                  defaultValue: "Bucket overlay",
                                })}
                              </option>
                            </select>
                          </label>
                          {offersPricingBasis && (
                            <div className={fieldLabelClass}>
                              <Label
                                htmlFor={`scenario-pricing-basis-${line.key}-${serviceIndex}`}
                                className="!text-[11px] !leading-normal"
                              >
                                {tCatalog("fixedConfig.pricingBasis.label", {
                                  defaultValue: "How does this service price?",
                                })}
                              </Label>
                              <select
                                id={`scenario-pricing-basis-${line.key}-${serviceIndex}`}
                                className={fieldClass}
                                value={billsPerUnit ? "unit" : "bundle"}
                                onChange={(event) =>
                                  setPricingBasis(
                                    line.key,
                                    serviceIndex,
                                    event.target.value as "bundle" | "unit",
                                  )
                                }
                              >
                                <option value="bundle">
                                  {tCatalog("fixedConfig.pricingBasis.bundle.label", {
                                    defaultValue: "Bundle price",
                                  })}
                                </option>
                                <option value="unit">
                                  {tCatalog("fixedConfig.pricingBasis.unit.label", {
                                    defaultValue: "Recurring seats/units",
                                  })}
                                </option>
                              </select>
                            </div>
                          )}
                          {billsPerUnit && (
                            <div className={fieldLabelClass}>
                              <Label
                                htmlFor={`scenario-unit-quantity-${line.key}-${serviceIndex}`}
                                className="!text-[11px] !leading-normal"
                              >
                                {t("wizardFixed.services.recurringQuantityLabel", {
                                  defaultValue: "Recurring quantity",
                                })}
                              </Label>
                              <NumericInput
                                id={`scenario-unit-quantity-${line.key}-${serviceIndex}`}
                                maxDecimals={0}
                                min={0}
                                size="sm"
                                containerClassName="min-w-0"
                                value={unitQuantity}
                                onChange={(value) => {
                                  // An emptied field changes nothing.
                                  if (value === undefined) return;
                                  const quantity = Math.max(0, value);
                                  if (quantity === unitQuantity) return;
                                  updateService((draft) => {
                                    if (draft.unit_pricing) draft.unit_pricing.quantity_edited = true;
                                    draft.quantity = quantity;
                                    draft.configuration_quantity = quantity;
                                  });
                                }}
                              />
                            </div>
                          )}
                          {service.item_kind === "product" && (
                            <label className="flex flex-col gap-fact text-[11px] text-[rgb(var(--color-text-500))]">
                              {t(
                                "contractSimulator.scenario.fields.serviceQuantity",
                                { defaultValue: "License or product quantity" },
                              )}
                              <NumericInput
                                aria-label={t(
                                  "contractSimulator.scenario.fields.serviceQuantity",
                                  {
                                    defaultValue: "License or product quantity",
                                  },
                                )}
                                maxDecimals={0}
                                min={1}
                                size="sm"
                                containerClassName="min-w-0"
                                value={effective?.quantity ?? service.quantity}
                                onChange={(value) =>
                                  updateService((draft) => {
                                    if (draft.unit_pricing) draft.unit_pricing.quantity_edited = true;
                                    draft.quantity = Math.max(1, value ?? 1);
                                    draft.configuration_quantity = draft.quantity;
                                  })}
                              />
                            </label>
                          )}
                        </div>
                        {billsPerUnit && unitRateCents(service, currencyCode) === null && (
                          <p
                            className="mt-fact text-[10px] text-warning"
                            data-testid={`scenario-no-unit-price-${line.key}-${serviceIndex}`}
                          >
                            {t("wizardFixed.services.noCurrencyPrice", {
                              defaultValue:
                                "No {{currency}} price in the catalog. Enter a unit rate.",
                              currency: currencyCode,
                            })}
                          </p>
                        )}
                        {config.configuration_type === "Hourly" && (
                          <div className="mt-fact grid grid-cols-2 gap-field">
                            <label className={fieldLabelClass}>
                              {t(
                                "contractSimulator.scenario.fields.minimumBillableMinutes",
                                { defaultValue: "Minimum billable minutes" },
                              )}
                              <NumericInput
                                aria-label={t(
                                  "contractSimulator.scenario.fields.minimumBillableMinutes",
                                  { defaultValue: "Minimum billable minutes" },
                                )}
                                maxDecimals={0}
                                min={0}
                                size="sm"
                                containerClassName="min-w-0"
                                value={config.minimum_billable_time || undefined}
                                onChange={(value) =>
                                  updateService((draft) => {
                                    if (draft.configuration.configuration_type === "Hourly")
                                      draft.configuration.minimum_billable_time = value ?? 0;
                                  })}
                              />
                            </label>
                            <label className={fieldLabelClass}>
                              {t(
                                "contractSimulator.scenario.fields.roundUpMinutes",
                                { defaultValue: "Round up to minutes" },
                              )}
                              <NumericInput
                                aria-label={t(
                                  "contractSimulator.scenario.fields.roundUpMinutes",
                                  { defaultValue: "Round up to minutes" },
                                )}
                                maxDecimals={0}
                                min={0}
                                size="sm"
                                containerClassName="min-w-0"
                                value={config.round_up_to_nearest || undefined}
                                onChange={(value) =>
                                  updateService((draft) => {
                                    if (draft.configuration.configuration_type === "Hourly")
                                      draft.configuration.round_up_to_nearest = value ?? 0;
                                  })}
                              />
                            </label>
                          </div>
                        )}
                        {config.configuration_type === "Hourly" &&
                          hourlyMinutesOrNull(line.minimum_billable_time) !==
                            null && (
                            <p className="mt-fact text-[10px] text-[rgb(var(--color-text-400))]">
                              {t(
                                "contractSimulator.scenario.hourlyMinimumOverriddenByLine",
                                {
                                  defaultValue:
                                    "The line's minimum replaces this service's minimum.",
                                },
                              )}
                            </p>
                          )}
                        {config.configuration_type === "Hourly" &&
                          hourlyMinutesOrNull(line.round_up_to_nearest) !==
                            null && (
                            <p className="mt-fact text-[10px] text-[rgb(var(--color-text-400))]">
                              {t(
                                "contractSimulator.scenario.hourlyRoundingOverriddenByLine",
                                {
                                  defaultValue:
                                    "The line's rounding replaces this service's rounding.",
                                },
                              )}
                            </p>
                          )}
                        {config.configuration_type === "Usage" && (
                          <div className="mt-fact space-y-fact">
                            <div className="grid grid-cols-2 gap-field">
                              <label className={fieldLabelClass}>
                                {t(
                                  "contractSimulator.scenario.fields.usageUnit",
                                  { defaultValue: "Usage unit" },
                                )}
                                <UnitOfMeasureInput
                                  id={`scenario-usage-unit-${line.key}-${serviceIndex}`}
                                  value={config.unit_of_measure}
                                  onChange={(unit: string) =>
                                    updateService((draft) => {
                                      if (
                                        draft.configuration
                                          .configuration_type === "Usage"
                                      )
                                        draft.configuration.unit_of_measure =
                                          unit;
                                    })
                                  }
                                />
                              </label>
                              <label className={fieldLabelClass}>
                                {t(
                                  "contractSimulator.scenario.fields.minimumUsage",
                                  { defaultValue: "Minimum usage" },
                                )}
                                <NumericInput
                                  aria-label={t(
                                    "contractSimulator.scenario.fields.minimumUsage",
                                    { defaultValue: "Minimum usage" },
                                  )}
                                  maxDecimals={0}
                                  size="sm"
                                  containerClassName="min-w-0"
                                  value={config.minimum_usage}
                                  onChange={(value) =>
                                    updateService((draft) => {
                                      if (draft.configuration.configuration_type === "Usage")
                                        draft.configuration.minimum_usage = value ?? null;
                                    })}
                                />
                              </label>
                            </div>
                            <label className="flex items-center gap-toolbar text-[10px] text-[rgb(var(--color-text-600))]">
                              <Checkbox
                                id={`scenario-tiered-pricing-${line.key}-${serviceIndex}`}
                                size="sm"
                                checked={config.enable_tiered_pricing}
                                onChange={(event) =>
                                  updateService((draft) => {
                                    if (
                                      draft.configuration.configuration_type ===
                                      "Usage"
                                    )
                                      draft.configuration.enable_tiered_pricing =
                                        event.target.checked;
                                  })
                                }
                              />
                              {t("contractSimulator.scenario.tieredPricing", {
                                defaultValue: "tiered pricing",
                              })}
                            </label>
                            {config.tiers.map((tier, tierIndex) => (
                              <div key={tierIndex}>
                                <div className="mb-title grid grid-cols-[1fr_1fr_1fr_auto] gap-fact text-[9px] text-[rgb(var(--color-text-400))]">
                                  <span>{t("contractSimulator.scenario.columns.minimum", {
                                    defaultValue: "Minimum",
                                  })}</span>
                                  <span>{t("contractSimulator.scenario.columns.maximum", {
                                    defaultValue: "Maximum",
                                  })}</span>
                                  <span>{t("contractSimulator.scenario.columns.rate", { defaultValue: "Rate" })}</span>
                                  <span className="w-3" />
                                </div>
                                <div className="grid grid-cols-[1fr_1fr_1fr_auto] gap-fact">
                                  <NumericInput
                                    aria-label={t(
                                      "contractSimulator.scenario.fields.tierMinimum",
                                      { defaultValue: "Tier minimum" },
                                    )}
                                    maxDecimals={0}
                                    size="sm"
                                    containerClassName="min-w-0"
                                    value={tier.min_quantity}
                                    onChange={(value) =>
                                      updateService((draft) => {
                                        if (draft.configuration.configuration_type === "Usage")
                                          draft.configuration.tiers[tierIndex].min_quantity = value ?? 0;
                                      })}
                                  />
                                  <NumericInput
                                    aria-label={t(
                                      "contractSimulator.scenario.fields.tierMaximum",
                                      { defaultValue: "Tier maximum" },
                                    )}
                                    maxDecimals={0}
                                    size="sm"
                                    containerClassName="min-w-0"
                                    value={tier.max_quantity}
                                    onChange={(value) =>
                                      updateService((draft) => {
                                        if (draft.configuration.configuration_type === "Usage")
                                          draft.configuration.tiers[tierIndex].max_quantity = value ?? null;
                                      })}
                                  />
                                  <CurrencyInput
                                    aria-label={t(
                                      "contractSimulator.scenario.fields.tierRate",
                                      { defaultValue: "Tier rate" },
                                    )}
                                    currencyCode={currencyCode}
                                    size="sm"
                                    containerClassName="min-w-0"
                                    value={tier.rate / 100}
                                    onChange={(value) =>
                                      updateService((draft) => {
                                        if (draft.configuration.configuration_type === "Usage")
                                          draft.configuration.tiers[tierIndex].rate = Math.round((value ?? 0) * 100);
                                      })}
                                  />
                                  <button
                                    type="button"
                                    aria-label={t(
                                      "contractSimulator.scenario.removeTier",
                                      { defaultValue: "Remove tier" },
                                    )}
                                    onClick={() =>
                                      updateService((draft) => {
                                        if (
                                          draft.configuration
                                            .configuration_type === "Usage"
                                        )
                                          draft.configuration.tiers.splice(
                                            tierIndex,
                                            1,
                                          );
                                      })
                                    }
                                  >
                                    ×
                                  </button>
                                </div>
                              </div>
                            ))}
                            <CreateButton
                              id={`simulator-add-tier-${service.configuration_id}`}
                              variant="link"
                              className="text-[10px]"
                              onClick={() =>
                                updateService((draft) => {
                                  if (
                                    draft.configuration.configuration_type ===
                                    "Usage"
                                  )
                                    draft.configuration.tiers.push({
                                      min_quantity: 1,
                                      max_quantity: null,
                                      rate: 0,
                                    });
                                })
                              }
                              label={t("contractSimulator.scenario.addTier", {
                                defaultValue: "Add tier",
                              })}
                            />
                          </div>
                        )}
                        {config.configuration_type === "Bucket" && !service.bucket_membership_only &&
                          lineOwnedBucketPools(line) === undefined && !shadowedBucket && (
                          <div className="mt-fact grid grid-cols-2 gap-field">
                            <label className={fieldLabelClass}>
                              {t(
                                line.contract_line_type === "Usage"
                                  ? "contractSimulator.scenario.fields.includedUnits"
                                  : "contractSimulator.scenario.fields.includedHours",
                                {
                                  defaultValue:
                                    line.contract_line_type === "Usage"
                                      ? "Included units"
                                      : "Included hours",
                                },
                              )}
                              <NumericInput
                                aria-label={t(
                                  "contractSimulator.scenario.fields.bucketQuantity",
                                  { defaultValue: "Included bucket quantity" },
                                )}
                                maxDecimals={line.contract_line_type === "Usage" ? 0 : 2}
                                size="sm"
                                containerClassName="min-w-0"
                                value={line.contract_line_type === "Usage" ? config.total_minutes : config.total_minutes / 60}
                                onChange={(value) =>
                                  updateService((draft) => {
                                    if (draft.configuration.configuration_type === "Bucket")
                                      draft.configuration.total_minutes = (value ?? 0) * (line.contract_line_type === "Usage" ? 1 : 60);
                                  })}
                              />
                            </label>
                            <label className="flex items-center gap-toolbar text-[10px] text-[rgb(var(--color-text-600))]">
                              <Checkbox
                                id={`scenario-rollover-${line.key}-${serviceIndex}`}
                                size="sm"
                                checked={config.allow_rollover}
                                onChange={(event) =>
                                  updateService((draft) => {
                                    if (
                                      draft.configuration.configuration_type ===
                                      "Bucket"
                                    )
                                      draft.configuration.allow_rollover =
                                        event.target.checked;
                                  })
                                }
                              />
                              {t("contractSimulator.scenario.rollover", {
                                defaultValue: "rollover",
                              })}
                            </label>
                          </div>
                        )}
                        {poolTarget?.kind === "line-pool" && (
                          <Button
                            id={`edit-scenario-pool-${line.key}-${serviceIndex}`}
                            type="button"
                            variant="ghost"
                            size="xs"
                            onClick={() => {
                              setPoolEditError(false);
                              setPoolEditor({ lineKey: line.key, serviceId: service.service_id, poolId: poolTarget.pool.pool_id });
                            }}
                          >
                            {t("contractSimulator.scenario.editPool", { defaultValue: "Edit included pool" })}
                          </Button>
                        )}
                        {(poolTarget?.kind === "unsupported" ||
                          (shadowedBucket && poolTarget?.kind === "service-pool") ||
                          (poolTarget?.kind === "service-pool" && !line.services.some((candidate) =>
                            candidate.service_id === service.service_id &&
                            candidate.configuration.configuration_type === "Bucket"
                          ))) && (
                          <p className="text-xs text-[rgb(var(--color-text-600))]">
                            {t("contractSimulator.scenario.poolEditUnavailable", {
                              defaultValue: "This service’s pool can’t be edited here. Check its pool configuration.",
                            })}
                          </p>
                        )}
                        {config.configuration_type !== "Bucket" && poolTarget?.kind === "unpooled" && (
                          <CreateButton
                            id={`simulator-add-included-${service.configuration_id}`}
                            variant="link"
                            className="mt-fact text-[10px]"
                            onClick={() =>
                              updateLine(line.key, (draft) => {
                                draft.services.push({
                                  ...structuredClone(service),
                                  configuration_id: `scenario-bucket-${Date.now()}`,
                                  configuration:
                                    defaultConfiguration("Bucket"),
                                });
                              })
                            }
                            label={line.contract_line_type === "Usage"
                              ? t(
                                  "contractSimulator.scenario.addIncludedUnits",
                                  { defaultValue: "Add included units" },
                                )
                              : t(
                                  "contractSimulator.scenario.addIncludedHours",
                                  { defaultValue: "Add included hours" },
                                )}
                          />
                        )}
                      </div>
                    );
                  })}

                  <select
                    id={`add-service-${line.key}`}
                    aria-label={t(
                      "contractSimulator.scenario.addCatalogService",
                      { defaultValue: "Add catalog service" },
                    )}
                    className={`${fieldClass} mt-head w-full`}
                    value=""
                    onChange={(event) => {
                      addService(line.key, event.target.value);
                      event.currentTarget.value = "";
                    }}
                  >
                    <option value="">
                      {t("contractSimulator.scenario.addCatalogServiceOption", {
                        defaultValue: "Add catalog service…",
                      })}
                    </option>
                    {availableServices.map((service) => (
                      <option
                        key={service.service_id}
                        value={service.service_id}
                      >
                        {service.service_name}
                        {service.is_license
                          ? t("contractSimulator.scenario.licenseSuffix", {
                              defaultValue: " · license",
                            })
                          : ""}
                      </option>
                    ))}
                  </select>
                </>
              )}
            </div>
          );
        })}
      </div>

      <details className="border-t border-[rgb(var(--color-border-200))]">
        <summary className="cursor-pointer px-tile-x py-list-row text-xs font-semibold text-[rgb(var(--color-text-700))]">
          {t("contractSimulator.scenario.advancedChanges", {
            defaultValue: "Advanced contract changes",
          })}
          <span className="ml-toolbar font-normal text-[rgb(var(--color-text-400))]">
            {t("contractSimulator.scenario.advancedSummary", {
              defaultValue:
                "{{schedules}} schedules · {{discounts}} discounts · {{adjustments}} adjustments",
              schedules: pricingSchedules.length,
              discounts: discounts.length,
              adjustments: adjustments.length,
            })}
          </span>
        </summary>
        <div>
          <div className="border-t border-[rgb(var(--color-border-200))] p-tile">
            <div className="flex items-center justify-between text-xs font-semibold text-[rgb(var(--color-text-700))]">
              {t("contractSimulator.scenario.pricingSchedules", {
                defaultValue: "Pricing schedules",
              })}
              <select
                aria-label={t("pricingSchedules.dialog.fields.appliesTo", { defaultValue: "Applies to" })}
                className={fieldClass}
                value={selectedScheduleLineKey}
                onChange={(event) => setNewScheduleLineKey(event.target.value)}
              >
                <option value="" disabled>{t("pricingSchedules.dialog.fields.appliesToPlaceholder", { defaultValue: "Select a fixed-fee line" })}</option>
                {eligibleScheduleLines.map((line) => <option key={line.key} value={line.key}>{line.contract_line_name}</option>)}
              </select>
              <CreateButton
                id="simulator-add-schedule"
                variant="link"
                disabled={!selectedScheduleLineKey}
                className="text-[10px]"
                onClick={() => selectedScheduleLineKey &&
                  onPricingSchedulesChange([
                    ...pricingSchedules,
                    {
                      contract_line_key: selectedScheduleLineKey,
                      effective_date: `${toCalendarDateString(new Date())}T00:00:00Z`,
                      end_date: null,
                      custom_rate: null,
                    },
                  ])
                }
                label={t("contractSimulator.scenario.addSchedule", {
                  defaultValue: "Add schedule",
                })}
              />
            </div>
            {eligibleScheduleLines.length === 0 && <p className="mt-help text-xs">
              {t("pricingSchedules.dialog.empty.noEligibleLines", { defaultValue: "This contract has no fixed-fee line, so a pricing schedule has nothing to reprice." })}
            </p>}
            {hasUnitPricedLines && <p className="mt-fact text-xs">
              {t("pricingSchedules.dialog.notices.unitPricedExcluded", { defaultValue: "Lines that bill per unit are not listed: a pricing schedule never changes a per-unit price. Change the unit price on the line instead." })}
            </p>}
            {pricingSchedules.length > 0 && (
              <div className="mt-fact grid grid-cols-[1fr_1fr_1fr_auto] gap-fact text-[9px] text-[rgb(var(--color-text-400))]">
                <span>{t("pricingSchedules.list.columns.effectiveDate", { defaultValue: "Effective date" })}</span>
                <span>{t("pricingSchedules.list.columns.endDate", { defaultValue: "End date" })}</span>
                <span>{t("pricingSchedules.dialog.fields.lineFee", { defaultValue: "Fee per billing period" })}</span>
                <span className="w-3" />
              </div>
            )}
            {pricingSchedules.map((schedule, index) => (
              <div
                key={index}
                className="mt-fact grid grid-cols-[1fr_1fr_1fr_auto] gap-fact"
              >
                <div className="col-span-4">
                  <select
                    aria-label={t("pricingSchedules.list.columns.appliesTo", { defaultValue: "Applies to" })}
                    className={fieldClass}
                    value={schedule.contract_line_key ?? ""}
                    onChange={(event) => onPricingSchedulesChange(pricingSchedules.map((candidate, candidateIndex) =>
                      candidateIndex === index ? { ...candidate, contract_line_key: event.target.value } : candidate,
                    ))}
                  >
                    {!schedule.contract_line_key && <option value="" disabled>{t("pricingSchedules.list.values.wholeContract", { defaultValue: "Whole contract" })}</option>}
                    {schedule.contract_line_key && !eligibleScheduleLines.some((line) => line.key === schedule.contract_line_key) && (
                      <option value={schedule.contract_line_key} disabled>{lines.find((line) => line.key === schedule.contract_line_key)?.contract_line_name ?? schedule.contract_line_key}</option>
                    )}
                    {eligibleScheduleLines.map((line) => <option key={line.key} value={line.key}>{line.contract_line_name}</option>)}
                  </select>
                  {!schedule.contract_line_key && <p role="status" className="mt-help text-xs text-warning">
                    {activeScheduleLineCount > 1 && schedule.custom_rate != null
                      ? t("pricingSchedules.dialog.notices.wholeContractEffect", {
                          defaultValue: "Whole contract: fallback fee of {{amount}} per active fixed-fee line per billing period ({{count}} lines). Line-specific schedules take precedence.",
                          count: activeScheduleLineCount,
                          amount: money(schedule.custom_rate, currencyCode),
                        })
                      : t("pricingSchedules.dialog.notices.wholeContract", { defaultValue: "Whole contract: fallback schedule for active fixed-fee lines. Line-specific schedules take precedence." })}
                  </p>}
                  {schedule.contract_line_key && <p className="mt-fact text-xs">
                    {t("pricingSchedules.dialog.fields.lineFeeHelpMixed", { defaultValue: "Replaces the bundle fee of this line in every billing period the schedule covers. Members priced per unit keep their own unit price." })}
                  </p>}
                </div>
                <DatePicker
                  label={t(
                    "contractSimulator.scenario.fields.scheduleEffectiveDate",
                    { defaultValue: "Schedule effective date" },
                  )}
                  className="min-w-0"
                  value={dateFromString(schedule.effective_date.slice(0, 10))}
                  onChange={(date) =>
                    onPricingSchedulesChange(
                      pricingSchedules.map((candidate, candidateIndex) =>
                        candidateIndex === index
                          ? {
                              ...candidate,
                              effective_date: `${dateToString(date)}T00:00:00Z`,
                            }
                          : candidate,
                      ),
                    )
                  }
                />
                <DatePicker
                  label={t(
                    "contractSimulator.scenario.fields.scheduleEndDate",
                    { defaultValue: "Schedule end date" },
                  )}
                  clearable
                  className="min-w-0"
                  value={dateFromString(schedule.end_date?.slice(0, 10))}
                  onChange={(date) =>
                    onPricingSchedulesChange(
                      pricingSchedules.map((candidate, candidateIndex) =>
                        candidateIndex === index
                          ? {
                              ...candidate,
                              end_date: date
                                ? `${dateToString(date)}T00:00:00Z`
                                : null,
                            }
                          : candidate,
                      ),
                    )
                  }
                />
                <CurrencyInput
                  aria-label={t(
                    "contractSimulator.scenario.fields.scheduleRate",
                    {
                      defaultValue: "Schedule rate",
                    },
                  )}
                  currencyCode={currencyCode}
                  size="sm"
                  containerClassName="min-w-0"
                  value={schedule.custom_rate == null ? undefined : schedule.custom_rate / scheduleRateFactor}
                  onChange={(value) =>
                    onPricingSchedulesChange(
                      pricingSchedules.map((candidate, candidateIndex) =>
                        candidateIndex === index
                          ? { ...candidate, custom_rate: value === undefined ? null : Math.round(value * scheduleRateFactor) }
                          : candidate,
                      ),
                    )}
                />
                <button
                  type="button"
                  aria-label={t("contractSimulator.scenario.removeSchedule", {
                    defaultValue: "Remove pricing schedule",
                  })}
                  onClick={() =>
                    onPricingSchedulesChange(
                      pricingSchedules.filter(
                        (_, candidateIndex) => candidateIndex !== index,
                      ),
                    )
                  }
                >
                  ×
                </button>
              </div>
            ))}
          </div>

          <div className="border-t border-[rgb(var(--color-border-200))] p-tile">
            <div className="flex items-center justify-between text-xs font-semibold text-[rgb(var(--color-text-700))]">
              {t("contractSimulator.scenario.discounts", {
                defaultValue: "Discounts",
              })}
              <CreateButton
                id="simulator-add-discount"
                variant="link"
                className="text-[10px]"
                onClick={() =>
                  onDiscountsChange([
                    ...discounts,
                    {
                      discount_id: `scenario-discount-${Date.now()}`,
                      discount_name: t(
                        "contractSimulator.scenario.newDiscountName",
                        {
                          defaultValue: "Scenario discount",
                        },
                      ),
                      discount_type: "percentage",
                      value: 0.1,
                      start_date: `${new Date().toISOString().slice(0, 10)}T00:00:00Z`,
                      end_date: null,
                      contract_line_keys: lines.map((line) => line.key),
                    },
                  ])
                }
                label={t("contractSimulator.scenario.addDiscount", {
                  defaultValue: "Add discount",
                })}
              />
            </div>
            {discounts.length > 0 && (
              <div className="mt-help grid grid-cols-[1.4fr_0.8fr_0.8fr_1fr_auto] gap-fact text-[9px] text-[rgb(var(--color-text-400))]">
                <span>{t("contractSimulator.scenario.columns.name", { defaultValue: "Name" })}</span>
                <span>{t("contractSimulator.scenario.columns.type", { defaultValue: "Type" })}</span>
                <span>{t("contractSimulator.scenario.columns.value", { defaultValue: "Value" })}</span>
                <span>{t("contractSimulator.scenario.columns.appliesTo", { defaultValue: "Applies to" })}</span>
                <span className="w-3" />
              </div>
            )}
            {discounts.map((discount, index) => (
              <div
                key={discount.discount_id}
                className="mt-fact grid grid-cols-[1.4fr_0.8fr_0.8fr_1fr_auto] gap-fact"
              >
                <input
                  aria-label={t(
                    "contractSimulator.scenario.fields.discountName",
                    {
                      defaultValue: "Discount name",
                    },
                  )}
                  className={fieldClass}
                  value={discount.discount_name}
                  onChange={(event) =>
                    onDiscountsChange(
                      discounts.map((candidate, candidateIndex) =>
                        candidateIndex === index
                          ? { ...candidate, discount_name: event.target.value }
                          : candidate,
                      ),
                    )
                  }
                />
                <select
                  aria-label={t(
                    "contractSimulator.scenario.fields.discountType",
                    {
                      defaultValue: "Discount type",
                    },
                  )}
                  className={fieldClass}
                  value={discount.discount_type}
                  onChange={(event) =>
                    onDiscountsChange(
                      discounts.map((candidate, candidateIndex) =>
                        candidateIndex === index
                          ? {
                              ...candidate,
                              discount_type: event.target
                                .value as ScenarioDiscount["discount_type"],
                            }
                          : candidate,
                      ),
                    )
                  }
                >
                  <option value="percentage">
                    {t("contractSimulator.scenario.discountTypes.percentage", {
                      defaultValue: "percent",
                    })}
                  </option>
                  <option value="fixed">
                    {t("contractSimulator.scenario.discountTypes.fixed", {
                      defaultValue: "fixed",
                    })}
                  </option>
                </select>
                {discount.discount_type === "percentage" ? (
                  <NumericInput
                    aria-label={t(
                      "contractSimulator.scenario.fields.discountValue",
                      {
                        defaultValue: "Discount value",
                      },
                    )}
                    size="sm"
                    containerClassName="min-w-0"
                    value={discount.value * 100}
                    onChange={(value) =>
                      onDiscountsChange(
                        discounts.map((candidate, candidateIndex) =>
                          candidateIndex === index
                            ? { ...candidate, value: (value ?? 0) / 100 }
                            : candidate,
                        ),
                      )}
                  />
                ) : (
                  <CurrencyInput
                    aria-label={t(
                      "contractSimulator.scenario.fields.discountValue",
                      {
                        defaultValue: "Discount value",
                      },
                    )}
                    currencyCode={currencyCode}
                    size="sm"
                    containerClassName="min-w-0"
                    value={discount.value / 100}
                    onChange={(value) =>
                      onDiscountsChange(
                        discounts.map((candidate, candidateIndex) =>
                          candidateIndex === index
                            ? { ...candidate, value: Math.round((value ?? 0) * 100) }
                            : candidate,
                        ),
                      )}
                  />
                )}
                <select
                  aria-label={t(
                    "contractSimulator.scenario.fields.discountLine",
                    {
                      defaultValue: "Discount line",
                    },
                  )}
                  className={fieldClass}
                  value={
                    discount.contract_line_keys.length === 1
                      ? discount.contract_line_keys[0]
                      : ""
                  }
                  onChange={(event) =>
                    onDiscountsChange(
                      discounts.map((candidate, candidateIndex) =>
                        candidateIndex === index
                          ? {
                              ...candidate,
                              contract_line_keys: event.target.value
                                ? [event.target.value]
                                : lines.map((line) => line.key),
                              scope: event.target.value ? "line" : "contract",
                              scope_service_id: null,
                            }
                          : candidate,
                      ),
                    )
                  }
                >
                  <option value="">
                    {t("contractSimulator.scenario.allLines", {
                      defaultValue: "all lines",
                    })}
                  </option>
                  {lines.map((line) => (
                    <option key={line.key} value={line.key}>
                      {line.contract_line_name}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  aria-label={t("contractSimulator.scenario.removeDiscount", {
                    defaultValue: "Remove discount",
                  })}
                  onClick={() =>
                    onDiscountsChange(
                      discounts.filter(
                        (_, candidateIndex) => candidateIndex !== index,
                      ),
                    )
                  }
                >
                  ×
                </button>
              </div>
            ))}
          </div>

          <div className="border-t border-[rgb(var(--color-border-200))] p-tile">
            <div className="flex items-center justify-between text-xs font-semibold text-[rgb(var(--color-text-700))]">
              {t("contractSimulator.scenario.adjustments", {
                defaultValue: "Adjustments",
              })}
              <CreateButton
                id="simulator-add-adjustment"
                variant="link"
                className="text-[10px]"
                onClick={() =>
                  onAdjustmentsChange([
                    ...adjustments,
                    {
                      description: t(
                        "contractSimulator.scenario.newAdjustmentName",
                        {
                          defaultValue: "One-time adjustment",
                        },
                      ),
                      amount: 0,
                      one_time: true,
                      period_index: 0,
                    },
                  ])
                }
                label={t("contractSimulator.scenario.addAdjustment", {
                  defaultValue: "Add adjustment",
                })}
              />
            </div>
            {adjustments.length > 0 && (
              <div className="mt-help grid grid-cols-[1.4fr_0.8fr_0.8fr_auto_auto] gap-fact text-[9px] text-[rgb(var(--color-text-400))]">
                <span>{t("contractSimulator.scenario.columns.description", { defaultValue: "Description" })}</span>
                <span>{t("contractSimulator.scenario.columns.amount", { defaultValue: "Amount" })}</span>
                <span>{t("contractSimulator.scenario.columns.billingPeriod", { defaultValue: "Billing period" })}</span>
                <span>{t("contractSimulator.scenario.columns.timing", { defaultValue: "Timing" })}</span>
                <span className="w-3" />
              </div>
            )}
            {adjustments.map((adjustment, index) => (
              <div
                key={index}
                className="mt-fact grid grid-cols-[1.4fr_0.8fr_0.8fr_auto_auto] items-center gap-fact"
              >
                <input
                  aria-label={t(
                    "contractSimulator.scenario.fields.adjustmentDescription",
                    { defaultValue: "Adjustment description" },
                  )}
                  className={fieldClass}
                  value={adjustment.description}
                  onChange={(event) =>
                    onAdjustmentsChange(
                      adjustments.map((candidate, candidateIndex) =>
                        candidateIndex === index
                          ? { ...candidate, description: event.target.value }
                          : candidate,
                      ),
                    )
                  }
                />
                <CurrencyInput
                  aria-label={t(
                    "contractSimulator.scenario.fields.adjustmentAmount",
                    { defaultValue: "Adjustment amount" },
                  )}
                  currencyCode={currencyCode}
                  size="sm"
                  containerClassName="min-w-0"
                  value={adjustment.amount / 100}
                  onChange={(value) =>
                    onAdjustmentsChange(
                      adjustments.map((candidate, candidateIndex) =>
                        candidateIndex === index
                          ? { ...candidate, amount: Math.round((value ?? 0) * 100) }
                          : candidate,
                      ),
                    )}
                />
                <NumericInput
                  aria-label={t(
                    "contractSimulator.scenario.fields.adjustmentPeriod",
                    { defaultValue: "Adjustment period" },
                  )}
                  disabled={!adjustment.one_time}
                  maxDecimals={0}
                  min={1}
                  size="sm"
                  containerClassName="min-w-0"
                  value={(adjustment.period_index ?? 0) + 1}
                  onChange={(value) =>
                    onAdjustmentsChange(
                      adjustments.map((candidate, candidateIndex) =>
                        candidateIndex === index
                          ? { ...candidate, period_index: Math.max(0, (value ?? 1) - 1) }
                          : candidate,
                      ),
                    )}
                />
                <label className="flex items-center gap-toolbar text-[10px]">
                  <Checkbox
                    id={`scenario-adjustment-one-time-${index}`}
                    size="sm"
                    checked={Boolean(adjustment.one_time)}
                    onChange={(event) =>
                      onAdjustmentsChange(
                        adjustments.map((candidate, candidateIndex) =>
                          candidateIndex === index
                            ? {
                                ...candidate,
                                one_time: event.target.checked,
                                period_index: event.target.checked
                                  ? (candidate.period_index ?? 0)
                                  : null,
                              }
                            : candidate,
                        ),
                      )
                    }
                  />
                  {t("contractSimulator.scenario.oneTime", {
                    defaultValue: "one-time",
                  })}
                </label>
                <button
                  type="button"
                  aria-label={t("contractSimulator.scenario.removeAdjustment", {
                    defaultValue: "Remove adjustment",
                  })}
                  onClick={() =>
                    onAdjustmentsChange(
                      adjustments.filter(
                        (_, candidateIndex) => candidateIndex !== index,
                      ),
                    )
                  }
                >
                  ×
                </button>
              </div>
            ))}
          </div>
        </div>
      </details>
    </section>
  );
};

export default ScenarioPanel;
