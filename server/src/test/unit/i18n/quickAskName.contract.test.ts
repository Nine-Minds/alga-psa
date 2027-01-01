import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(__dirname, '../../../../..');
const locales = [
  'en',
  ...Object.keys(
    JSON.parse(fs.readFileSync(path.join(repoRoot, 'tools/i18n/locales.registry.json'), 'utf8')),
  ),
];

function readLocale(locale: string, namespace: string): Record<string, any> {
  const file = path.join(repoRoot, 'server/public/locales', locale, `${namespace}.json`);
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

describe('Quick ask name contract', () => {
  it.each(locales)('uses the window title wherever the feature is named (%s)', (locale) => {
    const title: string = readLocale(locale, 'msp/chat').quickAsk.title;
    const mentions = {
      shortcutLabel: readLocale(locale, 'msp/keyboard-shortcuts').actions.ai.quickAsk.label,
      headerHint: readLocale(locale, 'msp/core').header.quickAsk.shortcutHint,
      workflowHint: readLocale(locale, 'msp/workflows').inputMappingEditor.askAi.shortcutHint,
      settingsDescription: readLocale(locale, 'msp/settings').experimentalFeatures.features
        .aiAssistant.description,
    };

    for (const [where, text] of Object.entries(mentions)) {
      expect(text.toLowerCase(), where).toContain(title.toLowerCase());
    }
  });
});
