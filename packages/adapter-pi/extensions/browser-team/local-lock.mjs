// Shared cross-session POSIX lockfile so concurrent local GPU browser & coding workers
// serialize cleanly against a single local Ollama inference slot (OLLAMA_NUM_PARALLEL=1).
import { randomUUID } from 'node:crypto';
import { closeSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, unlinkSync, writeSync } from 'node:fs';
import { join, resolve } from 'node:path';

const STALE_LOCK_MS = 30 * 60 * 1000;
const POLL_MS = 200;

export function localLockFile(agentDir) {
  return join(agentDir, 'cache', 'code-team-local-gpu.lock');
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function readLockHolder(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function isLockStale(file, holder) {
  if (!holder) {
    try { return Date.now() - lstatSync(file).mtimeMs > 5000; } catch { return false; }
  }
  if (!isPidAlive(holder.pid)) return true;
  if (Number.isFinite(holder.startedAt) && Date.now() - holder.startedAt > STALE_LOCK_MS) return true;
  return false;
}

function sleep(ms, signal) {
  return new Promise((resolvePromise, rejectPromise) => {
    if (signal?.aborted) return rejectPromise(Object.assign(new Error('Aborted while waiting for local GPU lock.'), { code: 'ABORT_ERR' }));
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolvePromise();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      rejectPromise(Object.assign(new Error('Aborted while waiting for local GPU lock.'), { code: 'ABORT_ERR' }));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function acquireLocalGpuLock(agentDir, {
  model = 'local',
  taskKind = 'browser',
  waitTimeoutMs = 120_000,
  signal,
  onWait,
} = {}) {
  const dir = join(agentDir, 'cache');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const dirStat = lstatSync(dir);
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink() || realpathSync(dir) !== resolve(dir)) {
    throw new Error(`Unsafe lock directory: ${dir}`);
  }
  const file = localLockFile(agentDir);
  const token = randomUUID();
  const payload = JSON.stringify({ token, pid: process.pid, startedAt: Date.now(), model, taskKind }) + '\n';
  const deadline = Date.now() + Math.max(1000, waitTimeoutMs);
  let notified = false;

  while (true) {
    try {
      const fd = openSync(file, 'wx', 0o600);
      try { writeSync(fd, payload); } finally { closeSync(fd); }
      return {
        release() {
          try {
            const cur = readLockHolder(file);
            if (!cur || cur.token === token) unlinkSync(file);
          } catch { /* ignore */ }
        },
      };
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
    }

    const holder = readLockHolder(file);
    if (isLockStale(file, holder)) {
      try { unlinkSync(file); } catch { /* raced */ }
      continue;
    }
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for local GPU lock held by pid=${holder?.pid ?? 'unknown'} (${holder?.taskKind ?? 'worker'}).`);
    }
    if (!notified) {
      notified = true;
      onWait?.(holder);
    }
    await sleep(POLL_MS, signal);
  }
}
