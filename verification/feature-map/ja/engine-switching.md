[English](../engine-switching.md) | 日本語

# エンジンの切り替えとスレッド管理

## 機能の詳細

- `engine-composer-switch` では入力欄または新規 Worker フォームでモデルと推論強度を選ぶ。英語表示時のダイアログ名は `Choose model`、`Reasoning effort`。
- `thread-switch` は `LeftSidebar` で Coordinator と Worker の会話を切り替え、`main header h1`、表示中の履歴、`liveThreads` の WebSocket 購読を更新する。
- `thread-create-worker` は `"New worker"` のインラインフォームを `LeftSidebar` で展開する。エンジン（`claude`、`codex`、`antigravity`、`grok`）、任意のモデルと推論強度、`"Isolated Git Worktree"` の有無を指定し、`CreateThread` で Worker の会話を作成してすぐに選択する。
- `project-switch-and-create` では折りたたみ式のプロジェクトツリー（`section[data-project-node]` → `"Select project <name>"`）でプロジェクトを切り替えるか、新しいプロジェクト（`"New project"` → `"Create Project"`）とその Coordinator の会話を作成する。

## 利用者の操作手順

1. モデル名を押し、プロバイダーとモデルを選ぶ。エンジンを横断して検索し、矢印キーと Enter で結果を選ぶ。
2. チャットと Worker のサイドバーアイコンが入力欄と一致することを確認する。Codex は白い OpenAI Blossom を使う。
3. `Main chat` または `Workers` の別の会話を `LeftSidebar` で選び、履歴を切り替える。選択中の会話は `main[data-thread-id]` で確認する。
4. `"New worker"` を押して `#new-worker-title` に件名を入力し、エンジンを選んで `"Add"` を押す。新しい Worker が作られ、その会話に切り替わる。

## 検証環境での操作手順

- **前提条件**
  - `harness-server.mjs` に接続して `proj-harness-01` を選ぶ。初期の会話は `thread-coord-01`（`claude`）と `thread-worker-01`（`grok`）。
- **シナリオ1　会話のエンジンを切り替える**
  1. `main .ap-model-trigger` を押して `dialog.ap-model-dialog` を開く。英語表示では `dialog[aria-label="Choose model"]` でも特定できる。
  2. `[data-provider="codex"]` を開く。Escape で閉じても選択は変わらない。再度開いて `[role="option"][data-engine="codex"][data-model=""]` を選ぶ。
  3. サーバーが `engine_switches` と `thread.revision` を増やして `thread.upserted` を配信し、選んだエンジンがエラーなく画面に反映されることを確認する。
- **シナリオ2　会話の切り替えと Worker の作成**
  1. `button` の `"New worker"` を押し、`textbox` の `#new-worker-title` に件名を入力して `button` の `"Add"` を押す。英語表示時のプレースホルダーは `"Worker task title"`。
  2. `Workers` の件数が増え、新しい会話が `main header h1` に表示されることを確認する。Coordinator と Worker を往復しても、それぞれの履歴は独立して残る。

## 不変条件と注意点

- **Bombadil の検査項目** `exercisesEngineOrThreadInteraction`、`threePaneShellIntegrity`、`noDuplicateMessageIds`、`noNaNOrUndefinedText`、`connectionConvergesToConnected`。
- **購読の同期**　`App.tsx` の SolidJS エフェクトは `subscribe` を `(projectId, selectedThreadId)` の変更ごとに再送する。`harness-server.mjs` は同じ `epoch` で新しいスナップショットを返す。`store.ts` が `merge: true` で統合し、`selectedThreadId` を保持する。
- `providerIconsMatchEngine` は入力欄、プロバイダーのタブ、検索結果、履歴、サイドバー（延期・アーカイブした Worker を含む）を検査する。会話のバッジにも同じ画像を使う。アイコンは左、状態とリマインダーは右に置く。狭い行では状態と時刻を優先し、プロバイダーのツールチップとアクセシブル名を維持する。Coordinator の領域と接続状態の点も確認する。
- 切断中は `.ap-model-trigger` と `.ap-effort-trigger` が無効になる。再接続後に再試行する。
- **作成数の制限**　`web.spec.ts` の `createThreadActions` には `threadCount < 6` という条件がある。ランダム探索でサイドバーを埋めずに作成操作を試せる。
