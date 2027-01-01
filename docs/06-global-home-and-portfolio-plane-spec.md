[English](./en/06-global-home-and-portfolio-plane-spec.md) | 日本語

# 06. Global Home & 0-Token Portfolio Control Plane 設計仕様書（Phase 10A）

本書は AnyProjects（`anyprojects` / `anyp`）の Phase 10A における正本設計仕様書である。Phase 0〜9 で確立したローカルファースト実行基盤・独立検証基盤（Evidence Plane）・認知負荷圧縮オーケストレーター（Decision Queue & Static Execution Plan）・Media Artifact 基盤の上に、上位の中継役となる LLM を一切挟まず、複数プロジェクト数 `P` に比例する横断監視・決裁・定型振り分け負荷を 0 トークンの決定論的プロジェクションで `O(1)` 化する **Global Home & Portfolio Control Plane** を統合する。

---

## 1. 設計思想とアーキテクチャ不変条件

### 1.1 北極星（North Star）：複数プロジェクト数 `P` の人間ルーター負荷を 0 トークンで解消する

Phase 7〜8（[05-evidence-and-decision-plane-spec.md](./05-evidence-and-decision-plane-spec.md)）により、単一 Project 内の並列 Worker 数 `N` に対する人間の認知負荷は `O(N) -> O(1)`（計画と権限エンベロープの 1 回承認・圧縮された価値判断・独立証拠付き 1 タップ採用）へ収束した。

しかし、開発者が複数の自社プロダクトや複数の受託案件（`P` 個の Project）を並行稼働させる環境、および外出先の Mobile Companion（[01-product-spec.md](./01-product-spec.md#28-mobile-companionios--android-e2ee-シェル)）から監督する場面では、依然として **プロジェクト数 `P` に比例する 3 つの横断認知負荷 `O(P)`** が残っている。

1. 横断巡回の探索コスト: どの Project が人間の判断（`Decision`）で止まっており、どの Project が自律進行中（または Subscription 発火・Circuit Breaker 停止・長期停滞）なのかを知るために、左サイドバーの Project を 1 件ずつ切り替えて確認する必要がある。
2. 一覧高速決裁と誤承認のトレードオフ: 全案件の承認カードを単純に 1 画面へ並べると、定型判断が速くなる反面、受託案件 A と自社案件 B を取り違えてマージ採用や `untrusted` 権限を内容未確認のまま 1 タップで誤承認するリスクが生じる。
3. 複数案件への振り分け摩擦と自律ターン破壊リスク: 複数案件にまたがる定型指示を送るたびに Project を往復する必要があり、仮に既存の `SendPrompt`（[inbox-scheduler.ts](../apps/server/src/runtime/inbox-scheduler.ts#L203-L276)）を外部から流用すると、対象 Project で稼働中の Coordinator 自律ターンが `CancelTurn(reason: "interrupted_by_user_message")` で強制中断され、監督操作がかえって下位の自律作業を破壊する。

Claude Fable・Gemini Carbon・GPT-6.3 Astra による 3 ラウンド盲検アーキテクチャ議論の結果、これらを解決するために OpenAI Dots や Meta Muse 型の「常駐上位 LLM（`User -> Primary LLM -> Project Coordinator -> Worker`）」を置く案は明確に却下された。常駐上位 LLM は ① 多段の受け渡しによる意図の劣化とデバッグ負荷、② 受託 NDA 案件間のコンテキスト混線と `untrusted` 横断汚染（Lateral Movement）、③ 長寿単一スレッドの Context Rot を構造的に招くためである。

代わりに Phase 10A では Phase 7〜8 で既に正規化済みの SQLite プロジェクション（`decisions` および `ExecutionPlan` 4 点サマリ）を活かし、推論トークン消費ゼロ・案件間プロンプト汚染経路ゼロの決定論的 Control Plane（Global Home）として横断監督と非割り込み `@alias` 配送を実現する。

```mermaid
flowchart TB
  H["人間 (Desktop / Mobile Companion)"] --> GH["Global Home (@global 0トークン有界投影)"]
  GH --> GDI["Global Decision Inbox<br/>(classifyGlobalDecisionActionMode リスク別2段階決裁 + 案件拘束)"]
  GH --> PB["Portfolio 4-Point Board<br/>(Goal / Progress / Blockers / Next Decision)"]
  GH --> GC["Global @alias Composer<br/>(決定論的セクション分割 + 宛先別プレビュー)"]
  GC -- "EnqueueProjectIntake (非割り込み・冪等)" --> IA["Project A coordinator_inbox<br/>(kind='user_message' / ターン境界受理)"]
  GC -- "EnqueueProjectIntake (非割り込み・冪等)" --> IB["Project B coordinator_inbox<br/>(kind='user_message' / ターン境界受理)"]
  H -- "単一案件の深掘り (1-Hop直結維持)" --> PC["個別 Project Coordinator <-> Workers"]
  H -- "未所属の自由作業 (非変更)" --> CH["@chats (従来通り独立維持)"]
```

### 1.2 新規アーキテクチャ不変条件（`INV-PRI`）

[AGENTS.md](../AGENTS.md) の 6 大不変条件および [05-evidence-and-decision-plane-spec.md](./05-evidence-and-decision-plane-spec.md) の `INV-EVD` / `INV-DEC` / `INV-PLN` / `INV-MED` を厳守した上で、以下の不変条件を追加する。

* `INV-PRI-001`（0トークン決定論的集約と単一案件 1-Hop 直結の維持）: Global Home は上位 LLM を一切起動せず SQLite プロジェクションのみで描画する。個別 Project 選択時の `User <-> Project Coordinator` 1-hop 対話、および未所属チャット `@chats`（`CHAT_SCOPE = "@chats"`、会話フォルダ編集・`MoveChat`）の既存責務と境界は一切変更しない。各 Project から上位層への「完了報告用 LLM ターン」も一切発生させない。
  NDA の境界を越える `@global` は引き続き `INV-PRI-001` に従い、常に 0 トークンとする。任意の Group Coordinator は単一の `RepoGroup` 内でのみ人間が起動でき、取り次ぎは一方向の 1 ホップに限る。Project からは起動しない。詳細は [08-group-and-project-lifecycle-spec.md](./08-group-and-project-lifecycle-spec.md) §1.4 を参照。
* `INV-PRI-002`（有界ポートフォリオ投影とサーバー側非表示スコープ・指示本文遮断）: `GLOBAL_SCOPE = "@global"` の WebSocket スナップショットおよびデルタ配信には、全 Project の会話本文・タスク指示プロンプト本文・ツール実行履歴・共有ドキュメント本文（`messages` / `tool_calls` / `timeline` / `shared_context` 本文 / `ExecutionPlanNode.prompt` / `Decision.evidence.planPatch.addNodes[].prompt` / `ArenaGroup.prompt` / `CronSubscriptionConfig.prompt` / `SubscriptionRecord.cursorStateJson`）およびストリーミングチャンク（`stream`）を一切含めてはならない（`context_proposal` を除く `Decision` の文字数上限付き決裁要約 `evidence.summary`（最大 500 文字）および `options[].consequenceSummary` のみを構造化決裁証拠として許容する）。ポートフォリオおよび Decision 投影の配信対象はサーバー側で `library_status = 'active'` な Project とその `library_status = 'active'` なスレッド（および返却対象 `Decision` から参照されるアクティブな `chat` スレッド）の構造化サマリに厳密限定し、`archived` / `trashed` の非表示 Project・スレッドを `projects` / `threads` / `threadSummaries` / `decisions` から完全に除外する。さらに `supervisor` リモートスコープに対しては `@global`・`@chats`・個別 `projectId` のすべての購読スナップショット（`buildSerializedSnapshotFrame`）および `threadSummaries` サイドバーフレームにおいて `libraryItems` を空配列 `[]` に強制し、`Open in Project` 遷移時を含めて終了・アーカイブ済み案件名が `supervisor` 端末へ一切届かないことを保証する（ローカルおよび `full` スコープの左サイドバー Archive/Trash 管理ドロワー用 `libraryItems` のみを唯一の明示例外とする）。
* `INV-PRI-003`（リスク別 2 段階決裁と案件対象拘束による未確認誤承認の防止）: Global Decision Inbox における一覧上の直接決裁（`inline_one_tap`）は、サーバー・Web・Mobile 共通の純粋関数 `classifyGlobalDecisionActionMode` が低〜中リスクの `trusted` かつ破壊的副作用・外部通信・実行中計画パッチ・自由記述回答を要しない定型選択肢と判定した `Decision` にのみ許可し、案件識別バッジ・決定論的プロジェクトアクセント枠・および `permission` 時の完全な対象入力要約（`evidence.summary` 全文）の表示を必須とする。`adopt`（ローカルマージ／PR 作成／Integration Train／Cross-Repo PR）・`plan_approval` の実行中計画パッチ（`reason === "plan_patch"` または `evidence?.planPatch != null`）・`permission` の実行／編集／削除／外部通信系または入力省略（`toolKind` がローカル非破壊系の `"read" | "search" | "think"` 以外、または `inputSummaryComplete !== true`）・`untrusted` 起因・検証面変更・`human_approved_unsandboxed`・`extraAllowedCommands` 付き計画・`repair_exhausted`・`failover`・`context_proposal`・`routing_recommendation`・自由記述回答を要する質問（`reason === "needs_input"` または `action === "reply"` を含む選択肢）・未知種別はすべて Fail-closed で `drawer_required`（Evidence & Diff Drawer 展開およびオンデマンド詳細ロード完了後の確定必須）とし、一覧行に直接決裁ボタンを描画してはならない。さらに `ResolveDecision` は `WsGateway.executeResolveDecision`（`adopt` / Arena 副作用分岐より前）および `Orchestrator.decide()` の双方で `payload.projectId` と対象 `Decision` 所属スコープの一致を強制し、案件取り違えや `"@global"` 直渡しを `"DECISION_TARGET_MISMATCH"` で機械拒否する。
* `INV-PRI-004`（決定論的 `@alias` 行頭セクション分割・先取り／相乗り漏洩遮断・非割り込み専用ターン配送）: Global Composer の `@alias` 解析は LLM を介さない純粋パーサ `parseGlobalAliasDispatch` で実行する。コードフェンス外において先頭空白およびゼロ幅不可視文字を除いた最初の文字が半角 `@`（U+0040）または全角 `＠`（U+FF20）である行は、後続文字の種類や大文字小文字を問わずすべてセクションヘッダ候補として捕捉し、不正構文や未閉鎖コードフェンスは Fail-closed で拒否することで、他案件セクションの文字列が別 Project の `project_intakes` や `event_log` に 1 文字も混入しないことを保証する。配送コマンド `EnqueueProjectIntake` は `SendPrompt` を流用せず、対象 Coordinator の `coordinator_inbox`（`kind = 'user_message'`）へ非割り込み投入する。稼働中の Coordinator 自律ターンを決して `CancelTurn` で中断せず、稼働中ターンの MCP `_pendingNotifications` にも個別 Project の通常 `SendPrompt` ターンにも一切相乗り・先取り同梱させず、必ずターン境界の Intake 専用ターンでのみ全文配信する。
* `INV-PRI-005`（Remote Scope 厳守・`INV-EVD-004` 粘着 `untrusted` 維持と Intake ターンへの `untrusted` 非混合）: リモート `supervisor` スコープは Global Home の閲覧と `authorizeDecisionResolution`（[remote.ts](../packages/contracts/src/remote.ts#L175-L216)）が許可する `Decision` 解決のみを実行でき、`EnqueueProjectIntake`・Project `alias` 変更・`chosenAction === "reply"` の質問回答は `full` / `local` 限定（`REMOTE_SCOPE_FORBIDDEN`）とする。また `EnqueueProjectIntake` から起動される Intake 専用ターンの `turn.trustLevel` は既存の `resolveThreadTrustLevel`（[evidence.ts](../apps/server/src/orchestrator/evidence.ts#L127-L140)、`INV-EVD-004`：過去に 1 度でも `untrusted` ターンを実行したスレッドは `untrusted` を維持し暗黙昇格しない）に従う。一方、スレッドが粘着 `untrusted` 状態であっても、Intake 専用ターン（`triggerKind === "user"`）のバッチ構築および `_pendingNotifications` からは同一 `coordinator_inbox` 内に待機中の `item.trustLevel === "untrusted"` アイテム（外部 PR / Slack Subscription 等）を常に除外し、決して人間の Intake ターンに外部 `untrusted` 通知を混入させてはならない。

### 1.3 明示的 Anti-goals（Phase 10A で採用しない方向性）

1. 常駐 Primary Orchestrator LLM と案件横断チャット記憶: 全 Project の文脈を単一スレッドに混在させる上位 LLM は、NDA 案件間の情報混線・多段要約劣化・Context Rot を招くため導入しない。
2. LLM による自動宛先推論・分解 `brief` 生成（Phase 10B の見送り）: 人間による `@alias` 指定または 1 タップの Project チップ選択は 1〜2 秒・誤配送ゼロ・推論コストゼロで完結するため、自然言語の自動仕分け LLM（Phase 10B 相当）は Phase 10A のスコープに含めない（※将来の再検討条件は §6.3 に記録）。
3. Project を跨ぐ単一 `ExecutionPlan` や横断一括 `Permission` 承認: `execution_plans.project_id NOT NULL` 制約および個別 Project 単位の `PermissionEnvelope` / `VerificationSpec` 境界は維持し、異なる Project 間の権限を束ねて一括承認する機能は作らない。
4. `@chats` への横断ルーティング責務の混在: ファイル編集権と `MoveChat` を持つ未所属チャット `@chats` に横断ディスパッチ機能を相乗りさせない。

---

## 2. Global Home 画面構成とリスク別 2 段階 Global Decision Inbox

Desktop のホスト切替はプロジェクト横断表示の外側で行う。OS 通知からは発生元の接続に限ってプロジェクトとスレッドを解決する。未接続なら接続先管理へ案内し、自動接続しない。リモートの初回同期、世代変更直後、表示中のウィンドウにフォーカスがある場合はリモート通知を抑える。Dock は接続中の承認と質問の合計、Tray はホスト別の内訳を示す。

### 2.1 ナビゲーション位置づけ（Desktop & Mobile Companion）

* 左サイドバー最上部（Desktop / Web）: Project 一覧および `@chats` より上の固定エントリとして `Global Home`（未決 `Decision` 総数バッジ＋異常停滞インジケータ付き、キーボードショートカット `Cmd+Shift+H` / `Ctrl+Shift+H`）を配置する。
* Mobile Companion 初期画面
  * `supervisor` スコープ接続時: 接続完了直後に Global Home（Needs Your Decision 最優先表示）を既定画面として開く。
  * `full` / `local` スコープ接続時: 下部ナビゲーションまたはヘッダから 1 タップで Global Home・`@chats`・個別 Project を行き来でき、アクティブ Project が 2 件以上かつ未決 `Decision` が存在する場合は起動時に Global Home へのサマリバナーまたは直接遷移を提供する。
* 1-Hop 直結遷移: Global Home 上の任意の Project カード、スレッドリンク、または Decision カードの `Open in Project` から 1 クリックで既存の単一 Project ワークスペース（`subscribe({ projectId })`）へ遷移し、従来通りの `User <-> Project Coordinator` 1-hop 対話を行う。

### 2.2 Global Home の 3 レーン情報設計と決定論的ソート順

Global Home は以下の 3 セクションを上から順に描画し、複雑な DAG や会話ログ全文は一切表示しない。

1. Needs Your Decision（今あなたが止めている判断）
   全アクティブ Project および `@chats`（`project_id IS NULL`）の `status === "pending"` な `Decision` を横断集約し、以下の決定論的優先度キーでソートする。
   1. ブロック影響度バケット: `(blockedThreadIds.length + blockedNodeIds.length) > 0` を優先
   2. リスク・緊急度重み: `critical` (4) > `high` (3) > `medium` (2) > `low` (1)
   3. ブロック総数降順: `blockedThreadIds.length + blockedNodeIds.length` 降順
   4. 待機経過時間（FIFO）: `createdAt` 昇順、`id` 辞書順（タイブレーク）
2. Active Portfolio（全アクティブ Project の 4 点サマリボード）
   `library_status = 'active'` の各 Project を 1 枚のコンパクトな Portfolio Card として表示する。
   * 表示項目（すべて既存の構造化投影から 0 トークン導出）
     * Project 名、`@alias` バッジ（設定時）、接続リポジトリ数（または `Non-Git Workspace`）
     * アクティブ `ExecutionPlan` がある場合は `deriveExecutionPlanFourPointSummary`（[evidence.ts](../packages/contracts/src/evidence.ts)）による 4 点サマリ（① Goal、② Progress `Verified X / Y`、③ Blockers、④ Next Decision）
     * アクティブ Plan がない場合は稼働中 Worker 数・待機中 `Decision` 数・最新検証バッジ（`Verified (Full)` / `Failed` / `Running` 等）
     * 異常・停滞アラートバッジ: `plan.status === "blocked"`、`autonomousPaused === true`、未決 `FailoverSuggestion` 存在、または担当エンジンの Circuit Breaker `open` 時に強調表示する。
   * ソート順: 異常・停滞または未決 `Decision` あり > 稼働中 Worker / Plan あり > 最終更新時刻（`updatedAt`）降順。
3. Global `@alias` Composer（複数案件への非割り込み投入バー）
   `full` / `local` スコープ時に画面上部（または下部ドック）へ表示する横断投入コンポーザ（`supervisor` スコープ時は非表示、詳細は §3）。

### 2.3 リスク別 2 段階決裁規則（`classifyGlobalDecisionActionMode`）

特権コマンドの承認待ちは `pendingPrivilegedCount` で独立集計し、サイドバーとホスト別の承認件数に加える。詳細取得時の通知 ID は `approval:<operationId>`。横断一覧や通知からは対象の受信トレイへ移動し、直接実行は許可しない。`PrivilegedCommandRequested` は `permission_requested`、高リスク、対話必須で、`permissionId` を付けず、本文には会話名だけを載せる。秘密入力待ちで再通知しない。

横断一覧での案件取り違えによる重大操作の誤承認を防ぐため、`@anyprojects/contracts` に以下の純粋分類関数を定義し、Web UI・Mobile UI・Bombadil 検査の単一基準とする。

```ts
export type GlobalDecisionActionMode = "inline_one_tap" | "drawer_required";
```

| `DecisionKind` | 条件 | `GlobalDecisionActionMode` | Global Home 上の UI 挙動 |
| :--- | :--- | :---: | :--- |
| `permission` | `trustLevel === "trusted"` かつ `riskLevel IN ("low", "medium")` かつ `sandboxMode !== "human_approved_unsandboxed"` かつ検証面変更・`full_network_requested` を含まず、かつ `evidence?.toolKind IN ("read", "search", "think")`（外部通信 `fetch` を除いたローカル読み取り・非破壊系のみ）であり、かつ `evidence?.inputSummaryComplete === true`（構造化 `rawInput` の全フィールドが未知キーの省略や切り詰めなしに 160 文字以内の要約にすべて表れていること） | `inline_one_tap` | 案件バッジ＋アクセント枠＋`evidence.summary`（全入力フィールド要約）全文をカード上に必須表示し、事前定義ボタン（`Approve once` / `Deny`）を表示（`fetch` / `execute` / `edit` / `delete` / `move` / `other` / 未設定、または `rawInput` 欠落・一部キー省略・長文省略はすべて `drawer_required`） |
| `plan_approval` | `trustLevel === "trusted"` かつ `extraAllowedCommands.length === 0` かつ `riskLevel IN ("low", "medium")` かつ `reason !== "plan_patch"` かつ `evidence?.planPatch == null`（初回計画承認のみ） | `inline_one_tap` | 一覧カード上で計画4点要約を表示し `Approve plan & envelope` / `Reject` を 1 タップ実行可（実行中計画へのパッチ提案 `plan_patch` は追加・取消ノード確認のため必ず `drawer_required`） |
| `question` | `trustLevel === "trusted"` かつ `riskLevel IN ("low", "medium")` かつ `reason !== "routing_recommendation"` かつ `reason !== "needs_input"` かつ `options` に `(opt.action ?? opt.id) === "reply"` を含まず、事前定義 `optionId` の選択のみ（自由記述 `responseNote` なし・`recordToDecisionsDoc !== true`） | `inline_one_tap` | 一覧カード上で事前定義選択肢ボタンを 1 タップ実行可（補足メモ追記や `SharedContext` 記録を行う場合は Drawer を開く） |
| `adopt` | すべて（単一 Worker マージ／PR、Arena 勝者採用、Integration Train、Cross-Repo Linked PR） | `drawer_required` | 一覧上の直接決裁ボタン描画を禁止。クリックで Evidence & Diff Drawer を開き、束縛ハッシュ・テスト差分・レビュー Verdict・差分を確認後に確定 |
| `repair_exhausted` / `failover` / `context_proposal` | すべて | `drawer_required` | Drawer で失敗ログ要約・競合ファイル・引き継ぎ先エンジン・提案本文を確認後に確定 |
| 任意の `kind` | `trustLevel === "untrusted"`、`riskLevel IN ("high", "critical")`、`sandboxMode === "human_approved_unsandboxed"`、`verificationSurfaceTouched === true`、`extraAllowedCommands.length > 0`、`reason === "plan_patch"` または `evidence?.planPatch != null`、`kind === "permission"` で `toolKind` がローカル読み取り系（`read` / `search` / `think`）以外または `inputSummaryComplete !== true`、`reason IN ("routing_recommendation", "needs_input")`、選択肢に `action === "reply"` を含む、または未知の `kind` | `drawer_required` | Fail-closed で一覧直接ボタンを非表示とし、Drawer 内の警告コールアウト・計画ノード／パッチ全文・コマンド全文・回答入力欄（`reply` 選択時は非空 `responseNote` 必須）・詳細証拠の展開完了後のみ確定可 |

> [!NOTE]
> 既存の `requiresInteractiveReview`（Phase 7 ロック画面クイック承認遮断フラグ）との関係:
> Phase 7 の `requiresInteractiveReview`（[daemon-lifecycle.ts](../apps/server/src/runtime/daemon-lifecycle.ts#L349-L353)、[evidence-summary.ts](../apps/mobile/src/evidence-summary.ts#L317-L331)）は Push ロック画面承認の遮断条件（`untrusted` / `high` / `critical` / 検証面変更 / `human_approved_unsandboxed`）を表す。`classifyGlobalDecisionActionMode` はその厳密な上位集合（`requiresInteractiveReview === true` ならば必ず `"drawer_required"`）であり、Phase 7 のロック画面通知契約を壊すことなく、横断一覧特有の誤タップ・空回答事故（`adopt`、`extraAllowedCommands`、`needs_input` / `reply` 等）を追加で Drawer 必須化する。また、`action === "reply"`（または `reason === "needs_input"` の `"reply"`）選択時に `responseNote` が空白の場合はサーバー側でも `"REPLY_NOTE_REQUIRED"` で拒否し、自由記述メモを送れない `supervisor` スコープでは `"reply"` 選択肢を非表示（かつ `authorizeDecisionResolution` で拒否）とする。

#### 視覚的案件識別とサーバー側対象拘束（誤タップの二重防御）
1. 必須案件識別ヘッダと `permission` 入力要約の常時表示: Global Decision Inbox の全カードは、ヘッダ先頭に Project 識別ピル（Project 名 ＋ `@alias`、未所属は `@chats`）と、`projectId` の決定論的ハッシュから算出したプロジェクト固有アクセント左ボーダー（8色パレット）を常時表示する。さらに `inline_one_tap` の `permission` カードでは `decision.evidence.summary`（`inputSummary` 全文）を省略なしでカード本文に常時描画する。
2. `ResolveDecision.projectId` の副作用前厳格検査: Global Home から送信する `ResolveDecision` コマンドは、現在購読中の `"@global"` ではなく対象カード固有の `projectId: decision.projectId ?? CHAT_SCOPE` を必須指定する。`WsGateway.executeResolveDecision`（[gateway.ts](../apps/server/src/ws/gateway.ts#L3246-L3254)、`adopt` マージ／PR／`AdoptArenaWinner` 等のあらゆる副作用ハンドラ分岐より前）および `Orchestrator.decide()` の双方で、`payload.projectId === GLOBAL_SCOPE` または `(decision.projectId ?? CHAT_SCOPE) !== payload.projectId` の場合は `INVALID_STATE`（詳細コード `"DECISION_TARGET_MISMATCH"`）、`decision.status !== "pending"` の場合は `"DECISION_NOT_PENDING"` で即座に拒否する。
3. Evidence & Diff Drawer のオンデマンド取得と未ロード時確定ガード: Drawer を開いた時点でのみ対象 `threadId` への `requestDiff`、対象 `decisionId` に紐づく本文詳細（`context_proposal` の `SharedContextProposal.body`、初回 `plan_approval` および `plan_patch` 全対象ノードの `prompt`、Arena `adopt` の `arena.prompt`）を取得する単一オンデマンドフレーム `requestGlobalDecisionDetail`、および必要に応じた Phase 9 `Captured Media` サムネイル要求を発行し、Global Home 初期表示時の帯域・メモリ負荷を `O(1)` に保つ。なお `drawer_required` な `plan_approval` / `context_proposal` / `adopt` において対応するオンデマンド詳細（または Diff）がロード中または取得失敗の間は、マスクされた空プロンプトでの盲目承認を防ぐため Drawer 内の承認・確定ボタンを無効化（`disabled = true`）する。

---

## 3. 0トークン `@alias` 複数案件コンポーザと非割り込みターン境界配送

操作画面からの送信先は提示元のスレッドに固定する。複数案件への配送、Coordinator Inbox への自動追加、実行中の割り込みは行わない。実行中・権限待ちは `THREAD_BUSY` を返す。

### 3.1 Project `@alias` スラッグ規約と部分一意制約

各 Project は任意の短縮識別子 `alias`（例: `anyp`, `client-a`, `billing-api`）を 1 つ持つことができる。

* 書式制約: `^[a-z0-9][a-z0-9_-]{0,31}$`（入力時に小文字正規化、先頭は英数字、長さ 1〜32 文字）。
* 予約語禁止: `"global"`, `"chats"`, `"all"`, `"here"`, `"system"` は `RESERVED_PROJECT_ALIAS` として登録を拒否する（`@all` による全案件への一括誤送信を構造的に防止）。
* アクティブ限定の部分一意性（Archive / Trash 安全性）
  * 一意制約は `library_status = 'active'` かつ `alias IS NOT NULL` の Project 間のみに適用する。
  * Project を `archived` または `trashed` へ移動した際、`alias` 文字列自体は行に保持するがアクティブ一意空間からは外れるため、別 Project で同名の `@alias` を再利用できる。
  * 後日 `ManageLibraryItem(action: "restore")` で復元する際、既に別のアクティブ Project が同一 `alias` を使用中だった場合は復元自体を失敗させず、`LibraryItemChanged` イベントに `clearedConflictingAlias: string` を記録し、`EventSink` の同一 SQL `UPDATE projects SET library_status = 'active', ..., alias = NULL WHERE id = ?` 文でステータス変更と `alias` クリアを原子的に同時適用する（別イベントへの分割による部分ユニークインデックス違反を防止）。
* 初期候補の自動提案: `CreateProject` ダイアログでは Project 名またはリポジトリディレクトリ名から英数字スラッグ候補を自動入力（重複時は `-2`, `-3` サフィックス付与、空欄クリアも可）し、後から `Settings -> General` でいつでも変更・削除できる。

### 3.2 決定論的 `@alias` パーサ（`parseGlobalAliasDispatch`）と案件間非混入保証

Global Composer に入力されたテキストは、LLM を一切使わず `@anyprojects/contracts` の純粋関数 `parseGlobalAliasDispatch(rawText, activeProjectsByAlias, allKnownAliases, selectedProjectIds = [])` で解析する。2 つの別モードの隙間で後続行や行中の `@alias` が前案件の本文に取り込まれる問題を防ぐため、単一の行指向セクション文法＋本文中既知エイリアス混入ガードとして定義する。

1. CommonMark 準拠コードフェンス開閉規則・未閉鎖拒否・本文／フェンス内既知エイリアス誤混入ガード
   * 開始フェンス: 行頭（水平空白のみ先行可）の 3 文字以上の連続バッククォート（```` ``` ````、同一行の info string にバッククォートを含まない）または 3 文字以上の連続チルダ（`~~~`）でコードフェンスを開始する。
   * 終了フェンス: 開始フェンスと同一記号かつ開始フェンス以上の連続文字数を持ち、後続に info string を一切持たず水平空白のみで終わる行のみを終了フェンスとして認識する（例：開いたフェンス内の ```` ```ts ```` は CommonMark 通り終了フェンスにならない）。入力末尾でフェンスが閉じていない場合は `UNCLOSED_CODE_FENCE` で送信をブロックする。
   * 本文（行中・日本語助詞連接・箇条書き・引用）およびフェンス内の既知エイリアス誤混入ガード（共有字句解析 `scanGlobalAliasMentions`）
     `@client-a 調査して @client-b 未公開仕様を反映`、`@client-a 調査して、@client-bの未公開仕様を反映`（日本語助詞・句読点連接）、`- @client-b ...` / `> @client-b ...`、あるいは閉じ忘れたコードフェンス内の記述で別案件の指示が混入するのを防ぐため、`parseGlobalAliasDispatch`・`unescapeGlobalAliasMentions`・サーバー側 `Orchestrator.decide()` の 3 箇所すべてで同一の字句解析関数 `scanGlobalAliasMentions` を共有する。
     * トークン境界の厳密定義: セクション本文およびコードフェンス内の全域において、行頭または ASCII 英数字・バックスラッシュ以外の文字（`[^A-Za-z0-9\\]`）の直後（または偶数個の連続 `\` の直後）に現れる非エスケープの `@` / `＠` を見つけたら、その直後から `[A-Za-z0-9_-]` に最長一致する連続部分列を `<token>` として切り出す（したがって `@client-bの仕様` や `@client-b、` や `＠Client-B」` からも正確に `"client-b"` が抽出される）。小文字正規化した `<token>` が `allKnownAliases`（宛先自身・非アクティブ案件を含む全既知 Project エイリアス）または `RESERVED_PROJECT_ALIAS` に一致する場合は `AMBIGUOUS_ALIAS_HEADER` で Fail-closed 拒否する。
     * メールアドレス（`user@example.com`：直前が ASCII 英数字）や、既知エイリアスでない `@Component` / `@decorator` / `@types/node` はそのまま通過する。
     * 本文中で意図的に既知エイリアス文字列や予約語へ言及したい場合は `\@client-b`（直前の連続バックスラッシュ数が奇数のエスケープ）と記述する。クライアント側 `parseGlobalAliasDispatch` はワイヤー送信用の `targets[].text` にエスケープ `\` を保持したまま出力する（UI プレビューチップ表示時のみ `unescapeGlobalAliasMentions(text, allKnownAliases)` で表示用文字列を導出する）。サーバー側の `Orchestrator.decide()`（`EnqueueProjectIntake`）は同一の `scanGlobalAliasMentions` で全既知 `alias`＋`RESERVED_PROJECT_ALIAS` に対する非エスケープ `@<knownAlias>` / `＠<knownAlias>` 不在を検証した後にのみ、`decide()` 内で `unescapeGlobalAliasMentions(text, allKnownAliases)` を適用して最終 `bodyText` を生成・永続化する。`unescapeGlobalAliasMentions(text, knownAliases)` が先頭 `\` を 1 つ剥がす対象は上記最長一致 `<token>` が `knownAliases` または `RESERVED_PROJECT_ALIAS` に一致する `\@<token>` / `\＠<token>` のみに厳密限定し、コード中の Perl `\@list` や正規表現の `\@` 等、無関係なバックスラッシュは一切改変しない。
2. 行頭 `@` / `＠` ヘッダ候補の網羅的捕捉（全角・非 ASCII・大文字小文字すべて捕捉）
   コードフェンス外において、行頭の水平空白およびゼロ幅不可視文字（`U+FEFF`, `U+200B`〜`U+200D`, `U+2060`）を除いた最初の文字が半角 `@`（U+0040）または全角 `＠`（U+FF20）であるすべての行は、直後の文字（英数字・大文字・日本語漢字・記号・行末）を問わず例外なくセクションヘッダ候補行として捕捉し、決して直前セクションの本文へ暗黙フォールバックさせない（タスク本文中で行頭 `@decorator` 等を記述したい場合はコードフェンス ```` ``` ```` 内に記述する）。
   * 有効なセクションヘッダ構文
     先頭の `＠` を `@` に正規化した上で、1 個以上の空白区切り `@<token>`（各 `<token>` は小文字正規化後に `^[a-z0-9][a-z0-9_-]{0,31}$` を満たす）で始まり、行末で終わるか、コロン（`:` / `：`）または 1 個以上の空白に続けて同一行のインライン本文を伴う形式。
     * 注意: ヘッダ先頭やインライン本文先頭の `@` / `＠` トークンがスラッグ規則を満たさない場合（例：`@受託B ...`、`@foo!bar`、`@` 単独行）はすべて `AMBIGUOUS_ALIAS_HEADER` として Fail-closed で拒否される。
   * 単一行・複数行インライン・全角 `＠` 混在を含む入力例
     ```text
     @billing-api @web-app 共通のエラーコード定義に合わせて型チェックを通して
     ```
     → `billing-api` と `web-app` の双方に同一本文 `"共通のエラーコード定義に合わせて型チェックを通して"` を割り当てる。
     ```text
     @client-a 決済Webhookの署名検証エラーを調査して再現テストだけ先に書いて
     ＠Client-B ソート順ユニットテストを追加して
     ```
     → 1 行目・2 行目ともに独立したセクションヘッダとして認識され、`client-a` には 1 行目の本文のみ、`client-b`（全角 `＠`・大文字を正規化）には 2 行目の本文のみが割り当てられる（2 行目が `client-a` に混入することは決してない）。複数行ブロック形式（`@client-a\n本文...`）もまったく同一規則で解析される。
3. 案件間非混入保証（Substring Isolation）と共通前置き（`sharedPreamble`）
   * 最初のセクションヘッダ行より後に現れる各本文スライスは、直前のセクションヘッダに列挙された `@<alias>` の Project にのみ割り当てられ、別セクションの文字列は他 Project 宛てペイロードに 1 文字も含まれない。
   * 最初のセクションヘッダ行より前に非空テキストが存在する場合（ヘッダが 1 個でも複数個でも同一規則）、それを `sharedPreamble` として全宛先セクションの先頭へ `\n\n` 区切りで付与し、UI プレビュー上で「共通前置きとして全宛先に付与される」旨を明示ハイライトする。
4. Fail-Closed バリデーションと宛先チップ併用規則（暗黙推測の禁止）
   * `selectedProjectIds`（UI 宛先チップ選択、`alias` 未設定 Project の指定にも使用）は本文中に `@<alias>` セクションヘッダが 1 つも存在しない場合にのみ全文の宛先リストとして適用する。`selectedProjectIds.length > 0` と本文中の `@<alias>` セクションヘッダが同時に指定された場合は、別案件への全文誤配送を防ぐため `CONFLICTING_TARGET_SELECTION` で送信をブロックする。
   * `@<alias>` セクションヘッダが 1 つも含まれず `selectedProjectIds.length === 0` の場合は `NO_TARGET_SPECIFIED` を返し、送信ボタンを無効化して `@` オートコンプリートポップアップを提示する（勝手に「最後に開いていた Project」へ誤送信しない）。
   * 先頭が `@` / `＠` で始まるヘッダ候補行が有効なヘッダ構文を満たさない場合（`@受託B` 等）、または本文／フェンス内に非エスケープの既知 `@<knownAlias>` が含まれる場合は `AMBIGUOUS_ALIAS_HEADER` として送信をブロックする。
   * 予約語（`RESERVED_PROJECT_ALIAS`）、存在しないエイリアス、または `archived` / `trashed` の `@<alias>` が含まれる場合は `UNKNOWN_OR_INACTIVE_ALIAS` として当該トークンを赤枠ハイライトし、送信をブロックする。
   * いずれかの宛先に対する抽出本文（`sharedPreamble` を除いた個別またはインライン本文、あるいは `sharedPreamble` 単独では不可とし各セクションまたは一括本文が非空であること）が空白のみの場合は `EMPTY_TARGET_BODY` として送信をブロックする。
   * 同一 Project が複数セクションに出現した場合は、出現順に改行 `\n\n` で決定論的に結合して 1 件のターゲットエントリに正規化する。
5. 送信前の宛先別プレビューチップ
   コンポーザ直下に、解析された `{ projectName, @alias, charCount, hasSharedPreamble, previewExcerpt }` を案件アクセントカラー付きチップとしてリアルタイム表示し、人間が宛先と切り出し範囲を一目で視認してから `Send (Cmd+Enter)` で確定できる。

### 3.3 非割り込みターン境界配送プロトコル（`EnqueueProjectIntake`）

確定された配送要求は `SendPrompt` を一切使わず、新規コマンド `EnqueueProjectIntake` で処理する。

v30 では宛先別の照合に先立ち、配送経路を確認する。グループ経由では Project の作成や各宛先の処理より先に [08 §1.3](./08-group-and-project-lifecycle-spec.md) に従って `dispatchId` 単位で配送全体を照合する。Global Home では以下の宛先別の規則を維持する。両経路をまたぐ同一 ID の再利用は `DISPATCH_ID_CONFLICT` とする。

```mermaid
sequenceDiagram
  participant U as User (Global Home, full/local)
  participant GW as WsGateway
  participant O as Pure Orchestrator (decide)
  participant DB as EventSink & MainDb
  participant IS as InboxScheduler
  participant SM as SessionManager (Coordinator ACP)

  U->>GW: command EnqueueProjectIntake(dispatchId, targets=[{projectId, text}, ...])
  GW->>GW: Enforce auth scope (full/local only; supervisor -> REMOTE_SCOPE_FORBIDDEN)
  GW->>O: EnqueueProjectIntake
  O->>O: Validate ALL target projects active & primary coordinator exists (atomic all-or-nothing)
  loop For each target project (idempotent on (dispatchId, projectId))
    O->>DB: ProjectIntakeEnqueued + InboxItemEnqueued(kind="user_message", wakes=true, trustLevel="trusted")
    O->>DB: If autonomousPaused OR autonomousTurnsSinceUser > 0 -> AutonomousLoopResumed (NO CancelTurn!)
  end
  GW-->>U: command.ack
  alt Target Coordinator is IDLE
    IS->>O: Atomic runtime StartIntakeTurn(text=full body_text, inboxItemIds=trusted pending)
    O->>DB: Single tx: TurnRequested + user Message + InboxBatchDelivered (delivered_turn_id=turnId)
    O->>SM: Outbox START_TURN (persisted messages.text holds full body_text verbatim)
  else Target Coordinator has ACTIVE turn (user OR autonomous)
    Note over IS,SM: Active turn continues uninterrupted (NO CancelTurn, NO _pendingNotifications leak)!
    SM-->>IS: Active turn completes (CompleteTurn / FailTurn) OR daemon restarts -> resumePendingIntakeInboxes()
    IS->>O: Atomic runtime StartIntakeTurn(text=full body_text, inboxItemIds=trusted pending)
  end
```

* 全宛先の原子的事前検査とエイリアス改名不変な純粋冪等判定
  * `targets`（上限 `MAX_GLOBAL_INTAKE_TARGETS = 8`）が空配列であるか、同一コマンド内に重複する `projectId` が含まれる場合（`DUPLICATE_INTAKE_TARGET`）は即座に拒否する。
  * 純粋 `decide()` 内のエイリアス集合非依存レシート照合: `OrchestratorState` には 32KB 本文を持たせず、軽量レシートマップ `projectIntakeReceipts: Readonly<Record<string, ProjectIntakeReceipt>>`（キーは `JSON.stringify([projectId, dispatchId])`、値はエスケープ解除前の生ワイヤー入力 `target.text` の SHA-256 である `wireBodySha256` を保持する `{ id, dispatchId, projectId, wireBodySha256, deliveredTurnId }`）を起動時に復元・イベント投影する。`decide()` はエイリアス検査・アンエスケープを実行する前に `projectIntakeReceipts` を照合し、既に同一 `(dispatchId, projectId)` が存在して `wireBodySha256` が一致すれば（初回コミット後に別案件の `@alias` が改名・削除されていた場合でも）純粋冪等 No-op とし、`wireBodySha256` が異なれば `INVALID_STATE`（`details: { reason: "DISPATCH_ID_CONFLICT" }`）でコマンド全体を原子的に拒否する。
  * 未登録の新規 `(dispatchId, projectId)` ターゲットについては宛先のうち 1 件でも存在しない・非アクティブ（`archived` / `trashed`）・Coordinator スレッド不在・空本文・上限 `MAX_PROJECT_INTAKE_TEXT_LENGTH` 超過・全既知 `alias` または `RESERVED_PROJECT_ALIAS` の非エスケープ混入（`scanGlobalAliasMentions`）であれば、いかなるイベントも発行せずコマンド全体を拒否する。
* 稼働中ターンの非破壊・`_pendingNotifications` および通常 `SendPrompt` からの完全隔離・自律カウンタ復帰
  * 対象 Coordinator にアクティブなターン（`requested | dispatched | streaming`）が存在する場合、`CancelTurn` は絶対に発行せず `coordinator_inbox` 上で `pending` 待機させる。
  * MCP `_pendingNotifications` および `[Pending Inbox Notifications]` への二重注入遮断: `InboxScheduler.getPendingNotificationPointers`（[inbox-scheduler.ts](../apps/server/src/runtime/inbox-scheduler.ts#L157-L171)）、`getInboxLinesForTurn` の配信済み分岐（同 `#L177-L180`）とフォールバック分岐（同 `#L184-L193`）の双方、および `UdsMcpServer.getPendingNotifications` フォールバック（[uds-mcp-server.ts](../apps/server/src/mcp/uds-mcp-server.ts#L928-L937)）は、`item.kind === "user_message"` のアイテムを常に除外する（同梱された `worker_finished` 等のポインタ行のみを残すことで、`PromptComposer` が全文に加えて 240 文字要約を二重前置するのを防ぐ）。
  * 個別 Project からの通常 `SendPrompt` による先取り同梱の禁止と割り込み予約ロック（`pendingUserInterrupts`）
    * 自律ターン実行中に Global Intake が待機している状態で、ユーザーが個別 Project 画面から通常の対話 `SendPrompt` を送信した場合、`dispatchUserPromptWithPendingInbox`（[inbox-scheduler.ts](../apps/server/src/runtime/inbox-scheduler.ts#L322-L326)）のフィルタ条件を `item.trustLevel !== "untrusted" && item.kind !== "user_message"` とし、Global Intake を通常プロンプトに暗黙吸収させず `pending` に保持する。
    * さらに `handleCoordinatorUserPrompt` Case 2（同 `#L219-L267`：`CancelTurn` 後に `waitForTurnSettled(threadId, 1_500)` を待ってから `SendPrompt` をコミットする経路）では、`TurnInterrupted` 直後の `onCoordinatorIdle` で待機中 Intake が先に起動してユーザーの `SendPrompt` を `THREAD_BUSY` で失敗させる競合を防ぐため、`CancelTurn` 投入前から `SendPrompt` コミット完了まで `this.pendingUserInterrupts.add(threadId)` 予約フラグを保持し、`finally` で解除する（`SendPrompt` 失敗時は解除後に Inbox を再評価する）。`scheduleOrEvaluateCoordinator` および `tryDispatchAutonomousInboxTurn` は `pendingUserInterrupts.has(threadId)` の間は一切ターンを起動せず、通常 `SendPrompt` ターン完了直後のターン境界で確実に Intake 専用ターンを起動する。
  * 確実な自律カウンタリセットと遅延 `PauseAutonomousLoop` 競合ガード: `Boolean(state.autonomousPausedByProject[projectId]) || (state.autonomousTurnsSinceUserByProject[projectId] ?? 0) > 0`（[state-machine.ts](../apps/server/src/orchestrator/state-machine.ts#L181-L182) の実在マップ）の場合は常に `AutonomousLoopResumed`（`autonomousPaused = false, autonomousTurnsSinceUser = 0`）を同一トランザクションで発行する。さらに非同期キュー上で先に積まれていた古い `PauseAutonomousLoop`（同 `#L8597-L8620`）が後から `decide()` に到達して再開状態を打ち消さないよう、`PauseAutonomousLoop` の `decide()` で現在の `(state.autonomousTurnsSinceUserByProject[projectId] ?? 0) < project.maxAutonomousTurns` であれば純粋 No-op として無視するガードを追加する。
  * `InboxScheduler` の 10 秒の完了通知集約窓（Phase 7.5 `completionWindowMs`）は `kind === "user_message"` が存在する場合は即座にバイパスしてフラッシュする。
  * 原子的 `StartIntakeTurn` によるクラッシュ時二重ターン防止と起動時の `user_message` 限定自動再開（`resumePendingIntakeInboxes`）
    * 既存の `tryDispatchAutonomousInboxTurn` は `SendPrompt` と `DeliverInboxBatch` を 2 回の別トランザクションでコミットするため、その隙間でデーモンがクラッシュするとターン作成済みのまま Inbox が `pending` で残り二重ターンになり得る。Phase 10A では内部ランタイム専用コマンド `StartIntakeTurn` を新設し（併せて既存の内部 `SendPrompt` にも任意の `deliverInboxItemIds?: readonly string[]` を追加して通常／自律 Inbox 同梱も単一トランザクション化）、1 回の `Orchestrator.decide()` および単一 SQLite トランザクション内で `TurnRequested`・ユーザー `Message` 記録・`InboxBatchDelivered`（`coordinator_inbox.status = 'delivered'` および `project_intakes.delivered_turn_id = turnId` 更新）を原子的に確定させる。
    * デーモン再起動時はリスナーバインド完了直後の起動シーケンス（[server.ts](../apps/server/src/server.ts#L1011-L1019)）において、既存の全種別 `resumePendingInboxes()`（drain 解除専用）ではなく、未配信の `status === "pending" && kind === "user_message"` を持つ Coordinator のみを対象に `StartIntakeTurn` を起動する専用メソッド `inboxScheduler.resumePendingIntakeInboxes()` を `!safeMode.active` の場合に呼び出す。これにより、既存の自律通知（`worker_finished` 等）の起動時挙動を一切変えず、`StartIntakeTurn` コミット前のクラッシュ時は再起動後に 1 回だけ起動され、コミット後のクラッシュ時は `TurnInterrupted` ＋ `delivered` 確定済みのため決して再送・二重生成されない（Architecture Invariant 1 完全準拠）。
    * 例外として、DB v21 への移行で上限 6 による停止を解除した Project を同じトランザクションで記録する。Safe Mode 以外でリスナー起動後に記録済みの Project だけ未配信の `wakes=1` 通知を再評価し、該当通知がなくなった時点で記録を削除する。起動失敗時は次回に引き継ぐ。
* `INV-EVD-004` 粘着 `untrusted` の維持と `untrusted` Inbox 非混合パーティショニング
  * 自律 Inbox 起動経路 `tryDispatchAutonomousInboxTurn`（[inbox-scheduler.ts](../apps/server/src/runtime/inbox-scheduler.ts#L644-L647)）は現状すべての `pending` アイテムを一括同梱するため、Phase 10A で優先パーティショニングを新規実装する。保留アイテム中に `kind === "user_message"` が 1 件以上存在する場合は `item.trustLevel === "trusted"` の保留アイテムのみを切り出して `MainDb` から対象 `project_intakes.body_text` を読み出し、上記 `StartIntakeTurn`（`triggerKind: "user"`）を起動する。`item.trustLevel === "untrusted"` の保留アイテム（外部 PR / Slack Subscription 等）は決して同梱せず `pending` に残す。
  * 起動される Intake ターンの `turn.trustLevel` は既存の `resolveThreadTrustLevel`（[evidence.ts](../apps/server/src/orchestrator/evidence.ts#L127-L140)、`INV-EVD-004`）が算出する（過去に `untrusted` ターンを一度も処理していない Coordinator では `"trusted"`、一度でも処理した Coordinator では昇格防止ガードを維持して `"untrusted"` となる）。
  * スレッドが粘着 `"untrusted"` 状態である場合でも Intake ターン中に保留 `untrusted` アイテムが `_pendingNotifications` から混入しないよう、`getPendingNotificationPointers` および `getInboxLinesForTurn` の `excludeUntrusted` 条件を `activeTurn?.trustLevel === "trusted" || activeTurn?.triggerKind === "user"` に強化する。
* `StartIntakeTurn.text`（`messages.text`）への有界全文永続化（上限 `32,768` 文字分割バッチ）と Rehydration 契約の整合
  `coordinator_inbox.summary` は一覧用の先頭 240 文字要約に留める一方、`StartIntakeTurn.text`（`messages.text` に永続化されるユーザーメッセージ本文）には `project_intakes.body_text` の全文をそのまま格納する。長時間のターン実行中に複数の `user_message` Intake が蓄積した場合でも 1 ターンの入力サイズがエンジンのプロンプト上限を超えないよう、`tryDispatchAutonomousInboxTurn` は `created_at ASC, id ASC`（FIFO）順で結合後の合計文字数（`\n\n` 区切り含む）が `MAX_PROJECT_INTAKE_TEXT_LENGTH`（`32,768` 文字）以内に収まる先頭プレフィックス分のみ（各 Intake 単体が `<= 32,768` 文字のため最低 1 件は必ず配信）を当該 `StartIntakeTurn` で配信し、残りの `user_message` Intake は `pending` のまま保持して当該ターン完了直後の次ターン境界で順次配信する。これにより、個別 Project の会話タイムラインに指示全文が残り、後続ターンでエンジン Failover やモデル切替が発生した際も通常の `SendPrompt` とまったく同一の Rehydration 契約（[composer.ts](../apps/server/src/prompt/composer.ts) `buildConversationDigest` の 24,000 文字インライン予算内は Packet 内にそのまま埋め込まれ、予算超過時は Packet から参照される退避トランスクリプトファイルに全文が欠落なく保持される）で引き継がれる。

---

## 4. データモデル・WebSocket `GLOBAL_SCOPE`・リモート認可契約

### 4.1 SQLite スキーマ拡張と再実行可能な冪等マイグレーション（`main.db` DDL）

既存の `coordinator_inbox.kind` CHECK 制約（[schema.ts](../apps/server/src/db/schema.ts#L486-L492)）には既に `'user_message'` が含まれているため、テーブル再構築は不要である。ただし SQLite の `ALTER TABLE ... ADD COLUMN` は既に列が存在する DB 上で再実行すると `duplicate column name` で失敗するため、[phase7-migration.ts](../apps/server/src/db/phase7-migration.ts#L4-L23) と同じ `PRAGMA table_info(projects)` 事前検査付きの `ensureColumnsIdempotent(db, "projects", [["alias", "TEXT"]])` を通じて列追加を行い、途中中断後の再起動でも確実に再開可能な冪等マイグレーション（`migratePhase10Schema(db)`）として実装する。また過去のバージョンでは `@chats` のみを予約していたため、`migratePhase10Schema(db)` の冒頭で `SELECT 1 FROM projects WHERE id = '@global'` を検査し、万一予約スコープ `GLOBAL_SCOPE` と衝突する既存 Project 行が存在する場合は暗黙にポートフォリオ購読と混線させず、明示的な復旧案内付きの `Phase10MigrationError`（Fail-closed）を送出してデーモン起動を停止する。

```sql
-- 1. Project 短縮エイリアス列（※実装時は PRAGMA table_info(projects) で未存在確認後にのみ実行）
--    およびアクティブ限定の部分ユニークインデックス
ALTER TABLE projects ADD COLUMN alias TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_projects_active_alias
  ON projects(alias)
  WHERE alias IS NOT NULL AND library_status = 'active';

-- 2. Global Home からの非割り込み Intake 本文ストア（全文保持 & 純粋冪等レシート用 wire_body_sha256）
CREATE TABLE IF NOT EXISTS project_intakes (
  id TEXT PRIMARY KEY,
  dispatch_id TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id),
  coordinator_thread_id TEXT NOT NULL REFERENCES threads(id),
  wire_body_sha256 TEXT NOT NULL,
  body_text TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  delivered_turn_id TEXT REFERENCES turns(id),
  UNIQUE (dispatch_id, project_id)
);

CREATE INDEX IF NOT EXISTS idx_project_intakes_project_created
  ON project_intakes(project_id, created_at DESC);

-- 3. @global スナップショット・デルタ・再接続判定で共有するポートフォリオ専用単調カーソル（単一行テーブル）
--    初回作成時は既存の event_log の最大 seq（COALESCE(MAX(seq), 0)）で初期化する
CREATE TABLE IF NOT EXISTS global_portfolio_cursor (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  seq INTEGER NOT NULL DEFAULT 0
);

INSERT OR IGNORE INTO global_portfolio_cursor (id, seq)
  SELECT 1, COALESCE(MAX(seq), 0) FROM event_log;

-- 4. 横断 Global Decision Inbox 用の pending 取得インデックスおよび直近解決済み上位 50 件取得用部分インデックス
-- （既存の idx_decisions_project_pending は project_id 先頭のため、全案件横断取得を O(log D) 化する）
CREATE INDEX IF NOT EXISTS idx_decisions_global_pending
  ON decisions(status, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_decisions_global_resolved
  ON decisions(COALESCE(resolved_at, created_at) DESC, id DESC)
  WHERE status <> 'pending';
```

### 4.2 `@anyprojects/contracts` 型・コマンド・イベント・認可定義

* スコープ定数
  * `export const GLOBAL_SCOPE = "@global";`（`CHAT_SCOPE = "@chats"` と同様、予約スコープ識別子であり `projects` テーブルの行は持たない）
  * `export const MAX_GLOBAL_INTAKE_TARGETS = 8;`
  * `export const MAX_PROJECT_INTAKE_TEXT_LENGTH = 32_768;`
  * `export const MAX_GLOBAL_RESOLVED_DECISIONS = 50;`
* `Project`・`Permission`・`DecisionEvidenceRef` 型拡張（`packages/contracts/src/domain.ts`, `evidence.ts`, `commands.ts`）
  * `Project`: `readonly alias?: string | null;`
  * `RequestPermission` / `Permission` / `DecisionEvidenceRef`: `readonly toolKind?: string | null;`（`DecisionEvidenceRef` 用）および `readonly inputSummaryComplete?: boolean;` を追加。`SessionManager`（[session-manager.ts](../apps/server/src/runtime/session-manager.ts#L548-L559)）は ACP 権限要求に非空の構造化オブジェクト `rawInput` が存在し、`rawInput` の全フィールドが未知キーの省略や文字数切り詰めなしに 160 文字以内の `inputSummary` にすべて表れている場合にのみ `inputSummaryComplete: true` を設定する（未知キーや別フィールドが存在する場合は `false`）。`buildPermissionDecisionFromAcp`（[evidence.ts](../apps/server/src/orchestrator/evidence.ts#L329-L369)）は `evidence: { summary: permission.inputSummary, toolKind: permission.toolKind, inputSummaryComplete: permission.inputSummaryComplete === true }` として `decisions.evidence_json` に格納する（追加の SQL 列変更は不要）。
* `ClientCommandPayload` & 内部 `OrchestratorCommand` 拡張（`packages/contracts/src/commands.ts`）
  * `CreateProject`: `readonly alias?: string | null;` を追加。さらに `Orchestrator.decide()`（[state-machine.ts](../apps/server/src/orchestrator/state-machine.ts#L6434-L6444)）において、既存の `CHAT_SCOPE` 拒否と同様に `projectId === GLOBAL_SCOPE`（`"@global"`）の Project 作成を `INVALID_STATE`（`details: { reason: "RESERVED_PROJECT_ID" }`）で拒否する（バリデーション失敗時はすべて既存の `OrchestratorErrorCode` `"INVALID_STATE"` に `details.reason` を添えて統一する）。
  * `UpdateProjectSettings`: `readonly alias?: string | null;` を追加（`null` 指定でエイリアス解除）。
  * `ResolveDecision`: 既存の必須フィールド `projectId: string` をそのまま対象拘束キーとして用い、`WsGateway.executeResolveDecision`（`adopt` 副作用前）および `Orchestrator.decide()` で `projectId === GLOBAL_SCOPE` または `(decision.projectId ?? CHAT_SCOPE) !== projectId` を `"DECISION_TARGET_MISMATCH"` として拒否する。
  * 新規クライアントコマンド `EnqueueProjectIntake`（内部 `OrchestratorCommand` 変換時は `command_receipts` 記録用の `readonly projectId: typeof GLOBAL_SCOPE` を付与し、発行される各イベントの `event.projectId` には各宛先 `target.projectId` を設定する）
    ```ts
    export interface ProjectIntakeTargetInput {
      readonly projectId: string;
      readonly text: string;
    }

    export interface EnqueueProjectIntakeClientCommand {
      readonly type: "EnqueueProjectIntake";
      readonly dispatchId: string;
      readonly targets: readonly ProjectIntakeTargetInput[];
    }
    ```
  * 新規内部ランタイム専用 `OrchestratorCommand` `StartIntakeTurn`（クライアントからは直接呼び出し不可、`source === "runtime"` 限定；ターン開始と `InboxBatchDelivered` を単一トランザクション化する）
    ```ts
    export interface StartIntakeTurnCommand {
      readonly type: "StartIntakeTurn";
      readonly projectId: string;
      readonly threadId: string;
      readonly turnId: string;
      readonly userMessageId: string;
      readonly text: string;
      readonly inboxItemIds: readonly string[];
    }
    ```
* リモート認可拡張（`packages/contracts/src/remote.ts`）
  * `REMOTE_COMMAND_ACCESS.EnqueueProjectIntake = "full"`（`supervisor` トークンからの呼び出しは `REMOTE_SCOPE_FORBIDDEN` で拒否）
  * `AuthorizeDecisionResolutionInput` に `readonly chosenAction?: DecisionOption["action"] | string | null;` を追加し、`WsGateway.executeResolveDecision` で `chosenOption` 解決直後に渡すことで、`scope === "supervisor"` かつ `chosenAction === "reply"` を `REMOTE_SCOPE_FORBIDDEN` で機械拒否する。
* `ProjectionOp`・`command.error` 理由転送・オンデマンド Drawer 詳細取得フレーム（`packages/contracts/src/protocol.ts`）
  * `ServerFrame` の `command.error`（[protocol.ts](../packages/contracts/src/protocol.ts#L319-L324)）に `readonly reason?: string;` を追加し、`WsGateway`（[gateway.ts](../apps/server/src/ws/gateway.ts#L2960-L2968)）が `OrchestratorError.details?.reason` をそのままクライアントへ転送する（併せて既存の `ResolveDecision` 案件不一致時の `NOT_FOUND` を `INVALID_STATE` ＋ `reason: "DECISION_TARGET_MISMATCH"` に統一し、UI が `DECISION_NOT_PENDING` や `DISPATCH_ID_CONFLICT` と機械識別できるようにする）。
  * 複数 Project に跨る `EnqueueProjectIntake`（`command.projectId === "@global"`）コミット時にも個別 Project 購読者および `@global` の双方へ正確にルーティングできるよう、`autonomous.changed`・`inbox.summaryUpdated`・`subscription.removed` に `readonly projectId: string;`（`EventSink` で `event.projectId` から設定）を追加し、さらに既知エイリアス一覧のサーバー権威同期用 Op `{ readonly op: "knownAliases.updated"; readonly aliases: readonly string[] }` を追加する。
  * `WsGateway.resolveOpProjectId`（[gateway.ts](../apps/server/src/ws/gateway.ts#L2092-L2177)）に `autonomous.changed` / `inbox.summaryUpdated` / `subscription.removed`（`return op.projectId`）、`subscription.upserted`（`return op.subscription.projectId`）、およびデーモン全体イベント `safeMode.changed`（`circuit.updated` と同様 `return null`）の分岐を追加する。これにより個別 Project A・B へのデルタは既存のマルチプロジェクト `prevSeq` 解決（[gateway.ts](../apps/server/src/ws/gateway.ts#L2206-L2227) `readLatestSeqBefore` / `readLatestSeq`）で正確に配信される。なお `GLOBAL_SCOPE`（`"@global"`）は `globalCircuitOps` の `targetProjects` 展開（同 `#L2181-L2196`）および `opsByProject` の共通ループ全体から常に除外し、後述 §4.3 の専用 `filterGlobalPortfolioOps` 経路のみで配信する。
  * `@global` からマスクされた長文プロンプト／提案本文を Drawer 展開時にオンデマンド取得できるよう、`ClientFrame` に `{ readonly t: "requestGlobalDecisionDetail"; readonly decisionId: string; readonly requestId: string }`、`ServerFrame` に `{ readonly t: "globalDecisionDetail"; readonly requestId: string; readonly decisionId: string; readonly contextProposal: SharedContextProposal | null; readonly planNodePromptsByNodeId: Readonly<Record<string, string>> | null; readonly arenaPrompt: string | null }` を追加する（対象 `Decision` の所属 Project が `library_status = 'active'` かつ `client.projectId === decisionProjectId || client.projectId === GLOBAL_SCOPE` であることを検証し、`contextProposal` と `arenaPrompt` は `local` / `full` 限定、`planNodePromptsByNodeId` は初回 `plan_approval` の `ExecutionPlanNode.prompt` と `plan_patch` の `addNodes[].prompt` の双方を対象として当該 `plan_approval` の決裁権限を持つスコープに返却する）。
* 既存 `LibraryItemChanged` 拡張と新規 `DomainEvent`（`packages/contracts/src/events.ts`）
  * `LibraryItemChanged`: Restore 時に既存アクティブ Project とエイリアスが衝突した場合に同一 `UPDATE` 文でクリアしたことを示す `readonly clearedConflictingAlias?: string | null;` を追加
  * `ProjectIntakeEnqueued`（`eventVersion: 1`, `aggregateKind: "project"`）
    ```ts
    export interface ProjectIntakeRecord {
      readonly id: string;
      readonly dispatchId: string;
      readonly projectId: string;
      readonly coordinatorThreadId: string;
      readonly wireBodySha256: string;
      readonly bodyText: string;
      readonly createdAt: number;
      readonly deliveredTurnId: string | null;
    }
    ```
    ペイロード `{ readonly intake: ProjectIntakeRecord }`（同一コマンドトランザクション内で既存の `InboxItemEnqueued(kind: "user_message", refId: intake.id)`、および `Boolean(state.autonomousPausedByProject[projectId]) || (state.autonomousTurnsSinceUserByProject[projectId] ?? 0) > 0` の場合は必ず `AutonomousLoopResumed` を同時発行し、ターン起動時の `StartIntakeTurn` が発行する `InboxBatchDelivered` と同一トランザクションで `project_intakes.delivered_turn_id` を更新する）。

`@global` の投影には HTML カードも本文も含めない。閲覧には当該プロジェクトまたは未所属の `@chats` への購読切替が必要になる。

### 4.3 `GLOBAL_SCOPE ("@global")` 有界スナップショットと `I1`〜`I5` デルタ配信規約

クライアントが `{ t: "subscribe", projectId: "@global", epoch?, lastSeq?, liveThreads: [] }` を送信した際、`WsGateway` と `MainDb` は既存の同期不変条件 `I1`〜`I5`（[04-frontend-sync-and-roadmap.md](./04-frontend-sync-and-roadmap.md)）およびクライアント側の厳密 `prevSeq === state.seq` 検査（[store.ts](../apps/web/src/store.ts#L1987)）を一切崩さずに以下の有界投影を返す。

1. 有界スナップショット（`readGlobalPortfolioSnapshot(authScope)`：単一 SQLite 読み取りトランザクション）
   * `projectId: "@global"`、`seq: global_portfolio_cursor.seq`（デーモン全体の `event_log.seq` ではなく、後述のポートフォリオ専用単調カーソルを返す）。
   * サーバー側でアクティブスコープに厳密フィルタして含めるデータ
     * `projects`: `library_status = 'active'` の Project のみ（`archived` / `trashed` Project はサーバー側で完全に除外する）
     * `threadSummaries`: `library_status = 'active'` な Project（および `@chats`）に属する `library_status = 'active'` なスレッドのみ
     * `libraryItems`: `authScope === "supervisor"` の場合は、`@global` に限らず `@chats`・個別 `projectId` を含むすべての `snapshot` フレーム（`buildSerializedSnapshotFrame`）および `threadSummaries` サイドバーフレームで常に空配列 `[]` を返す（`Open in Project` 遷移時にも終了・アーカイブ済み NDA 案件名が漏出する経路を完全遮断）。`local` / `full` スコープ時のみ左サイドバー Archive/Trash 管理ドロワー用に格納する
     * `repositories`: アクティブ Project に接続中の全 `ProjectRepository`
     * `threads`: アクティブ Project に属する `library_status = 'active'` な `coordinator` / `worker` スレッド、および下記 `decisions` から参照される `library_status = 'active'` な `role = 'chat'` スレッド（`@chats` 所属だけでなく `MoveChat` で個別アクティブ Project に移動済みのチャットスレッドを含む）のヘッダ情報のみ
     * `decisions`: アクティブ Project（非表示スレッド起因を除く）およびアクティブな `@chats` スレッドの全 `pending` `Decision` ＋ 直近解決済み（部分インデックス `idx_decisions_global_resolved` が確実に選択されるよう SQL 条件も同一の `WHERE status <> 'pending'` に統一し、`EXPLAIN QUERY PLAN` テストで検証する）上位 `MAX_GLOBAL_RESOLVED_DECISIONS`（`50`）件（`COALESCE(resolved_at, created_at) DESC, id DESC` 順）
     * `executionPlans` & `executionPlanNodes`: 各アクティブ Project の非終端プラン（`status IN ('awaiting_approval', 'running', 'blocked')`）すべて ＋ 終端プラン（`status IN ('completed', 'cancelled')`）は各 Project 最新 `1` 件（`updated_at DESC, id DESC` 順）および対応ノードのみ
     * `integrationTrains`: 各アクティブ Project の非終端 Train（`status IN ('queued', 'running', 'passed')`）すべて ＋ 終端 Train（`status IN ('adopted', 'failed', 'unmergeable', 'error', 'interrupted', 'cancelled')`；[evidence.ts](../packages/contracts/src/evidence.ts#L384-L393) の全終端状態を網羅する共通純粋関数 `isTerminalIntegrationTrainStatus` で判定）は各 Project 最新 `1` 件（`updated_at DESC, id DESC` 順）のみ
     * `verificationSpecs`、および以下の集合和 `ReferencedByRetainedDecisions ∪ LatestOneOverallPerGroup`（参照有無を問わずグループ内の全履歴から選んだ最新 `1` 件と、保持 `decisions` から参照される ID 集合との和集合）：`VerificationRun`（保持 `thread_id` ごと `started_at DESC, id DESC` 最新 `1` 件）、`WorkspaceVerificationRun`（アクティブ `project_id` ごと `started_at DESC, id DESC` 最新 `1` 件）、`ReviewVerdict`（保持 `target_thread_id` ごと `created_at DESC, id DESC` 最新 `1` 件）
     * `arenas`（アクティブ Project の非終端 `status NOT IN ('adopted', 'discarded')` のみ）、`failoverSuggestions`（アクティブ Project の `status = 'pending'` のみ）、`engineCircuits`、`subscriptions`（アクティブ Project 分）、`mediaDeliveryMode`（接続種別に応じた `"direct_http" | "e2ee_chunk"`）
     * `INV-PRI-002` 指示・提案・Cron 本文の一括サニタイズ（`sanitizeGlobalPortfolioProjection`）: スナップショットおよび `@global` デルタ（`decision.upserted` / `plan.upserted` / `arena.upserted` / `subscription.upserted`）の双方で同一の純粋サニタイザを適用し、`decision(kind === "context_proposal").evidence.summary -> null`、`decision.evidence.planPatch.addNodes[].prompt -> ""`、`ExecutionPlanNode.prompt -> ""`、`ArenaGroup.prompt -> ""`、`SubscriptionRecord` の `config.source === "cron"` 時の `config.prompt -> ""` および `cursorStateJson -> null` にマスクして長文プロンプト本文の流出と帯域膨張を遮断する（Drawer 展開時のみ `requestGlobalDecisionDetail` で取得）。
     * 新規マップ `portfolioByProject?: Readonly<Record<string, PortfolioProjectRuntimeSummary>>`（各アクティブ Project の `inboxPendingCount`, `autonomousPaused`, `runningWorkerCount`, `pendingDecisionCount`, `hasOpenCircuit` を 1 オブジェクトに集約。`autonomousPaused` は `TurnRequested` のメッセージ `payload_json` を一切走査せず、[main-db.ts](../apps/server/src/db/main-db.ts#L4293-L4304) と同様に `AutonomousLoopPaused` / `AutonomousLoopResumed` / `MainChatMigrated` のみから導出する）
     * 新規フィールド `knownProjectAliases?: readonly string[]`（`authScope` が `"local"` または `"full"` の場合のみ `SELECT DISTINCT alias FROM projects WHERE alias IS NOT NULL ORDER BY alias ASC`（`archived` / `trashed` 含む全既知エイリアス文字列のみ、案件名は含まない）を格納し、`parseGlobalAliasDispatch` の `allKnownAliases` に供給する。いずれかの Project のエイリアス作成・変更・クリア時にはサーバーで再計算した `knownAliases.updated` Op（または `refreshLibrary` 再スナップショット）を `local` / `full` の `@global` 購読者にのみ送出し、アーカイブ済み案件との同名重複時にも正確性を保つ。`authScope === "supervisor"` ではスナップショット・デルタとも一切送信しない）
   * 空固定とするデータ（帯域・RAM 保護）
     * `timeline: {}`, `items: {}`, `turns: {}`, `mediaArtifacts: {}`（`mediaArtifact.recorded` / `mediaArtifact.evicted` も `@global` デルタから除外し、Drawer 展開時のみ既存の `media.listHistory({ requestId, threadId })` でオンデマンド取得する）, `sharedContext: { docs: {}, entries: [], proposals: [], overallVersion: 0 }`。
     * `@global` 購読中のクライアントに対しては `liveThreads` を常に空集合として扱い、エフェメラル `stream` / `stream.reset` フレームを一切送信しない。
2. ポートフォリオ専用単調カーソル（`global_portfolio_cursor`）・`@chats` 離脱遷移・全エンティティ保持上限の一致保証
   * コミットされた `ProjectionOp` のうち、アクティブ Project・デーモン全体（`@global`）・または保持対象 `Decision` に関連するアクティブな `role === "chat"` スレッドに属する以下のポートフォリオ関連 Op のみを `filterGlobalPortfolioOps(result)` で抽出する（`message.*`・`toolCall.*`・非表示 Project／非表示スレッド宛ての Op は除外）。
     `project.upserted`, `knownAliases.updated`（`local` / `full` 購読者にはそのまま送出し、`supervisor` 購読者には `ops` 配列から当該要素のみを除去した同 `(prevSeq, seq)` の `delta` フレームを送出してエイリアス文字列を秘匿しつつカーソル連続性を維持する）, `repositories.changed`, `thread.upserted`（アクティブ Project のアクティブな `coordinator` / `worker` スレッド、および `@global` の保持対象 `Decision` から現在参照されているアクティブな `role === "chat"` スレッドのタイトル等のヘッダ更新のみ；未決／保持 `Decision` を持たない通常の `chat` スレッド更新は除外）, `decision.upserted`, `plan.upserted`, `integrationTrain.upserted`, `verificationSpec.upserted`, `verificationRun.upserted`, `workspaceVerificationRun.upserted`, `reviewVerdict.recorded`, `arena.upserted`, `failover.upserted`, `circuit.updated`, `subscription.upserted`, `subscription.removed`, `safeMode.changed`, `autonomous.changed`, `inbox.summaryUpdated`。
   * `chat` スレッド起因 `Decision` の離脱遷移と参照スレッドヘッダの同期
     * アクティブな `role === "chat"` スレッド（`@chats` 所属および個別アクティブ Project 所属の双方）に対する `decision.upserted` は、`status === "pending"` の新規発生時だけでなく `pending -> resolved | superseded | expired`（[evidence.ts](../packages/contracts/src/evidence.ts#L233) の全非 `pending` 状態）への離脱遷移もすべて `@global` デルタに含める。また `decision.upserted` 送出時に対象アクティブ `chat` スレッドが `result.state.threads` に存在する場合は当該スレッドの `thread.upserted` を同一デルタへ補完し、保持中に `RenameThread` 等で当該 `chat` スレッドが更新された場合も `thread.upserted` を `@global` に配信して `global_portfolio_cursor` を進める。
   * 全有界コレクションにおけるデルタ一括再計算（`pruneGlobalPortfolioState`）と参照補完
     * `filterGlobalPortfolioOps` は `decision.upserted` / `plan.upserted` / `arena.upserted` / `subscription.upserted` に `sanitizeGlobalPortfolioProjection` を適用し、`decision.upserted` が参照する `verificationRunId` / `reviewVerdictId`（または対象アクティブ `chat` スレッド）が `result.state` に存在する場合は対応する `verificationRun.upserted` / `reviewVerdict.recorded` / `thread.upserted` を同一 `@global` デルタへ補完する。
     * クライアント `store.ts` は `projectId === "@global"` 購読中、各 `delta` フレームの `applyOps` 完了直後に毎回単一の純粋刈り込み関数 `pruneGlobalPortfolioState(store)` を一括実行する。
       * `decisions`: 非 `pending` 件数を `((resolvedAt ?? createdAt) DESC, id DESC)` 上位 `MAX_GLOBAL_RESOLVED_DECISIONS`（`50`）件に刈り込む。
       * `threads`: 保持後の `decisions` のいずれからも参照されなくなった `role === "chat"` スレッドを除去する。
       * `arenas` / `failoverSuggestions`: `isTerminalArenaStatus(arena.status)`（`"adopted" | "discarded"`）および `suggestion.status !== "pending"` のエントリを削除する。
       * `executionPlans` / `integrationTrains`: `isTerminalExecutionPlanStatus` / `isTerminalIntegrationTrainStatus` の終端エントリを各 `projectId` ごとに `(updatedAt DESC, id DESC)` 最新 `1` 件（および対応 `executionPlanNodes`）に刈り込む。
       * `verificationRuns` / `workspaceVerificationRuns` / `reviewVerdicts`: スナップショット SQL と完全に同一の集合式 `ReferencedByRetainedDecisions ∪ LatestOneOverallPerGroup`（参照有無を問わず保持中の全履歴から選んだグループ内最新 `1` 件と、保持後の `decisions` が参照する ID 集合との和集合：`verificationRuns` は保持 `threadId` ごと `(startedAt DESC, id DESC)`、`workspaceVerificationRuns` はアクティブ `projectId` ごと `(startedAt DESC, id DESC)`、`reviewVerdicts` は保持 `targetThreadId` ごと `(createdAt DESC, id DESC)`）を残し、それ以外を削除する。
     * これにより長時間接続中の `@global` クライアントでもメモリ増加が有界に保たれ、同一 `seq` で新規購読したクライアントと保持集合が一致する。
   * スナップショット・デルタ・回路イベント・再接続カーソルの完全統一
     * `EventSink` は同一 SQLite 書き込みトランザクション内で、`globalOps.length > 0` または `ManageLibraryItem` / `MoveChat`（ライブラリ可視性変更）が発生したコミットでのみ `UPDATE global_portfolio_cursor SET seq = commit.seq WHERE id = 1` を更新する。メッセージ本文チャンクやツール呼び出しのみのコミットでは `global_portfolio_cursor.seq` は一切進まない。
     * `WsGateway` は起動時に `lastSeqByProject.set("@global", mainDb.readGlobalPortfolioSeq())` で初期化し、`handleSubscribe`（[gateway.ts](../apps/server/src/ws/gateway.ts#L2591)）でも `targetProjectId === GLOBAL_SCOPE` の場合は `readLatestSeq("@global")`（回路イベント専用列）ではなく `mainDb.readGlobalPortfolioSeq()` を `latestSeq` として `findCatchUpDeltas` に渡す。
     * `handleCommittedCommand` では `GLOBAL_SCOPE` を `globalCircuitOps` の `targetProjects` 展開および `opsByProject` 共通ループ（`readLatestSeqBefore` / `readLatestSeq`）から完全に除外し、`globalOps.length > 0` のコミット（`circuit.updated` 含む）でのみ専用経路から `deltaHistory.get("@global")` に `(prevSeq: prevGlobalSeq, seq: commit.seq, ops: globalOps)` を 1 回だけ記録・配信して `lastSeqByProject.set("@global", commit.seq)` を更新する。
     * これにより、「ポートフォリオ更新（`seq=100`）→ メッセージ更新（`seq=101..150`）→ 回路イベント `circuit.updated`（`seq=151`）→ 再接続」を含むあらゆる順序で、既存購読者・新規購読者・再接続クライアントすべてが重複履歴やフルスナップショット再送なしに `prevSeq === state.seq` で一致する。
3. Archive / Trash / Restore / MoveChat 時の `@global` 即時再スナップショット
   * `ManageLibraryItem` および `MoveChat` は `WsGateway.handleCommittedCommand`（[gateway.ts](../apps/server/src/ws/gateway.ts#L2049-L2052)）で通常のデルタ経路を通らず `refreshLibrary` へ分岐する。
   * `refreshLibrary`（同 `#L1991-L2045`）は常に `affected.add(GLOBAL_SCOPE)` を含め、`deltaHistory.delete(GLOBAL_SCOPE)` と `lastSeqByProject.set(GLOBAL_SCOPE, result.seq)` を行った上で、全 `@global` 購読クライアントへ最新の `readGlobalPortfolioSnapshot` を即時再送する。これにより案件を Archive / Trash した時点で Global Home 上から当該案件の Card・Plan・Decision が消去され、Restore 時にも即座に復帰する。
4. `@global` 購読中クライアントからのオンデマンド操作解決
   * `@global` 購読中に Drawer から発行される `requestDiff({ threadId, requestId })`、`requestGlobalDecisionDetail({ decisionId, requestId })`、Phase 9 メディア一覧・取得フレーム（[04-frontend-sync-and-roadmap.md](./04-frontend-sync-and-roadmap.md#L55) で定義されたフレーム `media.listHistory`、`media.issueTicket` および `media.open` / `media.readChunk` / `media.close`；なお `e2ee` 接続では `@global` 購読中であっても `INV-MED-001` に従い `media.issueTicket` はサーバー拒否され `media.open` チャンク転送のみ許可される）、および `ResolveDecision` は `client.projectId`（`"@global"`）ではなくサーバー側で解決した対象スレッド／提案／メディア／Decision の所属 `projectId`（非表示スコープでないこと・リモートスコープ権限を満たすことも検証）にルーティングする。

---

## 5. 4層形式検証ハーネス拡張計画（`verification/`）

1. Layer 1 (`depgraph`)
   * `parseGlobalAliasDispatch`・`classifyGlobalDecisionActionMode`・優先度ソート関数を `@anyprojects/contracts`（`node:*` 非依存・ブラウザ純粋）に配置し、既存の 11 層境界ルール（`.depgraph.toml`）に違反ゼロで通過することを検証する。
2. Layer 2 (`verification/tla/global-intake-dispatch/GlobalIntakeDispatch.tla`)：500 状態以内・`NoDeadlock` 有効
   * モデル化要素: Coordinator の稼働状態（`idle` / `interrupting_for_user_prompt` / `running_user_prompt` / `running_intake` / `running_autonomous`）、`pendingUserInterrupts` 予約ロック、スレッドの過去 `untrusted` 履歴フラグ `threadEverUntrusted`（`INV-EVD-004`）、MCP `_pendingNotifications` 観測面、個別 Project からの通常 `SendPrompt` 割り込み、`autonomousPaused` および上限直前の `autonomousTurnsSinceUser`、保留中の `trusted`（`user_message` Intake）および `untrusted`（Subscription）Inbox アイテム、同一 `dispatchId` の重複到着、デーモンクラッシュ＆リカバリ。
   * 検査性質
     * `ActiveTurnNeverPreemptedByGlobalIntake`: `EnqueueProjectIntake` 到着時に稼働中の自律／ユーザーターンが一切中断（`interrupted`）されないこと。
     * `UserPromptNeverLostToIntake`: 自律ターン中に待機 Intake がある状態で個別 Project から通常 `SendPrompt` が割り込んだ際、`CancelTurn` から `SendPrompt` 確定までの待機窓（`interrupting_for_user_prompt`）で Intake が先に起動して `THREAD_BUSY` を起こすことが決してなく、必ず `SendPrompt` → 次ターン境界で `StartIntakeTurn` の順に実行されること。
     * `IntakeDeliveredOnlyInDedicatedIntakeTurn`: `pending` 状態の `user_message` Intake が稼働中ターンの `_pendingNotifications` にも個別 Project の通常 `SendPrompt` ターンにも一切漏洩・先取り同梱されず、ターン境界で起動された Intake 専用ターンでのみ `delivered` 観測されること。
     * `IdempotentDispatchNoDuplicateDelivery`: 異なる `commandId` による同一 `(dispatchId, projectId)` 再送やターン起動境界でのクラッシュを挟んでも、`StartIntakeTurn` の単一トランザクション確定により重複 Inbox アイテムや二重ターンが一切生成されないこと。
     * `UntrustedNeverMixedIntoIntakeEvenWhenThreadStickyUntrusted`: `threadEverUntrusted = TRUE` により `INV-EVD-004` でスレッドの `trustLevel` が `"untrusted"` に維持される場合を含め、Intake 専用ターンのバッチおよび `_pendingNotifications` に保留 `untrusted` アイテムが決して混入せず、かつ粘着 `untrusted` スレッドが暗黙に `"trusted"` へ昇格しないこと。
     * `PausedOrAtLimitProjectWakesAfterHumanIntake`: `autonomousPaused = TRUE` または自律ターン上限実行中（非同期で遅延到着する古い `PauseAutonomousLoop` を含む）の Project が人間の `EnqueueProjectIntake` によりターン境界で確実に再開すること。
     * `PendingIntakeResumedAfterDaemonRestart`: 稼働中ターン中に受付済みの未配信（`pending`）`user_message` Intake のみが、デーモン再起動による稼働中ターン `interrupted` 遷移後に `resumePendingIntakeInboxes()` によって自動起動し（既存の自律通知や中断ターンの自動再送・二重起動は一切行わずに）確実に配信されること。
     * `CrashRecoveryNeverAutoRetriesTurn` & `NoDeadlock`。
3. Layer 3 (`verification/lean/GlobalPortfolioSafety.lean`)：`sorry`・カスタム公理ゼロ
   * `segmented_alias_dispatch_substring_isolation`: 単一行インライン複数行（`@a 本文1\n＠B 本文2`）・日本語助詞連接を含む行中や箇条書きへの非エスケープ既知エイリアス最長一致混入拒否（`@a 本文 @bの仕様` / `@b、` / `- @b ...`、`\@b` エスケープ許容かつ無関係な `\@list` 非改変）・宛先チップ選択との排他検査（`CONFLICTING_TARGET_SELECTION`）・全角 `＠`・非 ASCII 先頭 `@受託B`・CommonMark コードフェンス（info string 付き ```` ```ts ```` を閉じフェンスと誤認しない規則およびフェンス内既知 `@alias` 出現拒否）を含む文法上で `parseGlobalAliasDispatch` が成功したとき、任意の宛先 Project `p` に割り当てられる本文には（明示 `\@` エスケープを除き）全既知エイリアス・予約語指示や別セクションの文字列が 1 文字も含まれない定理。
   * `global_inbox_high_risk_requires_drawer`: `trustLevel = .untrusted`、`kind = .adopt`、`kind = .repairExhausted`、`kind = .failover`、`kind = .contextProposal`、`isPlanPatch = true`（`reason = .planPatch` または `hasPlanPatch = true`）、`kind = .permission` で `toolKind ∉ {read, search, think}`（`fetch` を含む全外部通信・実行・変更系を除外）または `inputSummaryComplete ≠ some true`、`sandboxMode = some .humanApprovedUnsandboxed`、`verificationSurfaceTouched = true`、`hasExtraAllowedCommands = true`、`isRoutingRecommendation = true`、`isNeedsInput = true`、`hasReplyOption = true` のいずれか 1 つでも成り立てば `classifyGlobalDecisionActionMode` が必ず `.drawerRequired` を返し、かつ `requiresInteractiveReview = true` を包含する定理。
   * `supervisor_cannot_enqueue_global_intake`: `isCommandAllowedForRemoteScope .EnqueueProjectIntake .supervisor = false` の定理。
   * `decision_project_binding_rejects_mismatch`: `commandProjectId = "@global"` または `commandProjectId ≠ actualDecisionScope` のとき、`adopt` 副作用前検査を含む `ResolveDecision` が必ず `DECISION_TARGET_MISMATCH` で拒否される定理。
4. Layer 4 (`verification/bombadil/web.spec.ts`)
   * Global Home（`[data-global-home]`）上で全アクティブ Project の 4 点サマリと未決 `Decision` が案件切替なしで描画されること。
   * `[data-global-decision-mode="drawer_required"]` のカード上に直接 `ResolveDecision` を発火するボタンが 1 つも存在せず、Drawer 展開後にのみ確定ボタンが到達可能であること（`always` 不変条件）。
   * `@alias` コンポーザ入力時に宛先別プレビューチップが描画され、個別 Project への 1-hop 遷移後もゼロフリッカー不変条件が維持されること。

---

## 6. 受入基準・既存コード接続マップ・将来の再検討条件

### 6.1 Phase 10A 受入基準（Acceptance Criteria）

* `AC-1001`（0トークン有界 Global Home 投影・サーバー側非表示＆指示本文遮断・単調カーソルと保持上限の一致）: `@global` 購読時に LLM ターンや会話・指示プロンプト本文（`messages` / `tool_calls` / `shared_context` / `TurnRequested.payload_json` / `ExecutionPlanNode.prompt` / `ArenaGroup.prompt` / `CronSubscriptionConfig.prompt`）のロード・配信を一切発生させない。サーバー側でアクティブ限定フィルタされた Project の 4 点サマリ・異常停滞状態・`@chats` を含む未決 `Decision`（`pending -> resolved | superseded | expired` 離脱遷移、および `WHERE status <> 'pending'` 部分インデックスを用いた `COALESCE(resolved_at, created_at) DESC, id DESC` 直近解決済み上限 50 件の決定論的刈り込み）が優先度順で即座に同期され、`archived` / `trashed` Project・非表示スレッドはスナップショットの `projects` / `threads` / `decisions` に一切含まれない。Archive / Restore 実行時には `@global` スナップショットが即時再送されて画面に反映され、「ポートフォリオ更新 → メッセージ出力 → 回路イベント（`circuit.updated`）→ 再接続」を含む全経路で `global_portfolio_cursor` により新規・既存・再接続すべての `@global` 購読者で `prevSeq === store.seq` のギャップなし同期が維持される。
* `AC-1002`（リスク別 2 段階 Global Decision Inbox・破壊的／外部通信権限および計画パッチの Drawer 強制・詳細オンデマンド取得・空回答防止・案件拘束誤承認遮断）: ローカル読み取り系（`toolKind IN ("read", "search", "think")` かつ `rawInput` 全項目を網羅した `inputSummaryComplete === true` の `evidence.summary` をカード上に全文表示）や初回 `trusted` 計画承認等の低リスク定型 `Decision` のみが案件バッジ付きで一覧から 1 タップ解決できる。一方、`fetch` / `execute` / `edit` / `delete` や `rawInput` 欠落／項目省略の `permission`・実行中計画パッチ `plan_patch`・`adopt`・`untrusted`・検証面変更・`human_approved_unsandboxed`・`extraAllowedCommands`・`repair_exhausted`・`context_proposal`（Drawer 展開時に `requestGlobalDecisionDetail` で提案全文や初回／パッチ計画ノードプロンプトを表示し、詳細未ロード中は確定ボタン無効）・`routing_recommendation`・`needs_input`（および `action === "reply"` を含む質問）はすべて一覧直接決裁ボタンが非表示となり、Evidence & Diff Drawer 展開後（`reply` 時は非空 `responseNote` 入力後）にのみ確定できる。また対象 `Decision` の所属スコープと異なる `projectId`（または `"@global"`）を指定した `ResolveDecision` は、`adopt` 副作用ハンドラ到達前に `INVALID_STATE`（`command.error.reason === "DECISION_TARGET_MISMATCH"`）で拒否される。
* `AC-1003`（行頭 `@` / `＠` セクション分割・エスケープ保持配送・原子的 `StartIntakeTurn` 専用ターン隔離・`INV-EVD-004` 維持下の `untrusted` 非混合）: Global Composer から複数行ブロック形式だけでなく `@proj-a 指示1\n＠Proj-B 指示2` のような全角 `＠` や連続インライン形式を入力しても（CommonMark 未閉鎖フェンス・行中／箇条書き／フェンス内への非エスケープ既知 `@alias` 誤混入・チップ選択と `@alias` の重複指定・`@受託B` 等の不正行頭 `@`/`＠` 行はすべて送信前ブロックされる一方、`\@proj-b` エスケープ付き言及はサーバー再検査を通過した上で `decide()` 内で `@proj-b` リテラルに復元されて永続化される）、`proj-a` には `proj-a` セクションのみ、`proj-b` には `proj-b` セクションのみが `EnqueueProjectIntake` で純粋冪等投入される（同一コマンド内の重複 `projectId` は `DUPLICATE_INTAKE_TARGET`、同一 `dispatchId` での別本文送信は `DISPATCH_ID_CONFLICT` で拒否）。`proj-a` の Coordinator が自律ターン実行中（途中で個別 Project から通常 `SendPrompt` が割り込んだ場合の `pendingUserInterrupts` 待機窓や、ターン完了前にデーモンが再起動した場合を含む）でも、`CancelTurn`・`THREAD_BUSY` 競合・`_pendingNotifications`／`[Pending Inbox Notifications]` への要約漏洩・通常 `SendPrompt` への暗黙吸収は一切発生しない。ターン境界（または再起動後の `resumePendingIntakeInboxes()`）で単一トランザクションの `StartIntakeTurn`（1 ターン上限 `32,768` 文字の FIFO 分割バッチ）により `messages.text` に全文永続化された Intake 専用ターンが二重生成なしに起動する（後のエンジン切替でも通常の `SendPrompt` と同一の Rehydration 契約により、24,000 文字ダイジェスト予算内はインライン、予算超過時は Packet 参照の退避トランスクリプトファイルに全文が保持される）。過去に `untrusted` ターンを実行済みの Coordinator でも `INV-EVD-004` の粘着 `untrusted` を壊さず、かつ同キュー内の保留 `untrusted` Subscription アイテムは Intake ターンに一切混入しない。
* `AC-1004`（Mobile `supervisor` 全スコープ非表示遮断・原子的 Restore エイリアス衝突クリア・再実行可能マイグレーション・4層形式検証＋Bombadil 実走チェック）: Mobile `supervisor` 接続では Global Decision Inbox が初期表示され、`@global`・`@chats`・個別 `projectId` のいずれを購読しても `libraryItems` や `knownProjectAliases` が一切露出しない。許可範囲の定型決裁のみが通り（`chosenAction === "reply"`、`EnqueueProjectIntake`、`alias` 変更はすべて `REMOTE_SCOPE_FORBIDDEN` で拒否）、`projectId: "@global"` の Project 作成も `INVALID_STATE` で拒否される。アーカイブ済み Project と同一 `@alias` を新 Project に付与した後で旧 Project を Restore しても同一 `UPDATE` 文で旧側の `alias` が原子的にクリアされてエラーにならず、既存 DB への `migratePhase10Schema` 二重実行も冪等に成功する。さらに `GlobalIntakeDispatch.tla`・`GlobalPortfolioSafety.lean` を含む `pnpm check` および Bombadil Chromium UI 探索を実行する `pnpm verify:ui` の双方が警告・違反ゼロで通過する。

### 6.2 既存コードベースへの接続マップ

| 変更領域 | 接続先ファイル | 主な変更内容 |
| :--- | :--- | :--- |
| Contracts & Pure Parsers | [domain.ts](../packages/contracts/src/domain.ts), [commands.ts](../packages/contracts/src/commands.ts), [events.ts](../packages/contracts/src/events.ts), [protocol.ts](../packages/contracts/src/protocol.ts), [remote.ts](../packages/contracts/src/remote.ts), `packages/contracts/src/portfolio.ts`（新設） | `GLOBAL_SCOPE`, `Project.alias`, `EnqueueProjectIntake`, `LibraryItemChanged.clearedConflictingAlias`, `ProjectIntakeEnqueued`, `classifyGlobalDecisionActionMode`, 行指向 `parseGlobalAliasDispatch`, 優先度ソート純粋関数 |
| SQLite Schema & Bounded Snapshot | [schema.ts](../apps/server/src/db/schema.ts), [phase7-migration.ts](../apps/server/src/db/phase7-migration.ts), [main-db.ts](../apps/server/src/db/main-db.ts), [event-sink.ts](../apps/server/src/db/event-sink.ts) | `ensureColumnsIdempotent` による `projects.alias` + `idx_projects_active_alias`, `project_intakes`, `global_portfolio_cursor`, `idx_decisions_global_pending`, サーバー側アクティブ限定の `readGlobalPortfolioSnapshot` |
| Pure Orchestrator, MCP, Boot & Inbox Scheduler | [state-machine.ts](../apps/server/src/orchestrator/state-machine.ts), [inbox-scheduler.ts](../apps/server/src/runtime/inbox-scheduler.ts), [session-manager.ts](../apps/server/src/runtime/session-manager.ts), [uds-mcp-server.ts](../apps/server/src/mcp/uds-mcp-server.ts), [server.ts](../apps/server/src/server.ts) | `EnqueueProjectIntake` 原子的検証＆純粋冪等レシート、原子的 `StartIntakeTurn`、`inputSummaryComplete` 判定、Restore 時の同一 `UPDATE` `alias` 衝突クリア、`reply` 空メモ拒否、`_pendingNotifications`・`getInboxLinesForTurn` 両分岐・通常 `SendPrompt` からの `user_message` 除外、`pendingUserInterrupts` 割り込み競合ロック、起動時の `resumePendingIntakeInboxes()`、有界 `32,768` 文字 FIFO 分割配信 |
| WebSocket Gateway | [gateway.ts](../apps/server/src/ws/gateway.ts) | `projectId === "@global"` 有界スナップショット、`global_portfolio_cursor` 統一単調 `seq` デルタ配信、`refreshLibrary` での `@global` 即時再スナップショット、`supervisor` 向け `libraryItems: []`／`knownAliases.updated` 遮断、`command.error.reason` 転送、案件不一致エラーの `NOT_FOUND -> INVALID_STATE (DECISION_TARGET_MISMATCH)` 変更、`requestGlobalDecisionDetail` |
| Web & Mobile Global Home UI | [store.ts](../apps/web/src/store.ts), [LeftSidebar.tsx](../apps/web/src/components/LeftSidebar.tsx), `apps/web/src/components/GlobalHome.tsx`（新設）, `apps/web/src/components/GlobalDecisionDrawer.tsx`（新設）, [SettingsPanels.tsx](../apps/web/src/components/SettingsPanels.tsx), [evidence-summary.ts](../apps/mobile/src/evidence-summary.ts), [main.ts](../apps/mobile/src/main.ts) | Global Home 3レーン画面、案件バッジ＆8色アクセント枠、Evidence & Diff Drawer、`@alias` オートコンプリート＆宛先別プレビューチップ、Mobile `supervisor` 初期画面統合 |
| 4-Layer Verification | [verification/tla/](../verification/tla/README.md), [verification/lean/](../verification/lean/README.md), [verification/bombadil/web.spec.ts](../verification/bombadil/web.spec.ts), [verification/feature-map/](../verification/feature-map/README.md) | `GlobalIntakeDispatch.tla`, `GlobalPortfolioSafety.lean`, Bombadil Global Home & 2段階決裁ガード検査 |

### 6.3 Phase 10B（ステートレス Span Extraction Router）の見送り理由と再開条件

[08-group-and-project-lifecycle-spec.md](./08-group-and-project-lifecycle-spec.md) の Stage 2 でも Phase 10B は見送る。Group Coordinator の対象は人間が選んだグループに限り、本仕様の非割り込み配送を使う。§4.1 の Intake スキーマに対する v30 の追加列は同文書 §2 に定める。

Phase 10A では自然言語による自動宛先推論 LLM（Phase 10B）を意図的に実装しない。将来、実運用において「`@alias` 指定やチップ選択でもなお未宛先の自然言語投げ込み（特に Mobile 音声入力等）の振り分け摩擦が大きい」と判明した場合（目安：アクティブ Project `>= 4` 環境で Global Composer 送信のうち宛先選び直し・手動分割を要するケースが `>= 20%`）に限り、以下の 3 原則を厳守して Phase 10B を別仕様として起案する。

1. Fail-closed `isolated` 既定: 全 Project は既定で Router LLM 非公開とし、人間が明示的に公開設定（静的 `RoutingProfile`：別名・領域タグ・1行スコープ）を記入した Project のみ候補とする（動的 `SharedContext` や `untrusted` 由来文字列は一切入力しない）。
2. Substring Purity（生成ゼロの原文スパン抽出）: Router の出力は `{ projectId, spans: { start, end }[] }[]` の文字オフセット範囲のみとし、自由生成 `brief` を禁止して原文上の色分けハイライトで人間が 1 タップ確定する。
3. 10A 基盤の再利用: 確定後の配送はすべて本仕様 §3.3 の `EnqueueProjectIntake` をそのまま用いる。

受信トレイの合計には、対応が必要な P2 と提案・レビュー待ちの P1 を含める。P2 があるときだけ琥珀色で示す。
