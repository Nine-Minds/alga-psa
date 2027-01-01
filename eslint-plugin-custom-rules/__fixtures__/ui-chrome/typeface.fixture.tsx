import { cn } from '@alga-psa/ui/lib/utils';

const LOOK = 'rounded font-mono text-xs';

// Fourteen typefaces set by hand, the one above included.
export function Typefaces({ mono, value, rows }) {
  return (
    <>
      <span className="font-mono">{value}</span>
      <span className={`text-sm ${mono ? 'font-mono' : ''}`}>{value}</span>
      <span className={`font-mono${mono ? ' p-2' : ''}`}>{value}</span>
      <span className={`${mono ? 'p-2 ' : ''}font-serif`}>{value}</span>
      <td className={cn(LOOK, 'sm:!font-serif', "font-['Georgia']")}>{value}</td>
      <b style={{ fontFamily: 'Georgia, serif' }}>{value}</b>
      <b style={{ 'fontFamily': mono ? 'monospace' : undefined }}>{value}</b>
      <b style={{ fontFamily: mono ? 'inherit' : 'Georgia' }}>{value}</b>
      <code>{value}</code>
      <pre>{JSON.stringify(rows)}</pre>
      <kbd>K</kbd>
      <samp>{value}</samp>
    </>
  );
}
