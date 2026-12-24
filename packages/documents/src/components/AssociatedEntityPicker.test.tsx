import React from 'react';
import { render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import AssociatedEntityPicker from './AssociatedEntityPicker';

vi.mock('../actions/documentActions', () => ({}));
vi.mock('@alga-psa/ui/context', () => ({ useClientPickerSearch: () => ({}) }));
vi.mock('@alga-psa/ui/hooks', () => ({ useClientNames: () => ({ clients: {} }) }));
vi.mock('@alga-psa/ui/components/ContactPicker', () => ({ ContactPicker: () => null }));
vi.mock('@alga-psa/ui/components/AsyncSearchableSelect', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (_key: string, options: string | { defaultValue: string }) =>
      typeof options === 'string' ? options : options?.defaultValue,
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
