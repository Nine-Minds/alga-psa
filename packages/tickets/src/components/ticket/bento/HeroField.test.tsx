/* @vitest-environment jsdom */
import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HeroField } from './HeroField';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

/** A field 270 wide: the label ends at `labelWidth`, the note stands against the right edge. */
function renderNote(labelWidth: number, noteWidth: number) {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    return (this.tagName === 'P' ? { left: 270 - noteWidth, right: 270 } : { left: 0, right: labelWidth }) as DOMRect;
  });
  render(<HeroField label="Priority" note="Impact × Urgency: Not assessed" noteId="note"><input /></HeroField>);
  return screen.getByText('Impact × Urgency: Not assessed');
}

describe('HeroField note', () => {
  it('stands beside the label when all of it fits', () => {
    expect(renderNote(55, 170).dataset.beside).toBe('true');
  });

  it('goes under the field, whole, when it would meet the label', () => {
    const note = renderNote(55, 232);
    expect(note.dataset.beside).toBe('false');
    expect(note.className).not.toContain('truncate');
  });
});
