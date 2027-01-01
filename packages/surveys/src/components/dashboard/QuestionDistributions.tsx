'use client';

/**
 * How the questions the author added were answered.
 *
 * A survey's score has had its own chart since the beginning; the rest of the
 * form had nowhere to be read. One panel per choice question, counted over the
 * versions that were actually answered, so a question an author retired keeps
 * showing the answers it collected while it was live.
 */
import { ListChecks } from 'lucide-react';

import type { SurveyQuestionDistribution } from '@alga-psa/types';
import { Card, CardContent, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

type QuestionDistributionsProps = {
  questions: SurveyQuestionDistribution[];
};

export default function QuestionDistributions({ questions }: QuestionDistributionsProps) {
  const { t } = useTranslation('msp/surveys');

  return (
    <Card
      id="survey-question-distributions"
      className="border-border-200 shadow-sm transition-shadow duration-200 hover:shadow-md"
    >
      <CardHeader className="flex flex-row items-center justify-between space-y-0">
        <CardTitle className="text-base font-semibold text-text-900">
          {t('dashboard.questionDistributions.title', { defaultValue: 'Answers by question' })}
        </CardTitle>
        <div className="rounded-lg bg-primary-500/10 p-toolbar shadow-sm">
          <ListChecks className="h-4 w-4 text-primary-500" />
        </div>
      </CardHeader>
      <CardContent className="space-y-block">
        {questions.length === 0 ? (
          <p className="text-sm text-text-600">
            {t('dashboard.questionDistributions.empty', {
              defaultValue:
                'No answers yet to a question with a list of choices. Add one in the form designer and they will be counted here.',
            })}
          </p>
        ) : (
          questions.map((question) => (
            <div key={question.key} className="space-y-head">
              <div className="flex items-baseline justify-between gap-block">
                <p className="text-sm font-medium text-text-800">{question.label}</p>
                <p className="text-xs text-text-500">
                  {t('dashboard.questionDistributions.answerCount', {
                    defaultValue_one: '{{count}} answer',
                    defaultValue: '{{count}} answers',
                    count: question.totalAnswers,
                  })}
                </p>
              </div>
              <div className="space-y-fact">
                {question.options.map((option) => (
                  <div key={option.value} className="flex items-center gap-block">
                    <span className="w-40 shrink-0 truncate text-sm text-text-700">
                      {option.label}
                    </span>
                    <span
                      aria-hidden
                      className="h-2 rounded-full bg-primary-500/60"
                      style={{ width: `${Math.max(2, option.percentage)}%` }}
                    />
                    <span className="text-xs text-text-600">
                      {option.count} · {option.percentage.toFixed(1)}%
                    </span>
                  </div>
                ))}
              </div>
            </div>
          ))
        )}
      </CardContent>
    </Card>
  );
}
