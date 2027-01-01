// @vitest-environment jsdom

import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { TimeSheetComments } from '../src/components/time-management/approvals/TimeSheetComments';

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({ t: (key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key }),
  useFormatters: () => ({ formatDate: String }),
}));

afterEach(cleanup);

const renderComments = (timeSheetStatus: 'SUBMITTED' | 'CHANGES_REQUESTED', onAddComment = vi.fn(async () => {})) => {
  render(
    <TimeSheetComments
      comments={[]}
      onAddComment={onAddComment}
      timeSheetStatus={timeSheetStatus}
      timeSheetId="sheet-1"
      onCommentsUpdate={vi.fn()}
    />,
  );
  return onAddComment;
};

it('adds a comment from the create button', async () => {
  const onAddComment = renderComments('SUBMITTED');
  const button = screen.getByRole('button', { name: 'Add comment' });
  expect(button.querySelector('svg.lucide-plus')).toBeTruthy();

  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Looks right' } });
  fireEvent.click(button);
  await waitFor(() => expect(onAddComment).toHaveBeenCalledWith('Looks right'));
});

it('answers requested changes from a plain button', () => {
  renderComments('CHANGES_REQUESTED');
  expect(screen.getByRole('button', { name: 'Respond to changes' }).querySelector('svg')).toBeNull();
});
