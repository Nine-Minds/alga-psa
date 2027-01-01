// Keep the hosted runner responsive enough to publish a failed experiment.
// Only the candidate process group is stopped. Never signal the runner itself.
import { spawn } from 'node:child_process';
import { readFileSync, statfsSync } from 'node:fs';

export function measureCapacity(meminfo, disk) {
  const kib = key => {
    const match = meminfo.match(new RegExp('^' + key + ':\\s+(\\d+) kB$', 'm'));
    if (!match) throw new Error('Missing ' + key);
    return Number(match[1]);
  };
  const memoryMiB = Math.floor(kib('MemAvailable') / 1024);
  const swapMiB = Math.floor(kib('SwapFree') / 1024);
  const diskMiB = Math.floor(disk.bavail * disk.bsize / 1024 ** 2);
  if (!Number.isFinite(diskMiB)) throw new Error('Missing disk capacity');
  return { memoryMiB, swapMiB, diskMiB, low: memoryMiB + swapMiB < 2048 || diskMiB < 2048 };
}

function sample() {
  return measureCapacity(readFileSync('/proc/meminfo', 'utf8'), statfsSync('.'));
}

export async function boundedBuild(command, args, options, read = sample) {
  const initial = read();
  console.log('Available before starting candidate', initial);
  if (initial.low) throw new Error('Insufficient capacity to start candidate');
  const child = spawn(command, args, { ...options, detached: true, stdio: 'inherit' });
  const samples = [initial];
  let stopped;
  let ticks = 0;
  const timer = setInterval(() => {
    try {
      const current = read();
      if (++ticks % 10 === 0 || current.low) {
        samples.push(current);
        console.log('Available during candidate', current);
      }
      if (current.low) throw new Error('Stopping candidate to preserve runner capacity');
    } catch (error) {
      stopped = error;
      clearInterval(timer);
      try { process.kill(-child.pid, 'SIGKILL'); }
      catch (killError) { if (killError.code !== 'ESRCH') console.error(killError); }
    }
  }, 1000);
  try {
    const result = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (code, signal) => resolve({ code, signal }));
    });
    if (stopped) throw stopped;
    if (result.code !== 0) throw new Error('Candidate compiler failed: ' + (result.signal ?? result.code));
    return samples;
  } finally {
    clearInterval(timer);
  }
}
