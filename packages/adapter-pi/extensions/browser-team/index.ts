// Pi Browser Team extension (part of model-agnostic-browser):
// Keeps the orchestrator model warm-cached and delegates browser screenshot/DOM inspection
// and form action loops to a bounded local Ollama vision worker ($0.00) over a single
// persistent adapter-mcp bridge (port 8766, compact mode, tab pinning).
import { Type } from 'typebox';
import * as sdk from '@earendil-works/pi-coding-agent';
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from '@earendil-works/pi-coding-agent';
import { StdioMcpClient, DEFAULT_AIB_PORT, matchTab, parseTabListText } from './mcp-client.mjs';
import { DEFAULT_LOCAL_VISION_MODELS, resolveVisionWorkerModel, runBrowserSubagent } from './runner.mjs';

function liveCatalog(ctx: ExtensionContext): any[] {
  return ctx.modelRegistry?.getAvailable?.() ?? [];
}

function textFromResult(res: any): string {
  return (res?.content ?? [])
    .filter((b: any) => b?.type === 'text' && typeof b.text === 'string')
    .map((b: any) => b.text)
    .join('\n');
}

export default function browserTeamExtension(pi: ExtensionAPI) {
  const mcp = new StdioMcpClient({ port: DEFAULT_AIB_PORT, compact: true });
  let preferredModel: string | null = null;

  pi.on('session_shutdown', async () => {
    await mcp.close();
  });

  // Hidden tail guidance so the orchestrator session stays warm-cached and delegates browser loops cheaply.
  pi.on('before_agent_start', async () => {
    return {
      message: {
        customType: 'browser-team-policy',
        content: [
          '[BROWSER TEAM — LOCAL VISION WORKER AVAILABLE]',
          'Prefer `browser_subagent` (runs on local Ollama vision model at $0.00 over model-agnostic-browser, compact DOM + 1280px JPEG) for inspecting tabs, reading dropdowns/UI state, taking screenshots, or filling forms.',
          'Pass `tab_match` (e.g. a title or host substring) or `tab_id` so control stays pinned to that tab even when the user switches tabs.',
          'Evaluate the compact Markdown receipt on this orchestrator model; only `read` the saved `screenshot_path` if you need a second visual check.',
          'Use `browser_pin` to quickly list open browser tabs, pin/switch the attached tab, or detach the blue AI tab highlight.',
        ].join('\n'),
        display: false,
      },
    };
  });

  pi.registerTool({
    name: 'browser_pin',
    label: 'Browser Tab Pin',
    description: 'List open browser tabs, pin AI control + blue tab highlight/badge to a tab (by tab_id or title/URL substring), or detach.',
    parameters: Type.Object({
      action: Type.Union([Type.Literal('list'), Type.Literal('attach'), Type.Literal('detach')]),
      tab_id: Type.Optional(Type.Integer({ description: 'Exact tabId to attach' })),
      tab_match: Type.Optional(Type.String({ description: 'Case-insensitive title/URL substring to match when attaching' })),
    }),
    async execute(_id, params) {
      if (params.action === 'list') {
        const res = await mcp.callTool('browser_tabs', {});
        return { content: [{ type: 'text', text: textFromResult(res) }], details: {} };
      }
      if (params.action === 'detach') {
        const res = await mcp.callTool('browser_detach', {});
        return { content: [{ type: 'text', text: textFromResult(res) }], details: {} };
      }
      let tabId = params.tab_id;
      if (tabId === undefined && params.tab_match) {
        const listRes = await mcp.callTool('browser_tabs', {});
        const tabs = parseTabListText(textFromResult(listRes));
        const hit = matchTab(tabs, params.tab_match);
        if (!hit) {
          return {
            content: [{ type: 'text', text: `No browser tab matched "${params.tab_match}". Open tabs:\n${textFromResult(listRes)}` }],
            isError: true,
            details: {},
          };
        }
        tabId = hit.tabId;
      }
      const res = await mcp.callTool('browser_attach', tabId !== undefined ? { tabId } : {});
      return { content: [{ type: 'text', text: textFromResult(res) }], details: {} };
    },
  });

  pi.registerTool({
    name: 'browser_subagent',
    label: 'Local Browser Vision Worker',
    description:
      'Delegate a self-contained browser inspection or interaction task to a local Ollama vision model ($0.00, e.g. qwen4:35b-a3b-64k -> gemma4:12b-64k) over model-agnostic-browser. Keeps orchestrator token cost tiny by running compact DOM observe, resized JPEG screenshots, and form interactions locally, returning a concise receipt + optional saved JPEG path. High-risk controls (Apply/Submit/passwords) still trigger browser human approval.',
    parameters: Type.Object({
      task_kind: Type.Union([Type.Literal('inspect'), Type.Literal('act')], {
        description: 'inspect (read-only observe/screenshot) or act (fill/select/click/navigate with browser human approvals)',
      }),
      objective: Type.String({ description: 'Concrete 1-3 sentence browser goal (worker has ZERO chat history)' }),
      constraints: Type.Optional(Type.Array(Type.String(), { description: 'Exact field values, rules, or guardrails' })),
      tab_id: Type.Optional(Type.Integer({ description: 'Pin to this exact browser tabId before starting' })),
      tab_match: Type.Optional(Type.String({ description: 'Pin to the browser tab whose title/URL contains this substring (e.g. "admin.local")' })),
      visual_check: Type.Optional(Type.Boolean({ description: 'Ask the local vision worker to take a 1280px JPEG screenshot and visually inspect it' })),
      max_turns: Type.Optional(Type.Integer({ minimum: 2, maximum: 25, description: 'Worker turn cap (default 12)' })),
      preferred_model: Type.Optional(Type.String({ description: 'Optional provider/model override (e.g. ollama/qwen4:35b-a3b-64k)' })),
    }),
    async execute(_id, params, signal, onUpdate, ctx) {
      const available = liveCatalog(ctx);
      const picked = resolveVisionWorkerModel(available, params.preferred_model ?? preferredModel);
      if (!picked) {
        return {
          isError: true,
          content: [{ type: 'text', text: 'No local vision model found in Pi model registry (configure an Ollama vision model or pass preferred_model).' }],
          details: {},
        };
      }
      const modelRuntime = await sdk.ModelRuntime.create({ allowModelNetwork: false, refreshOnCreate: false, signal });
      const physicalModel = modelRuntime.getPhysicalModel(picked.provider, picked.id);
      if (!physicalModel) {
        return {
          isError: true,
          content: [{ type: 'text', text: `Model ${picked.key} could not be resolved by ModelRuntime.` }],
          details: {},
        };
      }
      if (ctx.hasUI) {
        ctx.ui.setStatus('browser-team', `browser:${params.task_kind} (${picked.id}, local)`);
      }
      try {
        const res = await runBrowserSubagent({
          sdk,
          Type,
          cwd: ctx.cwd,
          agentDir: getAgentDir(),
          modelRuntime,
          workerModel: { ...picked, live: physicalModel },
          availableModels: available,
          mcp,
          preferredModel,
          signal,
          workOrder: {
            taskKind: params.task_kind,
            objective: params.objective,
            constraints: params.constraints ?? [],
            tabId: params.tab_id,
            tabMatch: params.tab_match,
            visualCheck: Boolean(params.visual_check),
            maxTurns: params.max_turns,
            preferredModel: params.preferred_model,
          },
          onProgress: (p) => {
            if (ctx.hasUI && picked) {
              ctx.ui.setStatus(
                'browser-team',
                `browser:${params.task_kind} (${picked.id}) t${p.turns}/${p.maxTurns}${p.lastTool ? ` · ${p.lastTool}` : ''}`,
              );
            }
            onUpdate?.({
              content: [{ type: 'text', text: `Local browser worker running: turn ${p.turns}/${p.maxTurns}${p.lastTool ? ` (${p.lastTool})` : ''}` }],
              details: p,
            });
          },
        });
        return {
          content: [{ type: 'text', text: res.text }],
          details: { status: res.status, turns: res.turns, screenshotPath: res.lastScreenshotPath },
        };
      } finally {
        if (ctx.hasUI) ctx.ui.setStatus('browser-team', undefined);
      }
    },
  });

  pi.registerCommand('browser-team', {
    description: 'Manage the local browser vision worker: status | tabs | detach | stop | model <provider/id|reset>',
    handler: async (args, ctx) => {
      const parts = (args ?? '').trim().split(/\s+/).filter(Boolean);
      const sub = parts[0] ?? 'status';
      if (sub === 'status') {
        const picked = resolveVisionWorkerModel(liveCatalog(ctx), preferredModel);
        const msg = [
          `Bridge adapter: ${mcp.isRunning ? `running (ws://127.0.0.1:${mcp.port}, compact=on)` : `idle (lazy on ws://127.0.0.1:${mcp.port})`}`,
          `Worker model: ${picked ? `${picked.key} (${picked.local ? '$0.00 local' : 'cloud'})` : 'none found'}`,
          `Defaults: ${DEFAULT_LOCAL_VISION_MODELS.join(' → ')}`,
        ].join('\n');
        ctx.ui.notify(msg, 'info');
        return;
      }
      if (sub === 'tabs') {
        const res = await mcp.callTool('browser_tabs', {});
        ctx.ui.notify(textFromResult(res), 'info');
        return;
      }
      if (sub === 'detach') {
        const res = await mcp.callTool('browser_detach', {});
        ctx.ui.notify(textFromResult(res), 'info');
        return;
      }
      if (sub === 'stop') {
        await mcp.close();
        ctx.ui.notify(`Stopped adapter-mcp bridge process (port ${mcp.port} released).`, 'info');
        return;
      }
      if (sub === 'model') {
        const target = parts[1];
        if (!target || target === 'reset') {
          preferredModel = null;
          ctx.ui.notify(`Reset browser worker model to defaults (${DEFAULT_LOCAL_VISION_MODELS.join(' → ')}).`, 'info');
        } else {
          preferredModel = target;
          ctx.ui.notify(`Browser worker model override set to ${preferredModel}.`, 'info');
        }
        return;
      }
      ctx.ui.notify('Usage: /browser-team [status|tabs|detach|stop|model <provider/id|reset>]', 'info');
    },
  });
}
