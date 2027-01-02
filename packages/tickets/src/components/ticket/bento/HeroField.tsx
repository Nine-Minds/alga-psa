'use client';

import React, { useLayoutEffect, useRef } from 'react';

/** A labelled field in the ticket's hero band. */
export function HeroField({ label, children, className, note, noteId }: {
  label: string;
  children: React.ReactNode;
  className?: string;
  /** Stands beside the label where all of it fits, else under the field. It is never cut. */
  note?: string;
  noteId?: string;
}) {
  const labelRowRef = useRef<HTMLDivElement>(null);
  const labelRef = useRef<HTMLSpanElement>(null);
  const noteRef = useRef<HTMLParagraphElement>(null);

  // How long the two texts are depends on the language, so a breakpoint can't decide this.
  useLayoutEffect(() => {
    const row = labelRowRef.current;
    const labelEl = labelRef.current;
    const noteEl = noteRef.current;
    if (!note || !row || !labelEl || !noteEl) return;
    const place = () => {
      noteEl.dataset.beside = 'true';
      const gap = noteEl.getBoundingClientRect().left - labelEl.getBoundingClientRect().right;
      noteEl.dataset.beside = String(gap >= 8);
    };
    place();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(place);
    observer.observe(row);
    // Its width changes when the web font arrives.
    observer.observe(labelEl);
    return () => observer.disconnect();
  }, [label, note]);

  return (
    <div className={`relative min-w-0 ${className ?? ''}`}>
      <div ref={labelRowRef} className="text-[10px] font-semibold uppercase tracking-wider text-[rgb(var(--color-text-400))] mb-title">
        <span ref={labelRef} className="inline-block">{label}</span>
      </div>
      {children}
      {note ? (
        <p
          ref={noteRef}
          id={noteId}
          className="mt-title break-words text-xs text-[rgb(var(--color-text-500))] data-[beside=true]:absolute data-[beside=true]:right-0 data-[beside=true]:top-0 data-[beside=true]:mt-0 data-[beside=true]:whitespace-nowrap data-[beside=true]:text-[11px] data-[beside=true]:leading-[15px]"
        >
          {note}
        </p>
      ) : null}
    </div>
  );
}
