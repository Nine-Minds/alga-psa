/** @vitest-environment jsdom */
import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { DraftEditorDialog } from '../src/components/dialogs/DraftEditorDialog';

afterEach(cleanup);

it('checks instructions only when rewriting, independently of Send', async () => {
  const generate = vi.fn().mockResolvedValue({ subject: 'Update', body: 'Hello' });
  render(<DraftEditorDialog isOpen onClose={vi.fn()} onGetRecipient={async () => 'recipient@example.com'}
    onSend={vi.fn()} onGenerate={generate} />);
  const rewrite = await screen.findByRole('button', { name: 'Rewrite' });
  fireEvent.click(rewrite);
  expect(generate).not.toHaveBeenCalled();
  expect(document.querySelector('[data-field-link]')?.textContent).toContain('Tell the agent');
  fireEvent.change(screen.getByPlaceholderText(/shorter, warmer/), { target: { value: 'Shorter' } });
  fireEvent.click(rewrite);
  expect(generate).toHaveBeenCalledWith({ instructions: 'Shorter', current_draft: undefined });
  expect(await screen.findByDisplayValue('Hello')).toBeTruthy();
});
