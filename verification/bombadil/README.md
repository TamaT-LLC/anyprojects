# Layer 4: Bombadil UI Property Testing Harness

`verification/bombadil/` verifies `@anyprojects/web` in a real headless Chromium browser using `@antithesishq/bombadil` (`>= 0.8.0`) **without modifying any product code in `apps/web/`**.

## Architecture

1. **Single-origin local stub server (`harness-server.mjs`)**
   - Binds `127.0.0.1:0` (OS-assigned ephemeral port) to avoid port collisions.
   - Serves the temporary Vite production bundle (`index.html` SPA fallback, strict `404` for missing `/assets/*`, `204` fallback for missing `/favicon.ico`, and `/__harness/health` returning `200` JSON + live activity counters).
   - Upgrades `/ws` on the **same origin** via `ws` and speaks the exact `@anyprojects/contracts` `ClientFrame` / `ServerFrame` protocol (`subscribe` -> `snapshot`, `StartChat`, `MoveChat`, `CreateProject`, `CreateThread`, `SendPrompt` -> `message.started` + chunked UTF-16 `stream` frames including Markdown & `[click](javascript:alert(1))` XSS probe + `permission.upserted` + `message.completed`, `ResolvePermission`, `CancelTurn`, `SwitchEngine`, `requestBody`).
   - The two conference schedule candidates use [local fixture pages](./fixtures/arena) and the production `ArenaPreviewSession`. A request opens a separate, temporary loopback listener with a distinct origin per candidate. Closing the comparison or socket releases the listener. The harness does not run worker commands.
   - Wraps HTTP and WebSocket handlers in `try / catch` so malformed requests never crash the server.
   - Logs summary activity counters at shutdown (`ws_subscribes`, `prompts_sent`, `stream_chunks_sent`, `permissions_resolved`, `turns_completed`, `turns_cancelled`, `engine_switches`, `threads_created`, etc.).

2. **Temp-build runner (`run-bombadil.mjs`)**
   - Creates a temporary directory under `os.tmpdir()` (`anyprojects-bombadil-dist-*`).
   - Starts `harness-server.mjs` on `127.0.0.1:0` to obtain `origin` and `wsOrigin`.
   - Builds `apps/web` into the temp directory with `VITE_WS_URL=<wsOrigin>` (leaving `apps/web/dist` and product code completely untouched).
   - Runs Doctor health checks against `/__harness/health`, `/`, and a missing `/assets/*` path. Also verifies that local scripts and styles resolve from the desktop renderer’s `file:` URL inside the bundle.
   - Spawns `bombadil browser test --exit-on-violation` in its own process group (`detached: process.platform !== "win32"`), automatically adding `--no-sandbox` on `linux` + `CI`.
   - Shares a single idempotent `cleanupPromise` across normal exit, `SIGINT`, `SIGTERM`, and `SIGHUP`: kills `-pid` (`SIGTERM` -> 1.5s -> `SIGKILL`, treating `ESRCH` as already exited), closes the harness server, logs counters, and removes the temporary build directory.

3. **Pure-ESM temporal specification (`web.spec.ts`)**
   - Typechecked via dedicated `verification/bombadil/tsconfig.json` (`lib: ["ES2023", "DOM", "DOM.Iterable"]`, `types: []` — zero Node.js APIs allowed in `boa_engine`).
   - Includes `[1, "Wait"]` at the tail of `weighted([...])` to prevent `Error: no actions available` during initial mount or reload.

## Commands

```bash
# リポジトリ切断の拒否条件と /btw の対象を WebSocket 経由で確認する
node --test verification/bombadil/harness-server.test.mjs

# Typecheck web.spec.ts (fast, runs in standard CI)
pnpm verify:ui:typecheck

# Run Bombadil exploration for 20s in headless Chromium
pnpm verify:ui -- --time-limit 20s

# Exercise the compact layout and panel navigation
pnpm verify:ui -- --width 390 --height 844 --time-limit 45s

# Run with trace output (for debugging / bombadil browser inspect)
pnpm verify:ui -- --time-limit 30s --output-path /tmp/anyprojects-bombadil-trace.bin

# Run in a visible browser window
pnpm verify:ui -- --headed --time-limit 20s

# Launch standalone stub server for manual inspection (requires built apps/web/dist)
node verification/bombadil/harness-server.mjs --dist apps/web/dist --port 43199
# Open http://127.0.0.1:43199/?port=43199 to use the stub WebSocket.
```

## Exported Properties (`web.spec.ts`)

| Category                | Property                                                                                                             | What it guarantees                                                                                             |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| Health                  | `noUncaughtExceptions`, `noUnhandledPromiseRejections`, `noConsoleErrors`, `noHttpErrorCodes`, `noUnexpectedHttp5xx` | Zero runtime exceptions, rejected promises, console errors, HTTP error responses, or `>= 500` resource loads   |
| Safety (`always`)       | `threePaneShellIntegrity`                                                                                            | Navigation and details remain reachable when hidden, the main landmark persists, and no command error appears           |
| Safety (`always`) | `exactlyOnePrimaryWhenConnected` | 接続一覧に重複がなく、1件以上接続しているときだけ既定が1件ある |
| Safety (`always`) | `workerCountsMatchSidebar` | Each expanded project shows the number of workers listed under Workers, including new threads added during a session |
| Safety (`always`) | `changesMatchReviewSelection` | The diff and PR target always matches the review selector, including when chat is on another thread |
| Safety (`always`)       | `noJavascriptLinks`                                                                                                  | Rendered Markdown never produces `<a href="javascript:...">` even when streamed `[click](javascript:alert(1))` |
| Safety (`always`)       | `noDuplicateMessageIds`                                                                                              | Optimistic user messages and streamed assistant messages never duplicate IDs in the timeline                   |
| Safety (`always`)       | `noNaNOrUndefinedText`                                                                                               | No telemetry badge, counter, or label renders stray `NaN` or `undefined`                                       |
| Safety (`always`)       | `permissionButtonsSymmetric`                                                                                         | Every pending permission card renders both `Approve` and `Deny`                                                |
| Safety (`always`)       | `safeModeNotUnexpectedlyActive`                                                                                      | Healthy daemon stub never trips the crash-loop Safe Mode banner                                                |
| Convergence             | `connectionConvergesToConnected`                                                                                     | After mount or reload, WebSocket reconnects and selects an active thread within 5 seconds                      |
| Convergence             | `streamingTurnConverges`                                                                                             | Active streaming turns settle (complete or interrupted) within 5 seconds                                       |
| Liveness (`eventually`) | `reachesConnectedWorkspaceShell`                                                                                     | Exploration reaches a connected workspace with a selected thread                                              |
| Liveness (`eventually`) | `exercisesPromptAndStreaming`                                                                                        | Exploration sends at least one prompt and receives streamed assistant output                                   |
| Liveness (`eventually`) | `exercisesPermissionResolution`                                                                                      | Exploration approves or denies a pending permission and observes `Recent Decisions`                            |
| Safety (`always`) | `chatsAreUniqueAndSeparateFromWorkers` | チャットを二重に表示せず、Worker として扱わない |
| Liveness (`eventually`) | `exercisesUnfiledChat`、`exercisesAddChatToProject` | 初回に未所属で送信し、追加操作時のチャット ID、移動先 ID、ユーザーとアシスタントのメッセージ ID が移動後の画面と10秒以内に一致することを確認する |
| Liveness (`eventually`) | `exercisesEngineOrThreadInteraction`                                                                                 | Exploration switches thread engine or creates additional worker threads                                        |

`exercisesReviewAcrossThreads` checks for a diff target distinct from the active conversation. `exercisesArenaAdoption` checks the winning state with completed candidate turns. Hidden details do not count as a visit. Message checks read the full `data-message-id`, role and status, independently of styling.

## Mutation Proof Protocol

To prove the harness is not vacuously passing:

1. Temporarily inject an intentionally false `always` invariant in `web.spec.ts` -> confirm `pnpm verify:ui -- --time-limit 10s` fails with **Exit 2**.
2. Temporarily introduce a type error in `web.spec.ts` -> confirm `pnpm verify:ui:typecheck` fails with **Exit 2**.
3. Revert both edits cleanly and run `pnpm verify:ui -- --time-limit 20s` -> confirm **Exit 0** with non-zero harness activity counters (`ws_subscribes`, `prompts_sent`, `permissions_resolved`, `turns_completed`, `engine_switches`).

## Comparison coverage

The browser can open the seeded comparison, switch review modes and viewport widths, stage a choice, cancel, or confirm. The spec checks that frames keep an opaque sandbox and suppress referrers, and observes both a ready preview and a confirmation dialog. The harness advances adoption only after a separate confirm action.

For manual checks, open **Conference schedule**, bookmark a talk on one side, scroll a list, and change widths. At a narrow width, switch from A to B and back. Verify that scroll sync works in both directions and that disabling it leaves the other side in place. See [Arena scenarios](../feature-map/arena-and-failover.md).
