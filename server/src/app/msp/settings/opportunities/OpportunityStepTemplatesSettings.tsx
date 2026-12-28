'use client';

import { useEffect, useState } from 'react';
import { toast } from 'react-hot-toast';
import { Plus, Trash2 } from 'lucide-react';
import { Button } from '@alga-psa/ui/components/Button';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { Input } from '@alga-psa/ui/components/Input';
import { Label } from '@alga-psa/ui/components/Label';
import { SettingsPart, SettingsRow } from '@alga-psa/ui/components/SettingsSection';
import { Skeleton } from '@alga-psa/ui/components/Skeleton';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  listOpportunityStepTemplates,
  saveAllOpportunityStepTemplates,
} from '@alga-psa/opportunities/actions';
import { OPPORTUNITY_STAGE_LABELS } from '@alga-psa/opportunities/lib/opportunityStages';
import type { IOpportunityStepTemplate, OpportunityStage } from '@alga-psa/types';

type PlannableStage = Exclude<OpportunityStage, 'won' | 'lost'>;

const STAGES: PlannableStage[] = ['identified', 'qualified', 'assessment', 'proposed', 'verbal'];

interface TemplateRow {
  title: string;
  due_offset_days: number;
}

type PlanByStage = Record<PlannableStage, TemplateRow[]>;

const toPlan = (templates: IOpportunityStepTemplate[]): PlanByStage =>
  STAGES.reduce((acc, stage) => {
    acc[stage] = templates
      .filter((template) => template.stage === stage)
      .map((template) => ({ title: template.title, due_offset_days: template.due_offset_days }));
    return acc;
  }, {} as PlanByStage);

/**
 * The tenant's standard steps per stage. Blank rows are rejected here rather
 * than dropped server-side, so what the screen shows after a save is what was
 * actually stored.
 */
export default function OpportunityStepTemplatesSettings() {
  const { t } = useTranslation('msp/opportunities');
  const [plan, setPlan] = useState<PlanByStage | null>(null);
  const [saving, setSaving] = useState(false);
  const [showBlankErrors, setShowBlankErrors] = useState(false);

  useEffect(() => {
    let mounted = true;
    listOpportunityStepTemplates()
      .then((templates) => {
        if (mounted) setPlan(toPlan(templates));
      })
      .catch((err) => toast.error(err instanceof Error ? err.message : String(err)));
    return () => {
      mounted = false;
    };
  }, []);

  const setRows = (stage: PlannableStage, rows: TemplateRow[]) =>
    setPlan((current) => (current ? { ...current, [stage]: rows } : current));

  const blankRowCount = plan
    ? STAGES.reduce((count, stage) => count + plan[stage].filter((row) => !row.title.trim()).length, 0)
    : 0;

  const save = async () => {
    if (!plan) return;
    if (blankRowCount > 0) {
      setShowBlankErrors(true);
      toast.error(
        t('opportunities.settings.stepTemplatesBlank', 'Name every step, or remove the empty rows, before saving.')
      );
      return;
    }
    setSaving(true);
    try {
      // One transaction for every stage: a failure commits nothing, so the
      // screen never disagrees with the server about half the plan.
      const saved: IOpportunityStepTemplate[] = await saveAllOpportunityStepTemplates(
        STAGES.map((stage) => ({ stage, titles: plan[stage] })),
      );
      // Show what the server kept, so a silent drop can never look like a save.
      setPlan(toPlan(saved));
      setShowBlankErrors(false);
      toast.success(t('opportunities.settings.stepTemplatesSaved', 'Steps saved'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  if (plan === null) return <Skeleton className="h-64 w-full" />;

  return (
    <div
      id="opportunity-step-templates"
      className="space-y-field [&>section:first-child>*]:border-t-0 [&>section:first-child>*]:pt-0"
    >
      {STAGES.map((stage) => {
        const rows = plan[stage];
        return (
          <section key={stage} id={`opportunity-step-templates-${stage}`}>
            <SettingsPart
              title={t(OPPORTUNITY_STAGE_LABELS[stage].key, OPPORTUNITY_STAGE_LABELS[stage].fallback)}
              help={t('opportunities.settings.stepTemplatesStageHelp', 'Steps offered when an opportunity plans this stage.')}
            >
              {rows.length === 0 ? (
                <p className="text-sm text-muted-foreground">
                  {t('opportunities.settings.stepTemplatesEmpty', 'No steps defined for this stage.')}
                </p>
              ) : (
                <div className="space-y-label">
                  {/* The labels stand in a row of their own, so an error under a name moves no control. */}
                  <div className="flex gap-toolbar">
                    <Label htmlFor={`opportunity-step-template-${stage}-title-0`} className="min-w-0 flex-1">
                      {t('opportunities.settings.stepTemplateName', 'Step name')}
                    </Label>
                    <Label htmlFor={`opportunity-step-template-${stage}-offset-0`} className="w-32">
                      {t('opportunities.settings.stepTemplateOffset', 'Due in (days)')}
                    </Label>
                    <span className="w-control" aria-hidden="true" />
                  </div>
                  {rows.map((row, index) => (
                    <SettingsRow key={index} className="flex-nowrap items-start">
                      <Input
                        id={`opportunity-step-template-${stage}-title-${index}`}
                        value={row.title}
                        containerClassName="min-w-0 flex-1"
                        error={showBlankErrors && !row.title.trim()
                          ? t('opportunities.settings.stepTemplateNameRequired', 'Enter a step name or remove this row.')
                          : undefined}
                        onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                          setRows(stage, rows.map((entry, i) => (i === index ? { ...entry, title: e.target.value } : entry)))
                        }
                      />
                      <Input
                        id={`opportunity-step-template-${stage}-offset-${index}`}
                        type="number"
                        value={String(row.due_offset_days)}
                        containerClassName="w-32"
                        onChange={(e: React.ChangeEvent<HTMLInputElement>) => {
                          const value = Number(e.target.value);
                          if (!Number.isFinite(value) || value < 0) return;
                          setRows(stage, rows.map((entry, i) => (
                            i === index ? { ...entry, due_offset_days: Math.floor(value) } : entry
                          )));
                        }}
                      />
                      <Button
                        id={`opportunity-step-template-${stage}-remove-${index}`}
                        variant="ghost"
                        className="w-control shrink-0 p-0"
                        aria-label={t('common.delete', 'Delete')}
                        onClick={() => setRows(stage, rows.filter((_, i) => i !== index))}
                      >
                        <Trash2 className="h-4 w-4" aria-hidden="true" />
                      </Button>
                    </SettingsRow>
                  ))}
                </div>
              )}
              <SettingsRow>
                <Button
                  id={`opportunity-step-template-${stage}-add`}
                  variant="outline"
                  onClick={() => setRows(stage, [...rows, { title: '', due_offset_days: 3 }])}
                >
                  <Plus className="mr-2 h-4 w-4" aria-hidden="true" />
                  {t('opportunities.steps.add', 'Add a step')}
                </Button>
              </SettingsRow>
            </SettingsPart>
          </section>
        );
      })}
      <SettingsRow className="items-center border-t border-border pt-field">
        <FormActions
          id="opportunity-step-template"
          mode="edit"
          isSaving={saving}
          onSave={save}
          className="justify-start"
        />
        {showBlankErrors && blankRowCount > 0 ? (
          <p id="opportunity-step-template-blank-warning" className="text-sm text-destructive">
            {t('opportunities.settings.stepTemplatesBlank', 'Name every step, or remove the empty rows, before saving.')}
          </p>
        ) : null}
      </SettingsRow>
    </div>
  );
}
