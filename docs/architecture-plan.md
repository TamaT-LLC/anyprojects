# AnyProjects 設計・実装計画書

Claude Projects と Cursor Projects のオーケストレーション体験を統合し、ローカルのサブスク認証済み4大コーディングエージェント（**Claude Code / Codex / Antigravity / Grok Build**）を **ACP (Agent Client Protocol)** 経由で自在に指揮・協調させるデスクトップ Control Plane（`anyprojects` / 短縮 CLI `anyp`）の設計・実装仕様書。

---

## 1. コアコンセプトと対応4大エンジン

### 1.1 「いいとこどり」× マルチ ACP の独自価値
* **異種混合 Coordinator × Worker**：監督（Claude Fable 等）、超長大コンテキスト調査（Grok Build）、並列実装（Codex / Claude）、クロスレビュー（Antigravity 等）を役割ごとに自在に編成。
* **`/fork` Arena（異種エンジン同時比較）**：同一の不可視 Git Checkpoint Ref（`refs/anyprojects/checkpoints/<threadId>/<turnId>`）とコンテキストスナップショットから複数エンジンへ同時フォークし、Diff を横並び比較して採用。
* **`/btw` 即時切り出し**：Coordinator の推論ターンを待たず、Server が決定的な Brief Packet を組んで即座に独立 Worktree の Worker を起動。
* **Shared Context & Task Board**：SQLite 正本の構造化メモリと、未コミット変更まで含めたリアルタイム競合バッジ付きタスクボード。
* **クォータ枯渇 Handoff**：平時の Worker `checkpoint` から LLM 不要で決定的な Handoff Packet を生成し、別エンジンへ作業を引き継ぎ。

### 1.2 対応 ACP バックエンド方針と Phase 0 実測結果（1 Thread = 1 Process）

| エンジン | 起動コマンド（実測版） | 実測 Capabilities | 制御方針 |
| :--- | :--- | :--- | :--- |
| **Claude Code** | `claude-agent-acp` (v0.117.1) | ACP v1 / `load` / `resume` / `fork` / `additionalDirs` / `sysPrompt=override` / `midTurn=true` | `--bare` は OAuth/Keychain 非読込のため不使用。Role Contract はプリアンブル＋MCP description で注入 |
| **OpenAI Codex** | `codex-acp` (v2.14.0) | ACP v1 / `load` / `resume` / `fork` / `additionalDirs` / `sysPrompt=none` / `midTurn=true` | `load`/`resume`/`fork` 全対応を実測確認済み。4エンジン同一 ACP v1 クライアントで統一 |
| **Antigravity** | `agy acp --stdio --process-per-session` (v1.5.27) | ACP v1 / `load` / `resume` / `fork` / `additionalDirs` / `sysPrompt=append` / `midTurn=false` | 標準プリアンブルに加え、`_meta.antigravity.systemPrompt.append` を補助利用 |
| **Grok Build** | `grok agent --no-leader stdio` (v2.0.5) | ACP v1 / `load` / `resume` のみ（`fork=false`, `additionalDirs=false`, `sysPrompt=none`, `cancel=rewind`） | `--no-leader` で共有デーモンから隔離。`initialize` 前の `_x.ai/settings/update` 通知をトランスポート層フィルタで吸収 |

---

## 2. プロセストポロジ（macOS First）

* **独立デーモン（`launchd` `gui/$UID`）**：Electron を `apps/server` の親にせず、`ELECTRON_RUN_AS_NODE=1` でランタイム・`better-sqlite3` ABI・署名を共有。`server.lock` を `flock` で単一インスタンス保護。
* **Lifeline Pipe Native Shim**：各 ACP 子プロセスは軽量ネイティブ `shim` 経由で `setsid`（独立 `pgid`）＋ `exec` し、`server` が保持する lifeline pipe の EOF で即座に `-pgid` を `SIGTERM` → `SIGKILL` 回収（`ANYPROJECTS_THREAD_ID` 環境変数マーカー併用）。
* **起動時7ステップリカバリ**：
  1. `flock` 取得＆ログインシェル `PATH` 解決
  2. `processes(pid, pgid, start_time)` と env マーカーによる残存プロセス reap
  3. 管理下 worktree の `git worktree prune` と stale `index.lock` 除去
  4. `dispatched` / `streaming` ターンを再送せず `TurnInterrupted` 化（Journal テキストを `MessageInterrupted` 確定）
  5. 未決 `request_permission` を `PermissionExpired` 化
  6. 冪等 Outbox のみ再開（連続クラッシュ時は Outbox / Subscriptions を止める Safe Mode 起動）
  7. UDS (`control.sock`, `0600`) と WebSocket (`127.0.0.1:<port>`) listen 開始

---

## 3. バックエンドコア設計（`apps/server`）

1. **3層ストリーム分離とターン状態機械**：
   * **Durable (`event_log`)**：`TurnStarted/Ended/Interrupted`, `MessageStarted{mid}`, `MessageCompleted{id, len}` 等のみ（`event_version` + upcaster 付き）。
   * **Journal**：別 SQLite で進行中メッセージを 250〜500ms ごとに1行 UPSERT（完了時削除）。
   * **Ephemeral**：UTF-16 offset 付きのメモリバッファから WebSocket 配信。
   * **Turn State**：`requested -> dispatched -> streaming -> completed | failed | interrupted`。
2. **一時 Index による不可視 Git Checkpoint Ref**：
   * ターン境界で一時 `GIT_INDEX_FILE` を用いて `refs/anyprojects/checkpoints/<threadId>/<turnId>` を作成。
   * Repo 単位 `Semaphore(1)` 直列化＋変更ファイル集合が交差するペアのみ `git merge-tree --write-tree` で競合検知。
3. **ロール別内蔵 MCP (`stdio <-> UDS 0600`) と Durable Inbox**：
   * Coordinator（`spawn_worker`, `fork_arena`, `inspect_worker`, `append_context_entry`, `replace_context_section` 等）と Worker（`finish`, `checkpoint`, `read_shared_context`, `propose_context_update`）の双方に env capability token 付き MCP を注入。
   * `coordinator_inbox` により通知をバッチデバウンス配送。System 起因ターン推論中にユーザー発話が到着した場合は `session/cancel` して inbox を戻し、ユーザー発話とマージして即答性を確保。
4. **3チャネル注入と純粋関数 `PromptComposer`**：
   * MCP `instructions` / ツール description（compaction 耐性）＋ターンプリアンブル（版管理された Context Snapshot 差分）＋ `read_shared_context` プル参照を組み合わせ、Rehydration・Handoff・`/btw` を単一の純粋合成器で生成。
5. **Multi-Repo 先行スキーマ**：
   * `project_repositories` / `thread_worktrees` / `task_prs` と全イベントの `repoId` を Phase 1 から導入（初期 UI 挙動は `N=1`）。

---

## 4. フロントエンド同期設計（`apps/web` - SolidJS）

* 単一 WebSocket 上で `{ t: "snapshot", epoch, seq, state }`、`{ t: "delta", prevSeq, seq, ops }`、`{ t: "stream", mid, off, text }`、`{ t: "stream.reset", mid, text }` を多重化。
* SolidJS `createStore` 上でメッセージ本文は `items[mid].text` の1箇所のみに保持し、`onStream` は `text.slice(have - off)` で冪等追記、`MessageCompleted` は `status: "complete"` への変更のみ（テキスト非置換）とすることで二重描画とチラつきを完全に排除。

---

## 5. ロードマップ

* **Phase 0**: 4エンジン ACP 適合性ハーネス＆ゴールデンテスト（`initialize` 前通知耐性、`EngineCaps` 導出、`codex-acp` 実測）
* **Phase 1**: Event-Sourced Spine、3層ストリーム、Git Checkpoint Ref、Native Process Shim、Claude + Codex 2エンジン同時開通＆SolidJS UI
* **Phase 2**: Antigravity + Grok 完全対応、`PromptComposer` Rehydration、`git merge-tree` 競合検知、Shiki Diff Viewer
* **Phase 3**: Coordinator Durable Inbox、ロール別 `stdio <-> UDS` MCP、Shared Context、Shared Task Board
* **Phase 4**: `/btw` Brief Packet、`/fork` Arena 並列比較 UI、Reminders、Circuit Breaker 付き Handoff Failover
* **Phase 5**: Electron Thin Shell (`launchd` / `ELECTRON_RUN_AS_NODE=1`)、Tailscale ペアリング公開、Untrusted 承認ガード付き Subscriptions
