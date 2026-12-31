// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import InteractionTypeSettings from '../../components/settings/general/InteractionTypeSettings';

const actions = vi.hoisted(() => ({
  getAvailableReferenceData: vi.fn(async () => [{ type_id: 'standard', type_name: 'Phone' }]),
  checkImportConflicts: vi.fn(async () => []),
  importReferenceData: vi.fn(() => new Promise(() => {})),
}));
vi.mock('@alga-psa/reference-data/actions/referenceDataActions', () => actions);
vi.mock('@alga-psa/clients/actions/interactionTypeActions', () => ({ getAllInteractionTypes: async () => [] }));
vi.mock('@alga-psa/auth/hooks/useDeletionValidation', () => ({ useDeletionValidation: () => ({}) }));
vi.mock('../../components/settings/general/QuickAddInteractionType', () => ({ QuickAddInteractionType: () => null }));
vi.mock('@alga-psa/ui', () => ({ DeleteEntityDialog: () => null }));
vi.mock('@alga-psa/ui/components/DataTable', () => ({ DataTable: () => null }));
vi.mock('@alga-psa/ui/components/InteractionIcon', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  useOptionalI18n: () => null,
}));
afterEach(cleanup);

it('links the empty selection and imports only the selected interaction type once', async () => {
  render(<InteractionTypeSettings />);
  fireEvent.click(await screen.findByText('interactions.types.actions.importStandard'));
  const submit = await screen.findByRole<HTMLButtonElement>('button', { name: 'interactions.types.actions.importSelected' });
  expect(submit.disabled).toBe(false);
  fireEvent.click(submit);
  expect(screen.getByRole('button', { name: 'interactions.types.title' })).toBeTruthy();
  expect(actions.checkImportConflicts).not.toHaveBeenCalled();
  expect(actions.importReferenceData).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('Phone'));
  fireEvent.submit(submit.form!);
  fireEvent.submit(submit.form!);
  await waitFor(() => expect(actions.importReferenceData).toHaveBeenCalledExactlyOnceWith('interaction_types', ['standard'], undefined, {}));
  expect(actions.checkImportConflicts).toHaveBeenCalledExactlyOnceWith('interaction_types', ['standard']);
});
