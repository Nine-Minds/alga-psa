import { readFileSync } from 'node:fs';
import path from 'node:path';
import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import AssociatedEntityPicker from './AssociatedEntityPicker';

// Read, not imported: a static JSON import from server/ closes a project dependency cycle.
const deCommon = JSON.parse(readFileSync(path.resolve(__dirname, '../../../../server/public/locales/de/common.json'), 'utf8'));

const locale = vi.hoisted(() => ({ current: null as unknown }));

afterEach(() => {
  cleanup();
  locale.current = null;
});

vi.mock('../actions/documentActions', () => ({}));
vi.mock('@alga-psa/ui/context', () => ({ useClientPickerSearch: () => ({}) }));
vi.mock('@alga-psa/ui/hooks', () => ({ useClientNames: () => ({ clients: {} }) }));
vi.mock('@alga-psa/ui/components/ContactPicker', () => ({ ContactPicker: () => null }));
vi.mock('@alga-psa/ui/components/AsyncSearchableSelect', () => ({
  default: ({ label, placeholder, searchPlaceholder, emptyMessage }: Record<string, string>) => (
    <div data-testid="entity-select">{[label, placeholder, searchPlaceholder, emptyMessage].join(' | ')}</div>
  ),
}));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (key: string, options?: string | Record<string, string>) => {
      const fallback = typeof options === 'string' ? options : options?.defaultValue;
      const translated = locale.current && key.split('.').reduce((node: any, part) => node?.[part], locale.current);
      return String(translated || fallback).replace(/\{\{(\w+)\}\}/g, (_match, name) => (options as any)?.[name] ?? '');
    },
  }),
}));

it('shows Project task in sentence case in the document type picker', () => {
  render(
    <AssociatedEntityPicker
      id="association"
      entityType="project_task"
      onEntityTypeChange={vi.fn()}
      onEntityChange={vi.fn()}
    />
  );

  expect(screen.getByRole('combobox')).toHaveTextContent('Project task');
});

const renderPicker = (entityType: string) => render(
  <AssociatedEntityPicker
    id="association"
    entityType={entityType}
    onEntityTypeChange={vi.fn()}
    onEntityChange={vi.fn()}
  />
);

it('keeps the English sentences around the entity type', () => {
  renderPicker('project_task');

  expect(screen.getByTestId('entity-select')).toHaveTextContent(
    'Project task | Select project task | Search project task... | No project task found'
  );
});

it('shows the entity type in German, alone and inside the sentences', () => {
  locale.current = deCommon;
  renderPicker('client');

  expect(screen.getByRole('combobox')).toHaveTextContent('Kunde');
  expect(screen.getByTestId('entity-select')).toHaveTextContent(
    'Kunde | Kunden auswählen | Kunden suchen... | Keine Treffer für Kunden'
  );
});
