/* @vitest-environment jsdom */

import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const t = (key: string, options?: string | Record<string, unknown>) => {
    const values = typeof options === 'string' ? { defaultValue: options } : options ?? {};
    return String(values.defaultValue ?? key).replace(/\{\{(\w+)\}\}/g, (_match, name) => String(values[name] ?? ''));
  };
  return { useOptionalI18n: () => undefined, useTranslation: () => ({ t }) };
});

import { MeetingAttendeesPicker } from './MeetingAttendeesPicker';

afterEach(cleanup);

describe('MeetingAttendeesPicker', () => {
  it('is one named group, and says a wrong address under the email field', async () => {
    const user = userEvent.setup();
    const onAttendeesChange = vi.fn();
    render(<MeetingAttendeesPicker id="attendees" users={[]} contacts={[]} onAttendeesChange={onAttendeesChange} />);

    expect(screen.getByRole('group', { name: 'Attendees' })).toHaveAccessibleDescription(
      'Attendees receive a Teams calendar invite from the meeting organizer.',
    );

    await user.click(screen.getByRole('tab', { name: 'Email' }));
    const email = screen.getByRole('textbox', { name: 'Email' });
    fireEvent.change(email, { target: { value: 'nobody' } });
    await user.click(screen.getByRole('button', { name: 'Add' }));
    expect(email).toHaveAccessibleDescription('Enter a valid email address.');

    fireEvent.change(email, { target: { value: 'dana@example.com' } });
    await user.click(screen.getByRole('button', { name: 'Add' }));
    expect(onAttendeesChange).toHaveBeenLastCalledWith([{ emailAddress: 'dana@example.com', name: undefined }]);

    await user.click(screen.getByRole('button', { name: 'Remove dana@example.com' }));
    expect(onAttendeesChange).toHaveBeenLastCalledWith([]);
  });
});
