"use client";

import React, { useEffect, useMemo, useState } from "react";
import { ChevronRight } from "lucide-react";
import { NumericInput } from "@alga-psa/ui/components/NumericInput";
import { Button } from "@alga-psa/ui/components/Button";
import { DatePicker } from "@alga-psa/ui/components/DatePicker";
import { dateFromString, dateToString } from "@alga-psa/ui/lib/dateInput";
import { cn } from "@alga-psa/ui/lib/utils";
import { useFormatters, useTranslation } from "@alga-psa/ui/lib/i18n/client";
import type { ContractScenario, ScenarioAssumption } from "@alga-psa/types";
import { resolveEffectiveBillingTiming } from "@alga-psa/shared/billingClients/contractLineTimingRule";

import { hasAfterHoursRule, scenarioPoolForService } from "../../../lib/billing/simulator/scenarioPools";
import {
  isValidActivityShapeValue,
  type ActivityShapeField,
} from "../../../lib/billing/simulator/activityShape";

interface AssumptionRow {
  key: string;
  lineKey: string;
  lineName: string;
  serviceId: string;
  serviceName: string;
  unit: string;
  timeBased: boolean;
  hasAfterHours: boolean;
  billingTiming: "advance" | "arrears";
}

interface AssumptionsPanelProps {
  scenario: ContractScenario;
  periodCount: number;
  periodLabels: string[];
  onShapeChange?: (key: string, field: ActivityShapeField, value: number | undefined) => void;
  onFlatChange: (assumptionKey: string, value: number) => void;
  onOverrideChange: (
    assumptionKey: string,
    periodIndex: number,
    value: number | null,
  ) => void;
  onUseRecentAverages: () => void;
  onReplay: (startDate: string, endDateInclusive: string) => void;
  isPrefilling: boolean;
  prefillError: string | null;
  prefillFeedback: AssumptionPrefillFeedback | null;
  /** Changes when the scenario is replaced, so rejected text in a shape field doesn't outlive it. */
  scenarioEpoch?: number;
}

export interface AssumptionPrefillFeedback {
  kind: "recent_average" | "replay";
  periodLabels: string[];
  actualInvoiceCount: number;
  requiresProjectionUpdate: boolean;
  changed: Record<
    string,
    {
      before: ScenarioAssumption;
      after: ScenarioAssumption;
    }
  >;
}

function ActivityShapeInput({ id, row, field, label, value, scenarioEpoch, onChange }: {
  id: string;
  row: AssumptionRow;
  field: ActivityShapeField;
  label: string;
  value: number | undefined;
  scenarioEpoch: number | undefined;
  onChange: NonNullable<AssumptionsPanelProps["onShapeChange"]>;
}) {
  const { t } = useTranslation("msp/contracts");
  // A refused number stays in the field, not in the scenario, and blocks the run.
  const [rejected, setRejected] = useState<number | null>(null);
  useEffect(() => setRejected(null), [value, scenarioEpoch]);
  const error = rejected !== null
    ? field === "entries_per_period"
      ? t("contractSimulator.assumptions.invalidEntries", { defaultValue: "Enter a positive whole number." })
      : t("contractSimulator.assumptions.invalidAfterHours", { defaultValue: "Enter a percentage from 0 to 100." })
    : undefined;

  // No min, max or whole-number mode: the shared field would clamp or cut the
  // typed number, and a wrong shape has to be refused, not changed.
  return (
    <NumericInput
      id={id}
      data-activity-shape
      size="sm"
      containerClassName="min-w-0 basis-28"
      label={label}
      maxDecimals={6}
      error={error}
      aria-label={`${label} — ${row.serviceName}, ${row.lineName}`}
      placeholder="—"
      value={rejected ?? value}
      onChange={(next) => {
        if (next !== undefined && !isValidActivityShapeValue(field, next)) {
          setRejected(next);
        } else {
          setRejected(null);
          onChange(row.key, field, next);
        }
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape" && rejected !== null) {
          event.stopPropagation();
          setRejected(null);
        }
      }}
    />
  );
}

const AssumptionsPanel: React.FC<AssumptionsPanelProps> = ({
  scenario,
  periodCount,
  periodLabels,
  onFlatChange,
  onShapeChange,
  onOverrideChange,
  onUseRecentAverages,
  onReplay,
  isPrefilling,
  prefillError,
  prefillFeedback,
  scenarioEpoch,
}) => {
  const { t } = useTranslation("msp/contracts");
  const { formatNumber } = useFormatters();
  const [openRows, setOpenRows] = useState<Set<string>>(new Set());
  const [replayStart, setReplayStart] = useState("");
  const [replayEnd, setReplayEnd] = useState("");

  const hoursUnit = t("contractSimulator.assumptions.hoursUnit", {
    defaultValue: "hrs",
  });

  // Activity-driven services need an assumption; Fixed-only lines do not.
  const rows = useMemo<AssumptionRow[]>(() => {
    const derived = new Map<string, AssumptionRow>();
    for (const line of scenario.lines) {
      // An inactive line is not billed, so its services need no assumption.
      if (line.is_active === false) continue;
      for (const service of line.services) {
        if (service.item_kind === "product") continue;
        const configurationType = service.configuration.configuration_type;
        if (configurationType === "Fixed") continue;
        const key = `${line.key}:${service.service_id}`;
        const row: AssumptionRow = {
          key,
          lineKey: line.key,
          lineName: line.contract_line_name,
          serviceId: service.service_id,
          serviceName: service.service_name,
          unit:
            configurationType === "Usage"
              ? service.configuration.unit_of_measure
              : hoursUnit,
          timeBased: line.contract_line_type !== "Usage" && configurationType !== "Usage",
          hasAfterHours: hasAfterHoursRule(scenarioPoolForService(line, service.service_id)),
          billingTiming: resolveEffectiveBillingTiming(
            line.contract_line_type,
            line.billing_timing,
          ),
        };
        // Bucket is an overlay beside the primary Hourly/Usage config. Both
        // consume the same assumption, so render one control. Prefer Usage to
        // retain its catalog unit when the overlay is usage-based.
        if (!derived.has(key) || configurationType === "Usage") {
          derived.set(key, row);
        }
      }
    }
    return Array.from(derived.values());
  }, [scenario.lines, hoursUnit]);

  const toggleRow = (key: string) => {
    setOpenRows((prev) => {
      const next = new Set(prev);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });
  };

  const sourceWindow = useMemo(() => {
    if (!prefillFeedback?.periodLabels.length) return null;
    const first = prefillFeedback.periodLabels[0];
    const last =
      prefillFeedback.periodLabels[prefillFeedback.periodLabels.length - 1];
    return `${first.split(" – ")[0]} – ${last.split(" – ").at(-1)}`;
  }, [prefillFeedback]);

  const changedCount = Object.keys(prefillFeedback?.changed ?? {}).length;

  return (
    <section className="overflow-hidden rounded-xl border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))]">
      <div className="border-b border-[rgb(var(--color-border-200))] px-tile-x py-tile-y">
        <div className="flex flex-wrap items-center justify-between gap-toolbar">
          <h3 className="text-sm font-semibold text-[rgb(var(--color-text-900))]">
            {t("contractSimulator.assumptions.title", {
              defaultValue: "Assumed activity",
            })}
          </h3>
          <Button
            id="use-recent-averages-button"
            variant="outline"
            size="sm"
            className="whitespace-normal text-left"
            disabled={isPrefilling || scenario.client_binding.kind !== "client"}
            onClick={onUseRecentAverages}
          >
            {t("contractSimulator.assumptions.useRecent", {
              defaultValue: "Use average from last 3 billing periods",
            })}
          </Button>
        </div>
        <p className="mt-help text-xs text-[rgb(var(--color-text-500))]">
          {t("contractSimulator.assumptions.subtitle", {
            defaultValue:
              "Enter expected work or usage by service period. For arrears, each invoice uses the previous service period.",
          })}
        </p>
        {onShapeChange && rows.some((row) => row.timeBased) && (
          <p className="mt-fact text-xs text-[rgb(var(--color-text-500))]">
            {t("contractSimulator.assumptions.shapeHint", {
              defaultValue: "Shape applies to every period. Blank fields use one entry and the pool’s regular burn rate.",
            })}
          </p>
        )}
      </div>

      {isPrefilling && (
        <div
          role="status"
          className="border-b border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-background))] px-tile-x py-tile-y text-xs text-[rgb(var(--color-text-600))]"
        >
          {t("contractSimulator.assumptions.loadingHistory", {
            defaultValue: "Loading historical activity…",
          })}
        </div>
      )}

      {prefillError && (
        <div
          role="alert"
          className="border-b border-red-200 bg-red-50 px-tile-x py-tile-y text-xs text-red-800 dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-200"
        >
          {prefillError}
        </div>
      )}

      {prefillFeedback && !isPrefilling && (
        <div
          role="status"
          className="border-b border-emerald-200 bg-emerald-50 px-tile-x py-tile-y text-xs text-emerald-900 dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:text-emerald-200"
        >
          {changedCount === 0 && !prefillFeedback.requiresProjectionUpdate ? (
            <p className="font-medium">
              {t("contractSimulator.assumptions.prefillUnchanged", {
                defaultValue:
                  "Loaded values from {{window}} match the current assumed activity.",
                window: sourceWindow,
              })}
            </p>
          ) : (
            <>
              <p className="font-medium">
                {changedCount === 0
                  ? t("contractSimulator.assumptions.replayRangeLoaded", {
                      defaultValue:
                        "Historical activity and {{count}} issued invoices loaded from {{window}}. Assumed activity is unchanged.",
                      window: sourceWindow,
                      count: prefillFeedback.actualInvoiceCount,
                    })
                  : prefillFeedback.kind === "recent_average"
                    ? t("contractSimulator.assumptions.averageLoaded", {
                        defaultValue:
                          "Activity average loaded from {{window}}. {{count}} assumed values changed.",
                        window: sourceWindow,
                        count: changedCount,
                      })
                    : t("contractSimulator.assumptions.replayLoaded", {
                        defaultValue:
                          "Historical activity loaded from {{window}} with {{count}} issued invoices. {{changed}} assumed values changed.",
                        window: sourceWindow,
                        count: prefillFeedback.actualInvoiceCount,
                        changed: changedCount,
                      })}
              </p>
              <p className="mt-fact">
                {t("contractSimulator.assumptions.prefillNextStep", {
                  defaultValue:
                    "Updated values are highlighted. Update the simulation to recalculate invoices.",
                })}
              </p>
            </>
          )}
        </div>
      )}

      {rows.length === 0 ? (
        <div className="p-empty text-center text-xs text-[rgb(var(--color-text-400))]">
          {t("contractSimulator.assumptions.empty", {
            defaultValue: "Fixed-only scenario — nothing to assume.",
          })}
        </div>
      ) : (
        <div className="p-2">
          {rows.map((row) => {
            const assumption = scenario.assumptions[row.key];
            const flat = assumption?.flat ?? 0;
            const overrides = assumption?.overrides ?? {};
            const open = openRows.has(row.key);
            const prefillChange = prefillFeedback?.changed[row.key];
            const rowId = `${row.lineKey}-${row.serviceId}`;
            return (
              <div
                key={row.key}
                className={cn(
                  "border-b border-[rgb(var(--color-border-200))] px-1 py-2.5 last:border-b-0",
                  prefillChange && "bg-emerald-50/70 dark:bg-emerald-500/10",
                )}
              >
                <div className="flex items-end gap-toolbar">
                  <label
                    htmlFor={`assumption-flat-${row.lineKey}-${row.serviceId}`}
                    className="min-w-0 flex-1 text-xs text-[rgb(var(--color-text-700))]"
                  >
                    <span className="block break-words font-medium text-[rgb(var(--color-text-800))]">
                      {row.serviceName}
                    </span>
                    <span className="mt-0.5 block break-words text-[11px] text-[rgb(var(--color-text-500))]">
                      {row.lineName}
                      {row.billingTiming === "arrears"
                        ? ` · ${t("contractSimulator.assumptions.arrearsTiming", { defaultValue: "In arrears" })}`
                        : ` · ${t("contractSimulator.assumptions.advanceTiming", { defaultValue: "In advance" })}`}
                    </span>
                  </label>
                  <NumericInput
                    id={`assumption-flat-${row.lineKey}-${row.serviceId}`}
                    aria-label={t(
                      "contractSimulator.assumptions.inputLabel",
                      {
                        defaultValue:
                          "Assumed {{unit}} per service period — {{service}}",
                        unit: row.unit,
                        service: row.serviceName,
                      },
                    )}
                    size="sm"
                    containerClassName="w-[88px]"
                    unit={row.unit}
                    maxDecimals={6}
                    min={0}
                    value={flat || undefined}
                    onChange={(value) => onFlatChange(row.key, value ?? 0)}
                  />
                </div>
                {flat === 0 && (
                  <p className="mt-help text-[11px] text-amber-700 dark:text-amber-300">
                    {t("contractSimulator.assumptions.zeroActivity", {
                      defaultValue:
                        "This service contributes nothing until assumed activity is greater than zero.",
                    })}
                  </p>
                )}
                {row.timeBased && onShapeChange && (
                  <div className="mt-help flex flex-wrap items-start gap-field">
                    <ActivityShapeInput
                      id={`assumption-entries-${rowId}`}
                      row={row}
                      field="entries_per_period"
                      label={t("contractSimulator.assumptions.entriesPerPeriod", { defaultValue: "Entries per period" })}
                      value={assumption?.entries_per_period}
                      scenarioEpoch={scenarioEpoch}
                      onChange={onShapeChange}
                    />
                    {row.hasAfterHours && (
                      <ActivityShapeInput
                        id={`assumption-after-hours-${rowId}`}
                        row={row}
                        field="after_hours_percent"
                        label={t("contractSimulator.assumptions.afterHoursPercent", { defaultValue: "After-hours %" })}
                        value={assumption?.after_hours_percent}
                        scenarioEpoch={scenarioEpoch}
                        onChange={onShapeChange}
                      />
                    )}
                  </div>
                )}
                {prefillChange && (
                  <p className="mt-fact text-[11px] font-medium text-emerald-700 dark:text-emerald-300">
                    {prefillChange.before.flat !== prefillChange.after.flat
                      ? t("contractSimulator.assumptions.prefillChange", {
                          defaultValue:
                            "Loaded value: {{before}} → {{after}} {{unit}} per service period",
                          before: formatNumber(prefillChange.before.flat, { maximumFractionDigits: 2 }),
                          after: formatNumber(prefillChange.after.flat, { maximumFractionDigits: 2 }),
                          unit: row.unit,
                        })
                      : t("contractSimulator.assumptions.historyLoaded", { defaultValue: "Historical activity loaded" })}
                    {Object.keys(prefillChange.after.overrides ?? {}).length >
                      0 &&
                      ` · ${t(
                        "contractSimulator.assumptions.prefillOverrides",
                        {
                          defaultValue: "{{count}} period values loaded",
                          count: Object.keys(
                            prefillChange.after.overrides ?? {},
                          ).length,
                        },
                      )}`}
                  </p>
                )}

                <button
                  id={`vary-by-period-${row.lineKey}-${row.serviceId}`}
                  type="button"
                  onClick={() => toggleRow(row.key)}
                  aria-expanded={open}
                  aria-controls={open ? `assumption-overrides-${rowId}` : undefined}
                  className="mt-1.5 inline-flex items-center gap-1 rounded px-1 py-0.5 text-[11px] text-[rgb(var(--color-text-500))] hover:bg-[rgb(var(--color-primary-50))] hover:text-[rgb(var(--color-primary-700))] dark:hover:bg-[rgb(var(--color-primary-400)/0.15)]"
                >
                  <ChevronRight
                    className={cn(
                      "h-3 w-3 transition-transform",
                      open && "rotate-90",
                    )}
                  />
                  {t("contractSimulator.assumptions.varyByPeriod", {
                    defaultValue: "Set activity for each invoice",
                  })}
                </button>

                {open && (
                  <div id={`assumption-overrides-${rowId}`} className="mt-2 grid grid-cols-[repeat(auto-fit,minmax(7rem,1fr))] gap-1.5">
                    {Array.from({ length: periodCount }, (_, periodIndex) => {
                      const override = overrides[periodIndex];
                      const hasOverride = override !== undefined;
                      return (
                        <label
                          key={periodIndex}
                          className="flex flex-col gap-0.5"
                        >
                          <span className="text-[10px] text-[rgb(var(--color-text-400))]">
                            {t(
                              "contractSimulator.assumptions.invoicePeriodLabel",
                              {
                                defaultValue: "{{period}} invoice",
                                period: periodLabels[periodIndex],
                              },
                            )}
                          </span>
                          <NumericInput
                            id={`assumption-override-${row.lineKey}-${row.serviceId}-${periodIndex}`}
                            aria-label={t(
                              "contractSimulator.assumptions.overrideInputLabel",
                              {
                                defaultValue:
                                  "{{period}} invoice — {{unit}} from its service period — {{service}}",
                                period: periodLabels[periodIndex],
                                unit: row.unit,
                                service: row.serviceName,
                              },
                            )}
                            size="sm"
                            unit={row.unit}
                            maxDecimals={6}
                            placeholder={String(flat)}
                            value={override}
                            onChange={(value) => onOverrideChange(row.key, periodIndex, value ?? null)}
                          />
                        </label>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      <details className="border-t border-[rgb(var(--color-border-200))]">
        <summary className="cursor-pointer px-tile-x py-list-row text-xs font-medium text-[rgb(var(--color-text-600))]">
          {t("contractSimulator.assumptions.replayTitle", {
            defaultValue: "Compare with past invoices",
          })}
        </summary>
        <div className="flex flex-wrap items-end gap-toolbar px-card-x pb-card-y">
          <label className="flex flex-col gap-fact text-xs text-[rgb(var(--color-text-500))]">
            {t("contractSimulator.assumptions.replayStart", {
              defaultValue: "From",
            })}
            <DatePicker
              id="simulation-replay-start"
              label={t("contractSimulator.assumptions.replayStart", {
                defaultValue: "From",
              })}
              value={dateFromString(replayStart)}
              onChange={(date) => setReplayStart(dateToString(date))}
            />
          </label>
          <label className="flex flex-col gap-fact text-xs text-[rgb(var(--color-text-500))]">
            {t("contractSimulator.assumptions.replayEnd", {
              defaultValue: "Through",
            })}
            <DatePicker
              id="simulation-replay-end"
              label={t("contractSimulator.assumptions.replayEnd", {
                defaultValue: "Through",
              })}
              value={dateFromString(replayEnd)}
              onChange={(date) => setReplayEnd(dateToString(date))}
            />
          </label>
          <Button
            id="load-historical-replay-button"
            variant="outline"
            size="sm"
            disabled={
              isPrefilling ||
              scenario.client_binding.kind !== "client" ||
              !replayStart ||
              !replayEnd ||
              replayEnd < replayStart
            }
            onClick={() => onReplay(replayStart, replayEnd)}
          >
            {t("contractSimulator.assumptions.loadReplay", {
              defaultValue: "Load activity and invoices",
            })}
          </Button>
        </div>
      </details>
    </section>
  );
};

export default AssumptionsPanel;
