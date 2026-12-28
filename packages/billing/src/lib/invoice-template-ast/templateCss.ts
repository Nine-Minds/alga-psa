/// <reference path="./css-tree.d.ts" />
import { lexer } from 'css-tree';

export const TEMPLATE_CSS_IDENTIFIER = /^[a-zA-Z0-9_-]+$/;

// Only properties the AST defines can become declarations, including for
// stored ASTs that predate validation.
export const TEMPLATE_STYLE_PROPERTIES = new Set([
  'display', 'flexDirection', 'width', 'height', 'minWidth', 'minHeight', 'maxWidth', 'maxHeight',
  'flexGrow', 'flexShrink', 'flexBasis', 'padding', 'margin', 'border', 'borderRadius', 'gap',
  'justifyContent', 'alignItems', 'gridTemplateColumns', 'gridTemplateRows', 'gridAutoFlow',
  'flex', 'aspectRatio', 'objectFit', 'objectPosition', 'color', 'backgroundColor', 'borderColor',
  'fontSize', 'fontWeight', 'fontFamily', 'fontStyle', 'lineHeight', 'textAlign', 'tableLayout',
  'whiteSpace', 'overflow', 'overflowWrap', 'breakInside', 'breakAfter', 'breakBefore',
]);

export function toCssProperty(property: string): string {
  return property.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
}

function safeSyntax(value: string): boolean {
  return value.length <= 1024 && value.trim().length > 0 &&
    !/[;{}<>\\@!\x00-\x1f\x7f]|\/\*|\b(?:url|expression|image-set)\s*\(/i.test(value) &&
    !/["']/.test(value.replace(/"[^"]*"|'[^']*'/g, ''));
}

export function isTemplateStyleValue(property: string, value: unknown): value is string | number {
  if (!TEMPLATE_STYLE_PROPERTIES.has(property)) return false;
  if (typeof value !== 'string' && (typeof value !== 'number' || !Number.isFinite(value))) return false;
  const css = String(value);
  if (!safeSyntax(css)) return false;
  const variable = /^var\(--[a-z0-9_-]+(?:,\s*(.+))?\)$/i.exec(css);
  if (variable) return variable[1] === undefined || isTemplateStyleValue(property, variable[1]);
  try {
    return lexer.matchProperty(toCssProperty(property), css).matched !== null;
  } catch {
    return false;
  }
}

export function isTemplateStyleToken(value: unknown): boolean {
  return ['color', 'width', 'padding', 'border', 'fontFamily', 'lineHeight', 'gridTemplateColumns']
    .some((property) => isTemplateStyleValue(property, value));
}

export function escapeStyleElementText(css: string): string {
  return css.replace(/</g, '\\3c ');
}
