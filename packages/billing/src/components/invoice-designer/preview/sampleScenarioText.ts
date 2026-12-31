import type { TFunction } from 'i18next';

type SampleScenarioText = { id: string; label: string; description: string };

/**
 * Name and description of a sample scenario in the reader's language, from `msp/invoicing`. The
 * document inside the scenario is sample content and stays as written.
 */
export const translateSampleScenario = (t: TFunction, scenario: SampleScenarioText): SampleScenarioText => {
  const key = `designer.workspace.preview.scenarios.${scenario.id}`;
  return {
    id: scenario.id,
    label: t(`${key}.label`, { defaultValue: scenario.label }),
    description: t(`${key}.description`, { defaultValue: scenario.description }),
  };
};
