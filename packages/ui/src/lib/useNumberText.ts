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
  /** The text while the field is focused, where it differs from `format`. Needs `focus` and `blur`. */
  formatFocused?: (value: number) => string;
  /** Drops what the field does not accept. */
  sanitize?: (raw: string) => string;
  min?: number;
  max?: number;
}

/**
 * The text of a number field. While the user edits, the text is theirs: what the
 * parent answers to our own `onChange` is not drawn over it, whether that is the
 * same number, a rounded one or a default for an emptied field. `commit` (on
 * blur or Enter) tidies the text, applies the bounds and shows the value the parent holds.
 */
export function useNumberText({ value, onChange, parse, format, formatFocused, sanitize, min, max }: NumberTextOptions) {
  const held = value === undefined || value === null || Number.isNaN(value) ? undefined : value;
  const heldText = held === undefined ? '' : format(held);
  const [text, setText] = useState(heldText);
  const editing = useRef(false);
  const answering = useRef(false);
  const focused = useRef(false);
  const show = (number: number) => (focused.current && formatFocused ? formatFocused(number) : format(number));
  const showHeld = () => (held === undefined ? '' : show(held));

  useEffect(() => {
    if (answering.current) return;
    if (editing.current) {
      const typed = parse(text);
      if (!Number.isNaN(typed) && format(typed) === heldText) return;
    }
    setText(showHeld());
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
    const next = sanitize ? sanitize(raw) : raw;
    if (next === text) return;
    editing.current = true;
    setText(next);
    const typed = parse(next);
    emit(Number.isNaN(typed) ? undefined : typed);
  };

  /** Puts a number into the field as if it had been typed. */
  const enter = (next: number) => {
    editing.current = true;
    setText(show(next));
    if (next !== parse(text)) emit(next);
  };

  const commit = () => {
    if (!editing.current) return;
    editing.current = false;
    const typed = parse(text);
    if (Number.isNaN(typed)) {
      setText(showHeld());
      return;
    }
    const bounded = clampNumber(typed, min, max);
    if (bounded === typed) {
      setText(show(held ?? typed));
    } else {
      setText(show(bounded));
      onChange?.(bounded);
    }
  };

  /**
   * Swaps untouched text for its focused form. Emits nothing. The input is written here,
   * not only through state, so that the selection a Tab made survives.
   */
  const focus = (input: HTMLInputElement) => {
    focused.current = true;
    if (!formatFocused || editing.current) return;
    const shown = parse(text);
    if (Number.isNaN(shown)) return;
    const next = formatFocused(shown);
    const before = input.value;
    if (next === before) return;
    // Where a position in the old text lands once the characters that were dropped are gone.
    const moved = (position: number) => {
      let kept = 0;
      for (const character of before.slice(0, position)) {
        if (character.replace('\u2212', '-') === next[kept]) kept += 1;
      }
      return kept;
    };
    const start = moved(input.selectionStart ?? before.length);
    const end = moved(input.selectionEnd ?? before.length);
    input.value = next;
    input.setSelectionRange(start, end);
    setText(next);
  };

  const blur = () => {
    focused.current = false;
    if (editing.current) {
      commit();
      return;
    }
    // From the text, not the held value: an uncontrolled field holds none.
    const shown = parse(text);
    if (!Number.isNaN(shown)) setText(format(shown));
  };

  return { text, edit, enter, commit, focus, blur };
}
