import { cn } from '@alga-psa/ui/lib/utils';

const LOOK = 'rounded font-mono text-xs';

// Eleven typefaces set by hand, the one above included.
export function Typefaces({ mono, value, rows }) {
  return (
    <>
      <span className="font-mono">{value}</span>
      <span className={`text-sm ${mono ? 'font-mono' : ''}`}>{value}</span>
      <td className={cn(LOOK, 'sm:!font-serif', "font-['Georgia']")}>{value}</td>
      <b style={{ fontFamily: 'Georgia, serif' }}>{value}</b>
      <b style={{ 'fontFamily': mono ? 'monospace' : undefined }}>{value}</b>
      <code>{value}</code>
      <pre>{JSON.stringify(rows)}</pre>
      <kbd>K</kbd>
      <samp>{value}</samp>
    </>
  );
}
