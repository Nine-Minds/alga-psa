/** @vitest-environment jsdom */
import React from 'react';
import { render } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { Input } from './Input';

const { register, updateMetadata } = vi.hoisted(() => ({ register: vi.fn(), updateMetadata: vi.fn() }));
vi.mock('../ui-reflection/useAutomationIdAndRegister', () => ({
  useAutomationIdAndRegister: (metadata: unknown) => {
    register(metadata);
    return { automationIdProps: {}, updateMetadata };
  },
}));

it('keeps password values out of registration and subsequent metadata updates', () => {
  const { rerender } = render(<Input type="password" value="initial-secret" readOnly />);
  rerender(<Input type="password" value="changed-secret" disabled readOnly />);
  for (const fn of [register, updateMetadata]) {
    expect(fn).toHaveBeenCalled();
    for (const [metadata] of fn.mock.calls) expect(metadata.value).toBeUndefined();
  }
  rerender(<Input type="text" value="public" readOnly />);
  expect(updateMetadata).toHaveBeenLastCalledWith(expect.objectContaining({ value: 'public' }));
});
