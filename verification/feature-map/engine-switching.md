# Engine Switching & Thread Orchestration

## Sub-features

- `engine-composer-switch` は入力欄の `Choose model` と `Reasoning effort` を使う。Worker 作成時にも同じ操作で指定できる。
- `thread-switch`: Selects between the Coordinator thread and Worker threads in `LeftSidebar`, updating `main header h1`, active timeline items, and `liveThreads` WebSocket subscriptions.
- `thread-create-worker`: Expands the `"New worker"` inline form in `LeftSidebar`, supports engine (`claude`, `codex`, `antigravity`, `grok`), optional model/effort, and `"Isolated Git Worktree"` toggle, creates a new worker thread via `CreateThread`, and immediately selects it.
- `project-switch-and-create`: Switches projects via the collapsible project tree (`section[data-project-node]` -> `"Select project <name>"`) or creates a new project (`"New project"` -> `"Create Project"`) with its primary coordinator thread.

## How to get to it (user POV)

1. 入力欄のモデル名を開き、エンジンを選んでからモデルを選ぶ。検索欄では全エンジンから候補を絞り込み、上下キーと Enter で選択できる。
2. 選択が反映されたら、チャットと Worker のサイドバーのアイコンも入力欄と同じプロバイダーに変わることを確認する。Codex には白い OpenAI Blossom を使う。
3. Click another thread under `Main chat` or `Workers` in `LeftSidebar` to switch timelines.
4. Click `"New worker"`, type a task title into `"Worker task title"`, pick an engine, and click `"Add"` to spawn and switch to a new worker thread.

## Driving it with harness

- **Preconditions**:
  - Connected to `harness-server.mjs` with active project `proj-harness-01` and initial threads `thread-coord-01` (`claude`) and `thread-worker-01` (`grok`).
- **Scenario 1 — Switch thread engine**:
  1. `main .ap-model-trigger` を押し、`dialog[aria-label="Choose model"]` を開く。
  2. `[data-provider="codex"]` を押して候補を切り替え、`[role="option"][data-engine="codex"][data-model=""]` を選ぶ。候補を見ただけで切り替わらないこと、Escape で元の設定に戻れることも確認する。
  3. Confirm the server increments `engine_switches`, increments `thread.revision`, broadcasts `thread.upserted`, and the UI reflects the selected engine without errors.
- **Scenario 2 — Thread switching & worker creation**:
  1. Click `button` `"New worker"`, fill `textbox` `"Worker task title"`, and click `button` `"Add"`.
  2. Confirm `Workers` increments, the new thread is selected in `main header h1`, and switching back and forth between Coordinator and Worker threads preserves each thread's isolated timeline.

## Invariants & Gotchas

- **Bombadil properties**: `exercisesEngineOrThreadInteraction`, `threePaneShellIntegrity`, `noDuplicateMessageIds`, `noNaNOrUndefinedText`, `connectionConvergesToConnected`.
- **Subscription synchronization**: `App.tsx` runs a SolidJS effect that re-sends `subscribe` whenever `(projectId, selectedThreadId)` changes. `harness-server.mjs` responds with a fresh snapshot using the same `epoch`, and `store.ts` reconciles with `merge: true` while preserving `selectedThreadId`.
- **プロバイダーアイコン** は `providerIconsMatchEngine` で入力欄、エンジンのタブ、検索結果、履歴、サイドバーのチャットと Worker（リマインダー・アーカイブを含む）に対応した画像があることを検証する。会話内のエンジンバッジも同じ画像を使う。サイドバーでは左のアイコンを固定し、状態ドットとリマインダーの時計はタイトルの右に表示する。行が狭い場合は状態や日時を優先し、プロバイダー名はツールチップと読み上げでも確認できる。Coordinator のブロックと接続状態のドットは維持する。
- **切断中の操作** は `.ap-model-trigger` と `.ap-effort-trigger` を無効化し、再接続後に操作できることを確認する。
- **Bounded thread creation**: In `web.spec.ts`, `createThreadActions` is gated with `threadCount < 6` so random exploration exercises creation without flooding the sidebar.
