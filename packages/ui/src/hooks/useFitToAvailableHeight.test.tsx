// @vitest-environment jsdom
/**
 * The fitted designer height: the hook hands back the height that makes the element, and the
 * page chrome under it, end exactly where its scroll container ends.
 */
import React, { useRef } from 'react';
import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { useFitToAvailableHeight } from './useFitToAvailableHeight';

interface Geometry {
  areaTop: number;
  areaHeight: number;
  cardPaddingBottom: number;
  /** Bottom edge of a card that is taller than what is in it, as a page frame with `min-h-full` is. */
  cardBottom?: number;
  containerTop: number;
  containerClientHeight: number;
  containerPaddingBottom: number;
}

function Harness({ enabled = true, minHeight = 320, footer = false }: { enabled?: boolean; minHeight?: number; footer?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const height = useFitToAvailableHeight(ref, { enabled, minHeight });

  return (
    <div id="scroll-container" style={{ overflowY: 'auto', paddingBottom: '24px' }}>
      <div id="card" style={{ paddingBottom: '24px' }}>
        <div id="designer-area" ref={ref} data-height={height === null ? '' : String(height)} />
        {footer && <div id="footer" />}
      </div>
    </div>
  );
}

const measuredHeight = () => document.getElementById('designer-area')?.getAttribute('data-height');

const stubGeometry = (geometry: Geometry) => {
  const container = document.getElementById('scroll-container') as HTMLElement;
  const card = document.getElementById('card') as HTMLElement;
  const area = document.getElementById('designer-area') as HTMLElement;

  Object.defineProperty(container, 'clientHeight', { configurable: true, value: geometry.containerClientHeight });
  container.getBoundingClientRect = () =>
    ({ top: geometry.containerTop, height: geometry.containerClientHeight } as DOMRect);
  area.getBoundingClientRect = () =>
    ({
      top: geometry.areaTop,
      height: geometry.areaHeight,
      bottom: geometry.areaTop + geometry.areaHeight,
    } as DOMRect);
  card.getBoundingClientRect = () =>
    ({ bottom: geometry.cardBottom ?? geometry.areaTop + geometry.areaHeight + geometry.cardPaddingBottom } as DOMRect);

  window.dispatchEvent(new Event('resize'));
};

// A 900px window: 66px of app header above the scroll container, 24px of page padding below
// the card, and the card's own 24px under the designer.
const window900 = (areaHeight: number): Geometry => ({
  areaTop: 420,
  areaHeight,
  cardPaddingBottom: 24,
  containerTop: 66,
  containerClientHeight: 834,
  containerPaddingBottom: 24,
});

afterEach(() => {
  cleanup();
});

describe('useFitToAvailableHeight', () => {
  it('shrinks an area that overflows the page down to the room it has', async () => {
    render(<Harness />);
    // 504px is what the viewport-budget height gives on a 900px window, and it overflows.
    stubGeometry(window900(504));

    await waitFor(() => expect(measuredHeight()).toBe('432'));
  });

  it('grows an area that leaves room unused to the same fit', async () => {
    render(<Harness />);
    stubGeometry(window900(300));

    await waitFor(() => expect(measuredHeight()).toBe('432'));
  });

  it('grows into the room a page frame as tall as the window leaves free', async () => {
    render(<Harness />);
    stubGeometry({ ...window900(300), cardBottom: 876 });

    await waitFor(() => expect(measuredHeight()).toBe('432'));
  });

  it('gives the same height while the page is scrolled', async () => {
    render(<Harness />);
    const scrolled = window900(300);
    document.getElementById('scroll-container')!.scrollTop = 100;
    stubGeometry({ ...scrolled, areaTop: scrolled.areaTop - 100 });

    await waitFor(() => expect(measuredHeight()).toBe('432'));
  });

  it('leaves room for what stands under it', async () => {
    render(<Harness footer />);
    const footer = document.getElementById('footer') as HTMLElement;
    footer.getBoundingClientRect = () => ({ bottom: 420 + 300 + 50 } as DOMRect);
    stubGeometry(window900(300));

    await waitFor(() => expect(measuredHeight()).toBe('382'));
  });

  it('never goes below the floor, leaving a very short window to scroll', async () => {
    render(<Harness />);
    stubGeometry({ ...window900(504), containerClientHeight: 300 });

    await waitFor(() => expect(measuredHeight()).toBe('320'));
  });

  it('measures nothing while disabled', async () => {
    render(<Harness enabled={false} />);
    stubGeometry(window900(504));

    await waitFor(() => expect(measuredHeight()).toBe(''));
  });
});
