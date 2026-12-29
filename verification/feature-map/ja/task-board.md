[English](../task-board.md) | 日本語

# Shared Task Board

## 機能の詳細

- 作業カードと Compare の `[data-task-request]` で担当 Worker・計画・比較に紐付いた依頼のタイトルを確認する。
- 進行中の比較はどちらの表示でも1件と数える。`.ap-task-comparison > button` で候補を比較する。「個別の作業」を展開すると担当ごとに確認できる。採用後、選ばれた作業に未処理のレビューがあれば通常の一覧に再表示される。

- `task-board-views` は `"Kanban View"`（列は `queued`／`in_progress`／`review`／`merged`）と `"List View"` を `<section aria-label="Shared Task Board">` 内で切り替える。必要に応じて `"Show Cancelled Tasks"` チェックボックスで絞り込める。
- `task-card-telemetry` は各作業の件名、状態バッジ、担当 Worker の `EngineBadge` と会話名、`finish`（または最新の `checkpoint`）の要約を表示する。Worktree の競合時は `! Conflicts:` バッジ、担当スレッドに PR があれば安全な `https?://` の `"Open PR ↗"` リンクも表示する。
- `task-jump-to-thread` は「会話」（`button[aria-label="Jump to thread for <title>"]`）を押すと中央の履歴に担当 Worker の会話を表示する。
- `task-status-transition` は `select[aria-label="Task Status: <title>"]` で状態を選ぶと WebSocket で `UpdateTaskStatus` を送信し、`task.upserted` でカードの位置とバッジを更新する。

## 利用者の操作手順

1. クイック操作の「Task Board」またはプロジェクト設定の「Tasks」を開く。新しいセッションでは一覧から始まる。「作業を依頼」で下書きを残したままメインチャットに戻れる。
2. `"Kanban"` と `"List"` を切り替える。キャンセル済みの項目を確認する場合は `"Show Cancelled Tasks"` にチェックを入れる。
3. 各カードのエンジンバッジ、最新チェックポイントの要約、競合バッジ、PR リンクを確認する。
4. 「会話」から担当 Worker の会話に直接移動するか、状態の選択欄（`Queued`／`In Progress`／`Review`／`Merged`／`Cancelled`）で作業の状態を変更する。

## 検証環境での操作手順

- 前提条件
  - `verification/bombadil/harness-server.mjs` に接続し、`proj-harness-01` を選択しておく。
  - 初期データには `task-seed-01`（`"Verify Streaming & Checkpoint Diff"`、`status: in_progress`、担当は `thread-worker-01`、チェックポイントの要約と競合の詳細あり）と `task-seed-02`（`"Audit Coordinator Read-Only Guard"`、`status: queued`）がある。
- シナリオ1: 状態変更と表示の切り替え
  1. プロジェクト詳細で「プロジェクト設定」を開き、`button[role="tab"][aria-label="Tasks"]` を押す。タブの識別子は `#tab-tasks`。
  2. `section[aria-label="Shared Task Board"]` に初期データの `article[data-task-id]` カードが表示されることを確認する。現在の表示と最初の作業を確認するときは `[data-task-board-view]`、`article[data-task-id="task-seed-01"]` を使う。
  3. `select[aria-label^="Task Status:"]` を `"review"` または `"merged"` に変更する。
  4. `harness-server.mjs` が `task_status_updates` を増やして `task.upserted` を配信し、カードの `data-task-status` がエラーなく更新されることを確認する。
  5. `button[aria-label="List View"]` と `button[aria-label="Kanban View"]` を順に押し、カードの内容が保たれることを確認する。

## 不変条件と注意点

- Bombadil の検査項目: `exercisesTaskBoardTab`、`threePaneShellIntegrity`、`noJavascriptLinks`、`noNaNOrUndefinedText`、`noConsoleErrors`、`noUncaughtExceptions`。
- 安全な PR リンク: 各カードで `prUrl` を `/^https?:\/\//i` に照らして検証してから `<a>` 要素を描画し、`noJavascriptLinks` を満たす。
- 切断中の操作制限: 状態変更用の `<select>` は `!isConnected` のときに無効になる。
- 画面移動: タブを切り替えても選択中のチャットは変わらない。作業の「変更」を開くと、会話を切り替えずに担当 Worker が確認対象に選ばれる。
