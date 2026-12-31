import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const project = 'alga-e2e-test';
const compose = (...args) => exec('docker-compose', ['-p', project, ...args], {
  timeout: 300_000, killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024,
});

// Include short-lived containers that have already exited. Pin the ID before
// waiting and reject restarts, even when the final process returned zero.
async function waitForSetup() {
  const { stdout } = await compose('ps', '--all', '--quiet', 'setup');
  const id = stdout.trim();
  if (!/^[0-9a-f]{64}$/.test(id)) throw new Error('Expected exactly one setup container');
  const wait = await exec('docker', ['wait', id], { timeout: 600_000, killSignal: 'SIGKILL' });
  if (wait.stdout.trim() !== '0') throw new Error('Setup did not exit successfully');
  const format = [
    '{{.Id}}', '{{index .Config.Labels "com.docker.compose.project"}}', '{{index .Config.Labels "com.docker.compose.service"}}',
    '{{.State.Status}}', '{{.State.ExitCode}}', '{{.State.OOMKilled}}', '{{.RestartCount}}', '{{json .State.Error}}',
  ].join(' ');
  const final = await exec('docker', ['inspect', '--type', 'container', '--format', format, id], { timeout: 15_000 });
  if (final.stdout.trim() !== `${id} ${project} setup exited 0 false 0 ""`) {
    throw new Error('Setup container identity or exit state did not match');
  }
}

const tasks = [waitForSetup()];
if (process.env.IMAGE_TRANSPORT === 'registry') {
  // Postgres and runtime permissions are already ready. Temporal uses its
  // own databases. Only pull IMAP here; startup still follows authentication.
  tasks.push(
    compose('up', '--no-build', '--no-deps', '--quiet-pull', '--wait', '--wait-timeout', '180', '-d', 'temporal-dev'),
    compose('pull', '--policy', 'missing', '--quiet', 'imap-test-server'),
  );
}
// Never let a failed prerequisite leave a Compose process racing cleanup.
const results = await Promise.allSettled(tasks);
const errors = results.filter(result => result.status === 'rejected').map(result => result.reason);
if (errors.length) throw new AggregateError(errors, 'Fresh installation prerequisites failed');
