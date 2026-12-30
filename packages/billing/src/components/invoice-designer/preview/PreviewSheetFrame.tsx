'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';

import { PREVIEW_SHEET_CLASS } from '../../../lib/invoice-template-ast/previewSheet';
import { attachPreviewPan, resolvePreviewPanScroller, type PreviewPan } from './previewPan';
import {
  computePreviewSheetScale,
  PREVIEW_SHEET_GUTTER_PX as SHEET_GUTTER_PX,
  readPreviewSheetMetrics,
  type PreviewSheetFit,
  type PreviewZoomMode,
} from './previewSheetScale';

/** Height budget a label is fitted into, and the fixed height of an unframed document preview. */
const FIT_HEIGHT_PX = 640;
/** A paginated document sheet carries its page number; a label sheet stands alone. */
const PAGE_NUMBER_ATTRIBUTE = 'data-preview-page';

interface PreviewSheetFrameProps {
  html: string;
  title: string;
  zoomMode: PreviewZoomMode;
  /** Reports the applied scale (for the zoom control's label), or null when the HTML has no sheet. */
  onScaleChange?: (scale: number | null) => void;
  automationId?: string;
  /** Expand a continuous document so the surrounding preview pane can scroll it. */
  fitContent?: boolean;
}

/**
 * The authoritative preview iframe. The server draws the markup on sheets the size of the paper it
 * prints on — one cell for a label, one per printed page for a document — and this frame zooms them
 * (fit or 100%) and sizes itself to the result, so a 4 x 2 in label shows as a label instead of a
 * speck in the corner of a full-width page, and a quote shows as the pages it will be read as.
 * HTML without a sheet uses a fixed height unless the caller requests content height.
 */
export function PreviewSheetFrame({ html, title, zoomMode, onScaleChange, automationId, fitContent = false }: PreviewSheetFrameProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const [frameHeight, setFrameHeight] = useState<number>(FIT_HEIGHT_PX);
  const [hasSheet, setHasSheet] = useState(false);
  const onScaleChangeRef = useRef(onScaleChange);
  onScaleChangeRef.current = onScaleChange;

  const layout = useCallback(() => {
    const iframe = iframeRef.current;
    const container = containerRef.current;
    const doc = iframe?.contentDocument;
    if (!iframe || !container || !doc?.documentElement) return;

    const sheets = Array.from(doc.querySelectorAll<HTMLElement>(`.${PREVIEW_SHEET_CLASS}`));
    const metrics = readPreviewSheetMetrics(sheets[0] ?? null);
    if (sheets.length > 0 && metrics) {
      // A document is a stack of pages to scroll through, so it is fitted to the pane's width; a label
      // is a single sheet that has to be visible whole.
      const fit: PreviewSheetFit = sheets[0].hasAttribute(PAGE_NUMBER_ATTRIBUTE) ? 'width' : 'box';
      const scale = computePreviewSheetScale(
        metrics,
        {
          widthPx: container.clientWidth - SHEET_GUTTER_PX * 2,
          heightPx: FIT_HEIGHT_PX - SHEET_GUTTER_PX * 2,
        },
        zoomMode,
        fit,
      );
      // CSS zoom (not transform) so the scaled sheet takes up its scaled size and the frame can measure it.
      sheets.forEach((sheet) => sheet.style.setProperty('zoom', String(scale)));
      onScaleChangeRef.current?.(scale);
      setHasSheet(true);
    } else {
      // Continuous invoice previews let the surrounding pane handle scrolling.
      onScaleChangeRef.current?.(null);
      setHasSheet(false);
      if (!fitContent) {
        setFrameHeight(FIT_HEIGHT_PX);
        return;
      }
    }
    // Measure the body, not the root: the root's scrollHeight never drops below the frame's own height,
    // so a frame sized from it could grow (100%) but never shrink back (fit).
    const root = doc.documentElement;
    const horizontalScrollbarPx = root.scrollWidth > root.clientWidth ? 18 : 0;
    const contentHeight = doc.body ? Math.ceil(doc.body.getBoundingClientRect().height) + horizontalScrollbarPx : 0;
    if (contentHeight > 0 || fitContent) setFrameHeight(Math.max(1, contentHeight));
  }, [fitContent, zoomMode]);

  // A sheet wider than the pane (100% on a narrow screen) is dragged into view rather than chased
  // with a scrollbar that sits below every page of the document.
  const panRef = useRef<PreviewPan | null>(null);
  const relayout = useCallback(() => {
    layout();
    panRef.current?.refresh();
  }, [layout]);
  // Observers outlive renders, so they call the CURRENT layout (current zoom mode), never a stale one.
  const layoutRef = useRef(relayout);
  layoutRef.current = relayout;

  // Re-lay out when the zoom mode changes (the iframe document stays loaded).
  useEffect(() => {
    relayout();
  }, [relayout, html]);

  // Re-fit when the pane resizes.
  useEffect(() => {
    const container = containerRef.current;
    if (!container || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(() => layoutRef.current());
    observer.observe(container);
    return () => observer.disconnect();
  }, []);

  useEffect(() => () => {
    panRef.current?.dispose();
    panRef.current = null;
  }, []);

  // Each srcdoc load is a fresh document: lay it out, and re-fit when it grows (late images, fonts).
  // The observer dies with the document it watches, and so does the pan it is dragged by.
  const handleLoad = useCallback(() => {
    const iframe = iframeRef.current;
    const doc = iframe?.contentDocument;
    panRef.current?.dispose();
    panRef.current = doc ? attachPreviewPan(doc, resolvePreviewPanScroller(iframe)) : null;
    layoutRef.current();
    const frameWindow = iframe?.contentWindow as (Window & { ResizeObserver?: typeof ResizeObserver }) | null;
    const body = doc?.body;
    if (frameWindow?.ResizeObserver && body) {
      new frameWindow.ResizeObserver(() => layoutRef.current()).observe(body);
    }
  }, []);

  return (
    <div ref={containerRef} className="w-full">
      <iframe
        ref={iframeRef}
        title={title}
        srcDoc={html}
        sandbox="allow-same-origin"
        onLoad={handleLoad}
        style={{ height: frameHeight }}
        className={`block w-full border-0${hasSheet ? '' : ' bg-white'}`}
        data-automation-id={automationId}
      />
    </div>
  );
}
