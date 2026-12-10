import {
  BridgeRequestSchema, WS_DEFAULT_HOST, WS_DEFAULT_PORT,
  type BridgeRequest, type TabInfo,
} from '@ai-in-browser/protocol';
import { sameDocument } from './url-match.js';

const WS_URL = `ws://${WS_DEFAULT_HOST}:${WS_DEFAULT_PORT}`;
const PING_INTERVAL_MS = 20_000; // WS activity also keeps the MV3 worker alive (Chromium >=116)
const RECONNECT_ALARM = 'aib-reconnect';
const BADGE_COLOR = '#2563eb';
const TITLE_PREFIX = '[AI] ';

let ws: WebSocket | null = null;
let pingTimer: ReturnType<typeof setInterval> | null = null;
let pingCounter = 0;
let boundTabId: number | null = null;

function cleanTitle(title: string | undefined): string {
  return (title ?? '').replace(/^\[AI\]\s+/, '');
}

function toTabInfo(tab: chrome.tabs.Tab): TabInfo {
  return {
    tabId: tab.id!,
    windowId: tab.windowId,
    title: cleanTitle(tab.title),
    url: tab.url ?? '',
    active: Boolean(tab.active),
    bound: tab.id === boundTabId,
  };
}

async function sendToTab<T = unknown>(tabId: number, payload: unknown): Promise<T> {
  try {
    return await chrome.tabs.sendMessage(tabId, payload) as T;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!/Receiving end does not exist|Could not establish connection/i.test(msg)) throw err;
    // Tab was open before extension install/reload — inject fresh content scripts on demand.
    await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
    await chrome.scripting.executeScript({ target: { tabId }, files: ['main-world.js'], world: 'MAIN' });
    return await chrome.tabs.sendMessage(tabId, payload) as T;
  }
}

async function setTabVisual(tabId: number, attached: boolean): Promise<void> {
  try {
    await chrome.action.setBadgeText({ tabId, text: attached ? 'AI' : '' });
    if (attached) {
      await chrome.action.setBadgeBackgroundColor({ tabId, color: BADGE_COLOR });
    }
    await chrome.action.setTitle({
      tabId,
      title: attached
        ? 'ai-in-browser — AI attached to this tab (click to detach)'
        : 'ai-in-browser — click to attach AI to this tab',
    });
  } catch {
    // Tab may already be closed
  }
  try {
    await sendToTab(tabId, { type: 'setIndicator', attached });
  } catch {
    // Restricted page (e.g. chrome:// or brave://)
  }
}

async function bindToTab(tab: chrome.tabs.Tab): Promise<TabInfo> {
  if (!tab.id) throw new Error('tab has no id');
  if (boundTabId !== null && boundTabId !== tab.id) {
    await setTabVisual(boundTabId, false);
  }
  boundTabId = tab.id;
  await setTabVisual(tab.id, true);
  return toTabInfo(tab);
}

async function unbindTab(): Promise<void> {
  if (boundTabId !== null) {
    const prev = boundTabId;
    boundTabId = null;
    await setTabVisual(prev, false);
  }
}

function connect(): void {
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
  const socket = new WebSocket(WS_URL);
  ws = socket;
  socket.onopen = () => {
    console.log('[ai-in-browser] connected to bridge');
    pingTimer = setInterval(() => socket.send(JSON.stringify({ id: `p${++pingCounter}`, type: 'ping' })), PING_INTERVAL_MS);
    if (boundTabId !== null) void setTabVisual(boundTabId, true);
  };
  socket.onclose = () => {
    if (pingTimer) clearInterval(pingTimer);
    pingTimer = null;
    ws = null; // the alarm retries; bridge fails its in-flight calls itself
    void unbindTab();
  };
  socket.onmessage = (event) => { void route(socket, String(event.data)); };
}

async function route(socket: WebSocket, raw: string): Promise<void> {
  let msg: BridgeRequest;
  try {
    msg = BridgeRequestSchema.parse(JSON.parse(raw));
  } catch {
    return; // malformed bridge frame: drop (the bridge times the call out)
  }
  if (msg.type === 'pong') return;

  try {
    if (msg.type === 'listTabs') {
      socket.send(JSON.stringify(await listOpenTabs(msg.id)));
      return;
    }
    if (msg.type === 'attachTab') {
      const target = msg.tabId !== undefined ? await chrome.tabs.get(msg.tabId) : await activeTab();
      const info = await bindToTab(target);
      socket.send(JSON.stringify({ id: msg.id, type: 'attached', tab: info }));
      return;
    }
    if (msg.type === 'detachTab') {
      await unbindTab();
      socket.send(JSON.stringify({ id: msg.id, type: 'detached' }));
      return;
    }
    if (msg.type === 'screenshot') {
      socket.send(JSON.stringify(await captureBoundTab(msg.id, msg.format, msg.maxWidth, msg.quality)));
      return;
    }
    if (msg.type === 'execute' && msg.action.kind === 'navigate') {
      socket.send(JSON.stringify(await navigateBoundTab(msg.id, msg.action.url)));
      return;
    }
    const tab = await resolveTargetTab();
    const reply = await sendToTab(tab.id!, msg);
    socket.send(JSON.stringify(reply));
  } catch (err) {
    const label = msg.type === 'screenshot'
      ? 'screenshot capture failed'
      : msg.type === 'attachTab' || msg.type === 'listTabs'
        ? `${msg.type} failed`
        : 'no scriptable target tab';
    socket.send(JSON.stringify({
      id: msg.id, type: 'error',
      message: `${label} (${err instanceof Error ? err.message : String(err)})`,
    }));
  }
}

async function activeTab(): Promise<chrome.tabs.Tab> {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab?.id) throw new Error('none found');
  return tab;
}

/**
 * Resolve the pinned tab when attached so switching to another tab (e.g. YouTube)
 * never hijacks AI actions. Auto-attaches to the active tab on first call if unbound.
 */
async function resolveTargetTab(): Promise<chrome.tabs.Tab> {
  if (boundTabId !== null) {
    try {
      const tab = await chrome.tabs.get(boundTabId);
      if (tab?.id) return tab;
    } catch {
      boundTabId = null;
      throw new Error('pinned tab was closed — call browser_attach to select a new tab');
    }
  }
  const tab = await activeTab();
  await bindToTab(tab);
  return tab;
}

async function listOpenTabs(id: string): Promise<unknown> {
  const tabs = await chrome.tabs.query({});
  const scriptable = tabs
    .filter((t): t is chrome.tabs.Tab & { id: number } =>
      typeof t.id === 'number' && typeof t.url === 'string' && /^https?:\/\//i.test(t.url))
    .map(toTabInfo);
  return { id, type: 'tabs', tabs: scriptable };
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

async function resizeDataUrl(
  dataUrl: string,
  format: 'png' | 'jpeg',
  maxWidth: number,
  quality: number,
): Promise<{ data: string; mimeType: 'image/png' | 'image/jpeg' } | null> {
  if (typeof createImageBitmap !== 'function' || typeof OffscreenCanvas !== 'function') return null;
  const resp = await fetch(dataUrl);
  const blob = await resp.blob();
  const bitmap = await createImageBitmap(blob);
  try {
    if (bitmap.width <= maxWidth) return null;
    const scale = maxWidth / bitmap.width;
    const w = Math.max(1, Math.round(bitmap.width * scale));
    const h = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = new OffscreenCanvas(w, h);
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(bitmap, 0, 0, w, h);
    const mimeType = `image/${format}` as 'image/png' | 'image/jpeg';
    const outBlob = await canvas.convertToBlob({
      type: mimeType,
      ...(format === 'jpeg' ? { quality: Math.min(1, Math.max(0.2, quality / 100)) } : {}),
    });
    const bytes = new Uint8Array(await outBlob.arrayBuffer());
    return { data: bytesToBase64(bytes), mimeType };
  } finally {
    bitmap.close();
  }
}

async function captureBoundTab(
  id: string,
  format: 'png' | 'jpeg' = 'png',
  maxWidth?: number,
  quality = 75,
): Promise<unknown> {
  const tab = await resolveTargetTab();
  if (!tab.active) {
    throw new Error(
      `pinned tab #${tab.id} ("${cleanTitle(tab.title)}") is in the background; ` +
      'DOM observe/actions still work in the background, or focus that tab / put it in its own window for visual screenshots',
    );
  }
  const options: chrome.extensionTypes.ImageDetails =
    format === 'jpeg' ? { format: 'jpeg', quality } : { format: 'png' };
  const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, options);
  let data: string;
  let mimeType: 'image/png' | 'image/jpeg';
  const resized = maxWidth ? await resizeDataUrl(dataUrl, format, maxWidth, quality) : null;
  if (resized) {
    data = resized.data;
    mimeType = resized.mimeType;
  } else {
    const match = /^data:(image\/(?:png|jpeg));base64,(.+)$/.exec(dataUrl);
    if (!match) throw new Error('unexpected captureVisibleTab data URL');
    mimeType = match[1] as 'image/png' | 'image/jpeg';
    data = match[2];
  }
  return {
    id,
    type: 'screenshot',
    screenshot: {
      data,
      mimeType,
      url: tab.url ?? '',
      title: cleanTitle(tab.title),
      capturedAt: new Date().toISOString(),
    },
  };
}

async function navigateBoundTab(id: string, url: string): Promise<unknown> {
  const tab = await resolveTargetTab();
  const completed = waitForComplete(tab.id!); // attach listener BEFORE update — avoid missing a fast 'complete'
  if (sameDocument(tab.url, url)) {
    await chrome.tabs.reload(tab.id!);
  } else {
    await chrome.tabs.update(tab.id!, { url });
  }
  await completed;
  await setTabVisual(tab.id!, true);
  // post-navigation observation comes from the freshly injected content script
  const reply = await chrome.tabs.sendMessage(tab.id!, { id, type: 'observe' }) as { observation?: unknown };
  return { id, type: 'executed', status: 'executed', ...(reply?.observation ? { observation: reply.observation } : {}) };
}

function waitForComplete(tabId: number, timeoutMs = 15_000): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      chrome.tabs.onUpdated.removeListener(listener);
      clearTimeout(timer);
      setTimeout(resolve, 300);
    };
    const listener = (updatedId: number, info: chrome.tabs.OnUpdatedInfo) => {
      if (updatedId === tabId && info.status === 'complete') done();
    };
    chrome.tabs.onUpdated.addListener(listener);
    const timer = setTimeout(done, timeoutMs);
  });
}

// 1-click toolbar toggle: click extension icon on any tab to pin/unpin AI to it.
chrome.action.onClicked.addListener((tab) => {
  if (!tab.id) return;
  if (boundTabId === tab.id) {
    void unbindTab();
  } else {
    void bindToTab(tab);
  }
});

// Keep visual indicator synced across navigations and clean up on close.
chrome.tabs.onRemoved.addListener((tabId) => {
  if (tabId === boundTabId) boundTabId = null;
});

chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (tabId === boundTabId && info.status === 'complete') {
    void setTabVisual(tabId, true);
  }
});

// Strip unused constant lint warning if TITLE_PREFIX is referenced via cleanTitle
void TITLE_PREFIX;

// The worker can be torn down while disconnected; an alarm wakes it to retry.
chrome.alarms.create(RECONNECT_ALARM, { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((a) => { if (a.name === RECONNECT_ALARM) connect(); });
connect();
