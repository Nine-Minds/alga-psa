import { it } from 'vitest';
import knex from 'knex';
import { AMP_28_TABLES, AMP_28_COLUMNS, workspaceFields } from '@alga-psa/migration-spec';
import { WORKSPACE_MAPPING } from '@alga-psa/jobs/lib/migrations/apply/workspaceMapping';
it('x', async () => {
  const db = knex({client:'pg',connection:{host:'127.0.0.1',port:32892,user:'postgres',password:'postpass123',database:'amp_ee_mc3_test'}});
  for (const e of [...AMP_28_TABLES, ...Object.keys(AMP_28_COLUMNS)] as any[]) {
    const m:any = (WORKSPACE_MAPPING as any)[e]; const info = await db(m.table).columnInfo();
    const mapped = new Set([m.key,'tenant','created_at','updated_at',...Object.values(m.columns)] as string[]);
    const missing = Object.keys(info).filter(c=>!mapped.has(c));
    const nn = Object.entries(m.columns).filter(([a,c]:any)=> info[c] && (info[c] as any).nullable && (workspaceFields(e) as any)[a].required).map(([a,c]:any)=>a+'->'+c+':'+(info[c] as any).type); const types = Object.entries(m.columns).map(([a,c]:any)=>a+':'+(workspaceFields(e) as any)[a].kind+'='+(info[c] as any).type).filter((s:string)=>!/reference=uuid|text=(text|character)|flag=bool|integer=(int|big)|money=big|json=json|timestamp=timestamp with|currency=(text|char)/.test(s)); nn.push('  ODDTYPES '+types.join(' '));
    require('node:fs').appendFileSync('/tmp/rv-cols.txt', [e, 'UNMAPPED', missing.join(','), '| NOTNULL-NOTREQ', nn.join(', ')].join(' ')+'\n');
  }
  await db.destroy();
});
