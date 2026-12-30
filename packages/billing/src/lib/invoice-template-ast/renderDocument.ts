import { RENDER_DOCUMENT_CSP } from '@alga-psa/core/rendering/renderDocumentCsp';
import { escapeStyleElementText } from './templateCss';

const escapeHtml = (value: string): string =>
  value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

export function buildRenderDocument(
  { html, css, locale }: { html: string; css: string; locale?: string },
  options: { title: string; bodyClassName?: string; additionalCss?: string; fontCss?: string },
): string {
  const bodyClassName = options.bodyClassName ? ` class="${escapeHtml(options.bodyClassName)}"` : '';

  return `<!doctype html>
<html lang="${escapeHtml(locale ?? 'en')}">
  <head>
    <meta charset="utf-8" />
    <meta http-equiv="Content-Security-Policy" content="${RENDER_DOCUMENT_CSP}" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${escapeHtml(options.title)}</title>
    <style>
${options.fontCss ?? ''}
${escapeStyleElementText(css)}
${escapeStyleElementText(options.additionalCss ?? '')}
    </style>
  </head>
  <body${bodyClassName}>
${html}
  </body>
</html>`;
}
