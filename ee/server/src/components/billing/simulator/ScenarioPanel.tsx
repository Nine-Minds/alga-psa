"use client";

import { isSupportedContractCadenceFrequency } from "@alga-psa/shared/billingClients/clientCadenceFrequencyRule";

import React, { useEffect, useState } from "react";
import { ChevronRight } from "lucide-react";
import { Button } from "@alga-psa/ui/components/Button";
import { Dialog, DialogContent } from "@alga-psa/ui/components/Dialog";
import { Input } from "@alga-psa/ui/components/Input";
import { Checkbox } from "@alga-psa/ui/components/Checkbox";
import { DatePicker } from "@alga-psa/ui/components/DatePicker";
import { UnitOfMeasureInput } from "@alga-psa/ui/components/UnitOfMeasureInput";
import { currencyFractionDigits, toCalendarDateString } from "@alga-psa/core";
import { labelForUnitCode } from "@alga-psa/core/unitOfMeasure";
import { dateFromString, dateToString } from "@alga-psa/ui/lib/dateInput";
import { cn } from "@alga-psa/ui/lib/utils";
import {
  isAdvanceTimingAllowedForLineType,
  resolveEffectiveBillingTiming,
} from "@alga-psa/shared/billingClients/contractLineTimingRule";
import { resolveCadenceOwner } from "@alga-psa/shared/billingClients/recurringTiming";
import { useFormatClientBillingCycleLabel } from "@alga-psa/billing/components/billing-dashboard/contracts/ClientCadenceFrequencyNotice";
import {
  hourlyMinutesOrNull,
  wholeMinutes,
} from "@alga-psa/billing/lib/billing/compute/hourlyTerms";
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
   * The scenario's client billing cycle (`invoice_schedule.billing_cycle`).
   * A line that invoices on the client's schedule is simulated on this cycle,
   * exactly as the engine bills it, so the panel states the cycle instead of
   * offering a frequency the simulation will not use.
   */
  clientBillingCycle?: string | null;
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
    <span
      className={cn(
        "rounded px-1.5 py-px text-[10px] font-semibold lowercase tracking-wide",
        TYPE_BADGE_CLASSES[type] ??
          "bg-[rgb(var(--color-border-100))] text-[rgb(var(--color-text-600))]",
      )}
    >
      {t(`contractSimulator.scenario.types.${type.toLowerCase()}`, {
        defaultValue: type,
      })}
    </span>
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
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState("");

  const commit = () => {
    setEditing(false);
    if (text.trim() === "") {
      onCommit(null);
      return;
    }
    const parsed = Number.parseFloat(text);
    if (!Number.isNaN(parsed)) {
      onCommit(Math.round(parsed * 100));
    }
  };

  if (!editing) {
    return (
      <button
        id={id}
        type="button"
        aria-label={label}
        onClick={() => {
          setText(cents !== null ? (cents / 100).toFixed(2) : "");
          setEditing(true);
        }}
        className="ml-auto rounded border border-dashed border-transparent px-1 py-px font-mono text-xs text-[rgb(var(--color-text-800))] hover:border-[rgb(var(--color-primary-300))] hover:bg-[rgb(var(--color-primary-50))] dark:hover:bg-[rgb(var(--color-primary-400)/0.15)]"
      >
        {cents !== null
          ? formatCurrency(cents / 100, currencyCode)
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
    <span className="ml-auto inline-flex overflow-hidden rounded border border-[rgb(var(--color-primary-500))] bg-[rgb(var(--color-card))]">
      <input
        id={`${id}-input`}
        aria-label={label}
        type="number"
        step="0.01"
        autoFocus
        value={text}
        onChange={(event) => setText(event.target.value)}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === "Enter") commit();
          if (event.key === "Escape") setEditing(false);
        }}
        className="w-20 border-0 bg-transparent px-1 py-px text-right font-mono text-xs text-[rgb(var(--color-text-900))] outline-none"
      />
      {suffix && (
        <span className="border-l border-[rgb(var(--color-border-200))] px-1 py-px text-[10px] text-[rgb(var(--color-text-400))]">
          {suffix.replace("/", "")}
        </span>
      )}
    </span>
  );
};

const serviceRateEditor = (
  line: ScenarioLine,
  service: ScenarioLineService,
  currencyCode: string,
  onRateChange: ScenarioPanelProps["onRateChange"],
  label: string,
): React.ReactNode => {
  const configuration = service.configuration;
  if (configuration.configuration_type === "Hourly") {
    return (
      <InlineRateEditor
        id={`edit-rate-${line.key}-${service.service_id}`}
        label={label}
        cents={
          configuration.hourly_rate ??
          service.custom_rate ??
          service.default_rate
        }
        suffix="/hr"
        currencyCode={currencyCode}
        onCommit={(cents) =>
          onRateChange(line.key, service.service_id, "Hourly", cents)
        }
      />
    );
  }
  if (configuration.configuration_type === "Usage") {
    return (
      <InlineRateEditor
        id={`edit-rate-${line.key}-${service.service_id}`}
        label={label}
        cents={
          configuration.base_rate ?? service.custom_rate ?? service.default_rate
        }
        suffix={`/${configuration.unit_of_measure}`}
        currencyCode={currencyCode}
        onCommit={(cents) =>
          onRateChange(line.key, service.service_id, "Usage", cents)
        }
      />
    );
  }
  if (configuration.configuration_type === "Bucket") {
    return (
      <InlineRateEditor
        id={`edit-rate-${line.key}-${service.service_id}`}
        label={label}
        cents={configuration.overage_rate}
        suffix="/hr"
        currencyCode={currencyCode}
        onCommit={(cents) =>
          onRateChange(line.key, service.service_id, "Bucket", cents)
        }
      />
    );
  }
  return (
    <InlineRateEditor
      id={`edit-rate-${line.key}-${service.service_id}`}
      label={label}
      cents={
        configuration.base_rate ?? service.custom_rate ?? service.default_rate
      }
      currencyCode={currencyCode}
      onCommit={(cents) =>
        onRateChange(line.key, service.service_id, "Fixed", cents)
      }
    />
  );
};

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

/**
 * Wraps a money input with the contract currency symbol. Callers pass the
 * simulator's working currency; the tenant default is never used here.
 */
const CurrencyAdornment: React.FC<{
  currencyCode: string;
  children: React.ReactNode;
}> = ({ currencyCode, children }) => {
  const { symbol } = useCurrencyFormat();
  return (
    <span className="relative min-w-0">
      <span
        data-testid="currency-adornment"
        className="pointer-events-none absolute left-1.5 top-1/2 -translate-y-1/2 text-xs text-[rgb(var(--color-text-400))]"
      >
        {symbol(currencyCode)}
      </span>
      {children}
    </span>
  );
};

const adornedFieldClass = "w-full pl-5";

const fieldClass =
  "min-w-0 rounded border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] px-2 py-1.5 text-xs text-[rgb(var(--color-text-800))]";
const fieldLabelClass =
  "flex min-w-0 flex-col gap-1 text-[11px] font-medium text-[rgb(var(--color-text-500))]";

function PoolTermsEditor({ pool, isUsage, currencyCode, onClose, onApply }: {
  pool: ScenarioPoolTerms & { pool_name: string | null };
  isUsage: boolean;
  currencyCode: string;
  onClose: () => void;
  onApply: (terms: ScenarioPoolTerms) => void;
}) {
  const { t } = useTranslation("msp/contracts");
  const factor = isUsage ? 1 : 60;
  const [quantity, setQuantity] = useState(String(pool.total_minutes / factor));
  const [overage, setOverage] = useState(String(pool.overage_rate / 100));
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
        <div className="flex justify-end gap-2">
          <Button id="cancel-scenario-pool-edit" type="button" variant="outline" onClick={onClose}>
            {t("contractSimulator.scenario.cancelPoolEdit", { defaultValue: "Cancel" })}
          </Button>
          <Button
            id="apply-scenario-pool-edit"
            type="button"
            onClick={() => (document.getElementById(formId) as HTMLFormElement | null)?.requestSubmit()}
          >
            {t("contractSimulator.scenario.applyPoolEdit", { defaultValue: "Apply to simulation" })}
          </Button>
        </div>
      }
    >
      <DialogContent>
        <form
          id={formId}
          className="mt-2 space-y-3"
          onSubmit={(event) => {
            event.preventDefault();
            onApply({
              total_minutes: Math.round(Number(quantity) * factor),
              overage_rate: Math.round(Number(overage) * 100),
              allow_rollover: rollover,
            });
          }}
        >
          <p className="text-sm text-[rgb(var(--color-text-600))]">
            {t("contractSimulator.scenario.sharedPoolHint", {
              defaultValue: "These terms apply to every service in this pool.",
            })}
          </p>
          <Input
            id="scenario-pool-allowance"
            label={isUsage
              ? t("contractSimulator.scenario.fields.includedUnits", { defaultValue: "Included units" })
              : t("contractSimulator.scenario.fields.includedHours", { defaultValue: "Included hours" })}
            type="number"
            min={0}
            max={Number.MAX_SAFE_INTEGER / factor}
            step="any"
            required
            preserveCursor={false}
            value={quantity}
            onChange={(event) => setQuantity(event.target.value)}
          />
          <Input
            id="scenario-pool-overage-rate"
            label={isUsage
              ? t("contractSimulator.scenario.poolOveragePerUnit", { defaultValue: "Overage per unit ({{currency}})", currency: currencyCode })
              : t("contractSimulator.scenario.poolOveragePerHour", { defaultValue: "Overage per hour ({{currency}})", currency: currencyCode })}
            type="number"
            min={0}
            max={Number.MAX_SAFE_INTEGER / 100}
            step={0.01}
            required
            preserveCursor={false}
            value={overage}
            onChange={(event) => setOverage(event.target.value)}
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
        configuration: defaultConfiguration(configType),
      });
    });
  };

  return (
    <section className="overflow-hidden rounded-xl border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))]">
      {poolEditError && (
        <p role="alert" className="p-3 text-sm text-[rgb(var(--badge-error-text))]">
          {t("contractSimulator.scenario.poolEditChanged", {
            defaultValue: "The selected service’s pool changed. Open the pool editor again.",
          })}
        </p>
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
      <div className="flex items-center gap-2 border-b border-[rgb(var(--color-border-200))] px-4 py-3">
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
        <Button
          id="add-scenario-line-button"
          variant="outline"
          size="xs"
          onClick={addLine}
        >
          {t("contractSimulator.scenario.addLine", {
            defaultValue: "Add line",
          })}
        </Button>
        <Button
          id="reset-scenario-button"
          variant="ghost"
          size="xs"
          className="ml-auto"
          onClick={onResetAll}
          disabled={!hasModifications}
        >
          {t("contractSimulator.scenario.resetAll", {
            defaultValue: "Reset all",
          })}
        </Button>
      </div>

      <div className="space-y-2 p-2">
        {lines.map((line) => {
          const modified = modifiedLineKeys.has(line.key);
          const expanded = expandedLineKeys.has(line.key);
          const pristine = pristineLines.find(
            (candidate) => candidate.key === line.key,
          );
          return (
            <div
              key={line.key}
              id={`scenario-line-${line.key}`}
              className={cn(
                "rounded-lg border p-2.5",
                modified
                  ? "border-[rgb(var(--color-primary-300))] bg-[rgb(var(--color-primary-50))] dark:bg-[rgb(var(--color-primary-400)/0.10)]"
                  : "border-[rgb(var(--color-border-200))]",
              )}
            >
              {!expanded && (
                <button
                  type="button"
                  aria-expanded={false}
                  onClick={() => toggleLine(line.key)}
                  className="flex w-full items-start gap-2 rounded-md bg-[rgb(var(--color-background))] px-2.5 py-2 text-left hover:bg-[rgb(var(--color-primary-50))]"
                >
                  <ChevronRight className="mt-0.5 h-4 w-4 shrink-0 text-[rgb(var(--color-text-500))]" />
                  <span className="min-w-0 flex-1">
                    <span className="block break-words text-xs font-semibold text-[rgb(var(--color-text-800))]">
                      {line.contract_line_name}
                    </span>
                    <span className="mt-0.5 block text-[11px] text-[rgb(var(--color-text-500))]">
                      {t("contractSimulator.scenario.lineSummary", {
                        defaultValue:
                          "{{type}} · {{frequency}} · {{timing}} · {{services}}",
                        type: line.contract_line_type,
                        frequency: formatClientBillingCycleLabel(
                          (line.cadence_owner ?? "client") === "client" && clientBillingCycle
                            ? clientBillingCycle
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
                  <span className="shrink-0 text-[11px] font-medium text-[rgb(var(--color-primary-600))]">
                    {t("contractSimulator.scenario.editDetails", {
                      defaultValue: "Edit rules",
                    })}
                  </span>
                </button>
              )}

              {expanded && (
                <>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      aria-expanded={true}
                      aria-label={t(
                        "contractSimulator.scenario.collapseDetailsFor",
                        {
                          defaultValue: "Collapse details for {{line}}",
                          line: line.contract_line_name,
                        },
                      )}
                      onClick={() => toggleLine(line.key)}
                      className="rounded p-1 text-[rgb(var(--color-text-500))] hover:bg-[rgb(var(--color-primary-100))]"
                    >
                      <ChevronRight className="h-4 w-4 rotate-90" />
                    </button>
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
                  <div className="mt-2 grid grid-cols-2 gap-1.5">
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
                            draft.services = draft.services.map((service) =>
                              service.item_kind === "product" ||
                              service.configuration.configuration_type ===
                                "Bucket"
                                ? service
                                : {
                                    ...service,
                                    configuration: defaultConfiguration(type),
                                  },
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
                          className="mt-1 block text-sm text-[rgb(var(--color-text-700))]"
                          data-testid={`scenario-line-client-cycle-${line.key}`}
                        >
                          {clientBillingCycle
                            ? formatClientBillingCycleLabel(clientBillingCycle)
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
                        <span className="mt-1 block text-sm text-[rgb(var(--color-text-700))]">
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
                            if (owner === "client" && clientBillingCycle) {
                              draft.billing_frequency = clientBillingCycle;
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
                  <div className="mt-1.5 flex flex-wrap items-center gap-3 text-[11px] text-[rgb(var(--color-text-600))]">
                    <label>
                      <input
                        type="checkbox"
                        checked={line.enable_proration}
                        onChange={(event) =>
                          updateLine(line.key, (draft) => {
                            draft.enable_proration = event.target.checked;
                          })
                        }
                      />{" "}
                      {t("contractSimulator.scenario.proration", {
                        defaultValue: "proration",
                      })}
                    </label>
                    {line.contract_line_type === "Hourly" && (
                      <label>
                        <input
                          type="checkbox"
                          checked={line.enable_overtime}
                          onChange={(event) =>
                            updateLine(line.key, (draft) => {
                              draft.enable_overtime = event.target.checked;
                            })
                          }
                        />{" "}
                        {t("contractSimulator.scenario.overtime", {
                          defaultValue: "overtime",
                        })}
                      </label>
                    )}
                    {line.contract_line_type === "Fixed" && (
                      <span className="ml-auto inline-flex items-center gap-1 text-[11px]">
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
                      <div className="mt-1.5 grid grid-cols-2 gap-1.5">
                        <label className={fieldLabelClass}>
                          {t(
                            "contractSimulator.scenario.fields.lineMinimumBillableMinutes",
                            {
                              defaultValue: "Line minimum billable minutes",
                            },
                          )}
                          <input
                            aria-label={t(
                              "contractSimulator.scenario.fields.lineMinimumBillableMinutes",
                              {
                                defaultValue: "Line minimum billable minutes",
                              },
                            )}
                            type="number"
                            min={0}
                            className={fieldClass}
                            placeholder={t(
                              "contractSimulator.scenario.placeholders.fromServiceTerms",
                              { defaultValue: "from services" },
                            )}
                            value={line.minimum_billable_time ?? ""}
                            onChange={(event) =>
                              updateLine(line.key, (draft) => {
                                draft.minimum_billable_time =
                                  event.target.value === ""
                                    ? null
                                    : wholeMinutes(event.target.value);
                              })
                            }
                          />
                        </label>
                        <label className={fieldLabelClass}>
                          {t(
                            "contractSimulator.scenario.fields.lineRoundUpMinutes",
                            { defaultValue: "Line round up to minutes" },
                          )}
                          <input
                            aria-label={t(
                              "contractSimulator.scenario.fields.lineRoundUpMinutes",
                              { defaultValue: "Line round up to minutes" },
                            )}
                            type="number"
                            min={0}
                            className={fieldClass}
                            placeholder={t(
                              "contractSimulator.scenario.placeholders.fromServiceTerms",
                              { defaultValue: "from services" },
                            )}
                            value={line.round_up_to_nearest ?? ""}
                            onChange={(event) =>
                              updateLine(line.key, (draft) => {
                                draft.round_up_to_nearest =
                                  event.target.value === ""
                                    ? null
                                    : wholeMinutes(event.target.value);
                              })
                            }
                          />
                        </label>
                      </div>
                      <p className="mt-1 text-[10px] text-[rgb(var(--color-text-400))]">
                        {t("contractSimulator.scenario.lineHourlyTermsHint", {
                          defaultValue:
                            "These bill the whole line. Leave blank to use each service's own terms; 0 means no minimum or no rounding.",
                        })}
                      </p>
                    </>
                  )}
                  {line.enable_overtime && (
                    <div className="mt-1.5 grid grid-cols-2 gap-1.5">
                      <label className={fieldLabelClass}>
                        {t(
                          "contractSimulator.scenario.fields.overtimeThreshold",
                          { defaultValue: "Overtime threshold (hours)" },
                        )}
                        <input
                          aria-label={t(
                            "contractSimulator.scenario.fields.overtimeThreshold",
                            { defaultValue: "Overtime threshold (hours)" },
                          )}
                          type="number"
                          className={fieldClass}
                          placeholder={t(
                            "contractSimulator.scenario.placeholders.thresholdHours",
                            { defaultValue: "threshold hours" },
                          )}
                          value={line.overtime_threshold ?? ""}
                          onChange={(event) =>
                            updateLine(line.key, (draft) => {
                              draft.overtime_threshold =
                                event.target.value === ""
                                  ? null
                                  : Number(event.target.value);
                            })
                          }
                        />
                      </label>
                      <label className={fieldLabelClass}>
                        {t("contractSimulator.scenario.fields.overtimeRate", {
                          defaultValue: "Overtime rate per hour",
                        })}
                        <CurrencyAdornment currencyCode={currencyCode}>
                          <input
                            aria-label={t(
                              "contractSimulator.scenario.fields.overtimeRate",
                              { defaultValue: "Overtime rate per hour" },
                            )}
                            type="number"
                            className={`${fieldClass} ${adornedFieldClass}`}
                            placeholder={t(
                              "contractSimulator.scenario.placeholders.overtimeRate",
                              { defaultValue: "overtime rate per hour" },
                            )}
                            value={
                              line.overtime_rate == null
                                ? ""
                                : line.overtime_rate / 100
                            }
                            onChange={(event) =>
                              updateLine(line.key, (draft) => {
                                draft.overtime_rate =
                                  event.target.value === ""
                                    ? null
                                    : Math.round(
                                        Number(event.target.value) * 100,
                                      );
                              })
                            }
                          />
                        </CurrencyAdornment>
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
                      updateLine(line.key, (draft) =>
                        update(draft.services[serviceIndex]),
                      );
                    const rateLabel =
                      service.item_kind === "product"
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
                      line.contract_line_type === "Fixed" &&
                      line.custom_rate !== null;
                    const editor =
                      fixedServiceRateIsOverridden || shadowedBucket ? null : service.item_kind ===
                        "product" ? (
                        <InlineRateEditor
                          id={`edit-rate-${line.key}-${service.service_id}`}
                          label={rateLabel}
                          cents={service.custom_rate ?? service.default_rate}
                          currencyCode={currencyCode}
                          onCommit={(cents) =>
                            updateService((draft) => {
                              draft.custom_rate = cents;
                              draft.configuration_custom_rate = cents;
                            })
                          }
                        />
                      ) : (
                        serviceRateEditor(
                          line,
                          service,
                          currencyCode,
                          onRateChange,
                          rateLabel,
                        )
                      );
                    return (
                      <div
                        key={`${service.configuration_id ?? service.service_id}:${config.configuration_type}:${serviceIndex}`}
                        className="mt-2 border-t border-[rgb(var(--color-border-200))] pt-2"
                      >
                        <div className="flex items-center gap-1.5">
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
                              : rateLabel}
                          </span>
                          {editor}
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
                            "mt-1.5 grid gap-1.5",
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
                              disabled={service.item_kind === "product"}
                              className={fieldClass}
                              value={config.configuration_type}
                              onChange={(event) =>
                                updateService((draft) => {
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
                          {service.item_kind === "product" && (
                            <label className="flex flex-col gap-1 text-[11px] text-[rgb(var(--color-text-500))]">
                              {t(
                                "contractSimulator.scenario.fields.serviceQuantity",
                                { defaultValue: "License or product quantity" },
                              )}
                              <input
                                aria-label={t(
                                  "contractSimulator.scenario.fields.serviceQuantity",
                                  {
                                    defaultValue: "License or product quantity",
                                  },
                                )}
                                type="number"
                                min="1"
                                className={fieldClass}
                                value={service.quantity}
                                onChange={(event) =>
                                  updateService((draft) => {
                                    draft.quantity = Math.max(
                                      1,
                                      Number(event.target.value) || 1,
                                    );
                                    draft.configuration_quantity =
                                      draft.quantity;
                                  })
                                }
                              />
                            </label>
                          )}
                        </div>
                        {config.configuration_type === "Hourly" && (
                          <div className="mt-1.5 grid grid-cols-2 gap-1.5">
                            <label className={fieldLabelClass}>
                              {t(
                                "contractSimulator.scenario.fields.minimumBillableMinutes",
                                { defaultValue: "Minimum billable minutes" },
                              )}
                              <input
                                aria-label={t(
                                  "contractSimulator.scenario.fields.minimumBillableMinutes",
                                  { defaultValue: "Minimum billable minutes" },
                                )}
                                type="number"
                                className={fieldClass}
                                placeholder={t(
                                  "contractSimulator.scenario.placeholders.minimumMinutes",
                                  { defaultValue: "minimum minutes" },
                                )}
                                value={config.minimum_billable_time}
                                onChange={(event) =>
                                  updateService((draft) => {
                                    if (
                                      draft.configuration.configuration_type ===
                                      "Hourly"
                                    )
                                      draft.configuration.minimum_billable_time =
                                        Number(event.target.value) || 0;
                                  })
                                }
                              />
                            </label>
                            <label className={fieldLabelClass}>
                              {t(
                                "contractSimulator.scenario.fields.roundUpMinutes",
                                { defaultValue: "Round up to minutes" },
                              )}
                              <input
                                aria-label={t(
                                  "contractSimulator.scenario.fields.roundUpMinutes",
                                  { defaultValue: "Round up to minutes" },
                                )}
                                type="number"
                                className={fieldClass}
                                placeholder={t(
                                  "contractSimulator.scenario.placeholders.roundMinutes",
                                  { defaultValue: "round minutes" },
                                )}
                                value={config.round_up_to_nearest}
                                onChange={(event) =>
                                  updateService((draft) => {
                                    if (
                                      draft.configuration.configuration_type ===
                                      "Hourly"
                                    )
                                      draft.configuration.round_up_to_nearest =
                                        Number(event.target.value) || 0;
                                  })
                                }
                              />
                            </label>
                          </div>
                        )}
                        {config.configuration_type === "Hourly" &&
                          hourlyMinutesOrNull(line.minimum_billable_time) !==
                            null && (
                            <p className="mt-1 text-[10px] text-[rgb(var(--color-text-400))]">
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
                            <p className="mt-1 text-[10px] text-[rgb(var(--color-text-400))]">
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
                          <div className="mt-1.5 space-y-1.5">
                            <div className="grid grid-cols-2 gap-1.5">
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
                                <input
                                  aria-label={t(
                                    "contractSimulator.scenario.fields.minimumUsage",
                                    { defaultValue: "Minimum usage" },
                                  )}
                                  type="number"
                                  className={fieldClass}
                                  placeholder={t(
                                    "contractSimulator.scenario.placeholders.minimum",
                                    { defaultValue: "minimum" },
                                  )}
                                  value={config.minimum_usage ?? ""}
                                  onChange={(event) =>
                                    updateService((draft) => {
                                      if (
                                        draft.configuration
                                          .configuration_type === "Usage"
                                      )
                                        draft.configuration.minimum_usage =
                                          event.target.value === ""
                                            ? null
                                            : Number(event.target.value);
                                    })
                                  }
                                />
                              </label>
                            </div>
                            <label className="text-[10px] text-[rgb(var(--color-text-600))]">
                              <input
                                type="checkbox"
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
                              />{" "}
                              {t("contractSimulator.scenario.tieredPricing", {
                                defaultValue: "tiered pricing",
                              })}
                            </label>
                            {config.tiers.map((tier, tierIndex) => (
                              <div key={tierIndex}>
                                <div className="mb-0.5 grid grid-cols-[1fr_1fr_1fr_auto] gap-1 text-[9px] text-[rgb(var(--color-text-400))]">
                                  <span>{t("contractSimulator.scenario.columns.minimum", {
                                    defaultValue: "Minimum",
                                  })}</span>
                                  <span>{t("contractSimulator.scenario.columns.maximum", {
                                    defaultValue: "Maximum",
                                  })}</span>
                                  <span>{t("contractSimulator.scenario.columns.rate", { defaultValue: "Rate" })}</span>
                                  <span className="w-3" />
                                </div>
                                <div className="grid grid-cols-[1fr_1fr_1fr_auto] gap-1">
                                  <input
                                    aria-label={t(
                                      "contractSimulator.scenario.fields.tierMinimum",
                                      { defaultValue: "Tier minimum" },
                                    )}
                                    type="number"
                                    className={fieldClass}
                                    value={tier.min_quantity}
                                    onChange={(event) =>
                                      updateService((draft) => {
                                        if (
                                          draft.configuration
                                            .configuration_type === "Usage"
                                        )
                                          draft.configuration.tiers[
                                            tierIndex
                                          ].min_quantity = Number(
                                            event.target.value,
                                          );
                                      })
                                    }
                                  />
                                  <input
                                    aria-label={t(
                                      "contractSimulator.scenario.fields.tierMaximum",
                                      { defaultValue: "Tier maximum" },
                                    )}
                                    type="number"
                                    className={fieldClass}
                                    value={tier.max_quantity ?? ""}
                                    onChange={(event) =>
                                      updateService((draft) => {
                                        if (
                                          draft.configuration
                                            .configuration_type === "Usage"
                                        )
                                          draft.configuration.tiers[
                                            tierIndex
                                          ].max_quantity =
                                            event.target.value === ""
                                              ? null
                                              : Number(event.target.value);
                                      })
                                    }
                                  />
                                  <CurrencyAdornment currencyCode={currencyCode}>
                                    <input
                                      aria-label={t(
                                        "contractSimulator.scenario.fields.tierRate",
                                        { defaultValue: "Tier rate" },
                                      )}
                                      type="number"
                                      className={`${fieldClass} ${adornedFieldClass}`}
                                      value={tier.rate / 100}
                                      onChange={(event) =>
                                        updateService((draft) => {
                                          if (
                                            draft.configuration
                                              .configuration_type === "Usage"
                                          )
                                            draft.configuration.tiers[
                                              tierIndex
                                            ].rate = Math.round(
                                              Number(event.target.value) * 100,
                                            );
                                        })
                                      }
                                    />
                                  </CurrencyAdornment>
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
                            <button
                              type="button"
                              className="text-[10px] text-[rgb(var(--color-primary-600))]"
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
                            >
                              {t("contractSimulator.scenario.addTier", {
                                defaultValue: "+ add tier",
                              })}
                            </button>
                          </div>
                        )}
                        {config.configuration_type === "Bucket" && !shadowedBucket && (
                          <div className="mt-1.5 grid grid-cols-2 gap-1.5">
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
                              <input
                                aria-label={t(
                                  "contractSimulator.scenario.fields.bucketQuantity",
                                  { defaultValue: "Included bucket quantity" },
                                )}
                                type="number"
                                className={fieldClass}
                                value={
                                  line.contract_line_type === "Usage"
                                    ? config.total_minutes
                                    : config.total_minutes / 60
                                }
                                onChange={(event) =>
                                  updateService((draft) => {
                                    if (
                                      draft.configuration.configuration_type ===
                                      "Bucket"
                                    )
                                      draft.configuration.total_minutes =
                                        Number(event.target.value) *
                                        (line.contract_line_type === "Usage"
                                          ? 1
                                          : 60);
                                  })
                                }
                              />
                            </label>
                            <label className="text-[10px] text-[rgb(var(--color-text-600))]">
                              <input
                                type="checkbox"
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
                              />{" "}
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
                          <Button
                            id={`add-scenario-pool-${line.key}-${serviceIndex}`}
                            type="button"
                            variant="ghost"
                            size="xs"
                            onClick={() =>
                              updateLine(line.key, (draft) => {
                                draft.services.push({
                                  ...structuredClone(service),
                                  configuration_id: `scenario-bucket-${Date.now()}`,
                                  configuration: defaultConfiguration("Bucket"),
                                });
                              })
                            }
                          >
                            {line.contract_line_type === "Usage"
                              ? t("contractSimulator.scenario.addIncludedUnits", { defaultValue: "Add included units" })
                              : t("contractSimulator.scenario.addIncludedHours", { defaultValue: "Add included hours" })}
                          </Button>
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
                    className={`${fieldClass} mt-2 w-full`}
                    value=""
                    onChange={(event) => {
                      addService(line.key, event.target.value);
                      event.currentTarget.value = "";
                    }}
                  >
                    <option value="">
                      {t("contractSimulator.scenario.addCatalogServiceOption", {
                        defaultValue: "+ Add catalog service…",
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
        <summary className="cursor-pointer px-4 py-3 text-xs font-semibold text-[rgb(var(--color-text-700))]">
          {t("contractSimulator.scenario.advancedChanges", {
            defaultValue: "Advanced contract changes",
          })}
          <span className="ml-2 font-normal text-[rgb(var(--color-text-400))]">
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
          <div className="border-t border-[rgb(var(--color-border-200))] p-3">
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
              <button
                type="button"
                disabled={!selectedScheduleLineKey}
                className="text-[10px] text-[rgb(var(--color-primary-600))] disabled:opacity-50"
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
              >
                {t("contractSimulator.scenario.addSchedule", {
                  defaultValue: "+ add schedule",
                })}
              </button>
            </div>
            {eligibleScheduleLines.length === 0 && <p className="mt-2 text-xs">
              {t("pricingSchedules.dialog.empty.noEligibleLines", { defaultValue: "This contract has no fixed-fee line, so a pricing schedule has nothing to reprice." })}
            </p>}
            {hasUnitPricedLines && <p className="mt-2 text-xs">
              {t("pricingSchedules.dialog.notices.unitPricedExcluded", { defaultValue: "Lines that bill per unit are not listed: a pricing schedule never changes a per-unit price. Change the unit price on the line instead." })}
            </p>}
            {pricingSchedules.length > 0 && (
              <div className="mt-2 grid grid-cols-[1fr_1fr_1fr_auto] gap-1 text-[9px] text-[rgb(var(--color-text-400))]">
                <span>{t("pricingSchedules.list.columns.effectiveDate", { defaultValue: "Effective date" })}</span>
                <span>{t("pricingSchedules.list.columns.endDate", { defaultValue: "End date" })}</span>
                <span>{t("pricingSchedules.dialog.fields.lineFee", { defaultValue: "Fee per billing period" })}</span>
                <span className="w-3" />
              </div>
            )}
            {pricingSchedules.map((schedule, index) => (
              <div
                key={index}
                className="mt-1 grid grid-cols-[1fr_1fr_1fr_auto] gap-1"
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
                  {!schedule.contract_line_key && <p role="status" className="mt-1 text-xs text-warning">
                    {activeScheduleLineCount > 1 && schedule.custom_rate != null
                      ? t("pricingSchedules.dialog.notices.wholeContractEffect", {
                          defaultValue: "Whole contract: fallback fee of {{amount}} per active fixed-fee line per billing period ({{count}} lines). Line-specific schedules take precedence.",
                          count: activeScheduleLineCount,
                          amount: money(schedule.custom_rate, currencyCode),
                        })
                      : t("pricingSchedules.dialog.notices.wholeContract", { defaultValue: "Whole contract: fallback schedule for active fixed-fee lines. Line-specific schedules take precedence." })}
                  </p>}
                  {schedule.contract_line_key && <p className="mt-1 text-xs">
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
                <CurrencyAdornment currencyCode={currencyCode}>
                  <input
                    aria-label={t(
                      "contractSimulator.scenario.fields.scheduleRate",
                      {
                        defaultValue: "Schedule rate",
                      },
                    )}
                    type="number"
                    step={1 / scheduleRateFactor}
                    className={`${fieldClass} ${adornedFieldClass}`}
                    value={
                      schedule.custom_rate == null
                        ? ""
                        : schedule.custom_rate / scheduleRateFactor
                    }
                    onChange={(event) =>
                      onPricingSchedulesChange(
                        pricingSchedules.map((candidate, candidateIndex) =>
                          candidateIndex === index
                            ? {
                                ...candidate,
                                custom_rate:
                                  event.target.value === ""
                                    ? null
                                    : Math.round(
                                        Number(event.target.value) * scheduleRateFactor,
                                      ),
                              }
                            : candidate,
                        ),
                      )
                    }
                  />
                </CurrencyAdornment>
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

          <div className="border-t border-[rgb(var(--color-border-200))] p-3">
            <div className="flex items-center justify-between text-xs font-semibold text-[rgb(var(--color-text-700))]">
              {t("contractSimulator.scenario.discounts", {
                defaultValue: "Discounts",
              })}
              <button
                type="button"
                className="text-[10px] text-[rgb(var(--color-primary-600))]"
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
              >
                {t("contractSimulator.scenario.addDiscount", {
                  defaultValue: "+ add discount",
                })}
              </button>
            </div>
            {discounts.length > 0 && (
              <div className="mt-2 grid grid-cols-[1.4fr_0.8fr_0.8fr_1fr_auto] gap-1 text-[9px] text-[rgb(var(--color-text-400))]">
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
                className="mt-1 grid grid-cols-[1.4fr_0.8fr_0.8fr_1fr_auto] gap-1"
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
                <input
                  aria-label={t(
                    "contractSimulator.scenario.fields.discountValue",
                    {
                      defaultValue: "Discount value",
                    },
                  )}
                  type="number"
                  className={fieldClass}
                  value={
                    discount.discount_type === "percentage"
                      ? discount.value * 100
                      : discount.value / 100
                  }
                  onChange={(event) =>
                    onDiscountsChange(
                      discounts.map((candidate, candidateIndex) =>
                        candidateIndex === index
                          ? {
                              ...candidate,
                              value:
                                discount.discount_type === "percentage"
                                  ? Number(event.target.value) / 100
                                  : Math.round(
                                      Number(event.target.value) * 100,
                                    ),
                            }
                          : candidate,
                      ),
                    )
                  }
                />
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

          <div className="border-t border-[rgb(var(--color-border-200))] p-3">
            <div className="flex items-center justify-between text-xs font-semibold text-[rgb(var(--color-text-700))]">
              {t("contractSimulator.scenario.adjustments", {
                defaultValue: "Adjustments",
              })}
              <button
                type="button"
                className="text-[10px] text-[rgb(var(--color-primary-600))]"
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
              >
                {t("contractSimulator.scenario.addAdjustment", {
                  defaultValue: "+ add adjustment",
                })}
              </button>
            </div>
            {adjustments.length > 0 && (
              <div className="mt-2 grid grid-cols-[1.4fr_0.8fr_0.8fr_auto_auto] gap-1 text-[9px] text-[rgb(var(--color-text-400))]">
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
                className="mt-1 grid grid-cols-[1.4fr_0.8fr_0.8fr_auto_auto] items-center gap-1"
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
                <CurrencyAdornment currencyCode={currencyCode}>
                  <input
                    aria-label={t(
                      "contractSimulator.scenario.fields.adjustmentAmount",
                      { defaultValue: "Adjustment amount" },
                    )}
                    type="number"
                    className={`${fieldClass} ${adornedFieldClass}`}
                    value={adjustment.amount / 100}
                    onChange={(event) =>
                      onAdjustmentsChange(
                        adjustments.map((candidate, candidateIndex) =>
                          candidateIndex === index
                            ? {
                                ...candidate,
                                amount: Math.round(
                                  Number(event.target.value) * 100,
                                ),
                              }
                            : candidate,
                        ),
                      )
                    }
                  />
                </CurrencyAdornment>
                <input
                  aria-label={t(
                    "contractSimulator.scenario.fields.adjustmentPeriod",
                    { defaultValue: "Adjustment period" },
                  )}
                  type="number"
                  min="1"
                  className={fieldClass}
                  disabled={!adjustment.one_time}
                  value={(adjustment.period_index ?? 0) + 1}
                  onChange={(event) =>
                    onAdjustmentsChange(
                      adjustments.map((candidate, candidateIndex) =>
                        candidateIndex === index
                          ? {
                              ...candidate,
                              period_index: Math.max(
                                0,
                                Number(event.target.value) - 1,
                              ),
                            }
                          : candidate,
                      ),
                    )
                  }
                />
                <label className="text-[10px]">
                  <input
                    type="checkbox"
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
                  />{" "}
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
