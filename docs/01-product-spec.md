# 01. プロダクト・機能・UI 仕様書

## 1. プロダクト概要

**AnyProjects** は、開発者がローカル環境に導入・サブスクリプション認証済みの複数のコーディングエージェント（**Claude Code / OpenAI Codex / Google Antigravity / xAI Grok Build**）を **ACP (Agent Client Protocol)** 経由で束ね、単一のプロジェクト空間で協調稼働させるローカルファースト Control Plane です。

* **CLI コマンド名**: `anyprojects`（短縮エイリアス: `anyp`）
* **ターゲット OS**: macOS ファースト（`launchd` 常駐デーモン + Electron デスクトップシェル + Web UI）

---

## 2. コア機能仕様

### 2.1 異種混合 Coordinator × Worker オーケストレーション
* 各 Project は1つの継続的なメイン会話である **Coordinator Thread** を持つ。
* **Coordinator の責務**: ユーザーとの対話、要件のスコープ分解、適切なエンジンを選んだ Worker の並列起動（`spawn_worker` / `fork_arena`）、Worker 成果物の検収、Shared Context の更新のみを行う。**自らリポジトリのコードを編集してはならない。**
* **Worker の責務**: 割り当てられた独立 Git Worktree 内で実装・テスト・調査を遂行し、完了・ブロック・質問時に必ず内蔵 MCP の `finish` ツールを呼び出して構造化レポートを返す。
* **エンジン適材適所編成**:
  * Project のデフォルト設定に加え、タスク単位でエンジン・モデル・Effort を指定可能（例: Coordinator = Claude Fable、全体調査 Worker = Grok Build、並列実装 Worker = Codex、クロスレビュー Worker = Antigravity）。

### 2.2 `/btw`（脇道タスクの非ブロッキング即時切り出し）
Coordinator と議論中に思いついた別件の修正や調査を、Coordinator の文脈や推論ターンを一切ブロックせずに切り出す機能。

* **起動フロー**:
  1. ユーザーが Composer から `/btw [--engine <id>] [--from <workerId>] <指示>` を送信。
  2. Server は **Coordinator の LLM ターンを回さず**、`BtwRequested` コマンドから直接 Worker Thread と Worktree を生成して起動する。
  3. Coordinator の `coordinator_inbox` には `wakes: false` の `btw_spawned` アイテムのみを記録する（Coordinator を無理に起こさず、次回ターン時に「裏で `/btw` が走っている」事実だけプリアンブルで共有）。
* **ブランチ起点ルール**:
  * デフォルト: プロジェクトのローカル base branch が指す現在の commit SHA（ネットワーク `git fetch` は行わない）。
  * `--from <workerId>` 明示時のみ: 指定 Worker の最新 Git Checkpoint Ref から stacked branch として分岐。
  * メインチェックアウトの未コミット変更は含めない。
* **UI 表現と通知**:
  * Coordinator チャットのタイムラインには会話メッセージではなくコンパクトな **`btwChip`**（ステータスバッジ＋クリックで該当 Worker を開く導線）のみを表示する。
  * `/btw` Worker の完了・質問は OS ネイティブ通知および Task Board でユーザーへ直接通知する。
* **Read-Only バリアント (`/ask` または `/btw --read-only`)**:
  * ファイル変更を伴わない即答質問用に、Worktree を切らず detached HEAD 参照のみで走る軽量モードを構文レベルで分離して提供する（意図判定に LLM を使わない）。

### 2.3 `/fork` と Arena（Best-of-N 異種エンジン同時比較）
同じ前提条件から複数のアプローチや異なるエンジンを競わせ、出力と Diff を見比べて最良のものを採用する機能。

* **単一 `/fork`**: 指定したターン境界の Git Checkpoint Ref と会話時点（`fork_from_seq`）から新しい Worker Thread + Worktree を分岐する。同種エンジンかつ `caps.fork === true` の場合は ACP `session/fork` を fast path として利用し、異種エンジンまたは `fork` 非対応エンジン（Grok 等）では決定的 Rehydration を用いる。
* **Arena 実行 (`fork_arena`)**:
  * 2〜4個のエンジン（例: `["claude", "codex"]`）に対し、**① 同一 `baseCommit`（Checkpoint Ref）、② 同一タスクプロンプト、③ 同一 `SharedContext` バージョン** を渡して並列実行する（公平性の3条件）。
  * **Worktree セットアップフック**: Worktree には `.env` や `node_modules` が引き継がれないため、Project 設定で `worktreeSetupScript`（例: `.env` シンボリックリンク作成、`pnpm install --offline` 等）を定義でき、Worktree 作成直後に自動実行する。
  * **採用アクション**: Split Diff View で勝者を選択すると、勝者ブランチをベースへマージ（または PR 作成）し、敗者 Worktree とスレッドを `archived` としてクリーンアップする。

### 2.4 Reminders（スレッドの一時保留と再浮上）
* 進行中または確認待ちの Worker スレッドに対し、日時または相対時間（例: 2時間後、翌朝 9:00）を指定して `reminded` 状態へ退避できる。
* 左ペインのアクティブ一覧から隠れて Reminders セクションに移り、指定時刻（スリープ復帰時は wall-clock 経過を再評価）になると OS 通知とともに `coordinator_inbox` へ再通知される。

### 2.5 クォータ枯渇 Handoff（エンジン間フェイルオーバー）
* 特定エンジンがレートリミット上限（`QuotaExceededError`）に達した場合、**エンジン単位の Circuit Breaker** を開いて同一エンジンの他 Worker への連鎖リトライを止める。
* 平時に Worker が記録している `checkpoint` と最新の Git Checkpoint Ref から、旧エンジンの追加 LLM 呼び出しなしで **Handoff Packet** を決定的に組み立てる。
* **既定動作は UI 上での「ワンクリック引き継ぎ提案」**（例: 「Claude の利用枠上限に達しました。現在の Worktree と進捗を引き継いで Codex で続行しますか？」）とし、完全自動フェイルオーバーは Project ごとの明示オプトイン設定とする（エンジン間の権限・課金モデル差を尊重するため）。

### 2.6 Shared Context と Shared Task Board
* **Shared Context**:
  * プロジェクト横断で蓄積する構造化ドキュメント（`goal`, `architecture`, `decisions`, `discoveries`）。
  * SQLite を正本としてバージョン管理し、全エージェントのターン開始時に差分自動注入されるため、途中でエンジンを切り替えても前提知識が失われない。
  * 必要時はワンクリックでリポジトリ内の `docs/` 等へ一方向エクスポート（PR 用ファイル出力）が可能。
* **Shared Task Board**:
  * プロジェクト内の全タスク（`queued` / `in_progress` / `awaiting_permission` / `review` / `merged`）をカンバンおよびリスト形式で可視化。
  * 各カードに担当エンジンアイコン、進捗要約（最新 `checkpoint`）、**他 Worker との未コミット込みファイル競合バッジ**、Permission 承認ボタン、ワンクリック `gh pr create` ボタンを表示する。

### 2.7 Subscriptions（外部イベント駆動の自律トリガー）
* **対応ソース**:
  1. `github_pr`: 指定リポジトリの新規 PR / レビューコメント検知（`gh` CLI ポーリング）
  2. `github_ci`: PR または対象ブランチの CI 失敗検知
  3. `slack`: Slack Socket Mode による指定チャンネルのメンション・バグ報告監視
  4. `cron`: 標準5フィールド cron 式による定期メンテナンス（Gardening / リグレッション監査）
* **Untrusted セキュリティゲート**:
  * 外部入力（PR コメント・Slack メッセージ等）から起動したターンはすべて `trust_level = "untrusted"` としてマークする。
  * `untrusted` 起因のターンでは、Coordinator による `spawn_worker` 実行およびファイル変更・外部通信を伴う Permission は自動承認されず、**必ず人間の明示承認ゲート**を通す（プロンプトインジェクション経由の RCE 防止）。

---

## 3. 3ペイン・ワークスペース UI 仕様

```text
+-----------------------+----------------------------------------+-----------------------------+
| Left Pane (240px)     | Center Pane (Flex)                     | Right Pane (340px)          |
|                       |                                        |                             |
| [Project Selector v]  | Coordinator Header (Engine/Model/State)| [Task Board] [Context] [Git]|
|                       |----------------------------------------|-----------------------------|
| * Coordinator Thread  | Timeline:                              | Permission Tray (Batch OK)  |
|                       |  [User] Refactor auth middleware...    |-----------------------------|
| Active Workers (3)    |  [Coordinator] Scoped into 2 tasks...  | In Progress:                |
|  - [codex] auth-jwt   |  [btwChip: fix typo in login -> Done]  |  +-----------------------+  |
|  - [grok]  audit-deps |  [Arena Card: claude vs codex]         |  | [codex] auth-jwt      |  |
|  - [agy]   review-api |                                        |  | ! Conflicts: api-types|  |
|                       |----------------------------------------|  | [View Diff] [Open PR] |  |
| Arenas (1)            | Composer (Tiptap Headless):            |  +-----------------------+  |
| Reminders (2)         |  Supports @file, /btw, /fork,          |                             |
| Subscriptions (ON)    |  Engine & Effort quick-Overrides       | Review / Completed:         |
+-----------------------+----------------------------------------+-----------------------------+
```

### 主要 UI モード切替
* **Center Pane — Coordinator / Worker 切替**: 左ペインで任意の Worker をクリックすると Center Pane でその Worker の詳細タイムライン・Tool Call・個別ターミナル出力を閲覧でき、直接追加指示（Steer）も送れる。
* **Center Pane — Arena Split View**: Arena カードまたは左ペインの Arena 項目を開くと、Center Pane が左右（またはグリッド）に分割され、各エンジンの思考要約・テスト結果・Unified/Split Diff を並列比較し、`[Adopt This Implementation]` ボタンで勝者を確定できる。
* **Remote View (Tailscale)**: リモートブラウザからデバイスペアリングトークンで接続した場合、既定ロールは **Supervisor Read + Permission Approve/Deny のみ** とし、任意プロンプト送信（フル操作）はペアリング時の明示スコープ許可を要する。
