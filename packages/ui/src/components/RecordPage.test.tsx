/** @vitest-environment jsdom */
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PageActions, RecordHeading, RecordPage } from './RecordPage';

vi.mock('../lib/i18n/client', () => ({
  useTranslation: () => ({ t: (_key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? _key }),
}));

afterEach(cleanup);

describe('RecordPage', () => {
  it('puts back control, media, name, status and actions in one heading row, in this order', () => {
    render(
      <RecordPage>
        <RecordHeading
          back={<button id="back">Back</button>}
          media={<img id="logo" alt="" />}
          title="Acme"
          badges={<span id="status">Active</span>}
          actions={<PageActions id="acme-actions" primary={<button id="edit">Edit</button>} />}
        />
      </RecordPage>,
    );
    const name = screen.getByRole('heading', { level: 1, name: 'Acme' });
    const row = name.closest('.mb-page-head')!;
    const parts = [...row.querySelectorAll('#back, #logo, h1, #status, #edit')];
    expect(parts.map((part) => part.id || part.tagName)).toEqual(['back', 'logo', 'H1', 'status', 'edit']);
  });

  it('gives the bottom edge itself, and none where the shell gives it', () => {
    const { container, rerender } = render(<RecordPage />);
    expect(container.firstChild).toHaveClass('pb-page-edge');
    rerender(<RecordPage edge="shell" />);
    expect(container.firstChild).not.toHaveClass('pb-page-edge');
  });
});
