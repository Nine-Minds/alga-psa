// @vitest-environment jsdom
import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { CardContent } from './Card';

afterEach(cleanup);

const paddingOf = (className?: string) => {
  render(<CardContent className={className}>Content</CardContent>);
  return screen.getByText('Content').className.split(/\s+/).filter((name) => /^p[xytrbl]?-/.test(name));
};

describe('CardContent', () => {
  it('has no top padding of its own: a card header stands above it', () => {
    expect(paddingOf()).toEqual(['p-card', 'pt-0']);
  });

  it('gives way to the padding of the whole box a screen sets', () => {
    expect(paddingOf('p-empty text-center')).toEqual(['p-empty']);
  });

  it('gives way to the top padding a screen sets', () => {
    expect(paddingOf('pt-card-y')).toEqual(['p-card', 'pt-card-y']);
  });
});
