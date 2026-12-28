// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it } from 'vitest';
import { PreviewSheetFrame } from './PreviewSheetFrame';

it('keeps script execution out of preview frames and measures the document on load', () => {
  render(<PreviewSheetFrame html="<main>Preview</main>" title="Template preview" zoomMode="fit" />);
  const frame = screen.getByTitle('Template preview') as HTMLIFrameElement;
  expect(frame.getAttribute('sandbox')).toBe('allow-same-origin');
  const body = frame.contentDocument!.body;
  const sheet = frame.contentDocument!.createElement('div');
  sheet.className = 'alga-preview-sheet';
  sheet.setAttribute('data-sheet-width-px', '500');
  sheet.setAttribute('data-sheet-height-px', '640');
  body.append(sheet);
  const rect = body.getBoundingClientRect();
  body.getBoundingClientRect = () => ({ ...rect, height: 672 });
  fireEvent.load(frame);
  expect(parseInt(frame.style.height, 10)).toBeGreaterThanOrEqual(672);
});
