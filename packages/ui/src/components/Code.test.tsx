/** @vitest-environment jsdom */

import '@testing-library/jest-dom/vitest';
import React from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { cn } from '../lib/utils';
import { Code, CodeBlock, KeyCap, TextPreview } from './Code';

afterEach(() => cleanup());

describe('TextPreview', () => {
  it.each([undefined, 'text/plain', 'text/markdown'])('preserves lines without assuming %s is code', (mimeType) => {
    const text = 'First line\nSecond line';
    const { container } = render(<TextPreview mimeType={mimeType}>{text}</TextPreview>);
    expect(container.firstChild).toHaveClass('whitespace-pre-wrap', 'break-words');
    expect(container.firstChild?.textContent).toBe(text);
    expect(container.querySelector('pre, .font-code')).toBeNull();
  });

  it.each(['application/json', 'Text/CSV; charset=utf-8'])('marks %s as structured data', (mimeType) => {
    const { container } = render(<TextPreview mimeType={mimeType} className="text-sm">42</TextPreview>);
    expect(container.querySelector('pre')).toHaveClass('font-code', 'text-sm');
  });
});

describe('monospace markers', () => {
  it('stay next to a weight and a size', () => {
    expect(cn('font-identifier', 'font-medium')).toBe('font-identifier font-medium');
    expect(cn('font-code', 'text-xs')).toBe('font-code text-xs');
  });

  it('are on every shared piece', () => {
    render(<><Code>a.b</Code><CodeBlock>{'{}'}</CodeBlock><KeyCap>K</KeyCap></>);
    expect(screen.getByText('a.b')).toHaveClass('font-code');
    expect(screen.getByText('{}')).toHaveClass('font-code');
    expect(screen.getByText('K')).toHaveClass('font-code');
  });

  it('take the colour and the spacing of the caller over their own', () => {
    render(<Code boxed className="bg-destructive/15 px-control-x">field</Code>);
    expect(screen.getByText('field').className).toBe('font-code rounded py-0.5 bg-destructive/15 px-control-x');
  });

  it('leave the box out on request', () => {
    render(<CodeBlock boxed={false} className="mt-head">log</CodeBlock>);
    expect(screen.getByText('log').className).toBe('whitespace-pre-wrap break-words font-code mt-head');
  });
});
