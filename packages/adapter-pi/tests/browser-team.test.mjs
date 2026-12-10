import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { StdioMcpClient, matchTab, parseTabListText } from '../extensions/browser-team/mcp-client.mjs';
import {
  buildWorkerTools,
  formatReceipt,
  resolveVisionWorkerModel,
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

describe('vision worker model selection', () => {
  it('prefers ollama/qwen4:35b-a3b-64k over gemma4:12b-64k', () => {
    const models = [
      { provider: 'ollama', id: 'gemma4:12b-64k', input: ['text', 'image'], reasoning: true },
      { provider: 'ollama', id: 'qwen4:35b-a3b-64k', input: ['text', 'image'], reasoning: true },
    ];
    const picked = resolveVisionWorkerModel(models);
    assert.equal(picked?.key, 'ollama/qwen4:35b-a3b-64k');
    assert.equal(picked?.local, true);
  });

  it('respects preferredModel override', () => {
    const models = [
      { provider: 'ollama', id: 'gemma4:12b-64k', input: ['text', 'image'], reasoning: true },
      { provider: 'ollama', id: 'qwen4:35b-a3b-64k', input: ['text', 'image'], reasoning: true },
    ];
    const picked = resolveVisionWorkerModel(models, 'ollama/gemma4:12b-64k');
    assert.equal(picked?.key, 'ollama/gemma4:12b-64k');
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
