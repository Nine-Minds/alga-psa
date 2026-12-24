/** Stored failures carry a message identifier, so each viewer translates them. */
export function reportMessage(
  messageKey: string,
  defaultValue: string,
  params: Record<string, string | number> = {},
): string {
  return JSON.stringify({ messageKey, defaultValue, params });
}

type Translate = (key: string, options?: Record<string, unknown>) => string;
export function translateReportMessage(value: string, t: Translate): string {
  try {
    const message = JSON.parse(value);
    if (typeof message.messageKey === 'string') {
      const params = Object.fromEntries(Object.entries(message.params ?? {}).map(([key, param]) => [
        key, typeof param === 'string' && param.startsWith('{"messageKey":')
          ? translateReportMessage(param, t) : param,
      ]));
      return t(message.messageKey, { defaultValue: message.defaultValue, ...params });
    }
  } catch { /* Older free-text failures have no safe locale-independent rendering. */ }
  return t('scheduledReports.runError.executionFailed', { defaultValue: 'The scheduled report could not be delivered. Try again or contact your administrator.' });
}
