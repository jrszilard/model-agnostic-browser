// Persistent user configuration (~/.pi/agent/browser-team.json) and model discovery helpers
// for @ai-in-browser/adapter-pi. Supports Ollama, LM Studio, vLLM, llama.cpp, or any Pi model.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const BUILTIN_LOCAL_VISION_MODELS = [
  'ollama/qwen4:35b-a3b-64k',
  'ollama/gemma4:12b-64k',
];

const LOCAL_PROVIDERS = new Set([
  'ollama',
  'lmstudio',
  'lm-studio',
  'vllm',
  'llamacpp',
  'llama-cpp',
  'llama.cpp',
  'local',
  'localai',
]);

export function configFilePath(agentDir) {
  return join(agentDir, 'browser-team.json');
}

export function loadBrowserTeamConfig(agentDir) {
  const file = configFilePath(agentDir);
  if (!existsSync(file)) return {};
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out = {};
    if (typeof parsed.model === 'string' && parsed.model.trim()) out.model = parsed.model.trim();
    if (Number.isInteger(parsed.port) && parsed.port > 0 && parsed.port < 65536) out.port = parsed.port;
    return out;
  } catch {
    return {};
  }
}

export function saveBrowserTeamConfig(agentDir, patch) {
  const file = configFilePath(agentDir);
  const current = loadBrowserTeamConfig(agentDir);
  const next = { ...current };
  if ('model' in patch) {
    if (patch.model && String(patch.model).trim()) next.model = String(patch.model).trim();
    else delete next.model;
  }
  if ('port' in patch) {
    if (Number.isInteger(patch.port) && patch.port > 0 && patch.port < 65536) next.port = patch.port;
    else delete next.port;
  }
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
  return next;
}

function isLocalBaseUrl(url) {
  if (typeof url !== 'string' || !url.trim()) return false;
  try {
    const host = new URL(url).hostname.toLowerCase();
    if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host.endsWith('.local')) return true;
    if (/^10\./.test(host) || /^192\.168\./.test(host) || /^172\.(1[6-9]|2\d|3[01])\./.test(host)) return true;
  } catch { /* ignore */ }
  return false;
}

export function isLocalModel(model) {
  if (!model || typeof model !== 'object') return false;
  const provider = String(model.provider ?? '').toLowerCase();
  if (LOCAL_PROVIDERS.has(provider)) return true;
  if (isLocalBaseUrl(model.baseUrl)) return true;
  return false;
}

export function supportsVision(model) {
  return Array.isArray(model?.input) && model.input.includes('image');
}

export function listCandidateVisionModels(availableModels) {
  const catalog = Array.isArray(availableModels) ? availableModels : [];
  const vision = catalog.filter((m) => supportsVision(m));
  return [...vision].sort((a, b) => {
    const aLocal = isLocalModel(a) ? 0 : 1;
    const bLocal = isLocalModel(b) ? 0 : 1;
    if (aLocal !== bLocal) return aLocal - bLocal;
    const aKey = `${a.provider}/${a.id}`;
    const bKey = `${b.provider}/${b.id}`;
    const aBuiltin = BUILTIN_LOCAL_VISION_MODELS.indexOf(aKey);
    const bBuiltin = BUILTIN_LOCAL_VISION_MODELS.indexOf(bKey);
    if (aBuiltin !== -1 || bBuiltin !== -1) {
      if (aBuiltin === -1) return 1;
      if (bBuiltin === -1) return -1;
      return aBuiltin - bBuiltin;
    }
    return aKey.localeCompare(bKey);
  });
}

function toPicked(live, source) {
  return {
    key: `${live.provider}/${live.id}`,
    provider: live.provider,
    id: live.id,
    local: isLocalModel(live),
    effort: live.reasoning ? 'low' : 'off',
    source,
    live,
  };
}

/**
 * Resolve which worker model to use.
 * Precedence: per-call override -> saved config (~/.pi/agent/browser-team.json) ->
 * env PI_BROWSER_TEAM_MODEL -> built-in local defaults -> any available local vision model.
 */
export function resolveVisionWorkerModel(availableModels, options = null) {
  const opts = typeof options === 'string'
    ? { preferredModel: options }
    : (options ?? {});
  const catalog = Array.isArray(availableModels) ? availableModels : [];
  const byKey = new Map();
  for (const m of catalog) {
    byKey.set(`${m.provider}/${m.id}`, m);
  }

  const candidates = [
    [opts.preferredModel, 'override'],
    [opts.savedModel, 'saved config'],
    [opts.envModel ?? process.env.PI_BROWSER_TEAM_MODEL, 'env PI_BROWSER_TEAM_MODEL'],
    ...BUILTIN_LOCAL_VISION_MODELS.map((k) => [k, 'default']),
  ];

  for (const [key, source] of candidates) {
    if (!key) continue;
    const live = byKey.get(String(key).trim());
    if (live) return toPicked(live, source);
  }

  // Fallback to any local vision model (Ollama, LM Studio, vLLM, llama.cpp, localhost/LAN)
  const anyLocalVision = catalog.find((m) => isLocalModel(m) && supportsVision(m));
  if (anyLocalVision) return toPicked(anyLocalVision, 'auto local vision');

  return null;
}
