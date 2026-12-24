import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { expect, it } from 'vitest';

/** Contact groups are read from their membership table; the one-group column on contacts is gone. */
it('no code outside migrations names the dropped contacts column', () => {
  const root = path.resolve(__dirname, '../../../..');
  const column = ['portal', 'visibility', 'group', 'id'].join('_');
  const files = execFileSync(
    'git',
    ['grep', '-l', '--untracked', column, '--', '*.ts', '*.tsx', '*.js', '*.cjs', '*.mjs', '*.sql', '*.json', ':!**/plans/**'],
    { cwd: root, encoding: 'utf8' },
  ).split('\n').filter(Boolean);
  expect(files.filter((file) => !file.startsWith('server/migrations/') && !file.startsWith('server/src/test/unit/migrations/'))).toEqual([]);
});
