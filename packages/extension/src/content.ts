import type { BridgeRequest, Observation } from '@ai-in-browser/protocol';
import { takeSnapshot } from './snapshot.js';
import { settle } from './settle.js';
import { executeOnPage, selectViaMainWorld, type PageExecResult } from './executor.js';
import { showOverlay } from './overlay.js';

// These markers distinguish the current executor from a stale content script on a
// reused tab after the extension reloads. Bump the tag when select behavior changes.
document.documentElement.dataset.aibProbe = 'injected';
document.documentElement.dataset.aibBuild = 'mainworld+strictlb+pollverify+srcguard';

const APPROVAL_TIMEOUT_MS = 110_000; // just under the bridge's 120s gate
const HANDOFF_TIMEOUT_MS = 590_000;  // just under the bridge's 600s gate

/** The executor resolves refs against the snapshot the AI actually cited. */
let lastSnap: { observationId: string; refMap: Map<string, Element> } | null = null;

async function freshObservation(): Promise<Observation> {
  await settle(() => {
    const t = document.body?.textContent ?? '';
    return `${t.length}:${t.slice(0, 500)}`;
  });
  const { observation, refMap } = takeSnapshot(document, {
    // randomUUID requires a secure context: ok on https and http://localhost|127.0.0.1
    // (the Task 9 form host); on plain http origins it may throw -> surfaces as a
    // clean wire error via the listener's rejection handler (Fix 1).
    observationId: crypto.randomUUID(),
    now: () => new Date().toISOString(),
  });
  lastSnap = { observationId: observation.observationId, refMap };
  return observation;
}

const INDICATOR_ID = 'aib-tab-indicator';
const CURSOR_ID = 'aib-action-cursor';
const TITLE_PREFIX = '[AI] ';

function setTabIndicator(attached: boolean): void {
  const existing = document.getElementById(INDICATOR_ID);
  if (!attached) {
    existing?.remove();
    document.getElementById(CURSOR_ID)?.remove();
    if (document.title.startsWith(TITLE_PREFIX)) {
      document.title = document.title.slice(TITLE_PREFIX.length);
    }
    return;
  }
  if (!document.title.startsWith(TITLE_PREFIX)) {
    document.title = `${TITLE_PREFIX}${document.title}`;
  }
  if (existing) return;
  const host = document.createElement('div');
  host.id = INDICATOR_ID;
  host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483645;';
  const shadow = host.attachShadow({ mode: 'open' });
  shadow.innerHTML = [
    '<style>',
    '.aib-frame{position:fixed;inset:0;pointer-events:none;box-sizing:border-box;box-shadow:inset 0 0 0 4px rgba(37,99,235,0.9);}',
    '.aib-pill{position:fixed;top:0;right:18px;pointer-events:none;background:#2563eb;color:#fff;font:600 12px/1.2 system-ui,-apple-system,sans-serif;padding:5px 11px;border-radius:0 0 8px 8px;box-shadow:0 2px 8px rgba(0,0,0,0.28);letter-spacing:0.02em;display:flex;align-items:center;gap:6px;}',
    '.aib-dot{width:7px;height:7px;border-radius:50%;background:#93c5fd;box-shadow:0 0 6px #fff;}',
    '</style>',
    '<div class="aib-frame"></div>',
    '<div class="aib-pill"><span class="aib-dot"></span><span>AI attached</span></div>',
  ].join('');
  (document.documentElement ?? document.body)?.appendChild(host);
}

function pulseActionCursor(el: Element | undefined): void {
  if (!el) return;
  const r = el.getBoundingClientRect();
  if (r.width === 0 && r.height === 0) return;
  const cx = Math.round(r.left + r.width / 2);
  const cy = Math.round(r.top + r.height / 2);
  document.getElementById(CURSOR_ID)?.remove();
  const host = document.createElement('div');
  host.id = CURSOR_ID;
  host.style.cssText = `position:fixed;left:${cx}px;top:${cy}px;pointer-events:none;z-index:2147483646;transform:translate(-50%,-50%);`;
  const shadow = host.attachShadow({ mode: 'open' });
  shadow.innerHTML = [
    '<style>',
    '@keyframes aib-ring{0%{transform:scale(0.5);opacity:1}100%{transform:scale(2.1);opacity:0}}',
    '.ring{width:26px;height:26px;border-radius:50%;border:3px solid #2563eb;background:rgba(37,99,235,0.18);animation:aib-ring 650ms ease-out forwards;}',
    '.ptr{position:absolute;left:13px;top:13px;width:0;height:0;border-left:7px solid #2563eb;border-top:5px solid transparent;border-bottom:5px solid transparent;transform:rotate(-35deg);filter:drop-shadow(0 1px 2px rgba(0,0,0,0.4));}',
    '</style>',
    '<div class="ring"></div><div class="ptr"></div>',
  ].join('');
  (document.documentElement ?? document.body)?.appendChild(host);
  setTimeout(() => host.remove(), 700);
}

type ContentMessage = BridgeRequest | { type: 'setIndicator'; attached: boolean };

async function handle(msg: ContentMessage): Promise<unknown> {
  if (msg.type === 'setIndicator') {
    setTabIndicator(msg.attached);
    return { ok: true };
  }
  switch (msg.type) {
    case 'observe':
      return { id: msg.id, type: 'observation', observation: await freshObservation() };
    case 'screenshot':
    case 'listTabs':
    case 'attachTab':
    case 'detachTab':
      return { id: msg.id, type: 'error', message: `${msg.type} must be handled by the background` };
    case 'execute': {
      const { action } = msg;
      if (action.kind === 'navigate') {
        return { id: msg.id, type: 'error', message: 'navigate must be handled by the background' };
      }
      if (!lastSnap || lastSnap.observationId !== action.observationId) {
        return { id: msg.id, type: 'executed', status: 'stale_ref' };
      }
      let r: PageExecResult;
      const targetEl = lastSnap.refMap.get(action.ref);
      pulseActionCursor(targetEl);
      if (action.kind === 'select') {
        // react-select ignores synthetic mouse events from this isolated content-script
        // world, so the select runs in the page's MAIN world (main-world.ts). Other actions
        // run here as before — their input/click events DO cross into the page.
        r = (!targetEl || !targetEl.isConnected)
          ? { status: 'stale_ref' }
          : await selectViaMainWorld(targetEl as HTMLElement, action.option);
      } else {
        r = await executeOnPage(action, lastSnap.refMap);
      }
      if (r.status !== 'executed') return { id: msg.id, type: 'executed', ...r };
      return { id: msg.id, type: 'executed', status: 'executed', observation: await freshObservation() };
    }
    case 'requestApproval': {
      const outcome = await showOverlay(document, {
        mode: 'approval',
        reason: msg.decision.reason,
        risk: msg.decision.risk,
        targetBounds: msg.target?.bounds,
        timeoutMs: APPROVAL_TIMEOUT_MS,
      });
      return { id: msg.id, type: 'approval', outcome: outcome === 'approved' ? 'approved' : outcome === 'timeout' ? 'timeout' : 'denied' };
    }
    case 'requestHandoff': {
      const outcome = await showOverlay(document, {
        mode: 'handoff', reason: msg.reason, timeoutMs: HANDOFF_TIMEOUT_MS,
      });
      return {
        id: msg.id, type: 'handoff',
        outcome: outcome === 'continued' ? 'continued' : outcome === 'took_over' ? 'took_over' : 'timeout',
      };
    }
    case 'pong':
      return null;
  }
}

if (!(globalThis as Record<string, unknown>).__aibContentInstalled) {
  (globalThis as Record<string, unknown>).__aibContentInstalled = true;
  chrome.runtime.onMessage.addListener((msg: ContentMessage, _sender, sendResponse) => {
    handle(msg).then(sendResponse, (err) => {
      const id = 'id' in msg ? msg.id : '';
      sendResponse({ id, type: 'error', message: err instanceof Error ? err.message : String(err) });
    });
    return true; // async response
  });
}
