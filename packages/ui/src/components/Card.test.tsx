// @vitest-environment jsdom
import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { CardContent } from './Card';

afterEach(cleanup);

const paddingOf = (className?: string, flush?: boolean) => {
  render(<CardContent className={className} flush={flush}>Content</CardContent>);
  return screen.getByText('Content').className.split(/\s+/).filter((name) => /^(first:)?p[xytrbl]?-/.test(name));
};

describe('CardContent', () => {
  it('has a top padding only as the first part of a card: else the header stands above it', () => {
    expect(paddingOf()).toEqual(['p-card', 'pt-0', 'first:pt-card-y']);
  });

  it('has no padding for a table that goes from edge to edge', () => {
    expect(paddingOf(undefined, true)).toEqual([]);
  });
});
