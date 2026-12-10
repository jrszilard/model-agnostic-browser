# model-agnostic-browser

Let any MCP client — or a local-first Pi vision subagent — observe and interact with a tab in Brave or Chrome. A browser extension connects to a local WebSocket bridge (`127.0.0.1:8766`). The bridge evaluates proposed actions and asks for human approval in the tab when its rules flag a sensitive field or risky click. No hosted browser, model API key, or cloud broker is required by the bridge.

## Try it on a local form

Use Node.js 22 with Corepack and an isolated browser profile for the demo. From the repository root:

```sh
corepack pnpm install --frozen-lockfile
corepack pnpm --filter @ai-in-browser/extension build
```

1. Open your browser's Extensions page in the demo profile. Enable **Developer mode**, choose **Load unpacked**, and select `packages/extension/dist/`.
2. Run `corepack pnpm exec tsx examples/mcp-client/src/demo.ts`. It starts the bridge on `127.0.0.1:8766` and serves a form populated with fictional data. If the extension hasn't connected yet, reload it from the Extensions page.
3. Follow the prompts in the tab: approve typing the **demo** password, **deny** the submit click, and continue the handoff. See the [demo guide](examples/mcp-client/README.md) for details.

## Connect your MCP client

Configure the client to launch `corepack pnpm exec tsx packages/adapter-mcp/src/main.ts` over stdio, with the repository root as its working directory. Optional environment variables: `AIB_PORT=8766` (override bridge port) and `AIB_COMPACT=1` (compact line-oriented DOM formatting for ~10x fewer tokens). Run only one adapter or demo at a time.

| Tool | Purpose |
| --- | --- |
| `browser_tabs` | List open `http`/`https` tabs with `tabId`, title, URL, active, and pinned flags. |
| `browser_attach` | Pin AI control + visual blue highlight/badge to a specific tab (or click the extension toolbar icon to toggle). |
| `browser_detach` | Release the pinned tab and clear the visual indicator. |
| `browser_observe` | Read visible interactive controls and element references (supports compact mode). |
| `browser_screenshot` | Capture a read-only screenshot of the visible pinned tab (supports `jpeg`/`png`, `maxWidth`, `quality`). |
| `browser_navigate` | Navigate the pinned/active tab to a URL. |
| `browser_click` | Click a referenced element (with a pulsing blue action cursor indicator). |
| `browser_type` | Enter text in a referenced field. |
| `browser_select` | Choose an option in a dropdown or custom combobox. |
| `browser_await_human` | Pause and hand control back to the user. |

### Tab pinning & visual indicators

When pinned via `browser_attach` (or by clicking the extension toolbar icon), the target tab shows a `[AI]` title prefix, a blue `AI` toolbar badge, a 4px blue inset viewport border with an `AI attached` pill, and a pulsing blue cursor ring on clicks/types/selects. Already-open tabs are auto-injected on attach without requiring a page refresh. Actions remain locked to the pinned tab even when you switch to another tab; `browser_screenshot` fails closed if the pinned tab is occluded in the same window rather than stealing focus.

## Use with Pi (local Ollama vision subagent)

`packages/adapter-pi` bundles a Pi extension that owns a single lazy `adapter-mcp` bridge (`AIB_PORT=8766`, `AIB_COMPACT=1`) and delegates multi-step `inspect` / `act` browser loops + 1280px JPEG screenshots to a local Ollama vision model (`$0.00`), keeping your primary orchestrator model warm-cached and token-lean. See [`packages/adapter-pi/README.md`](packages/adapter-pi/README.md) for setup.

## Privacy and limits

- The extension can read and act on HTTP(S) pages in the enabled profile. Use it only on pages you intend to share with your client. If the client uses a hosted model, data it receives may leave your machine.
- Approval rules are a safeguard, not a sandbox. Keep the bridge on loopback, use trusted clients, and review important actions yourself. The project does not solve CAPTCHAs or bypass anti-bot checks.
- The adapter writes a local `*.audit.jsonl` log. Recognized sensitive field values are redacted, but URLs and ordinary form values can still identify people. Do **not** share logs or demo terminal output from real sessions.

## Development

```sh
corepack pnpm typecheck
corepack pnpm test
corepack pnpm test:pi
corepack pnpm --filter @ai-in-browser/extension build
```

`packages/protocol` defines the wire format and policy; `packages/bridge-server` handles connections, approvals, and audit records; `packages/extension` interacts with the page; `packages/adapter-mcp` exposes the MCP tools; and `packages/adapter-pi` integrates the bounded local-vision Pi subagent. Internal workspace packages use the `@ai-in-browser` scope.
