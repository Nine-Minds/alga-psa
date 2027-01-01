import { cn } from '@alga-psa/ui/lib/utils';

const content = 'pt-card text-sm';
const row = cn('flex', 'gap-tile');
const head = <div className="sm:py-card-header" />;
const wide = <div className={`-mx-card ${row}`} />;
const list = { compact: '!space-y-card' };
const foot = <CardContent className={wide ? 'pb-tile' : content} />;
