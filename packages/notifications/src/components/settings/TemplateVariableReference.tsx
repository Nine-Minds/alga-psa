"use client";

import { useTranslation } from "@alga-psa/ui/lib/i18n/client";
import { useEffect, useMemo, useRef, useState } from "react";
import { Badge } from "@alga-psa/ui/components/Badge";
import { Button } from "@alga-psa/ui/components/Button";
import CustomSelect from "@alga-psa/ui/components/CustomSelect";
import { Dialog, DialogContent } from "@alga-psa/ui/components/Dialog";
import { SearchInput } from '@alga-psa/ui/components/SearchInput';
import { Code } from '@alga-psa/ui/components/Code';
import { Check, Copy, ExternalLink } from "lucide-react";
import {
  CLIENT_TICKET_EMAIL_TEMPLATES,
  templateVariableCategories,
  templateVariableRegistry,
  type VariableDef,
} from "../../lib/templateVariables";

const DOCUMENTATION_URL =
  "https://www.nineminds.com/documentation/email-template-variables";

const TICKET_ARRAY_ROWS: Record<string, string> = {
  "ticket.assets": "{{name}}",
  "ticket.materials": "{{name}}: {{quantity}} \u00d7 {{rate}} = {{amount}}",
  "ticket.timeEntries": "{{date}} | {{technician}} | {{worked}} | {{billable}}",
};

function tokenFor(variable: VariableDef): string {
  const arrayRow = variable.type === "array" ? TICKET_ARRAY_ROWS[variable.path] : undefined;
  if (arrayRow) {
    return `{{#each ${variable.path}}}${arrayRow}{{/each}}`;
  }
  const path = variable.path.includes("[].")
    ? `this.${variable.path.split("[].").pop()}`
    : variable.path;
  return variable.type === "raw-html"
    ? `{{{${path}}}}`
    : `{{${path}}}`;
}

function localizedVariable(template: string, variable: VariableDef, t: (key: string) => string): VariableDef {
  if (template !== 'scheduled-report') return variable;
  return { ...variable, description: t(`notifications.templateVariables.scheduledReport.${variable.path}`) };
}

function matchesSearch(variable: VariableDef, search: string): boolean {
  const query = search.trim().toLowerCase();
  if (!query) return true;
  return [
    variable.path,
    variable.description,
    variable.notes,
    ...variable.concept,
  ].some((value) => value?.toLowerCase().includes(query));
}

function VariableRow({
  variable,
  rowId,
  onInsert,
  appliesTo,
}: {
  variable: VariableDef;
  rowId: string;
  onInsert?: (token: string) => void;
  appliesTo?: string[];
}) {
  const { t } = useTranslation("msp/settings");
  const [copied, setCopied] = useState(false);
  const copyFeedback = useRef<{ timeoutId?: number } | null>(null);

  useEffect(() => {
    copyFeedback.current = {};
    const feedback = copyFeedback.current;
    return () => {
      copyFeedback.current = null;
      window.clearTimeout(feedback.timeoutId);
    };
  }, []);

  const token = tokenFor(variable);
  const copy = async () => {
    const feedback = copyFeedback.current;
    await navigator.clipboard.writeText(token);
    if (!feedback || copyFeedback.current !== feedback) return;

    window.clearTimeout(feedback.timeoutId);
    setCopied(true);
    feedback.timeoutId = window.setTimeout(() => {
      feedback.timeoutId = undefined;
      setCopied(false);
    }, 1200);
  };

  return (
    <div className="group border-b border-[rgb(var(--color-border-200))] py-tile-y last:border-0">
      <div className="flex items-start gap-toolbar">
        <button
          id={`${rowId}-insert`}
          type="button"
          className={`min-w-0 flex-1 text-left ${onInsert ? "cursor-text" : "cursor-default"}`}
          onClick={() => onInsert?.(token)}
          title={onInsert ? t('notifications.templateVariables.actions.insert') : undefined}
        >
          <div className="flex flex-wrap items-center gap-toolbar">
            <Code className="break-all text-xs font-semibold text-primary-700 dark:text-primary-300">
              {variable.path}
            </Code>
            <Badge
              size="sm"
              variant={
                variable.type === "raw-html" ? "warning" : "default-muted"
              }
            >
              {variable.type}
            </Badge>
            {variable.audience === "msp" && (
              <Badge size="sm" variant="warning">
                {t('notifications.templateVariables.mspOnly')}
              </Badge>
            )}
          </div>
          <p className="mt-fact line-clamp-2 text-xs leading-5 text-[rgb(var(--color-text-600))]">
            {variable.description}
          </p>
          <p className="mt-fact hidden break-words text-xs text-[rgb(var(--color-text-500))] group-hover:block group-focus-within:block">
            {t('notifications.templateVariables.example')} {variable.example}
          </p>
          {appliesTo && (
            <p className="mt-fact text-[11px] text-[rgb(var(--color-text-500))]">
              {t('notifications.templateVariables.usedBy', { templates: appliesTo.join(', ') })}
            </p>
          )}
        </button>
        <Button
          id={`${rowId}-copy`}
          type="button"
          variant="ghost"
          size="icon-xs"
          onClick={copy}
          aria-label={t('notifications.templateVariables.actions.copy', { path: variable.path })}
        >
          {copied ? (
            <Check className="h-3.5 w-3.5" />
          ) : (
            <Copy className="h-3.5 w-3.5" />
          )}
        </Button>
      </div>
    </div>
  );
}

export function TemplateVariablePanel({
  templateName,
  onInsert,
}: {
  templateName: string;
  onInsert?: (token: string) => void;
}) {
  const { t } = useTranslation("msp/settings");
  const [search, setSearch] = useState("");
  const entry = templateVariableRegistry[templateName];
  const variables = useMemo(
    () =>
      entry?.variables.map(variable => localizedVariable(templateName, variable, t))
        .filter((variable) => matchesSearch(variable, search)) ??
      [],
    [entry, search, templateName, t],
  );

  return (
    <aside className="flex min-h-0 flex-col rounded-lg border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))]">
      <div className="border-b border-[rgb(var(--color-border-200))] p-inset">
        <div className="flex items-center justify-between gap-toolbar">
          <div>
            <h3 className="text-sm font-semibold text-[rgb(var(--color-text-800))]">
              {t('notifications.templateVariables.panelTitle')}
            </h3>
            <p className="mt-title text-xs text-[rgb(var(--color-text-500))]">
              {onInsert
                ? t('notifications.templateVariables.insertHelp')
                : t('notifications.templateVariables.availableHelp')}
            </p>
            {CLIENT_TICKET_EMAIL_TEMPLATES.has(templateName) && (
              <p className="mt-title text-xs text-[rgb(var(--color-text-500))]">
                {t('notifications.templateVariables.clientSafeHelp')}
              </p>
            )}
          </div>
          <Badge size="sm" variant="info">
            {entry?.variables.length ?? 0}
          </Badge>
        </div>
        {entry?.contractInferred && (
          <div className="mt-head rounded-md border border-[rgb(var(--badge-warning-border))] bg-[rgb(var(--badge-warning-bg))] p-inset text-xs text-[rgb(var(--badge-warning-text))]">
            {t('notifications.templateVariables.inferredContract')}
          </div>
        )}
        <div className="relative mt-block">
          <SearchInput
            id={`template-variable-search-${templateName}`}
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            onClear={() => setSearch('')}
            placeholder={t('notifications.templateVariables.fields.search.placeholder')}
            className="w-full text-sm"
          />
        </div>
      </div>
      <div className="max-h-[34rem] min-h-0 overflow-y-auto px-inset-x">
        {variables.map((variable) => (
          <VariableRow
            key={variable.path}
            variable={variable}
            rowId={`template-variable-${templateName}-${variable.path.replace(/[^a-zA-Z0-9]+/g, "-")}`}
            onInsert={onInsert}
          />
        ))}
        {variables.length === 0 && (
          <p className="py-empty text-center text-sm text-[rgb(var(--color-text-500))]">
            {t('notifications.templateVariables.empty')}
          </p>
        )}
      </div>
    </aside>
  );
}

type GroupedVariable = {
  category: string;
  variable: VariableDef;
  templates: string[];
};

export function VariableReferenceDialog({
  isOpen,
  onClose,
}: {
  isOpen: boolean;
  onClose: () => void;
}) {
  const { t } = useTranslation("msp/settings");
  const { t: tCommon } = useTranslation("common");
  const [search, setSearch] = useState("");
  const [category, setCategory] = useState("all");
  const grouped = useMemo(() => {
    const groups = new Map<string, GroupedVariable>();
    for (const [templateName, entry] of Object.entries(
      templateVariableRegistry,
    )) {
      if (category !== "all" && entry.category !== category) continue;
      for (const original of entry.variables) {
        const variable = localizedVariable(templateName, original, t);
        if (!matchesSearch(variable, search)) continue;
        const key = `${entry.category}\u0000${variable.path}\u0000${variable.description}`;
        const existing = groups.get(key);
        if (existing) existing.templates.push(templateName);
        else
          groups.set(key, {
            category: entry.category,
            variable,
            templates: [templateName],
          });
      }
    }
    return [...groups.values()].sort(
      (left, right) =>
        left.category.localeCompare(right.category) ||
        left.variable.path.localeCompare(right.variable.path),
    );
  }, [category, search, t]);

  const footer = (
    <div className="flex w-full items-center justify-between gap-toolbar">
      <a
        href={DOCUMENTATION_URL}
        target="_blank"
        rel="noreferrer"
        className="inline-flex items-center gap-toolbar text-sm text-primary-700 hover:underline dark:text-primary-300"
      >
        {t('notifications.templateVariables.actions.guide')} <ExternalLink className="h-3.5 w-3.5" />
      </a>
      <Button
        id="close-variable-reference-dialog"
        type="button"
        onClick={onClose}
      >
        {tCommon('actions.close')}
      </Button>
    </div>
  );

  return (
    <Dialog
      isOpen={isOpen}
      onClose={onClose}
      title={t('notifications.templateVariables.title')}
      className="max-w-4xl"
      footer={footer}
    >
      <DialogContent>
        <p className="text-sm text-[rgb(var(--color-text-600))]">
          {t('notifications.templateVariables.description')}
        </p>
        <div className="mt-block grid gap-block sm:grid-cols-[1fr_14rem]">
          <SearchInput
            id="global-template-variable-search"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            onClear={() => setSearch('')}
            placeholder={t('notifications.templateVariables.fields.globalSearch.placeholder')}
            className="w-full text-sm"
          />
          <CustomSelect
            id="global-template-variable-category"
            value={category}
            onValueChange={setCategory}
            options={[
              { value: "all", label: t('notifications.templateVariables.fields.category.all') },
              ...templateVariableCategories.map((value) => ({
                value,
                label: t(`notifications.templateVariables.enums.categories.${value}`),
              })),
            ]}
          />
        </div>
        <div className="mt-block max-h-[58vh] overflow-y-auto rounded-lg border border-[rgb(var(--color-border-200))] px-tile-x">
          {grouped.map(
            ({ category: rowCategory, variable, templates }, index) => (
              <div
                key={`${rowCategory}-${variable.path}-${variable.description}`}
              >
                {(index === 0 ||
                  grouped[index - 1].category !== rowCategory) && (
                  <div className="sticky top-0 z-10 -mx-tile-x border-y border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-background))] px-tile-x py-list-row text-xs font-semibold uppercase tracking-wide text-[rgb(var(--color-text-600))] first:border-t-0">
                    {t(`notifications.templateVariables.enums.categories.${rowCategory}`)}
                  </div>
                )}
                <VariableRow
                  variable={variable}
                  rowId={`global-variable-${index}-${variable.path.replace(/[^a-zA-Z0-9]+/g, "-")}`}
                  appliesTo={templates.map(name => name === 'scheduled-report'
                    ? t('notifications.templateVariables.scheduledReport.title') : name)}
                />
              </div>
            ),
          )}
          {grouped.length === 0 && (
            <p className="py-empty text-center text-sm text-[rgb(var(--color-text-500))]">
              {t('notifications.templateVariables.empty')}
            </p>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

export function getTemplateVariableCompletions(
  templateName: string,
  query: string,
): VariableDef[] {
  return (templateVariableRegistry[templateName]?.variables ?? [])
    .filter((variable) =>
      variable.path.toLowerCase().includes(query.toLowerCase()),
    )
    .slice(0, 8);
}

export { tokenFor as getTemplateVariableToken };
