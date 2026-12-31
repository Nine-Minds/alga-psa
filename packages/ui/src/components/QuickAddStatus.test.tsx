import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';
import { QuickAddStatus } from './QuickAddStatus';
import { initFormTestI18n } from './formTestI18n';

beforeAll(async () => {
  await initFormTestI18n();
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as never;
});
afterEach(cleanup);

it('links missing and duplicate status names and submits a trimmed new status', async () => {
  const createStatus = vi.fn().mockResolvedValue({ name: 'Review' });
  const onStatusCreated = vi.fn();
  render(<QuickAddStatus open onOpenChange={vi.fn()} onStatusCreated={onStatusCreated}
    statusType="project_task" existingStatuses={[{ name: 'Done' }]} createStatus={createStatus} />);
  const save = screen.getByRole('button', { name: 'Save' });
  expect(save).toBeEnabled();
  fireEvent.click(save);
  const link = screen.getByRole('button', { name: 'Status name' });
  fireEvent.click(link);
  const name = screen.getByRole('textbox', { name: /Status name/ });
  expect(name).toHaveFocus();
  fireEvent.change(name, { target: { value: ' done ' } });
  fireEvent.click(save);
  expect(screen.getByText('A status with this name already exists')).toBeInTheDocument();
  expect(createStatus).not.toHaveBeenCalled();
  fireEvent.change(name, { target: { value: ' Review ' } });
  fireEvent.click(save);
  expect(createStatus).toHaveBeenCalledWith(expect.objectContaining({ name: 'Review' }));
  await vi.waitFor(() => expect(onStatusCreated).toHaveBeenCalledOnce());
});
