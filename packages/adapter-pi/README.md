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
- **`browser_subagent`** (`task_kind: inspect | act`, `objective`, `constraints`, `tab_match` / `tab_id`, `visual_check`, `max_turns`, `preferred_model`) — run a bounded local vision/action worker and return a concise receipt.
- **`/browser-team`** (`status | tabs | detach | stop | model <provider/id|reset>`) — inspect bridge status, release port `8766`, or override the worker model.

## Environment Variables

- `AIB_PORT` — WebSocket bridge port (default: `8766`).
- `AIB_REPO` — Override monorepo root path if loading outside the workspace.
- `PI_BROWSER_TEAM_MODEL` — Preferred `provider/model-id` checked before the default Ollama vision fallbacks (`ollama/qwen4:35b-a3b-64k`, `ollama/gemma4:12b-64k`, or any available `ollama` vision model).

## Tests

```sh
corepack pnpm test:pi
```
