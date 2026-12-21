[English](../btw-and-reminders.md) | 日本語

# `/btw` などのスラッシュコマンドとリマインダー

## 機能の詳細

- `slash-command-composer` は入力欄のコマンドを純粋なパーサー（`apps/web/src/slash-commands.ts`）で判定する。対象は `/btw [--engine <id>] [--read-only] [--from <threadId>] <prompt>`、`/ask [--engine <id>] <question>`（読み取り専用の別名）、`/fork [--engine <id>] [title]`、`/arena <engine1,engine2,...> <prompt>`。入力欄の上に候補を表示する（`section[aria-label="Slash Command Hints"]`）。
- `btw-timeline-chips` は Coordinator の履歴に、並行して進めた作業の完了を小さな `btwChip` ボタン（`button[data-btw-chip-id]`）で表示する。`/btw` の印、`EngineBadge`、任意の `read-only` バッジ、リアルタイムの `ThreadStatusDot` と状態表示、件名を含む。Coordinator を起動したり待たせたりせず、1クリックで作成した Worker の会話に移れる。
- `worker-remind-later` は Worker の会話で `section[aria-label="Remind Later"]` を `RightInspector` に表示する。プリセット（`+15m`、`+1h`、`Tomorrow 9:00`）を選ぶと `ScheduleReminder` を送信する。
- `reminders-sidebar-section` は `reminded` の Worker を稼働中の一覧から専用の `section[aria-label="Reminders"]` に移す。`LeftSidebar` には予定時刻、任意のメモ、会話へのリンク、`"Wake"`（`CancelReminder`）ボタンが表示される。

## 利用者の操作手順

1. Coordinator の入力欄で **コマンド** を開いてスラッシュコマンド（`/btw`、`/ask`、`/fork`、`/arena`）を選ぶか、`/btw --engine codex --read-only Check token expiry` と入力して `Enter` を押す。
2. Coordinator のターンが始まらず履歴に小さな `btwChip` カードが現れることを確認する。クリックして `/btw` の Worker の会話を開く。
3. `LeftSidebar` で任意の Worker を選び、`RightInspector` の **受信トレイ** で `+15m`、`+1h`、`Tomorrow 9:00` のいずれかを `"Remind Later"` から選ぶ。
4. Worker が `Workers` から `Reminders` に移ったことを `LeftSidebar` で確認し、`"Wake"` で直ちに稼働中の一覧へ戻す。

## 検証環境での操作手順

- **前提条件**
  - `verification/bombadil/harness-server.mjs` に接続し、`proj-harness-01` を選択しておく。
  - 初期データの `thread-reminded-01`（`"Worker — Deferred Audit"`、`status: reminded`）が `section[aria-label="Reminders"]` にある。
- **シナリオ1　`/btw` と `/ask` を並行して依頼する**
  1. `/btw --engine codex --read-only Check Phase 4 chip rendering` を `main textarea` に入力し、`"Send"` を押す。
  2. `harness-server.mjs` が `btw_spawned` を増やし、Coordinator のターンを作らずに `thread.upserted` と `btw.spawned` を配信することを確認する。Coordinator の履歴の `button[data-btw-chip-id]` には `data-btw-readonly="true"` が付く。
- **シナリオ2　リマインダーの解除と再設定**
  1. プロジェクト一覧が閉じていれば開く。`[data-reminder-thread="thread-reminded-01"]` を `section[aria-label="Reminders"]` 内で探し、`button[data-reminder-wake]` を押す。
  2. `harness-server.mjs` が `reminders_cancelled` を増やし、`thread.upserted` を `status: "idle"` で配信すると、会話が稼働中の一覧に戻ることを確認する。
  3. Worker の **受信トレイ** で `button[data-remind-preset="15m"]` を押し、`reminders_scheduled` が増えて Worker が `Reminders` に再表示されることを確認する。

## 不変条件と注意点

- **Bombadil の検査項目** `exercisesBtwSlashCommand`、`exercisesReminders`、`threePaneShellIntegrity`、`noDuplicateMessageIds`、`noNaNOrUndefinedText`、`noConsoleErrors`、`noUncaughtExceptions`。
- **`/btw` では Coordinator を起動しない。** `BtwRequested` は Coordinator のターンを開始せず、履歴に `user` の発言も挿入しない。追加するのは `btwChip` だけである。
- **時刻の表示**　`formatReminderTime` は `null` や `NaN` の場合に `"Scheduled"` を返し、`noNaNOrUndefinedText` の違反を防ぐ。
- **構文エラーの表示**　不正なコマンドは入力欄の近くにヒント（`[data-slash-error="true"]`）を表示し、サーバーの `command.error` バナーは出さない。
