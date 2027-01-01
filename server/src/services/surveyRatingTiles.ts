/**
 * The rating row the survey email sends, as data and as pre-built HTML.
 *
 * Pure and dependency-free so the send path and the template tests can both
 * read it — surveyService.ts is a 'use server' module and cannot export a
 * synchronous helper.
 *
 * The HTML here is the fallback rendition for tenant copies customised around
 * {{rating_buttons_html}}; the stock template draws the same tiles itself from
 * `rating_options`, which is what lets the palette rewrite reach them.
 */

import { getRatingMark } from '@alga-psa/ui/form-fields/ratingMarks';

export type SurveyRatingOption = {
  rating: number;
  label: string;
  display: string;
  url: string;
};

/** Scales above five get the compact tile: a number under the mark, ten to a row. */
export const isCompactRatingScale = (scale: number): boolean => scale > 5;

export function buildRatingOptions(
  surveyUrl: string,
  scale: number,
  ratingType: string,
  labels: Record<string, string>
): SurveyRatingOption[] {
  return Array.from({ length: Math.max(0, scale) }, (_, index) => {
    const rating = index + 1;
    return {
      rating,
      label: labels[String(rating)] ?? String(rating),
      display: getRatingMark(rating, ratingType, scale),
      url: `${surveyUrl}?rating=${rating}`,
    };
  });
}

const TILE_BG = '#f8f5ff'; // INFO_BOX_BG
const TILE_BORDER = '#e6deff'; // INFO_BOX_BORDER
const TILE_TEXT = '#5b38b0'; // BRAND_DARK

/**
 * The same table of tiles the stored template renders. No flex, no grid, no
 * inline-block, no media query: Outlook drops all four, so the ten-cell row
 * relies on equal percentage widths to stay on one line on a phone.
 */
export function buildRatingButtonsHtml(options: SurveyRatingOption[], scale: number): string {
  const compact = isCompactRatingScale(scale);
  const cells = options
    .map(({ rating, label, display, url }) =>
      `<td align="center" valign="top"${compact ? ' width="10%"' : ''} style="padding:0;">`
      + `<a href="${escapeHtml(url)}" style="display:block;padding:${compact ? '6px 0' : '12px 4px'};`
      + `border-radius:10px;background:${TILE_BG};border:1px solid ${TILE_BORDER};color:${TILE_TEXT};`
      + 'text-decoration:none;font-weight:600;text-align:center;">'
      + `<span style="font-size:${compact ? '22px' : '30px'};line-height:1.1;">${escapeHtml(display)}</span>`
      + `<span style="display:block;margin-top:4px;font-size:${compact ? '11px' : '12px'};font-weight:600;">`
      + `${escapeHtml(compact ? String(rating) : label)}</span>`
      + '</a></td>')
    .join('');

  return '<table role="presentation" width="100%" cellpadding="0" '
    + `cellspacing="${compact ? '0' : '6'}" style="width:100%;max-width:600px;`
    + `border-collapse:${compact ? 'collapse' : 'separate'};margin:4px 0 10px 0;">`
    + `<tr>${cells}</tr></table>`;
}

/** One "<mark>: <url>" line per rating — the plain-text part only. */
export function buildRatingLinksText(options: SurveyRatingOption[]): string {
  return options.map(({ display, url }) => `${display}: ${url}`).join('\n');
}

const HTML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => HTML_ESCAPES[char]);
}
