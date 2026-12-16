import { currencyFractionDigits } from '@alga-psa/core/formatters';
import { csvFilename, type CsvDocument } from '@alga-psa/ui/lib/csv';
import type { IOpportunityPipelineReport } from '../actions/reportActions';
import type { OpportunityStage } from '@alga-psa/types';
import { OPPORTUNITY_STAGE_LABELS } from './opportunityStages';

function stageLabel(
  stage: OpportunityStage,
  t: (key: string, options?: Record<string, unknown>) => string,
): string {
  const label = OPPORTUNITY_STAGE_LABELS[stage];
  return label ? t(label.key, { defaultValue: label.fallback }) : String(stage);
}

/** Per-currency pipeline totals plus the stage breakdown behind each, money in major units. */
export function buildPipelineCsv(
  report: IOpportunityPipelineReport,
  t: (key: string, options?: Record<string, unknown>) => string,
): CsvDocument {
  return {
    filename: csvFilename(['opportunity-pipeline', report.quarter_label]),
    sections: [
      {
        title: t('reports.title', { defaultValue: 'Pipeline' }),
        headers: [
          t('reports.csv.currency', { defaultValue: 'Currency' }),
          t('reports.csv.openCount', { defaultValue: 'Open deals' }),
          t('reports.csv.openMrr', { defaultValue: 'Open MRR' }),
          t('reports.csv.openOneTime', { defaultValue: 'Open one-time' }),
          t('reports.csv.weightedMrr', { defaultValue: 'Weighted MRR' }),
          t('reports.csv.weightedOneTime', { defaultValue: 'Weighted one-time' }),
          t('reports.csv.closing30dCount', { defaultValue: 'Closing in 30 days' }),
          t('reports.csv.wonQuarterCount', { defaultValue: 'Won this quarter' }),
          t('reports.csv.wonQuarterMrr', { defaultValue: 'Won MRR this quarter' }),
        ],
        rows: report.by_currency.map((currency) => [
          currency.currency_code,
          currency.open_count,
          currency.open_mrr_cents / 10 ** currencyFractionDigits(currency.currency_code),
          currency.open_one_time_cents / 10 ** currencyFractionDigits(currency.currency_code),
          currency.weighted_mrr_cents / 10 ** currencyFractionDigits(currency.currency_code),
          currency.weighted_one_time_cents / 10 ** currencyFractionDigits(currency.currency_code),
          currency.closing_30d_count,
          currency.won_quarter_count,
          currency.won_quarter_mrr_cents / 10 ** currencyFractionDigits(currency.currency_code),
        ]),
      },
      {
        title: t('reports.csv.byStage', { defaultValue: 'By stage' }),
        headers: [
          t('reports.csv.currency', { defaultValue: 'Currency' }),
          t('reports.csv.stage', { defaultValue: 'Stage' }),
          t('reports.csv.openCount', { defaultValue: 'Open deals' }),
          t('reports.csv.openMrr', { defaultValue: 'Open MRR' }),
          t('reports.csv.openOneTime', { defaultValue: 'Open one-time' }),
        ],
        rows: report.by_currency.flatMap((currency) =>
          currency.by_stage.map((stage) => [
            currency.currency_code,
            // Stage labels are translated, so the file reads the way the screen does.
            stageLabel(stage.stage, t),
            stage.opportunity_count,
            stage.mrr_cents / 10 ** currencyFractionDigits(currency.currency_code),
            stage.one_time_cents / 10 ** currencyFractionDigits(currency.currency_code),
          ]),
        ),
      },
    ],
  };
}
