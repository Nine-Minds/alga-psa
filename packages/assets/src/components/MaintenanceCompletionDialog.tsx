"use client";

import React, { useEffect, useMemo, useState } from "react";
import { Button } from "@alga-psa/ui/components/Button";
import { Checkbox } from "@alga-psa/ui/components/Checkbox";
import { Dialog, DialogContent } from "@alga-psa/ui/components/Dialog";
import { Label } from "@alga-psa/ui/components/Label";
import { TextArea } from "@alga-psa/ui/components/TextArea";
import { DatePicker } from "@alga-psa/ui/components/DatePicker";
import { dateFromString, dateToString } from "@alga-psa/ui/lib/dateInput";
import { useFormatters, useTranslation } from "@alga-psa/ui/lib/i18n/client";
import { getCurrentDateInUserTimeZone } from "@alga-psa/core";
import type { AssetMaintenanceOccurrence } from "@alga-psa/types";
import { advanceMaintenanceDate } from "../lib/maintenanceRecurrence";

export type MaintenanceCompletionValues = {
  performedDate: string;
  notes: string;
  maintenanceData: Record<string, unknown>;
};

export type ChecklistItem = { key: string; label: string };

export function checklistItems(
  config: Record<string, unknown> | undefined,
): ChecklistItem[] {
  const checklist = config?.checklist;
  if (!Array.isArray(checklist)) return [];
  return checklist.flatMap((item, index) => {
    if (typeof item === "string" && item.trim())
      return [{ key: `checklist_${index + 1}`, label: item }];
    if (item && typeof item === "object") {
      const value = item as { id?: unknown; label?: unknown; name?: unknown };
      const label =
        typeof value.label === "string"
          ? value.label
          : typeof value.name === "string"
            ? value.name
            : undefined;
      if (label?.trim())
        return [
          {
            key:
              typeof value.id === "string"
                ? value.id
                : `checklist_${index + 1}`,
            label,
          },
        ];
    }
    return [];
  });
}

export function MaintenanceCompletionDialog({
  occurrence,
  isOpen,
  onClose,
  onComplete,
  idPrefix,
}: {
  occurrence: AssetMaintenanceOccurrence | null;
  isOpen: boolean;
  onClose: () => void;
  onComplete: (values: MaintenanceCompletionValues) => Promise<void>;
  idPrefix: string;
}) {
  const { t } = useTranslation("msp/assets");
  const { formatCalendarDate } = useFormatters();
  const items = useMemo(
    () => checklistItems(occurrence?.schedule_config),
    [occurrence?.schedule_config],
  );
  const [performedDate, setPerformedDate] = useState(
    getCurrentDateInUserTimeZone,
  );
  const [notes, setNotes] = useState("");
  const [completedChecklist, setCompletedChecklist] = useState<
    Record<string, boolean>
  >({});
  const [error, setError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  useEffect(() => {
    if (!isOpen) return;
    setPerformedDate(getCurrentDateInUserTimeZone());
    setNotes("");
    setCompletedChecklist(
      Object.fromEntries(items.map((item) => [item.key, false])),
    );
    setError(null);
  }, [isOpen, occurrence?.occurrence_id, items]);

  const nextDue = useMemo(() => {
    if (!occurrence || !performedDate) return null;
    try {
      // The next due date is a UTC-midnight calendar day, not a moment in the viewer's timezone.
      return formatCalendarDate(
        advanceMaintenanceDate(
          performedDate,
          occurrence.frequency || "monthly",
          occurrence.frequency_interval || 1,
          occurrence.schedule_config,
        ),
        { dateStyle: "medium" },
      );
    } catch {
      return null;
    }
  }, [occurrence, performedDate, formatCalendarDate]);

  // The date stands inside the sentence in bold, so split the translated text where it goes.
  const [nextDueStart, nextDueEnd = ""] = t("maintenanceCompletionDialog.nextDue", {
    date: "\u0000",
    defaultValue: "Next due advances from this completion date to {{date}}.",
  }).split("\u0000");

  const submit = async () => {
    if (!performedDate) {
      setError(t("maintenanceCompletionDialog.errors.performedDateRequired", { defaultValue: "A performed date is required." }));
      return;
    }
    setIsSubmitting(true);
    setError(null);
    try {
      await onComplete({
        performedDate,
        notes,
        maintenanceData: Object.fromEntries(
          items.map((item) => [
            item.key,
            Boolean(completedChecklist[item.key]),
          ]),
        ),
      });
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : t("maintenanceCompletionDialog.errors.completeFailed", { defaultValue: "Failed to complete maintenance." }),
      );
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <Dialog
      isOpen={isOpen}
      onClose={onClose}
      title={t("maintenanceCommandCenter.actions.complete", { defaultValue: "Complete maintenance" })}
      id={`${idPrefix}-complete-maintenance-dialog`}
      footer={
        <div className="flex justify-end gap-toolbar">
          <Button
            id={`${idPrefix}-cancel-maintenance-completion`}
            variant="secondary"
            onClick={onClose}
            disabled={isSubmitting}
          >
            {t("common:actions.cancel", { defaultValue: "Cancel" })}
          </Button>
          <Button
            id={`${idPrefix}-confirm-maintenance-completion`}
            onClick={submit}
            disabled={isSubmitting}
          >
            {t("maintenanceCompletionDialog.complete", { defaultValue: "Complete" })}
          </Button>
        </div>
      }
    >
      <DialogContent>
        <div className="space-y-field">
          <div>
            <Label htmlFor={`${idPrefix}-maintenance-performed-date`}>
              {t("maintenanceCompletionDialog.performedDate", { defaultValue: "Performed date" })}
            </Label>
            <DatePicker
              id={`${idPrefix}-maintenance-performed-date`}
              clearable
              value={dateFromString(performedDate)}
              onChange={(date) => setPerformedDate(dateToString(date))}
            />
          </div>
          <p className="rounded-md bg-[rgb(var(--color-primary-50))] p-tile text-sm text-[rgb(var(--color-text-700))]">
            {nextDue ? (
              <>
                {nextDueStart}
                <strong>{nextDue}</strong>
                {nextDueEnd}
              </>
            ) : (
              t("maintenanceCompletionDialog.nextDueUnavailable", {
                defaultValue: "Next due advances from this completion date to an unavailable date.",
              })
            )}
          </p>
          {items.length > 0 && (
            <div className="space-y-head">
              <div className="text-sm font-medium text-[rgb(var(--color-text-900))]">
                {t("maintenanceCompletionDialog.checklist", { defaultValue: "Checklist" })}
              </div>
              {items.map((item) => (
                <Checkbox
                  key={item.key}
                  id={`${idPrefix}-maintenance-checklist-${item.key}`}
                  label={item.label}
                  checked={Boolean(completedChecklist[item.key])}
                  onChange={(event) =>
                    setCompletedChecklist((current) => ({
                      ...current,
                      [item.key]: event.target.checked,
                    }))
                  }
                />
              ))}
            </div>
          )}
          <div>
            <Label htmlFor={`${idPrefix}-maintenance-completion-notes`}>
              {t("maintenanceCompletionDialog.notes", { defaultValue: "Notes" })}
            </Label>
            <TextArea
              id={`${idPrefix}-maintenance-completion-notes`}
              value={notes}
              onChange={(event) => setNotes(event.target.value)}
              rows={4}
            />
          </div>
          {error && (
            <p
              role="alert"
              className="text-sm text-[rgb(var(--badge-danger-text))]"
            >
              {error}
            </p>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
