// Zero-dependency stdio MCP client for the single persistent adapter-mcp child process.
// Auto-resolves the monorepo root (overridable via AIB_REPO), spawns adapter-mcp with
// AIB_PORT=8766 & AIB_COMPACT=1, and terminates cleanly on close().
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_AIB_REPO = resolve(__dirname, '..', '..', '..', '..');
export const DEFAULT_AIB_PORT = 8766;

export class StdioMcpClient {
  #proc = null;
  #buf = '';
  #nextId = 0;
  #pending = new Map();
  #stderrTail = [];
  #initPromise = null;

  constructor({
    repo = process.env.AIB_REPO ?? DEFAULT_AIB_REPO,
    port = Number(process.env.AIB_PORT ?? DEFAULT_AIB_PORT),
    compact = true,
    connectMs = 35_000,
    callTimeoutMs = 135_000, // exceeds bridge's 120s human-approval gate
  } = {}) {
    this.repo = repo;
    this.port = port;
    this.compact = compact;
    this.connectMs = connectMs;
    this.callTimeoutMs = callTimeoutMs;
  }

  get isRunning() {
    return Boolean(this.#proc && this.#proc.exitCode === null && !this.#proc.killed);
  }

  get stderrTail() {
    return this.#stderrTail.join('\n');
  }

  async ensureConnected() {
    if (this.isRunning && this.#initPromise) return this.#initPromise;
    this.#initPromise = this.#startAndInit().catch((err) => {
      this.#initPromise = null;
      throw err;
    });
    return this.#initPromise;
  }

  async #startAndInit() {
    const tsxBin = join(this.repo, 'node_modules', '.bin', 'tsx');
    const entry = join(this.repo, 'packages', 'adapter-mcp', 'src', 'main.ts');
    if (!existsSync(tsxBin) || !existsSync(entry)) {
      throw new Error(`model-agnostic-browser adapter-mcp not found at ${this.repo} (run corepack pnpm install first)`);
    }

    const child = spawn(tsxBin, [entry], {
      cwd: this.repo,
      detached: true, // own process group so close() kills tsx + node cleanly
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        AIB_PORT: String(this.port),
        AIB_COMPACT: this.compact ? '1' : '0',
        AIB_CONNECT_MS: String(this.connectMs),
      },
    });
    this.#proc = child;
    this.#buf = '';
    this.#stderrTail = [];

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => this.#onStdout(chunk));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      for (const line of String(chunk).split('\n')) {
        if (!line.trim()) continue;
        this.#stderrTail.push(line);
        if (this.#stderrTail.length > 20) this.#stderrTail.shift();
      }
    });
    child.on('exit', (code, signal) => {
      const msg = `adapter-mcp exited (code=${code}, signal=${signal})${this.#stderrTail.length ? `: ${this.#stderrTail.slice(-3).join(' | ')}` : ''}`;
      this.#failAll(new Error(msg));
      if (this.#proc === child) {
        this.#proc = null;
        this.#initPromise = null;
      }
    });
    child.on('error', (err) => {
      this.#failAll(err);
      if (this.#proc === child) {
        this.#proc = null;
        this.#initPromise = null;
      }
    });

    await this.#request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'model-agnostic-browser-pi', version: '0.1.0' },
    }, 15_000);
    this.#notify('notifications/initialized', {});
  }

  async listTools() {
    await this.ensureConnected();
    const res = await this.#request('tools/list', {}, 15_000);
    return res?.tools ?? [];
  }

  async callTool(name, args = {}, timeoutMs = this.callTimeoutMs) {
    await this.ensureConnected();
    return this.#request('tools/call', { name, arguments: args }, timeoutMs);
  }

  async close() {
    const child = this.#proc;
    this.#proc = null;
    this.#initPromise = null;
    this.#failAll(new Error('MCP client closed'));
    if (!child) return;
    try { child.stdin?.end(); } catch { /* ignore */ }
    try { process.kill(-child.pid, 'SIGTERM'); } catch {
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
    }
    await new Promise((resolveDone) => {
      let done = false;
      const finish = () => { if (!done) { done = true; resolveDone(); } };
      child.once('exit', finish);
      setTimeout(() => {
        try { process.kill(-child.pid, 'SIGKILL'); } catch {
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
        }
        finish();
      }, 1500);
    });
  }

  #notify(method, params) {
    if (!this.#proc?.stdin?.writable) return;
    this.#proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  }

  #request(method, params, timeoutMs) {
    if (!this.#proc?.stdin?.writable) {
      return Promise.reject(new Error('adapter-mcp stdin is not writable'));
    }
    const id = ++this.#nextId;
    const payload = `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`;
    return new Promise((resolveReq, rejectReq) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        rejectReq(new Error(`MCP ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.#pending.set(id, { resolve: resolveReq, reject: rejectReq, timer });
      try {
        this.#proc.stdin.write(payload);
      } catch (err) {
        clearTimeout(timer);
        this.#pending.delete(id);
        rejectReq(err);
      }
    });
  }

  #onStdout(chunk) {
    this.#buf += chunk;
    let idx;
    while ((idx = this.#buf.indexOf('\n')) !== -1) {
      const line = this.#buf.slice(0, idx).trim();
      this.#buf = this.#buf.slice(idx + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.id === undefined || msg.id === null) continue;
      const p = this.#pending.get(msg.id);
      if (!p) continue;
      this.#pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) {
        p.reject(new Error(msg.error.message ?? JSON.stringify(msg.error)));
      } else {
        p.resolve(msg.result);
      }
    }
  }

  #failAll(err) {
    for (const [id, p] of this.#pending) {
      clearTimeout(p.timer);
      p.reject(err);
      this.#pending.delete(id);
    }
  }
}

export function parseTabListText(text) {
  const tabs = [];
  for (const line of String(text ?? '').split('\n')) {
    const m = /^#(\d+)(\s+\[ATTACHED\])?(\s+\(active\))?\s+—\s+(.*?)\s+—\s+(\S.*)$/.exec(line.trim());
    if (!m) continue;
    tabs.push({
      tabId: Number(m[1]),
      bound: Boolean(m[2]),
      active: Boolean(m[3]),
      title: m[4],
      url: m[5],
    });
  }
  return tabs;
}

export function matchTab(tabs, query) {
  const q = String(query ?? '').trim().toLowerCase();
  if (!q) return null;
  return tabs.find((t) => t.url.toLowerCase().includes(q) || t.title.toLowerCase().includes(q)) ?? null;
}
