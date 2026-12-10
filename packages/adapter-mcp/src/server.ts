import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import type { BridgeSession } from './session.js';
import {
  runObserve, runScreenshot, runListTabs, runAttachTab, runDetachTab,
  runNavigate, runClick, runType, runSelect, runAwaitHuman,
  type ToolResult,
} from './tools.js';

export interface ServerOptions {
  compact?: boolean;
}

// ToolResult matches CallToolResult except for the SDK's `[x: string]: unknown`
// index signature (a $loose-schema artefact). A SINGLE assertion bridges that gap
// while still letting tsc verify the content shape; `as unknown as` would erase
// that check and silently hide a future ToolResult shape regression.
const r = (t: ToolResult): CallToolResult => t as CallToolResult;

const REF = z.string().describe('a ref from the latest browser_observe');
const OBS = z.string().describe('the observationId from the latest browser_observe (staleness guard)');

/** Build the MCP server. Tools are thin: each maps to one bridge call. */
export function buildServer(session: BridgeSession, opts: ServerOptions = {}): McpServer {
  const server = new McpServer({ name: 'ai-in-browser', version: '0.0.1' });
  const cid = session.clientId;
  const compact = Boolean(opts.compact);

  server.registerTool(
    'browser_tabs',
    { description: 'List open http/https tabs with tabId, title, URL, active and attached status.', inputSchema: {} },
    async () => r(await runListTabs(await session.getBridge())),
  );

  server.registerTool(
    'browser_attach',
    {
      description: 'Pin AI control + visual badge/highlight to a specific tab (or active tab if tabId omitted). Stays pinned even when the user switches tabs.',
      inputSchema: { tabId: z.number().int().optional().describe('tabId from browser_tabs (omit to pin current active tab)') },
    },
    async ({ tabId }) => r(await runAttachTab(await session.getBridge(), { tabId })),
  );

  server.registerTool(
    'browser_detach',
    { description: 'Unpin the currently attached tab and remove its AI highlight/badge.', inputSchema: {} },
    async () => r(await runDetachTab(await session.getBridge())),
  );

  server.registerTool(
    'browser_observe',
    {
      description: 'Observe the pinned (or active) page: returns refs, roles, names, <select> options, and a CAPTCHA flag.',
      inputSchema: { compact: z.boolean().optional().describe('return compact line format instead of pretty JSON') },
    },
    async ({ compact: c }) => r(await runObserve(await session.getBridge(), { compact: c ?? compact })),
  );

  server.registerTool(
    'browser_screenshot',
    {
      description: 'Capture a visual screenshot of the visible pinned tab (read-only). Use jpeg + maxWidth for token efficiency.',
      inputSchema: {
        format: z.enum(['png', 'jpeg']).optional().describe('image format: jpeg (smaller) or png (sharpest)'),
        maxWidth: z.number().int().min(320).max(3840).optional().describe('optional max width in px to downscale (e.g. 1280)'),
        quality: z.number().int().min(20).max(100).optional().describe('JPEG quality 20-100 (default 75)'),
      },
    },
    async ({ format, maxWidth, quality }) => r(await runScreenshot(await session.getBridge(), { format, maxWidth, quality })),
  );

  server.registerTool(
    'browser_navigate',
    { description: 'Navigate the pinned tab to a URL (low risk, auto-executes).', inputSchema: { url: z.string().describe('absolute URL') } },
    async ({ url }) => r(await runNavigate(await session.getBridge(), { url, compact }, cid)),
  );

  server.registerTool(
    'browser_click',
    { description: 'Click an element on the pinned tab. Ordinary controls auto-execute; submit/apply/pay/delete-style controls require human approval.', inputSchema: { ref: REF, observationId: OBS } },
    async ({ ref, observationId }) => r(await runClick(await session.getBridge(), { ref, observationId, compact }, cid)),
  );

  server.registerTool(
    'browser_type',
    { description: 'Type into a field on the pinned tab. Ordinary fields auto-execute; sensitive fields (password/cc/ssn) require human approval and are redacted in the audit.', inputSchema: { ref: REF, value: z.string(), observationId: OBS } },
    async ({ ref, value, observationId }) => r(await runType(await session.getBridge(), { ref, value, observationId, compact }, cid)),
  );

  server.registerTool(
    'browser_select',
    { description: 'Choose an option in a <select> or combobox on the pinned tab (auto-executes). Pick only from the options the observation surfaced.', inputSchema: { ref: REF, option: z.string(), observationId: OBS } },
    async ({ ref, option, observationId }) => r(await runSelect(await session.getBridge(), { ref, option, observationId, compact }, cid)),
  );

  server.registerTool(
    'browser_await_human',
    { description: 'Proactively hand off to the human for review/input (e.g. "this field is yours", "review the filled form"). Renders the approval overlay and waits.', inputSchema: { reason: z.string() } },
    async ({ reason }) => r(await runAwaitHuman(await session.getBridge(), { reason }, cid)),
  );

  return server;
}
