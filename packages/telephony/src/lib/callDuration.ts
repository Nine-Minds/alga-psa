/** Shared by the tenant journal and the viewer's Calls panel. */
export function formatDuration(seconds: number, locale = 'en'): string {
  const safe = Math.max(0, Math.round(seconds));
  const unit = (value: number, name: 'minute' | 'second') =>
    new Intl.NumberFormat(locale, {
      style: 'unit', unit: name, unitDisplay: 'narrow', minimumIntegerDigits: name === 'second' ? 2 : 1,
    }).format(value);
  return `${unit(Math.floor(safe / 60), 'minute')} ${unit(safe % 60, 'second')}`;
}
