/**
 * Minimal Handlebars-ish renderer for the system email templates stored in
 * `system_email_templates`: `{{variable}}` substitution plus
 * `{{#if flag}}…{{else}}…{{/if}}` conditionals.
 *
 * The `{{else}}` arm matters: the tenant-recovery template phrases the
 * single-organization case there, and a renderer that only understood
 * `{{#if}}…{{/if}}` shipped "{{else}}Here is your login link:" to recipients
 * verbatim. Nested conditionals are still not supported — no template uses them.
 */
const IF_BLOCK = /\{\{#if\s+(\w+)\}\}([\s\S]*?)(?:\{\{else\}\}([\s\S]*?))?\{\{\/if\}\}/g;

export function replaceTemplateVariables(template: string, variables: Record<string, any>): string {
  let result = template;

  result = result.replace(IF_BLOCK, (_match, condition: string, whenTrue: string, whenFalse?: string) =>
    variables[condition] ? whenTrue : (whenFalse ?? '')
  );

  return replaceLiteralTemplateVariables(result, variables, true);
}

/** Resolve variable names as literal object keys, including flattened dotted paths. */
export function replaceLiteralTemplateVariables(
  template: string,
  variables: Record<string, unknown>,
  allowWhitespace = false,
): string {
  return template.replace(/\{\{([^{}]+)\}\}/g, (placeholder, token: string) => {
    const key = allowWhitespace ? token.trim() : token;
    if (!Object.hasOwn(variables, key)) return placeholder;
    const value = variables[key];
    return String(allowWhitespace ? value || '' : value ?? '');
  });
}
