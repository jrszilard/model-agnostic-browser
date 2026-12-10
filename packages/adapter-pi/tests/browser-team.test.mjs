import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StdioMcpClient, matchTab, parseTabListText } from '../extensions/browser-team/mcp-client.mjs';
import {
  isLocalModel,
  listCandidateVisionModels,
  loadBrowserTeamConfig,
  resolveVisionWorkerModel,
  saveBrowserTeamConfig,
} from '../extensions/browser-team/config.mjs';
import {
  buildWorkerTools,
  formatReceipt,
} from '../extensions/browser-team/runner.mjs';

const FakeType = {
  Object: (p) => ({ type: 'object', properties: p }),
  Optional: (x) => ({ optional: true, inner: x }),
  String: (o) => ({ type: 'string', ...o }),
  Integer: (o) => ({ type: 'integer', ...o }),
  Literal: (v) => ({ const: v }),
  Union: (a) => ({ anyOf: a }),
};

describe('tab list parsing & matching', () => {
  it('parses browser_tabs output and matches by title or URL substring', () => {
    const raw = [
      '#12 [ATTACHED] — Settings | Example Admin — https://admin.example.test/rules',
      '#15 (active) — Docs — https://example.com/docs',
    ].join('\n');
    const tabs = parseTabListText(raw);
    assert.equal(tabs.length, 2);
    assert.deepEqual(tabs[0], {
      tabId: 12,
      bound: true,
      active: false,
      title: 'Settings | Example Admin',
      url: 'https://admin.example.test/rules',
    });
    assert.equal(matchTab(tabs, 'admin.example.test')?.tabId, 12);
    assert.equal(matchTab(tabs, 'docs')?.tabId, 15);
    assert.equal(matchTab(tabs, 'nonexistent'), null);
  });
});

describe('persistent config & vision worker model selection', () => {
  it('loads, saves, and resets ~/.pi/agent/browser-team.json', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aib-pi-cfg-'));
    try {
      assert.deepEqual(loadBrowserTeamConfig(dir), {});
      saveBrowserTeamConfig(dir, { model: 'lmstudio/qwen2.5-vl-7b' });
      assert.deepEqual(loadBrowserTeamConfig(dir), { model: 'lmstudio/qwen2.5-vl-7b' });
      saveBrowserTeamConfig(dir, { model: null });
      assert.deepEqual(loadBrowserTeamConfig(dir), {});
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('detects local models across Ollama, LM Studio, vLLM, and localhost baseUrl', () => {
    assert.equal(isLocalModel({ provider: 'ollama', id: 'qwen4:35b-a3b-64k' }), true);
    assert.equal(isLocalModel({ provider: 'lmstudio', id: 'qwen2.5-vl-7b' }), true);
    assert.equal(isLocalModel({ provider: 'custom', id: 'vl', baseUrl: 'http://127.0.0.1:8080/v1' }), true);
    assert.equal(isLocalModel({ provider: 'openai', id: 'gpt-4o', baseUrl: 'https://api.openai.com/v1' }), false);
  });

  it('enforces precedence: per-call override > saved config > env > built-in defaults > any local vision', () => {
    const models = [
      { provider: 'openai', id: 'gpt-4o-mini', input: ['text', 'image'], reasoning: false },
      { provider: 'lmstudio', id: 'qwen2.5-vl-7b', input: ['text', 'image'], reasoning: false },
      { provider: 'ollama', id: 'gemma4:12b-64k', input: ['text', 'image'], reasoning: true },
      { provider: 'ollama', id: 'qwen4:35b-a3b-64k', input: ['text', 'image'], reasoning: true },
    ];
    // Default prefers qwen4 over gemma4
    assert.equal(resolveVisionWorkerModel(models, { envModel: '' })?.key, 'ollama/qwen4:35b-a3b-64k');
    // Env beats default
    assert.equal(resolveVisionWorkerModel(models, { envModel: 'ollama/gemma4:12b-64k' })?.key, 'ollama/gemma4:12b-64k');
    // Saved config beats env
    const saved = resolveVisionWorkerModel(models, { savedModel: 'lmstudio/qwen2.5-vl-7b', envModel: 'ollama/gemma4:12b-64k' });
    assert.equal(saved?.key, 'lmstudio/qwen2.5-vl-7b');
    assert.equal(saved?.local, true);
    assert.equal(saved?.source, 'saved config');
    // Per-call override beats saved config (even cloud)
    const ov = resolveVisionWorkerModel(models, { preferredModel: 'openai/gpt-4o-mini', savedModel: 'lmstudio/qwen2.5-vl-7b' });
    assert.equal(ov?.key, 'openai/gpt-4o-mini');
    assert.equal(ov?.local, false);
    assert.equal(ov?.source, 'override');
    // Auto-detects any non-Ollama local vision model when defaults aren't installed
    const autoLocal = resolveVisionWorkerModel([models[0], models[1]], { envModel: '' });
    assert.equal(autoLocal?.key, 'lmstudio/qwen2.5-vl-7b');
    assert.equal(autoLocal?.source, 'auto local vision');
  });

  it('lists vision candidates with local models first and excludes text-only models', () => {
    const models = [
      { provider: 'openai', id: 'gpt-4o', input: ['text', 'image'] },
      { provider: 'ollama', id: 'llama3-text-only', input: ['text'] },
      { provider: 'lmstudio', id: 'qwen2.5-vl-7b', input: ['text', 'image'] },
      { provider: 'ollama', id: 'qwen4:35b-a3b-64k', input: ['text', 'image'] },
    ];
    const listed = listCandidateVisionModels(models).map((m) => `${m.provider}/${m.id}`);
    assert.deepEqual(listed, [
      'ollama/qwen4:35b-a3b-64k',
      'lmstudio/qwen2.5-vl-7b',
      'openai/gpt-4o',
    ]);
  });
});

describe('worker tool scoping & receipt formatting', () => {
  it('restricts inspect mode to read-only tools and exposes action tools in act mode', () => {
    const fakeMcp = { async callTool() { return { content: [{ type: 'text', text: 'ok' }] }; } };
    const inspectTools = buildWorkerTools(FakeType, { mcp: fakeMcp, readOnly: true, actionsLog: [], approvalsLog: [] });
    assert.deepEqual(
      inspectTools.map((t) => t.name).sort(),
      ['browser_attach', 'browser_observe', 'browser_screenshot', 'browser_tabs'],
    );
    const actTools = buildWorkerTools(FakeType, { mcp: fakeMcp, readOnly: false, actionsLog: [], approvalsLog: [] });
    assert.equal(actTools.length, 9);
    assert.ok(actTools.some((t) => t.name === 'browser_click'));
  });

  it('formats a compact receipt with local $0.00 cost and saved screenshot path', () => {
    const text = formatReceipt({
      status: 'DONE',
      stopReason: null,
      taskKind: 'inspect',
      modelKey: 'ollama/qwen4:35b-a3b-64k',
      local: true,
      attachedTabText: 'Attached to tab #12',
      turns: 2,
      maxTurns: 12,
      peakContextTokens: 4200,
      usage: { input: 3000, output: 200, cacheRead: 1000, cacheWrite: 0, totalTokens: 4200, cost: { total: 0 } },
      actionsLog: ['observe', 'screenshot(jpeg,1280px)'],
      approvalsLog: [],
      lastScreenshotPath: '/tmp/model-agnostic-browser-pi/shot-1.jpg',
      summaryText: 'Rules table matches expected configuration.',
    });
    assert.match(text, /DONE/);
    assert.match(text, /\$0\.00 \(local\)/);
    assert.match(text, /shot-1\.jpg/);
  });
});

describe('live StdioMcpClient handshake against monorepo adapter-mcp', () => {
  it('spawns adapter-mcp on an ephemeral port, lists all 10 tools, and cleans up', async () => {
    const client = new StdioMcpClient({ port: 18766, compact: true });
    try {
      const tools = await client.listTools();
      const names = tools.map((t) => t.name).sort();
      assert.deepEqual(names, [
        'browser_attach',
        'browser_await_human',
        'browser_click',
        'browser_detach',
        'browser_navigate',
        'browser_observe',
        'browser_screenshot',
        'browser_select',
        'browser_tabs',
        'browser_type',
      ]);
    } finally {
      await client.close();
    }
    assert.equal(client.isRunning, false);
  });
});
