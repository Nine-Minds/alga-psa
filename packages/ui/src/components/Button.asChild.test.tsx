/** @vitest-environment jsdom */

import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Button } from './Button';

vi.mock('../lib/i18n/client', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

afterEach(cleanup);

describe('Button type attribute', () => {
  it('defaults a native button to type="button"', () => {
    render(<Button id="native">Save</Button>);
    expect(screen.getByRole('button', { name: 'Save' }).getAttribute('type')).toBe('button');
  });

  it('keeps an explicit type on a native button', () => {
    render(<Button id="submit" type="submit">Submit</Button>);
    expect(screen.getByRole('button', { name: 'Submit' }).getAttribute('type')).toBe('submit');
  });

  // `<a type="button">` matches Tailwind preflight's [type='button'] rule, whose
  // `appearance: button` draws a native OS button instead of the variant styling.
  it('puts no type on an asChild link', () => {
    render(<Button id="link" variant="outline" asChild><a href="/somewhere">View details</a></Button>);
    const link = screen.getByRole('link', { name: 'View details' });
    expect(link.hasAttribute('type')).toBe(false);
    expect(link.className).toContain('inline-flex');
  });
});
