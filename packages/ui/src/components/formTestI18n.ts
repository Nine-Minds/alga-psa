import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import i18next from 'i18next';
import { initReactI18next } from 'react-i18next';

/** The product's own English texts. Read at runtime: an import of server/ would add an Nx edge ui -> server. */
export async function initFormTestI18n(): Promise<void> {
  if (i18next.isInitialized) return;
  const common = JSON.parse(
    readFileSync(resolve(__dirname, '../../../../server/public/locales/en/common.json'), 'utf8'),
  );
  await i18next.use(initReactI18next).init({
    lng: 'en',
    fallbackLng: 'en',
    defaultNS: 'common',
    resources: { en: { common } },
    interpolation: { escapeValue: false },
  });
}
