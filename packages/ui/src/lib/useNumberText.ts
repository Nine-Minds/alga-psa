'use client';

import { useEffect, useRef, useState } from 'react';

export function clampNumber(value: number, min?: number, max?: number): number {
  if (min !== undefined && value < min) return min;
  if (max !== undefined && value > max) return max;
  return value;
}

interface NumberTextOptions {
  value: number | null | undefined;
  onChange?: (value: number | undefined) => void;
  /** Typed text as a number; NaN while the text is empty or incomplete. */
  parse: (text: string) => number;
  format: (value: number) => string;
  /** Drops what the field does not accept. */
  sanitize?: (raw: string, previous: string) => string;
  min?: number;
  max?: number;
}

/**
 * The text of a number field. While the user edits, the text is theirs: what the
 * parent answers to our own `onChange` is not drawn over it, whether that is the
 * same number, a rounded one or a default for an emptied field. `commit` (on
 * blur) tidies the text, applies the bounds and shows the value the parent holds.
 */
export function useNumberText({ value, onChange, parse, format, sanitize, min, max }: NumberTextOptions) {
  const held = value === undefined || value === null || Number.isNaN(value) ? undefined : value;
  const heldText = held === undefined ? '' : format(held);
  const [text, setText] = useState(heldText);
  const editing = useRef(false);
  const answering = useRef(false);

  useEffect(() => {
    if (answering.current) return;
    if (editing.current) {
      const typed = parse(text);
      if (!Number.isNaN(typed) && format(typed) === heldText) return;
    }
    setText(heldText);
  }, [heldText]);

  // Only the render that follows our own onChange counts as its answer.
  useEffect(() => {
    answering.current = false;
  });

  const emit = (next: number | undefined) => {
    answering.current = true;
    onChange?.(next);
  };

  const edit = (raw: string) => {
    const next = sanitize ? sanitize(raw, text) : raw;
    if (next === text) return;
    editing.current = true;
    setText(next);
    const typed = parse(next);
    emit(Number.isNaN(typed) ? undefined : typed);
  };

  /** Puts a number into the field as if it had been typed. */
  const enter = (next: number) => {
    editing.current = true;
    setText(format(next));
    if (next !== parse(text)) emit(next);
  };

  const commit = () => {
    if (!editing.current) return;
    editing.current = false;
    const typed = parse(text);
    if (Number.isNaN(typed)) {
      setText(heldText);
      return;
    }
    const bounded = clampNumber(typed, min, max);
    if (bounded === typed) {
      setText(format(held ?? typed));
    } else {
      setText(format(bounded));
      onChange?.(bounded);
    }
  };

  return { text, edit, enter, commit };
}
