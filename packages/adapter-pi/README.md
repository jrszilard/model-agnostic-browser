# `@ai-in-browser/adapter-pi` — Local-First Browser Subagent for Pi

Pi package bundled inside `model-agnostic-browser`. Keeps your primary (frontier) model warm-cached and token-lean by delegating multi-step browser inspection (`inspect`) and form/UI interaction (`act`) loops to a bounded local Ollama vision model (`$0.00`) over the monorepo's `packages/adapter-mcp` bridge.

## Why

- **Token & cost efficiency:** Compact DOM observations (`AIB_COMPACT=1`) and resized 1280px JPEG screenshots stay inside the local worker's context; the orchestrator only receives a concise Markdown receipt (~250 tokens) plus an optional saved screenshot path.
- **Zero safety weakening:** Every click, type, select, and navigation still flows through `model-agnostic-browser`'s bridge (`policy.ts`, `redact.ts`, in-tab human approval overlay on Apply/Submit/passwords, and redacted JSONL audit logs).
- **Zero hardcoded paths:** Automatically resolves `packages/adapter-mcp/src/main.ts` from this monorepo (overridable via `AIB_REPO`).
- **Tab pinning & visual indicators:** Supports `tab_id` and `tab_match` so the worker stays locked to the target tab with a blue viewport border, `AI attached` pill, `[AI]` title prefix, toolbar badge, and pulsing blue action cursor.
- **Single-slot local GPU coordination:** Uses a POSIX lockfile (`~/.pi/agent/cache/code-team-local-gpu.lock`) so concurrent local browser and coding subagents never contend for a single local Ollama slot (`OLLAMA_NUM_PARALLEL=1`).

## Setup in Pi

1. Install workspace dependencies and build the browser extension at the repository root:
   ```sh
   corepack pnpm install --frozen-lockfile
   corepack pnpm --filter @ai-in-browser/extension build
   ```
2. Load `packages/extension/dist/` unpacked in Brave or Chrome (Developer mode).
3. Register `packages/adapter-pi` in `~/.pi/agent/settings.json` under `"packages"`:
   ```json
   {
     "packages": [
       "/path/to/model-agnostic-browser/packages/adapter-pi"
     ]
   }
   ```
   *(If you previously registered raw `adapter-mcp` in `~/.pi/agent/mcp.json`, disable it so `adapter-pi` is the single owner of port `8766`.)*

## Tools & Commands

- **`browser_pin`** (`action: list | attach | detach`, optional `tab_id` or `tab_match`) — inspect open tabs, pin/switch AI control + blue tab highlight, or detach.
- **`browser_subagent`** (`task_kind: inspect | act`, `objective`, `constraints`, `tab_match` / `tab_id`, `visual_check`, `max_turns`, `preferred_model`) — run a bounded vision/action worker and return a concise receipt.
- **`/browser-team`** — manage the worker interactively:
  - `/browser-team status` — show bridge state, active model + source, and config path.
  - `/browser-team model` — open an interactive picker of your available vision models (local Ollama / LM Studio / vLLM / llama.cpp models listed first, plus cloud vision models and `Auto`) and persist the selection to `~/.pi/agent/browser-team.json`.
  - `/browser-team model <provider/id>` — validate and persist a specific model directly.
  - `/browser-team model reset` — clear the saved override and return to automatic local vision discovery.
  - `/browser-team tabs` / `detach` / `stop` — list tabs, detach the pinned tab, or release port `8766`.

## Configuration & Model Precedence

Model selection is resolved in order:
1. Per-call `preferred_model` parameter on `browser_subagent`
2. Saved user selection in `~/.pi/agent/browser-team.json` (set via `/browser-team model`)
3. `PI_BROWSER_TEAM_MODEL` environment variable
4. Built-in local defaults (`ollama/qwen4:35b-a3b-64k` → `ollama/gemma4:12b-64k`)
5. Any available local vision model in Pi's registry (Ollama, LM Studio, vLLM, llama.cpp, or localhost/LAN endpoint)

Additional environment variables:
- `AIB_PORT` — WebSocket bridge port (default: `8766`, or `port` in `~/.pi/agent/browser-team.json`).
- `AIB_REPO` — Override monorepo root path if loading outside the workspace.

## Tests

```sh
corepack pnpm test:pi
```
