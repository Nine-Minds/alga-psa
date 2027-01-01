import logger from '@alga-psa/core/logger';
import Handlebars from 'handlebars';

export const EMAIL_TEMPLATE_RENDER_FAILED = 'EMAIL_TEMPLATE_RENDER_FAILED';

type EmailTemplateField = 'subject' | 'html' | 'text';

interface RenderOptions {
  noEscape?: boolean;
  quiet?: boolean;
  templateName?: string;
  field?: EmailTemplateField;
}

export class EmailTemplateRenderError extends Error {
  readonly code = EMAIL_TEMPLATE_RENDER_FAILED;

  constructor(templateName: string, field?: EmailTemplateField) {
    super(`Cannot render ${templateName}${field ? ` ${field}` : ''}`);
    this.name = 'EmailTemplateRenderError';
  }
}

export function renderEmailTemplate(
  content: string,
  data: object,
  { noEscape = false, quiet = false, templateName = 'email template', field }: RenderOptions = {},
): string {
  try {
    const render = Handlebars.compile(content, { noEscape });
    // The preflight discards rendered output, including anything the log helper emits.
    return render(data, quiet ? { helpers: { log: () => undefined } } : undefined);
  } catch (error) {
    if (quiet) throw new EmailTemplateRenderError(templateName, field);

    // Some parser errors only report the line in their message. The rest of
    // that message can contain template source or a value from a helper.
    const diagnostic = error instanceof Error
      ? error as Error & { lineNumber?: number; column?: number }
      : undefined;
    const parseLine = diagnostic && /^Parse error on line (\d+):/.exec(diagnostic.message);
    const line = Number.isSafeInteger(diagnostic?.lineNumber)
      ? diagnostic?.lineNumber
      : parseLine ? Number(parseLine[1]) : undefined;
    const column = Number.isSafeInteger(diagnostic?.column) ? { column: diagnostic?.column } : {};
    logger.warn('Email template rendering failed', { templateName, field, line, ...column });
    throw new EmailTemplateRenderError(templateName, field);
  }
}

export function renderEmailTemplateFields(
  { subject, html, text }: { subject: string; html: string; text: string },
  data: object,
  templateName: string,
) {
  return {
    subject: renderEmailTemplate(subject, data, { templateName, field: 'subject', noEscape: true }),
    html: renderEmailTemplate(html, data, { templateName, field: 'html' }),
    text: renderEmailTemplate(text, data, { templateName, field: 'text', noEscape: true }),
  };
}
