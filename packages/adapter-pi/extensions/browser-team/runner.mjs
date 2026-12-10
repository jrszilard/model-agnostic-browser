// In-process Pi SDK local-first browser vision/action worker runner.
// Runs multi-step observe/screenshot/click/type/select loops on local Ollama vision models
// over model-agnostic-browser's bridge, returning only a compact verified Markdown receipt
// + optional saved JPEG path to the orchestrator model.
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acquireLocalGpuLock } from './local-lock.mjs';
import { matchTab, parseTabListText } from './mcp-client.mjs';

export const DEFAULT_LOCAL_VISION_MODELS = [
  ...(process.env.PI_BROWSER_TEAM_MODEL ? [process.env.PI_BROWSER_TEAM_MODEL] : []),
  'ollama/qwen4:35b-a3b-64k',
  'ollama/gemma4:12b-64k',
];

const DEFAULT_MAX_TURNS = 12;
const DEFAULT_TIMEOUT_SECONDS = 180;
const DEFAULT_LOCAL_CTX_TOKENS = 28_000;
const MAX_OBSERVE_CHARS = 12_000;

function emptyLoader(sdk, systemPrompt) {
  const runtime = sdk.createExtensionRuntime();
  return {
    getExtensions: () => ({ extensions: [], errors: [], runtime }),
    getSkills: () => ({ skills: [], diagnostics: [] }),
    getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }),
    getAgentsFiles: () => ({ agentsFiles: [] }),
    getSystemPrompt: () => systemPrompt,
    getSystemPromptSource: () => undefined,
    getAppendSystemPrompt: () => [],
    getAppendSystemPromptSources: () => [],
    extendResources: () => {},
    reload: async () => {},
  };
}

export function resolveVisionWorkerModel(availableModels, preferredModel = null) {
  const catalog = Array.isArray(availableModels) ? availableModels : [];
  const byKey = new Map();
  for (const m of catalog) {
    byKey.set(`${m.provider}/${m.id}`, m);
  }
  const order = [];
  if (preferredModel) order.push(preferredModel);
  for (const k of DEFAULT_LOCAL_VISION_MODELS) {
    if (!order.includes(k)) order.push(k);
  }
  for (const key of order) {
    const live = byKey.get(key);
    if (live) {
      return {
        key,
        provider: live.provider,
        id: live.id,
        local: live.provider === 'ollama',
        effort: live.reasoning ? 'low' : 'off',
        live,
      };
    }
  }
  // Fallback to any available ollama vision model
  const anyLocalVision = catalog.find((m) => m.provider === 'ollama' && Array.isArray(m.input) && m.input.includes('image'));
  if (anyLocalVision) {
    return {
      key: `${anyLocalVision.provider}/${anyLocalVision.id}`,
      provider: anyLocalVision.provider,
      id: anyLocalVision.id,
      local: true,
      effort: anyLocalVision.reasoning ? 'low' : 'off',
      live: anyLocalVision,
    };
  }
  return null;
}

function addUsage(sum, usage) {
  const fields = ['input', 'output', 'cacheRead', 'cacheWrite', 'totalTokens'];
  if (!usage || fields.some((k) => !Number.isFinite(usage[k]))) return sum ?? null;
  const out = Object.fromEntries(fields.map((k) => [k, (sum?.[k] ?? 0) + usage[k]]));
  const costs = ['input', 'output', 'cacheRead', 'cacheWrite', 'total'];
  out.cost = Object.fromEntries(costs.map((k) => [
    k,
    Number.isFinite(usage.cost?.[k]) && (sum === undefined || sum === null || Number.isFinite(sum?.cost?.[k]))
      ? (sum?.cost?.[k] ?? 0) + usage.cost[k]
      : null,
  ]));
  return out;
}

function estimateTurnContextTokens(usage) {
  if (!usage || typeof usage !== 'object') return 0;
  const split = ['input', 'cacheRead', 'cacheWrite'].every((k) => Number.isFinite(usage[k]));
  if (split) return usage.input + usage.cacheRead + usage.cacheWrite;
  return Number.isFinite(usage.totalTokens) ? usage.totalTokens : 0;
}

function textFromMcpResult(res) {
  return (res?.content ?? [])
    .filter((b) => b?.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n');
}

function saveScreenshotToTmp(dataBase64, mimeType) {
  const dir = join(tmpdir(), 'model-agnostic-browser-pi');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const ext = mimeType === 'image/png' ? 'png' : 'jpg';
  const file = join(dir, `shot-${Date.now()}.${ext}`);
  writeFileSync(file, Buffer.from(dataBase64, 'base64'), { mode: 0o600 });
  return file;
}

function trimToolText(str, maxChars = MAX_OBSERVE_CHARS) {
  if (!str || str.length <= maxChars) return str;
  const head = Math.floor(maxChars * 0.65);
  const tail = maxChars - head - 40;
  return `${str.slice(0, head)}\n...(${str.length - maxChars} chars omitted)...\n${str.slice(-tail)}`;
}

export function buildBrowserWorkerPrompt(workOrder) {
  const readOnly = workOrder.taskKind === 'inspect';
  return [
    'You are a bounded local browser vision/action worker dispatched by an orchestrator model.',
    'You have ZERO prior chat history. Ground every observation and action in live browser tool outputs.',
    '',
    'RULES:',
    '1. Prefer compact DOM `browser_observe` first for reading controls, dropdowns, and state. Call `browser_screenshot` only when visual layout, images, or visual verification is genuinely needed (defaults to resized JPEG).',
    '2. Every `browser_click`, `browser_type`, and `browser_select` must cite the latest `observationId` and `ref`.',
    '3. High-risk actions (Apply, Submit, Delete, Passwords) automatically show an approval dialog in the browser for the human. If the human denies an approval (`status: denied`), STOP and report `DENIED_BY_HUMAN` — never retry a denied action.',
    '4. If a CAPTCHA, login wall, or missing decision blocks you, STOP and start your final message with `NEEDS_HUMAN:` or `NEEDS_CONTEXT:`.',
    '5. Stay strictly on the pinned tab. Do NOT switch tabs unless explicitly instructed.',
    '6. Keep your final reply crisp (< 15 lines): exact page state/findings, exact controls/options observed, actions performed, and any approval outcomes.',
    '',
    `Mode: ${readOnly ? 'INSPECT (READ-ONLY — do not mutate page state)' : 'ACT (interactive — execute requested actions safely)'}`,
    `Turn budget: ${workOrder.maxTurns} turns`,
  ].join('\n');
}

export function buildWorkerTools(Type, { mcp, readOnly, actionsLog, approvalsLog, onScreenshotSaved, consumeWrapUp }) {
  const wrapNote = (text) => {
    const note = consumeWrapUp?.();
    return note ? `${text}\n\n[HARNESS NOTE] ${note}` : text;
  };

  const tools = [
    {
      name: 'browser_tabs',
      label: 'List Browser Tabs',
      description: 'List open http/https tabs with tabId, title, URL, active and attached flags.',
      parameters: Type.Object({}),
      async execute() {
        const res = await mcp.callTool('browser_tabs', {});
        return { content: [{ type: 'text', text: wrapNote(textFromMcpResult(res)) }], details: {} };
      },
    },
    {
      name: 'browser_attach',
      label: 'Pin Browser Tab',
      description: 'Pin AI control and highlight to a specific tabId (or active tab if omitted).',
      parameters: Type.Object({
        tabId: Type.Optional(Type.Integer({ description: 'tabId from browser_tabs' })),
      }),
      async execute(_id, params) {
        const res = await mcp.callTool('browser_attach', params.tabId !== undefined ? { tabId: params.tabId } : {});
        const txt = textFromMcpResult(res);
        actionsLog.push(`attach(${params.tabId ?? 'active'})`);
        return { content: [{ type: 'text', text: wrapNote(txt) }], details: {} };
      },
    },
    {
      name: 'browser_observe',
      label: 'Observe Pinned Tab (Compact)',
      description: 'Inspect the pinned tab DOM in compact format: observationId, title, URL, visible refs, values, and <select> options.',
      parameters: Type.Object({}),
      async execute() {
        const res = await mcp.callTool('browser_observe', { compact: true });
        const txt = trimToolText(textFromMcpResult(res));
        actionsLog.push('observe');
        return { content: [{ type: 'text', text: wrapNote(txt) }], details: {} };
      },
    },
    {
      name: 'browser_screenshot',
      label: 'Screenshot Pinned Tab',
      description: 'Capture a visual screenshot of the visible pinned tab (defaults to 1280px JPEG for efficiency).',
      parameters: Type.Object({
        format: Type.Optional(Type.Union([Type.Literal('jpeg'), Type.Literal('png')])),
        maxWidth: Type.Optional(Type.Integer({ minimum: 320, maximum: 2560 })),
      }),
      async execute(_id, params) {
        const format = params.format ?? 'jpeg';
        const maxWidth = params.maxWidth ?? 1280;
        const res = await mcp.callTool('browser_screenshot', { format, maxWidth, quality: 75 });
        const img = (res?.content ?? []).find((b) => b?.type === 'image' && typeof b.data === 'string');
        const txt = textFromMcpResult(res);
        let savedPath = null;
        if (img) {
          savedPath = saveScreenshotToTmp(img.data, img.mimeType ?? 'image/jpeg');
          onScreenshotSaved?.(savedPath);
        }
        actionsLog.push(`screenshot(${format},${maxWidth}px)`);
        const content = [];
        if (img) content.push({ type: 'image', data: img.data, mimeType: img.mimeType ?? 'image/jpeg' });
        content.push({ type: 'text', text: wrapNote(savedPath ? `${txt}\nSaved: ${savedPath}` : txt) });
        return { content, details: { savedPath } };
      },
    },
  ];

  if (!readOnly) {
    tools.push(
      {
        name: 'browser_navigate',
        label: 'Navigate Pinned Tab',
        description: 'Navigate the pinned tab to an absolute URL.',
        parameters: Type.Object({ url: Type.String() }),
        async execute(_id, params) {
          const res = await mcp.callTool('browser_navigate', { url: params.url });
          const txt = trimToolText(textFromMcpResult(res));
          actionsLog.push(`navigate(${params.url})`);
          return { content: [{ type: 'text', text: wrapNote(txt) }], isError: Boolean(res?.isError), details: {} };
        },
      },
      {
        name: 'browser_click',
        label: 'Click Control',
        description: 'Click an element ref on the pinned tab (high-risk buttons like Apply/Submit trigger human approval in the browser).',
        parameters: Type.Object({ ref: Type.String(), observationId: Type.String() }),
        async execute(_id, params) {
          const res = await mcp.callTool('browser_click', { ref: params.ref, observationId: params.observationId });
          const txt = trimToolText(textFromMcpResult(res));
          actionsLog.push(`click(${params.ref})`);
          if (txt.includes('approvedBy: user')) approvalsLog.push(`click(${params.ref}): approved`);
          if (txt.includes('status: denied')) approvalsLog.push(`click(${params.ref}): denied`);
          return { content: [{ type: 'text', text: wrapNote(txt) }], isError: Boolean(res?.isError), details: {} };
        },
      },
      {
        name: 'browser_type',
        label: 'Type Into Field',
        description: 'Type a value into a textbox ref on the pinned tab (sensitive fields trigger human approval and are redacted).',
        parameters: Type.Object({ ref: Type.String(), value: Type.String(), observationId: Type.String() }),
        async execute(_id, params) {
          const res = await mcp.callTool('browser_type', { ref: params.ref, value: params.value, observationId: params.observationId });
          const txt = trimToolText(textFromMcpResult(res));
          actionsLog.push(`type(${params.ref})`);
          if (txt.includes('approvedBy: user')) approvalsLog.push(`type(${params.ref}): approved`);
          if (txt.includes('status: denied')) approvalsLog.push(`type(${params.ref}): denied`);
          return { content: [{ type: 'text', text: wrapNote(txt) }], isError: Boolean(res?.isError), details: {} };
        },
      },
      {
        name: 'browser_select',
        label: 'Select Dropdown Option',
        description: 'Choose an option in a <select> or combobox ref on the pinned tab.',
        parameters: Type.Object({ ref: Type.String(), option: Type.String(), observationId: Type.String() }),
        async execute(_id, params) {
          const res = await mcp.callTool('browser_select', { ref: params.ref, option: params.option, observationId: params.observationId });
          const txt = trimToolText(textFromMcpResult(res));
          actionsLog.push(`select(${params.ref}=${params.option})`);
          return { content: [{ type: 'text', text: wrapNote(txt) }], isError: Boolean(res?.isError), details: {} };
        },
      },
      {
        name: 'browser_await_human',
        label: 'Hand Off To Human',
        description: 'Pause and render a handoff overlay in the browser asking the human to review or complete a step.',
        parameters: Type.Object({ reason: Type.String() }),
        async execute(_id, params) {
          const res = await mcp.callTool('browser_await_human', { reason: params.reason }, 610_000);
          const txt = textFromMcpResult(res);
          actionsLog.push(`await_human(${params.reason})`);
          return { content: [{ type: 'text', text: wrapNote(txt) }], details: {} };
        },
      },
    );
  }

  return tools;
}

export function formatReceipt({
  status,
  stopReason,
  taskKind,
  modelKey,
  local,
  attachedTabText,
  turns,
  maxTurns,
  peakContextTokens,
  usage,
  actionsLog,
  approvalsLog,
  lastScreenshotPath,
  summaryText,
}) {
  const usd = usage?.cost?.total;
  const costStr = local ? '$0.00 (local)' : Number.isFinite(usd) ? `$${usd.toFixed(4)}` : 'n/a';
  const lines = [
    `## Browser Worker Receipt — ${status}`,
    `- **Mode:** ${taskKind} · **Model:** \`${modelKey}\` (${costStr})`,
    `- **Turns:** ${turns}/${maxTurns} · **Peak worker ctx:** ${peakContextTokens.toLocaleString()} tok`,
  ];
  if (attachedTabText) lines.push(`- **Pinned tab:** ${attachedTabText}`);
  if (stopReason) lines.push(`- **Stop reason:** ${stopReason}`);
  if (actionsLog.length) lines.push(`- **Actions (${actionsLog.length}):** ${actionsLog.join(' → ')}`);
  if (approvalsLog.length) lines.push(`- **Human approvals:** ${approvalsLog.join('; ')}`);
  if (lastScreenshotPath) lines.push(`- **Latest screenshot (optional inspection via \`read\`):** \`${lastScreenshotPath}\``);
  lines.push('', '### Worker Findings', summaryText || '(no final summary emitted)');
  return lines.join('\n');
}

export async function runBrowserSubagent({
  sdk,
  Type,
  cwd,
  agentDir,
  modelRuntime,
  workerModel: preResolvedModel,
  availableModels,
  mcp,
  workOrder,
  preferredModel,
  signal,
  onProgress,
}) {
  const taskKind = workOrder.taskKind === 'act' ? 'act' : 'inspect';
  const readOnly = taskKind === 'inspect';
  const maxTurns = Math.min(25, Math.max(2, Number(workOrder.maxTurns ?? DEFAULT_MAX_TURNS)));
  const timeoutSeconds = Math.min(300, Math.max(20, Number(workOrder.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS)));
  const localMaxCtx = Number(workOrder.localMaxContextTokens ?? DEFAULT_LOCAL_CTX_TOKENS);

  const workerModel = preResolvedModel ?? resolveVisionWorkerModel(availableModels, workOrder.preferredModel ?? preferredModel);
  if (!workerModel) {
    throw new Error('No local vision model found in Pi model registry (configure an Ollama vision model or set PI_BROWSER_TEAM_MODEL).');
  }

  // Pin target tab deterministically before waking the local worker.
  let attachedTabText = null;
  if (workOrder.tabId !== undefined) {
    const att = await mcp.callTool('browser_attach', { tabId: workOrder.tabId });
    attachedTabText = textFromMcpResult(att);
  } else if (workOrder.tabMatch) {
    const listRes = await mcp.callTool('browser_tabs', {});
    const tabs = parseTabListText(textFromMcpResult(listRes));
    const hit = matchTab(tabs, workOrder.tabMatch);
    if (!hit) {
      return {
        status: 'NEEDS_CONTEXT',
        text: formatReceipt({
          status: 'NEEDS_CONTEXT',
          stopReason: `No open browser tab matched "${workOrder.tabMatch}"`,
          taskKind,
          modelKey: workerModel.key,
          local: workerModel.local,
          attachedTabText: null,
          turns: 0,
          maxTurns,
          peakContextTokens: 0,
          usage: null,
          actionsLog: [],
          approvalsLog: [],
          lastScreenshotPath: null,
          summaryText: `Open tabs:\n${textFromMcpResult(listRes)}`,
        }),
      };
    }
    const att = await mcp.callTool('browser_attach', { tabId: hit.tabId });
    attachedTabText = textFromMcpResult(att);
  }

  let gpuLock = null;
  if (workerModel.local) {
    gpuLock = await acquireLocalGpuLock(agentDir, {
      model: workerModel.key,
      taskKind: `browser:${taskKind}`,
      signal,
    });
  }

  let status = 'DONE';
  let stopReason = null;
  let turns = 0;
  let usage = null;
  let peakContextTokens = 0;
  let lastAssistantText = '';
  let lastScreenshotPath = null;
  let lastErrSig = null;
  let sameErrCount = 0;
  let pendingWrapUp = null;
  let sessionRef = null;
  const actionsLog = [];
  const approvalsLog = [];

  const halt = (newStatus, reason) => {
    if (status === 'DONE') {
      status = newStatus;
      stopReason = reason;
    }
    sessionRef?.agent?.abort?.();
  };

  try {
    const customTools = buildWorkerTools(Type, {
      mcp,
      readOnly,
      actionsLog,
      approvalsLog,
      onScreenshotSaved: (p) => { lastScreenshotPath = p; },
      consumeWrapUp: () => {
        const n = pendingWrapUp;
        pendingWrapUp = null;
        return n;
      },
    });
    const systemPrompt = buildBrowserWorkerPrompt({ taskKind, maxTurns });

    const { session, modelFallbackMessage } = await sdk.createAgentSession({
      cwd,
      model: workerModel.live,
      modelRuntime,
      thinkingLevel: workerModel.effort,
      tools: customTools.map((t) => t.name),
      noTools: 'builtin',
      customTools,
      resourceLoader: emptyLoader(sdk, systemPrompt),
      sessionManager: sdk.SessionManager.inMemory(cwd),
      settingsManager: sdk.SettingsManager.inMemory({
        compaction: { enabled: false },
        retry: { enabled: false, maxRetries: 0, provider: { maxRetries: 0, maxRetryDelayMs: 0 } },
        cacheWarming: 'off',
        packages: [],
        extensions: [],
        skills: [],
        prompts: [],
        themes: [],
        enableAnalytics: false,
        enableInstallTelemetry: false,
      }),
    });
    sessionRef = session;
    if (modelFallbackMessage) {
      throw new Error(`Browser worker model fallback refused: ${modelFallbackMessage}`);
    }

    const timer = setTimeout(() => {
      halt('BUDGET_STOP', `wall-clock timeout (${timeoutSeconds}s) exceeded`);
    }, timeoutSeconds * 1000);
    const onAbort = () => halt('ABORTED', 'cancelled by operator');
    signal?.addEventListener('abort', onAbort, { once: true });

    const unsubscribe = session.subscribe((event) => {
      if (event.type === 'tool_execution_end') {
        const txt = (event.result?.content ?? []).map((b) => b?.text ?? '').join('\n');
        if (event.isError) {
          const sig = `${event.toolName}:${txt.slice(0, 120)}`;
          if (sig === lastErrSig) sameErrCount++; else { lastErrSig = sig; sameErrCount = 1; }
          if (sameErrCount >= 3) halt('ESCALATE', `3 consecutive errors on ${event.toolName}`);
        } else {
          lastErrSig = null;
          sameErrCount = 0;
        }
        onProgress?.({ turns, maxTurns, lastTool: event.toolName, contextTokens: peakContextTokens });
      }
      if (event.type !== 'message_end' || event.message?.role !== 'assistant') return;
      const msg = event.message;
      turns++;
      usage = addUsage(usage, msg.usage);
      const turnCtx = estimateTurnContextTokens(msg.usage);
      if (turnCtx > peakContextTokens) peakContextTokens = turnCtx;
      const txts = (msg.content ?? []).filter((b) => b?.type === 'text').map((b) => b.text).join('\n').trim();
      if (txts) lastAssistantText = txts;
      onProgress?.({ turns, maxTurns, lastTool: null, contextTokens: peakContextTokens });

      if (turns >= maxTurns) {
        halt('BUDGET_STOP', `turn cap (${maxTurns}) reached`);
      } else if (turns === maxTurns - 2) {
        pendingWrapUp = `Only 2 turns left. Finish and emit your concise summary now.`;
      }
      if (workerModel.local && turnCtx >= localMaxCtx) {
        halt('BUDGET_STOP', `local context ceiling (${Math.round(localMaxCtx / 1000)}k tok) reached`);
      }
    });

    const userPrompt = [
      `Objective: ${workOrder.objective}`,
      ...(workOrder.constraints?.length ? ['', 'Constraints:', ...workOrder.constraints.map((c) => `- ${c}`)] : []),
      ...(workOrder.visualCheck ? ['', 'Visual verification requested: take one screenshot (jpeg, 1280px) to verify the visible UI state before summarizing.'] : []),
      ...(attachedTabText ? ['', `Already pinned: ${attachedTabText}`] : []),
    ].join('\n');

    try {
      await session.prompt(userPrompt);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      unsubscribe?.();
      try { await session.dispose?.(); } catch { /* ignore */ }
    }
  } finally {
    gpuLock?.release();
  }

  if (status === 'DONE') {
    if (/^NEEDS_HUMAN:/m.test(lastAssistantText)) status = 'NEEDS_HUMAN';
    else if (/^NEEDS_CONTEXT:/m.test(lastAssistantText)) status = 'NEEDS_CONTEXT';
    else if (/^DENIED_BY_HUMAN/m.test(lastAssistantText)) status = 'DENIED_BY_HUMAN';
    else if (/^ESCALATE:/m.test(lastAssistantText)) status = 'ESCALATE';
  }

  return {
    status,
    turns,
    usage,
    lastScreenshotPath,
    text: formatReceipt({
      status,
      stopReason,
      taskKind,
      modelKey: workerModel.key,
      local: workerModel.local,
      attachedTabText,
      turns,
      maxTurns,
      peakContextTokens,
      usage,
      actionsLog,
      approvalsLog,
      lastScreenshotPath,
      summaryText: lastAssistantText,
    }),
  };
}
