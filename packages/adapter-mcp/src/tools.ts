import type { Bridge } from '@ai-in-browser/bridge-server';
import type { ScreenshotOptions } from '@ai-in-browser/protocol';
import {
  formatObservation, formatObservationCompact,
  formatResult, formatResultCompact, formatHandoff, formatTabs,
} from './format.js';

export type ToolContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: 'image/png' | 'image/jpeg' };

export interface ToolText {
  content: { type: 'text'; text: string }[];
  isError?: boolean;
}

export interface ToolResult {
  content: ToolContentBlock[];
  isError?: boolean;
}

const text = (t: string, isError = false): ToolText => ({
  content: [{ type: 'text', text: t }],
  ...(isError ? { isError: true } : {}),
});

// `error` is a genuine failure the AI must react to; denied/blocked/stale_ref are
// valid policy/loop outcomes, returned as normal content (not tool errors).
const isFailure = (status: string): boolean => status === 'error';

export async function runObserve(bridge: Bridge, opts: { compact?: boolean } = {}): Promise<ToolText> {
  const obs = await bridge.observe();
  return text(opts.compact ? formatObservationCompact(obs) : formatObservation(obs));
}

export async function runScreenshot(
  bridge: Bridge,
  args: ScreenshotOptions = {},
): Promise<ToolResult> {
  const shot = await bridge.screenshot(args);
  return {
    content: [
      { type: 'image', data: shot.data, mimeType: shot.mimeType },
      { type: 'text', text: `Captured ${shot.mimeType} screenshot of "${shot.title}" (${shot.url}) at ${shot.capturedAt}` },
    ],
  };
}

export async function runListTabs(bridge: Bridge): Promise<ToolText> {
  return text(formatTabs(await bridge.listTabs()));
}

export async function runAttachTab(bridge: Bridge, args: { tabId?: number } = {}): Promise<ToolText> {
  const tab = await bridge.attachTab(args.tabId);
  return text(`Attached to tab #${tab.tabId} ("${tab.title}" — ${tab.url}). Subsequent actions stay pinned to this tab even if you switch tabs.`);
}

export async function runDetachTab(bridge: Bridge): Promise<ToolText> {
  await bridge.detachTab();
  return text('Detached from pinned tab.');
}

export async function runNavigate(bridge: Bridge, args: { url: string; compact?: boolean }, clientId: string): Promise<ToolText> {
  const r = await bridge.act({ kind: 'navigate', url: args.url }, clientId);
  return text(args.compact ? formatResultCompact(r) : formatResult(r), isFailure(r.status));
}

export async function runClick(bridge: Bridge, args: { ref: string; observationId: string; compact?: boolean }, clientId: string): Promise<ToolText> {
  const r = await bridge.act({ kind: 'click', ref: args.ref, observationId: args.observationId }, clientId);
  return text(args.compact ? formatResultCompact(r) : formatResult(r), isFailure(r.status));
}

export async function runType(bridge: Bridge, args: { ref: string; value: string; observationId: string; compact?: boolean }, clientId: string): Promise<ToolText> {
  const r = await bridge.act({ kind: 'type', ref: args.ref, value: args.value, observationId: args.observationId }, clientId);
  return text(args.compact ? formatResultCompact(r) : formatResult(r), isFailure(r.status));
}

export async function runSelect(bridge: Bridge, args: { ref: string; option: string; observationId: string; compact?: boolean }, clientId: string): Promise<ToolText> {
  const r = await bridge.act({ kind: 'select', ref: args.ref, option: args.option, observationId: args.observationId }, clientId);
  return text(args.compact ? formatResultCompact(r) : formatResult(r), isFailure(r.status));
}

export async function runAwaitHuman(bridge: Bridge, args: { reason: string }, clientId: string): Promise<ToolText> {
  return text(formatHandoff(await bridge.awaitHuman(args.reason, clientId)));
}
