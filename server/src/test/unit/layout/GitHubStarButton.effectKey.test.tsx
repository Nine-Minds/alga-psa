/** @vitest-environment jsdom */
import React from 'react';
import { cleanup, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

const i18n = vi.hoisted(() => ({ useTranslation: vi.fn() }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({ useTranslation: i18n.useTranslation }));
import GitHubStarButton from '@/components/layout/GitHubStarButton';

afterEach(() => { cleanup(); document.body.querySelectorAll('script').forEach((node) => node.remove()); });

const translator = () => ({ t: (_key: string, options?: { defaultValue?: string; repository?: string }) =>
  (options?.defaultValue ?? '').replace('{{repository}}', options?.repository ?? '') });

it('does not reload the external widget script when only the translation function changes', () => {
  i18n.useTranslation.mockImplementation(translator);
  const view = render(<GitHubStarButton />);
  expect(document.body.querySelectorAll('script[src="https://buttons.github.io/buttons.js"]')).toHaveLength(1);
  const script = document.body.querySelector('script[src="https://buttons.github.io/buttons.js"]');

  // i18n switches instances: a new `t` with identical output.
  i18n.useTranslation.mockImplementation(translator);
  view.rerender(<GitHubStarButton />);
  expect(document.body.querySelector('script[src="https://buttons.github.io/buttons.js"]')).toBe(script);
  expect(view.container.querySelectorAll('a.github-button')).toHaveLength(1);
});

it('re-inserts the widget when the translated label changes', () => {
  i18n.useTranslation.mockImplementation(translator);
  const view = render(<GitHubStarButton />);
  i18n.useTranslation.mockImplementation(() => ({ t: (_k: string, o?: { defaultValue?: string }) => `FR ${o?.defaultValue ?? ''}` }));
  view.rerender(<GitHubStarButton />);
  expect(view.container.querySelector('a.github-button')?.textContent).toBe('FR Star');
  expect(document.body.querySelectorAll('script[src="https://buttons.github.io/buttons.js"]')).toHaveLength(1);
});
