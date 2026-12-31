// @vitest-environment jsdom
import React from 'react';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { act, cleanup, render, screen } from '@testing-library/react';
import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import TransformsWorkspace from './TransformsWorkspace';
import { useInvoiceDesignerStore } from '../state/designerStore';
import { createInitialPreviewSessionState } from '../preview/previewSessionState';

vi.mock('@alga-psa/ui/hooks/useFeatureFlag', () => ({
  useFeatureFlag: () => ({ enabled: true, loading: false, error: null }),
}));

// The shared test setup echoes default values; plural forms need the real i18next.
vi.mock('@alga-psa/ui/lib/i18n/client', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTranslation: (await import('react-i18next')).useTranslation,
}));

// Read, not imported: a static JSON import from server/ closes a project dependency cycle.
const invoicing = (locale: string) =>
  JSON.parse(readFileSync(
    path.resolve(__dirname, `../../../../../../server/public/locales/${locale}/msp/invoicing.json`),
    'utf8',
  ));

const filterOn = (id: string, value: string[]) => ({
  id,
  type: 'filter' as const,
  predicate: { type: 'comparison' as const, path: 'category', op: 'in' as const, value },
});

const renderOperations = async (locale: string) => {
  await i18n.changeLanguage(locale);
  act(() => {
    useInvoiceDesignerStore.getState().setTransforms({
      sourceBindingId: 'lineItems',
      outputBindingId: 'lineItems.shaped',
      operations: [
        filterOn('one', ['a']),
        filterOn('two', ['a', 'b']),
        filterOn('five', ['a', 'b', 'c', 'd', 'e']),
        { id: 'sort', type: 'sort', keys: [{ path: 'total', direction: 'desc' }, { path: '' }] },
        { id: 'aggregate', type: 'aggregate', aggregations: [{ id: 'lines', op: 'count' }] },
      ],
    });
  });
  render(
    <TransformsWorkspace
      previewState={createInitialPreviewSessionState()}
      previewData={null}
      activeSample={null}
      onSourceKindChange={() => {}}
      onSampleChange={() => {}}
      onExistingInvoiceChange={() => {}}
      onClearExistingInvoice={() => {}}
      loadExistingInvoiceOptions={async () => ({ options: [], total: 0 })}
    />
  );
};

describe('TransformsWorkspace operation summaries', () => {
  beforeAll(async () => {
    await i18n.use(initReactI18next).init({
      lng: 'en',
      fallbackLng: 'en',
      ns: ['msp/invoicing'],
      resources: Object.fromEntries(['en', 'de', 'pl'].map((locale) => [locale, { 'msp/invoicing': invoicing(locale) }])),
      interpolation: { escapeValue: false },
      react: { useSuspense: false },
    });
  });

  afterEach(() => {
    cleanup();
    useInvoiceDesignerStore.getState().resetWorkspace();
  });

  it.each([
    ['en', ['category In list [1 item]', 'category In list [2 items]', 'total Descending, field Ascending', 'Count rows -> lines']],
    ['de', ['category In Liste [1 Element]', 'category In Liste [2 Elemente]', 'total Absteigend, Feld Aufsteigend', 'Anzahl Zeilen -> lines']],
  ])('counts list values and uses the picker labels (%s)', async (locale, texts) => {
    await renderOperations(locale);
    for (const text of texts) {
      expect(screen.getAllByText(text).length, text).toBeGreaterThan(0);
    }
  });

  it('uses the Polish plural forms', async () => {
    await renderOperations('pl');
    expect(screen.getAllByText(/\[1 element\]/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/\[2 elementy\]/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/\[5 elementów\]/).length).toBeGreaterThan(0);
  });

  it('explains an incomplete pipeline in the language of the reader', async () => {
    await renderOperations('de');
    act(() => {
      useInvoiceDesignerStore.getState().setTransforms({ sourceBindingId: '', outputBindingId: '', operations: [filterOn('one', ['a'])] });
    });

    expect(screen.getAllByText('Wählen Sie eine Quellsammlung aus, bevor Sie Transformationen erstellen.').length).toBeGreaterThan(0);
    expect(screen.queryByText('Choose a source collection before authoring transforms.')).toBeNull();
  });

  it('names the operation that cannot follow a grouping', async () => {
    await renderOperations('de');
    act(() => {
      useInvoiceDesignerStore.getState().setTransforms({
        sourceBindingId: 'lineItems',
        outputBindingId: 'lineItems.shaped',
        operations: [{ id: 'by-category', type: 'group', key: 'category' }, filterOn('late', ['a'])],
      });
    });

    expect(screen.getAllByText('Der Vorgang „late“ (Filter) kann nicht nach einer gruppierten Ausgabe ausgeführt werden.').length).toBeGreaterThan(0);
  });
});
