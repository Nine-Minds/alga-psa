/**
 * A form's colors are the author's, but an unstyled form must stay unstyled:
 * the host's theming (the client portal's dark mode) is what decides then.
 */
import { describe, expect, it } from 'vitest';

import {
  collectFormAppearanceWarnings,
  contrastRatio,
  formAccentButtonStyle,
  formPageStyle,
  formSurfaceStyle,
  normalizeFormAppearance,
  normalizeHexColor,
  readableTextColor,
} from './formAppearance';
import { normalizeBasicFormSchema } from './formSchema';

describe('appearance normalization', () => {
  it('keeps #rgb and #rrggbb, lowercased, and drops everything else', () => {
    expect(normalizeHexColor('#FFF')).toBe('#fff');
    expect(normalizeHexColor('  #A1B2C3 ')).toBe('#a1b2c3');
    for (const bad of ['fff', '#ff', '#gggggg', 'red', 'rgb(0,0,0)', '', null, 7]) {
      expect(normalizeHexColor(bad), String(bad)).toBeNull();
    }
  });

  it('returns undefined when nothing usable survives', () => {
    expect(normalizeFormAppearance({ accent: 'teal' })).toBeUndefined();
    expect(normalizeFormAppearance(null)).toBeUndefined();
    expect(normalizeFormAppearance([])).toBeUndefined();
    expect(normalizeFormAppearance({ accent: '#102030', nonsense: '#fff' })).toEqual({
      accent: '#102030',
    });
  });

  it('rides along on the form settings', () => {
    const schema = normalizeBasicFormSchema({
      fields: [],
      settings: { layout: { width: 'wide' }, appearance: { text: '#111111', accent: 'nope' } },
    });
    expect(schema.settings?.appearance).toEqual({ text: '#111111' });
    expect(
      normalizeBasicFormSchema({ fields: [], settings: { appearance: { accent: 'nope' } } }).settings,
    ).toBeUndefined();
  });
});

describe('styles', () => {
  it('emits nothing at all when the author set no colors', () => {
    expect(formSurfaceStyle(undefined)).toBeUndefined();
    expect(formSurfaceStyle({ accent: '#123456' })).toBeUndefined();
    expect(formAccentButtonStyle({})).toBeUndefined();
    expect(formPageStyle({ cardBackground: '#ffffff' })).toBeUndefined();
  });

  it('emits only the properties that were set', () => {
    expect(formSurfaceStyle({ cardBackground: '#ffffff' })).toEqual({ backgroundColor: '#ffffff' });
    expect(formSurfaceStyle({ text: '#101010' })).toEqual({ color: '#101010' });
    expect(formPageStyle({ pageBackground: '#eeeeee' })).toEqual({ backgroundColor: '#eeeeee' });
  });

  it('picks button text by luminance so a pale accent is still readable', () => {
    expect(readableTextColor('#ffe066')).toBe('#000000');
    expect(readableTextColor('#102a43')).toBe('#ffffff');
    expect(formAccentButtonStyle({ accent: '#ffe066' })).toEqual({
      backgroundColor: '#ffe066',
      color: '#000000',
      borderColor: '#ffe066',
    });
  });
});

describe('contrast guard', () => {
  it('measures WCAG contrast', () => {
    expect(contrastRatio('#000000', '#ffffff')).toBeCloseTo(21, 2);
    expect(contrastRatio('#777777', '#777777')).toBeCloseTo(1, 5);
  });

  it('warns about unreadable text and an invisible card, and stays quiet otherwise', () => {
    expect(
      collectFormAppearanceWarnings({ text: '#eeeeee', cardBackground: '#ffffff' }).map((w) => w.key),
    ).toContain('text');
    expect(
      collectFormAppearanceWarnings({ cardBackground: '#ffffff', pageBackground: '#fefefe' }).map(
        (w) => w.key,
      ),
    ).toContain('cardBackground');
    expect(collectFormAppearanceWarnings({ text: '#111111', cardBackground: '#ffffff' })).toEqual([]);
    // One side unset means the other side is the host's theme, which we cannot measure.
    expect(collectFormAppearanceWarnings({ text: '#eeeeee' })).toEqual([]);
    expect(collectFormAppearanceWarnings(undefined)).toEqual([]);
  });
});
