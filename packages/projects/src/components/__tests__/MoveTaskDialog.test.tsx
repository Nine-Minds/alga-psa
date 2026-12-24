// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { useState, type ComponentProps } from 'react';
import { createInstance } from 'i18next';
import { localizeActionError } from '@alga-psa/auth/localizeActionError';
import { permissionError } from '@alga-psa/ui/lib/errorHandling';
import type { IProjectTask } from '@alga-psa/types';
import { Toaster, toast } from 'react-hot-toast';
import { afterEach, describe, expect, it, vi } from 'vitest';
import MoveTaskDialog from '../MoveTaskDialog';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string | { defaultValue?: string }) =>
      (typeof fallback === 'string' ? fallback : fallback?.defaultValue) ?? key,
  }),
}));

const locale = vi.hoisted(() => ({ language: 'en' }));
const catalog = (language: string) => JSON.parse(readFileSync(
  resolve(__dirname, '../../../../../server/public/locales', language, 'projects.json'),
  'utf8',
));
vi.mock('@alga-psa/ui/lib/i18n/serverOnly', () => ({
  getServerTranslation: async (_locale: unknown, namespace: string) => {
    const language = locale.language;
    const i18n = createInstance();
    await i18n.init({ lng: language, fallbackLng: false, resources: { [language]: { projects: catalog(language) } } });
    return { t: i18n.getFixedT(language, namespace) };
  },
}));

Element.prototype.scrollIntoView ??= () => undefined;
window.matchMedia ??= vi.fn().mockReturnValue({ matches: false });

const task = {
  task_id: 'task-1', task_name: 'Check delivery', phase_id: 'source-phase',
  project_status_mapping_id: 'source-status',
} as IProjectTask;

async function confirmMove(onConfirm: ComponentProps<typeof MoveTaskDialog>['onConfirm']) {
  function Fixture() {
    const [open, setOpen] = useState(true);
    return (
      <>
        <Toaster />
        <MoveTaskDialog isOpen={open} task={task} currentProjectId="project-1" onClose={() => setOpen(false)}
          projectTreeData={[{ type: 'phase', value: 'destination', label: 'Next phase' }]}
          onConfirm={async (...args) => {
            try {
              return await onConfirm(...args);
            } finally {
              setOpen(false);
            }
          }} />
      </>
    );
  }
  render(<Fixture />);
  fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Enter' });
  fireEvent.click(await screen.findByText('Next phase'));
  fireEvent.click(await screen.findByRole('button', { name: 'Confirm Move' }));
  await waitFor(() => expect(onConfirm).toHaveBeenCalledExactlyOnceWith('destination', undefined));
}

afterEach(() => {
  cleanup();
  toast.remove();
});

describe('MoveTaskDialog', () => {
  it.each(['en', 'de'])('displays the numbering permission refusal in %s', async (language) => {
    locale.language = language;
    const english = catalog('en').errors.permissions.moveTaskNumbering;
    const message = catalog(language).errors.permissions.moveTaskNumbering;
    const result = await localizeActionError(permissionError(english, 'projects:errors.permissions.moveTaskNumbering'));
    await confirmMove(vi.fn().mockResolvedValue(result));
    expect(await screen.findByText(message)).toBeTruthy();
    expect(screen.queryByText('Failed to move task')).toBeNull();
  });

  it.each(['returned error', 'rejection'])('uses the generic message for an unrelated %s', async (failure) => {
    const message = 'Unexpected server detail';
    const onConfirm = failure === 'returned error'
      ? vi.fn().mockResolvedValue(permissionError(message))
      : vi.fn().mockRejectedValue(new Error(message));
    await confirmMove(onConfirm);
    expect(await screen.findByText('Failed to move task')).toBeTruthy();
    expect(screen.queryByText(message)).toBeNull();
  });

  it('allows a permitted move to finish without a refusal message', async () => {
    await confirmMove(vi.fn().mockResolvedValue(undefined));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.queryByText(/phase numbering is restricted|Failed to move task/)).toBeNull();
  });
});
