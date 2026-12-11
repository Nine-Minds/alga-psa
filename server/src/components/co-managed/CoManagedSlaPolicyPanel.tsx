'use client';

import Link from 'next/link';
import { ArrowLeft, Gauge } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Button } from '@alga-psa/ui/components/Button';
import { Card, CardContent, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { EmptyState } from '@alga-psa/ui/components/EmptyState';
import LoadingIndicator from '@alga-psa/ui/components/LoadingIndicator';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { getCoManagedSlaPolicyAction, saveCoManagedSlaPriorityMappingsAction } from '@/lib/actions/coManagedSlaActions';
import { listCoManagedAdministrationWorkspacesAction } from '@/lib/actions/coManagedDelegatedActions';

type Screen = Extract<Awaited<ReturnType<typeof getCoManagedSlaPolicyAction>>, { ok: true }>['screen'];
type Workspace = Awaited<ReturnType<typeof listCoManagedAdministrationWorkspacesAction>>[number];
const NONE = 'none';

/**
 * The MSP's priority mapping for one customer workspace: which MSP priority (and so which MSP SLA target) a
 * customer priority maps to when the customer escalates. Mapping edits only affect obligations started
 * afterwards; an open obligation keeps the target it started with.
 */
export default function CoManagedSlaPolicyPanel({ initialRelationshipId }: { initialRelationshipId?: string }) {
  const { t } = useTranslation('msp/licensing');
  const [workspaces, setWorkspaces] = useState<Workspace[] | null>(null);
  const [selected, setSelected] = useState(initialRelationshipId ?? '');
  const [screen, setScreen] = useState<Screen | null>(null);
  const [values, setValues] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false), [saved, setSaved] = useState(false);
  const [error, setError] = useState<'loadError' | 'saveError' | null>(null);
  const generation = useRef(0), inFlight = useRef(false);

  useEffect(() => {
    void listCoManagedAdministrationWorkspacesAction().then(list => {
      const mine = list.filter(w => w.side === 'sponsor' && w.effective);
      setWorkspaces(mine);
      setSelected(current => mine.some(w => w.relationshipId === current) ? current : mine[0]?.relationshipId ?? '');
    }, () => { setWorkspaces([]); setError('loadError'); });
  }, []);

  const load = useCallback(async () => {
    const current = ++generation.current;
    setScreen(null); setError(null); setBusy(true);
    try {
      const next = await getCoManagedSlaPolicyAction(selected);
      if (generation.current !== current) return;
      if (!next.ok) { setError('loadError'); return; }
      setScreen(next.screen);
      setValues(Object.fromEntries(next.screen.mappings.map(row => [row.customerPriorityId, row.mspPriorityId])));
    } catch { if (generation.current === current) setError('loadError'); }
    finally { if (generation.current === current) setBusy(false); }
  }, [selected]);
  useEffect(() => { if (selected) void load(); return () => { generation.current++; }; }, [selected, load]);

  async function save() {
    if (inFlight.current || !screen?.canWrite || !selected) return;
    const mappings = screen.customerPriorities.filter(row => values[row.priority_id] && values[row.priority_id] !== NONE)
      .map(row => ({ customerPriorityId: row.priority_id, mspPriorityId: values[row.priority_id] }));
    inFlight.current = true; setBusy(true); setError(null); setSaved(false);
    try {
      const result = await saveCoManagedSlaPriorityMappingsAction(selected, mappings);
      if (result.ok) { setSaved(true); await load(); } else { setError('saveError'); setBusy(false); }
    } catch { setError('saveError'); setBusy(false); }
    finally { inFlight.current = false; }
  }

  const loadingWorkspaces = workspaces === null && !error;
  return <div id="co-sla-panel" className="min-w-0 space-y-5">
    <header className="space-y-1">
      <Link id="co-sla-back" href="/msp/co-managed" className="inline-flex items-center gap-1 text-sm text-[rgb(var(--color-text-500))] hover:text-[rgb(var(--color-text-900))]">
        <ArrowLeft className="h-4 w-4" aria-hidden />{t('coManaged.backToOverview', { defaultValue: 'Co-managed IT' })}
      </Link>
      <h1 className="text-3xl font-bold text-[rgb(var(--color-text-900))]">{t('coManaged.sla.title', { defaultValue: 'SLA priority mappings' })}</h1>
      <p className="max-w-3xl text-sm text-[rgb(var(--color-text-500))]">{t('coManaged.sla.description', { defaultValue: 'When a client\'s IT team escalates a ticket to you, choose which of your priorities it gets, and so which of your SLA targets applies.' })}</p>
    </header>
    {error && <Alert variant="destructive"><AlertDescription>{t(`coManaged.policy.${error}`, { defaultValue: error === 'saveError' ? 'The SLA mapping could not be saved.' : 'The SLA mapping could not be loaded.' })}</AlertDescription></Alert>}
    {saved && <Alert variant="success"><AlertDescription role="status">{t('coManaged.policy.saved', { defaultValue: 'Saved.' })}</AlertDescription></Alert>}
    {loadingWorkspaces && <LoadingIndicator className="py-8" text={t('coManaged.sla.loading', { defaultValue: 'Loading SLA priority mappings…' })} textClassName="text-sm text-[rgb(var(--color-text-500))]" spinnerProps={{ size: 'sm' }} />}
    {workspaces && workspaces.length === 0 && !error && <Card id="co-sla-empty">
      <EmptyState icon={<Gauge className="h-6 w-6" />}
        title={t('coManaged.sla.emptyTitle', { defaultValue: 'No escalating clients yet' })}
        description={t('coManaged.sla.emptyDescription', { defaultValue: 'Mappings apply to clients whose IT team works in their own connected workspace and escalates tickets to you. To connect one, open the client and set up co-managed IT on its Co-managed tab.' })}
        action={<Button id="co-sla-empty-clients" variant="outline" asChild><Link href="/msp/clients">{t('coManaged.sla.emptyAction', { defaultValue: 'Go to Clients' })}</Link></Button>} />
    </Card>}
    {workspaces && workspaces.length > 1 && <div className="max-w-md"><CustomSelect id="co-sla-workspace" label={t('coManaged.sla.client', { defaultValue: 'Client' })}
      value={selected} options={workspaces.map(w => ({ value: w.relationshipId, label: w.name }))} onValueChange={setSelected} /></div>}
    {!screen && selected && busy && <LoadingIndicator className="py-6" text={t('coManaged.loading', { defaultValue: 'Loading…' })} textClassName="text-sm text-[rgb(var(--color-text-500))]" spinnerProps={{ size: 'sm' }} />}
    {screen && <Card className="max-w-3xl"><CardHeader className="flex flex-row items-start justify-between gap-4 space-y-0">
      <div className="space-y-1">
        <CardTitle>{screen.policyName || t('coManaged.sla.missingPolicy', { defaultValue: 'No SLA policy is configured' })}</CardTitle>
        <p className="text-sm text-[rgb(var(--color-text-500))]">{t('coManaged.sla.cardHint', { defaultValue: 'Changes apply to escalations started after you save; open escalations keep their current target.' })}</p>
      </div>
      <Link id="co-sla-settings" href="/msp/settings/sla" className="shrink-0 text-sm font-medium text-[rgb(var(--color-primary-500))] hover:underline">{t('coManaged.sla.settings', { defaultValue: 'Manage SLA policies' })}</Link>
    </CardHeader>
      <CardContent className="space-y-4">
        {!screen.canWrite && <p role="status" className="text-sm text-[rgb(var(--color-text-500))]">{t('coManaged.policy.readOnly', { defaultValue: 'You can view this configuration but not change it.' })}</p>}
        {screen.customerPriorities.map(priority => <CustomSelect key={priority.priority_id} id={`co-sla-map-${priority.priority_id}`}
          label={t('coManaged.sla.mappingFor', { name: priority.priority_name, defaultValue: 'Customer priority {{name}} maps to' })}
          value={values[priority.priority_id] || NONE} disabled={busy || !screen.canWrite}
          options={[{ value: NONE, label: t('coManaged.sla.unmapped', { defaultValue: 'Not mapped' }) },
            ...screen.mspPriorities.map(row => ({ value: row.priority_id, label: row.priority_name }))]}
          onValueChange={value => { setSaved(false); setValues(current => ({ ...current, [priority.priority_id]: value })); }} />)}
        <div className="flex items-center gap-2 pt-2">
          <Button id="co-sla-save" disabled={busy || !screen.canWrite} onClick={() => void save()}>{t('coManaged.policy.save', { defaultValue: 'Save' })}</Button>
          <Button id="co-sla-reload" variant="ghost" disabled={busy} onClick={() => { setSaved(false); void load(); }}>{t('coManaged.sla.discard', { defaultValue: 'Discard changes' })}</Button>
        </div>
      </CardContent>
    </Card>}
  </div>;
}
