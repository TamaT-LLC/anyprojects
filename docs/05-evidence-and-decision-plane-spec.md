[English](./en/05-evidence-and-decision-plane-spec.md) | 日本語

# 05. Evidence Plane & Cognitive-Compression Orchestrator 設計仕様書

本書は AnyProjects（`anyprojects` / `anyp`）の Phase 7 / Phase 7.5 / Phase 8 / Phase 9 にわたる正本設計仕様書である。Phase 0〜6 で確立したローカルファースト実行基盤（Pure Orchestrator・3層永続化・不可視 Git Checkpoint・異種4エンジン ACP・E2EE Mobile Companion）の上に、独立検証基盤（Evidence Plane）・認知負荷圧縮型オーケストレーター（Decision Queue & Static Execution Plan）・成果物メディア基盤（Media Artifact Plane）を統合する。

---

## 1. 設計思想とアーキテクチャ不変条件

### 1.1 北極星（North Star）：人間の認知負荷を `O(N)` から `O(1)` へ収束させる

マルチエージェント基盤において並列 Worker 数 `N` を増やしたとき、真の律速段階になるのはエージェントの実行速度ではなく **人間の認知負荷** である。現行（Phase 0〜6）のフラットな「1 Coordinator × 1段 Worker」構造には、以下の3つの認知ボトルネックが残っている。

1. 完了・採用時の非対称性（Claim と Fact の未分離）: 現行の `RecordWorkerFinished`（[state-machine.ts](../apps/server/src/orchestrator/state-machine.ts#L6132-L6203)）は Worker の自己申告 `finish(done)` のみでタスクを `review` に進め、Arena の `Ran` 表示もツール実行完了を示すだけで合否を保証しない。さらに `adoptWorktreeBranch()`（[worktree.ts](../apps/server/src/git/worktree.ts#L2345-L2430)）および PR 作成経路（[pr.ts](../apps/server/src/git/pr.ts#L705-L828)）が採用時点の未コミット変更を取り込めるため、「検証したツリー」と「採用するツリー」の同一性契約が存在せず、人間が会話ログと diff から品質を再構築している。
2. 途中の割り込み膨張（コンテキストスイッチ負荷）: 並列 Worker から断片的な `Permission`・`needs_input`・`FailoverSuggestion`・`SharedContextProposal` が個別の粒度とタイミングで届き、並列数 `N` に比例して人間の集中を寸断する。
3. 作業記憶の人間への押し付け（人間スケジューラ問題）: 「API 側が通ったら Web 側を走らせる」「さっき答えた仕様方針を他 Worker にも伝える」といった依存関係と合流条件が Coordinator の会話文脈（暗黙知）または人間の脳内メモリに置かれている。

本設計ではこれら3つの負荷を一貫した構成で解消する。並列エージェントが何体稼働しても、人間の関与を「① 計画と権限エンベロープの1回承認、② 人間にしか決められない構造化例外判断、③ 独立証拠付き成果物の1タップ採用」の **`O(1)`** に収束させることを唯一の評価軸とする。

```mermaid
flowchart LR
  H1["人間 ① 意図入力 & 静的Plan/権限エンベロープの1回承認"] --> PO["Pure Orchestrator<br/>(静的Execution Plan + Verified Barrier)"]
  PO --> W["異種Worker群<br/>(Contract/Test -> 並列Impl)"]
  W -- "CompleteTurn(endCheckpointRef)" --> EG["Evidence Gate<br/>(1段 git merge-tree + OS Sandbox 独立検証)"]
  EG -- "exit != 0 かつ上限内<br/>(最新checkpoint・同一logDigest/検証面diffなし)" --> W
  EG -- "合格 / 修正上限到達 / 質問集約" --> DQ["Decision Queue<br/>(問い・選択肢・推奨・証拠・ブロック範囲)"]
  DQ --> H2["人間 ② 圧縮された価値判断 / 証拠束縛1タップ採用"]
```

### 1.2 新規アーキテクチャ不変条件（Invariants）

[AGENTS.md](../AGENTS.md) の既存6大不変条件（Pure Orchestrator & `at-most-once` Turn、3層永続化、不可視 Git Checkpoint + `Semaphore(1)`、`0600` UDS `mcp.sock` / `control.sock` 物理分離、`_` 拡張サニタイザ、Zero-Flicker SolidJS Store）を厳守した上で、以下の不変条件を追加する。

#### Evidence Plane 不変条件（`INV-EVD`）
* `INV-EVD-001`（Claim と Fact の分離・Turn 完了境界発火）: Worker の `finish(done)` はターン実行中の終了主張（claim）として記録するのみとし、独立検証（`RUN_VERIFICATION`）は同一 `turnId` の `CompleteTurn` が非 null の `endCheckpointRef` を確定した時点で初めて発行する。検証合格の事実（fact）はデーモン自身が隔離環境で実行した `VerificationRecorded` イベントのみが付与する。
* `INV-EVD-002`（完全検証済み1段合成ツリーの同一性採用契約）: ローカルマージおよび PR 作成で採用できる対象は、最新 `baseSha` と Worker checkpoint の `headTreeHash` を `git merge-tree --write-tree` で合成し、かつ `requestedScope === "full_adoptable"` で全必須コマンドに合格（`adoptable === true`）した `mergedTreeHash` そのものに限定する。`contract_partial`（先行契約ステージの部分検証）のみを通過したツリーや、採用直前の live worktree 再計算ハッシュが `headTreeHash` から1文字でも異なるツリーは決して採用できない。
* `INV-EVD-003`（即時 Stale 失効と Base 追従自動再検証）: `liveWorktreeTreeHash`（未コミット追加編集を含む）・比較対象の `baseSha`（ローカルマージ時はローカル `baseBranch`、PR 時は対象リモート `baseBranch`）・`specHash` のいずれかが変化した時点で、既存の合格証拠は `stale` となり採用は許可されなくなる。他スレッド採用によりローカル `baseSha` のみが進行した場合、`adoptable === true` で待機中の信頼済み（`trusted` かつ検証面変更なし）候補に限り、新 `baseSha` に対してバックグラウンドで自動再検証をスケジュールし、人間の手動再検証操作を不要にする（既に後続ノードを起動済みの `contract` ノードは固定し再検証しない）。
* `INV-EVD-004`（検証 RCE 境界・OS サンドボックス隔離・検証面変更ガード）: `verifyCommands` は Worker の worktree ではなくデーモン管理下の信頼済みリポジトリ設定から解決し、ネットワーク遮断・書込先限定の OS サンドボックス内で実行する。`untrusted` 起因のスレッド、OS サンドボックス利用不能環境、またはワークスペース全階層を含む検証面（`verificationSurfaceGlobs`）に diff が存在するツリーでは、検証コマンドの自動実行および自動修正ループを禁止し、人間の明示承認を必須とする。
* `INV-EVD-005`（有界自己修復・レース遮断・再起動非再送）: 自律修正ループはプロジェクト単位の明示オプトイン（有効時は既定 2 回・上限 3 回）とする。発火条件は ① 最新 `latestCheckpointRef` に対する機械検証の非0終了コードかつアクティブターン不在時のみとする（古い run の遅延結果や LLM レビューの `request_changes` では発火しない）。また、② 同一 `logDigest` の反復、③ 検証面 diff 検知、④ `TurnInterrupted`（デーモン再起動・ユーザー中断）、⑤ 上限到達のいずれかに該当した場合は即座に停止する。 なお、人間が `Decision(kind: "plan_approval")` で明示承認した `ExecutionPlan` 内で、独立レビューの `request_changes` を受けて自動で差し戻せる範囲と回数は `INV-PLN-003` に従う。
* `INV-EVD-006`（保証強度の非混同）: Git リポジトリを持たない Non-Git Workspace は `unverifiable` と明示し、擬似ハッシュによって Git の `verified` と同じバッジを表示したり採用を許可したりしない（Phase 7 / 7.5）。

#### Decision & Plan 不変条件（`INV-DEC` / `INV-PLN`）
* `INV-DEC-001`（単一 `Decision` 正規化と `@chats` 互換）: 未所属チャット（`@chats`, `projectId = null`）および全プロジェクト内で人間に求めるすべての判断（計画承認・権限承認・仕様質問・修正ループ打切り・成果物採用・エンジン引き継ぎ・共有情報提案）を、単一の構造化 `Decision` 型へ正規化する。デーモン再起動時は失効した `Permission` や中断された `VerificationRun` に紐づく未決 `Decision` を同一リカバリトランザクション内で `expired` へ失効させる。
* `INV-DEC-002`（権限スコープ非拡張・Remote Scope 厳守）: 仕様上の質問（`question`）は意味重複の集約と回答伝播を行ってよいが、セキュリティ権限（`permission` および `untrusted` 承認）は対象操作または承認済み `PermissionEnvelope` 内に厳密限定し、意味的類似で自動拡張しない。またリモート `supervisor` スコープは既存の [remote.ts](../packages/contracts/src/remote.ts#L84-L129) 境界を越えて自由テキスト指示（`SendPrompt` 相当）や `SharedContext` 変更・マージ採用を行ってはならない。
* `INV-PLN-001`（検証可能な浅い静的プラン） `ExecutionPlan` は `VerificationSpec` 設定済みの Git リポジトリを対象とする単階層の非巡回グラフとし、動的なグラフ拡張や再帰的サブプランを禁止する。Phase 7.5 では先行チェックポイントを最大1件継承する。記述上限は `MAX_PLAN_NODES = 8`、深さは `MAX_PLAN_DEPTH = 3` とする。§5.1 の Swarm 拡張でサーバーが合成する単親 `audit` は別枠とし、合成後は最大14ノードとする。
* `INV-PLN-002`（Verified Fan-in Barrier） `dependsOn` の全先行ノードが `verified` に達するまで後続を起動しない。自己申告の `done` ではバリアを開かない。`contract` は `contract_partial` 以上、`implement` は `full_adoptable` の合格を要する。`audit` の完了には対象ツリーに対する `ReviewVerdictRecorded(verdict === "approve")` を要する。通常の `request_changes` は監査だけを `blocked` にする（§2.2、§5.4）。
* `INV-PLN-003`（承認済み Plan 内の独立レビューによる有界自動差し戻し） 人間が `Decision(kind: "plan_approval")` で明示承認した `ExecutionPlan` のうち、`review` を指定した `implement` シャードだけを対象とする。異なるモデルファミリーによる独立 `audit` の `request_changes` を担当の `implement` Worker へ自動で差し戻せる。シャードごとの `reviewRepairRemaining`（既定2回、最大3回）は機械検証の `repairAttemptsSinceUser` から独立し、明示的にリセットできるのは人間だけとする。停止条件と Base 進行時の承認引き継ぎは §5.4 に従う。

チャットの HTML は検証証跡に含めない。`MediaKind` と Media CAS は従来の対象に限定し、HTML の保存量と実行可否は独立して扱う。

#### Media Artifact 不変条件（`INV-MED`）
* `INV-MED-001`（E2EE メディア境界のサーバー側強制）: [02-backend-and-data-spec.md §7](./02-backend-and-data-spec.md#7-media-artifact-cas-と成果物メディア配信) に従い、`deliveryTransport === "e2ee"` の接続に対して平文 HTTP 配信チケット（`media.issueTicket`）を発行してはならない。
* `INV-MED-002`（検証メディアの実行中生成証明）: 検証サンドボックスから自動回収する `MediaArtifact` は、検証コマンド実行前のマニフェストと比較して実行中に新規生成または内容更新されたファイルのみに限定し、Worker があらかじめ Git ツリーにコミットした画像・動画を検証実行の証拠として混入させない。回収処理の警告・容量超過は検証の合否や `adoptable` 判定を一切変更しない。
* `INV-MED-003`（Untrusted メディアのゼロ・プリフェッチ）: `trustLevel` は常にサーバー側の Thread / VerificationRun から導出し、`trustLevel === "untrusted"` のメディアはユーザーの明示操作前にチケット発行・チャンク転送・デコード・変換を起動しない。

#### Form Elicitation 不変条件（`INV-ELC`）
* `INV-ELC-001`（Alignment と Delegation の責務分離）: ACP `elicitation/create`（`mode: "form"`）は人間との直接対話ターン（`chat`、`planId == null` の `/btw`・`/fork` Worker、および `turn.triggerKind === "user"` の `coordinator` ターン）でのみ受け付ける。`coordinator` のバックグラウンドターン（`triggerKind !== "user"`）では JSON-RPC `-32000` で即時拒否し、自律委譲 Worker（`spawned` / `arena` / `ExecutionPlan` ノード）では capability 自体を広告しない。
* `INV-ELC-002`（Secret ゼロ永続化・ゼロ再送）: `isSecret === true` の回答平文値は `event_log`・SQLite（`main.db` / `journal.db`）・WebSocket フレーム・ブラウザ Web Storage に一切書き込んではならない（永続層・配信層は `"[REDACTED]"` 固定）。デーモン再起動時に ACP `stdin` への書込完了未確認（`deliveryStatus === "pending"`）だった解決済み Elicitation は `deliveryStatus = "unconfirmed"` へ遷移させ、絶対に自動再送しない。
* `INV-ELC-003`（Sticky Untrusted スレッド防御）: 当該ターンまたは過去ターンで一度でも `untrusted` 入力を受けたスレッドでは、`hasSecretField` または `hasFreeformField` を含む `elicitation/create` をサーバー側で即座に JSON-RPC `-32000` で拒否し、プロンプトインジェクションによる認証情報・自由入力フィッシングを遮断する。
* `INV-ELC-004`（Turn 終端・Checkpoint 前の未決ゼロ保証）: `CompleteTurn`（不可視 Git Checkpoint 確定前）・`FailTurn`・`CancelTurn`・稼働中 `InterruptTurn` は同一コマンド決定内で当該ターンの全未決 Elicitation を `cancelled` へ閉じ、クラッシュリカバリ Step 5 は全未決 Elicitation と紐づく `Decision(reason: "elicitation")` を `expired` へ失効させる。
* `INV-ELC-005`（Remote Supervisor 自由入力遮断と Decision 委譲整合）: リモート `supervisor` スコープは `trusted` かつ非 `dialog`・非 `secret` の純粋選択（`enum` / `oneOf` / `anyOf` / `boolean`）または `decline` / `cancel` のみ解決可能とし、自由文字列・数値入力を含む `ResolveElicitation` は `REMOTE_SCOPE_FORBIDDEN` で拒否する。また `Decision(kind: "question", reason: "elicitation")` は `ResolveElicitation` を正規経路とし、`ResolveDecision` は `optionId === "decline"`（質問スキップ委譲）以外を `ELICITATION_FORM_REQUIRED` で fail-closed 拒否する。

### 1.3 明示的 Anti-goals（採用しない方向性）

人間のメタ認知負荷（オーケストレーター自体の挙動を監視・デバッグする負荷）を増やさないため、以下は明確に却下する。

1. 動的な全自動 Fleet Scheduler: レート残量推定やレイテンシで裏側が勝手にエンジンを切り替えると、出力品質や設計方針の急変原因を人間が追跡する負荷が生じる。エンジン選択は決定論的フォールバックと残量可視化に留める。
2. 汎用 DAG エディタおよび自由な動的 DAG 生成: 人間にワークフロー保守を背負わせず、AI にもデバッグ困難な複雑グラフを発明させない。
3. 独立した File Scope Lease ロック機構: ファイルロックの取得・デッドロック・違反解除の監督概念は増やさず、Plan ノード上の宣言的 `scopeHints` と 1段 `git merge-tree` 検証で担保する。
4. クラウド実行 SaaS 化・第5エンジン追加の主戦略化・無断自動マージ・LLM 単独審判による合格判定。

---

## 2. Evidence Plane 詳細仕様（Phase 7 柱1）

### 2.1 リポジトリ検証定義（`VerificationSpec`）と `specHash`

検証定義はリポジトリ単位（`project_repositories.id`）でデーモンの `main.db` に保持する。

* `VerificationCommandSpec`
  * `id`: 安定識別子（例: `"typecheck"`, `"test"`）
  * `label`: UI 表示名（例: `"pnpm typecheck"`）
  * `executable`: 実行バイナリ名または絶対パス（シェル文字列連結を廃し、`execFile` / `spawn(executable, args, { shell: false })` でシェル展開インジェクションを防ぐ）
  * `args`: 引数配列（`readonly string[]`）
  * `stages`: 実行対象ステージ（`readonly ("contract" | "implement")[]`、省略時は `["implement"]`。型検査・lint に `["contract", "implement"]` を指定することで、先行テスト作成段階での未実装テスト失敗によるデッドロックを防ぎつつ、`implement` では全コマンド実行による `full_adoptable` 証拠を要求する）
  * `networkMode`: `"none" | "loopback" | "full"`（既定 `"loopback"`。`"none"` と `"loopback"` は自動実行対象に含め、外部通信を行う `"full"` を含む仕様は自動実行対象外として実行のたびに人間承認を要求する）
  * `timeoutMs`: コマンド別タイムアウト（既定 `120_000`、上限 `600_000`）
  * `envAllowlist`: ホストから継承を許可する非機密環境変数名（`PATH`, `LANG`, `LC_ALL` のみ標準継承し、`HOME` と `TMPDIR` は必ず検証サンドボックス専用の一時空ディレクトリへ差し替える）
* 既定の検証面パターン（`DEFAULT_VERIFICATION_SURFACE_GLOBS`：モノレポ全階層・多言語対応）
  `**/package.json`, `pnpm-lock.yaml`, `**/package-lock.json`, `**/yarn.lock`, `pnpm-workspace.yaml`, `**/.npmrc`, `**/.pnpmfile.cjs`, `**/tsconfig*.json`, `**/biome.json*`, `**/.oxlintrc.json`, `**/vitest.config.*`, `**/vitest.workspace.*`, `**/vite.config.*`, `**/jest.config.*`, `**/test-setup.*`, `**/setupTests.*`, `**/pyproject.toml`, `**/pytest.ini`, `**/setup.cfg`, `**/tox.ini`, `**/conftest.py`, `**/Cargo.toml`, `**/Cargo.lock`, `**/.cargo/**`, `**/build.rs`, `**/go.mod`, `**/go.sum`, `**/pom.xml`, `**/build.gradle*`, `**/settings.gradle*`, `**/gradle.properties`, `**/Makefile`, `**/Justfile`, `.github/**`, `**/scripts/**`, `**/tools/**`
  （これら以外のビルド／テストエコシステムを用いるリポジトリでは、`UpdateRepositoryVerificationSpec` 時にカスタム `surfaceGlobs` の明示設定を推奨し、設定可能とする）
* 既定のテストファイルパターン（`DEFAULT_TEST_FILE_GLOBS`：多言語網羅）
  `**/*.test.*`, `**/*.spec.*`, `**/*_test.*`, `**/test_*.py`, `**/*Test.java`, `**/*Tests.java`, `**/*Test.kt`, `**/test/**`, `**/tests/**`, `**/__tests__/**`
* 任意の検証成果物メディア収集パターン（`artifactGlobs?: readonly string[]`）
  省略時は既定パターン（`test-results/**/*.{png,jpg,jpeg,webp,gif,avif,mp4,webm,mov}`, `playwright-report/data/**/*.{png,jpg,jpeg,webp,mp4,webm}`, `artifacts/**/*.{png,jpg,jpeg,webp,mp4,webm}`）を用いる。既存リポジトリの `specHash` 後方互換を壊さないよう、`artifactGlobs` が明示指定された場合にのみ正規化 JSON の `specHash` 入力へ含める（未指定時は従来と同一ハッシュを維持）。
* `specHash`: `commands`・`verificationSurfaceGlobs`・`testFileGlobs`（および明示指定時のみ `artifactGlobs`）をキーソート済み正規化 JSON にシリアライズした SHA-256 hex。

### 2.2 Turn 完了境界での発火と 1段 `git merge-tree` 独立検証ランナー

`finish` MCP はターン実行中（`streaming` 中）に呼ばれるため（[uds-mcp-server.ts](../apps/server/src/mcp/uds-mcp-server.ts#L1817)）、その時点では当ターンの終了チェックポイントがまだ存在しない。したがって検証の発火は必ず `CompleteTurn` 確定時に行う。

```mermaid
sequenceDiagram
  participant W as Worker (ACP)
  participant SM as SessionManager
  participant O as Pure Orchestrator
  participant R as VerificationRunner (Runtime)
  participant G as Repo Semaphore(1) & Git
  participant S as OS Sandbox + process-shim

  W->>O: MCP finish({ status: "done", summary }) [Turn streaming]
  O->>O: WorkerFinished (claim, pendingVerificationTurnId = turnId)
  W-->>SM: ACP prompt response (end_turn)
  SM->>G: Capture temporary-index endCheckpointRef
  SM->>O: CompleteTurn(turnId, endCheckpointRef)
  O->>O: TurnCompleted + VerificationQueued(requestedScope) + Outbox RUN_VERIFICATION
  O->>R: Dispatch RUN_VERIFICATION(runId, requestedScope, checkpointRef)
  R->>G: Resolve baseSha (refs/heads/baseBranch or base_remote_ref fallback) & headTreeHash -> VerificationStarted
  R->>G: git merge-tree --write-tree baseSha checkpointRef
  alt Merge Conflict (exit == 1)
    G-->>R: conflictingFiles
    R->>O: RecordVerificationResult(status="unmergeable", conflictingFiles)
  else Git / Infrastructure Error (exit > 1)
    G-->>R: stderr detail
    R->>O: RecordVerificationResult(status="error", errorKind="git_merge_tree_error")
  else Clean Merge (exit == 0)
    G-->>R: mergedTreeHash + Pin refs/anyprojects/verified/<threadId>/<runId>
    G-->>R: TestDeltaSummary + 3-way lockedTestDiff + surfaceDiff
    alt untrusted OR verificationSurfaceTouched OR !osSandboxAvailable OR networkMode == "full"
      R->>O: RequestVerificationApproval -> Decision(kind="permission")
    else Trusted & Clean Surface & OS Sandbox Enforced
      R->>S: Materialize mergedTreeHash & isolated workspace deps into <verifyRoot>/<scope>/<runId>
      R->>S: Execute target commands via process-shim + sandbox-exec (networkMode policy, isolated HOME)
      S-->>R: exitCode, output blobs, normalized logDigest
      R->>O: RecordVerificationResult(status="passed" | "failed" | "error", adoptable, ...)
    end
  end
```

* `endCheckpointRef` 欠落時のフェイルセーフ: `CompleteTurn` 時に `endCheckpointRef === null` だった場合（Git 一時障害等）、`decide()` は `RUN_VERIFICATION` を発行せず即座に `Decision(kind: "repair_exhausted", reason: "checkpoint_unavailable")` を発行して人間の確認へ回す。
* `requestedScope`（実行範囲）と `adoptable`（採用資格）の分離
  * `requestedScope`: `VerificationQueued` 時点（Git I/O 前）に確定する実行予定範囲。`PlanNodeStage === "contract"` のとき `"contract_partial"`、それ以外は `"full_adoptable"`。
  * `adoptable`: `requestedScope === "full_adoptable"` かつ `status === "passed"` かつ `upstreamLockedTestsTouched === false` のときにのみ `true`（SQLite 上 `1`）となる採用資格フラグ。`contract_partial` の合格では `adoptable = false` となり、後続 `implement` ノードの起動バリア解放にのみ有効で、Adopt / PR による採用は決して許可されない。
* `VerificationRun` 終端状態・Turn 中断と Plan ノード・Decision の完全遷移規則（デッドロック防止）
  * `passed`: プランノードを `verified` へ進め、依存が揃った後続ノードを起動する。ただし `run.baseRef` がローカル base（`refs/heads/<baseBranch>`）であり、かつ完了時点で既に `run.baseSha !== currentLocalBaseSha` に進んでいた場合は、§2.4 の信頼条件を満たす限り新 `baseSha` での `RUN_VERIFICATION` を再スケジュールする。
    * 通常の採用判断では、後続に `audit` がない単独 Worker または終端 `implement` の `adoptable === true` 合格時に `Decision(kind: "adopt")` を発行する。手動で記述した `audit` があれば、最新の `mergedTreeHash`（fan-in では `combinedTreeHash`）に対する `ReviewVerdictRecorded` まで待つ。`verdict === "request_changes"` なら監査だけを `blocked` にし、親 Plan は `running` を維持する。`approve` 後も対応する `adopt` が未決の間は、同じ監査 Worker の差し戻しで `audit` を `verified` から `blocked` に、Plan を `completed` から `running` に戻す。指摘を前面に出し、`recommendedOptionId: null` で `Steer implement worker` を含む `adopt` を発行する。差し戻し時点から上流の `headTreeHash`（fan-in では少なくとも 1 メンバー）が変わり、再検証に合格した場合に限り §5.4 に従って再監査し、`baseSha` の進行だけで `mergedTreeHash` が変わっても `blocked` を保ち、未決の `adopt` には `steer` だけを残す。`INV-PLN-003` の自動差し戻し中は個別の `adopt` を発行しない。
    * 通常の監査では `implement` の後続に `audit` ノードが存在するとき、ローカル `baseSha` が進行して `implement` の自動再検証で新しい `mergedTreeHash`（T2）が `passed` した場合、`audit` が `running` 中であれば旧ツリー（T1）の監査ターンに `cancelReason: "superseded_by_reverification"`（および `supersededTurnId`）を付与して `session/cancel` で中断する。`audit` が既に `verified`（完了済み）であった場合も、同一トランザクション内で旧 T1 を指す未決 `Decision(kind: "adopt")` を `DecisionInvalidated` で `superseded` に失効させた上で `audit` ノードを `running` に戻す。いずれの場合も新しい `verified_commit_sha`（T2）に対する再監査ターンを自動起動し、T2 への `ReviewVerdictRecorded` 到達時に新 `adopt` Decision を発行する。置換キャンセルによる旧ターンの遅延 `TurnInterrupted` は `supersededTurnId` と `cancelReason` で識別し、現行 `audit` ノードや親プランを `blocked` にしない。 Swarm 拡張で独立承認を引き継げる条件は §5.4 に限る。
  * `failed`（`failureKind` による厳密分岐）
    * `failureKind === "command_exit"`（`failedCommandId !== null && exitCode !== null && exitCode !== 0 && !upstreamLockedTestsTouched`）: §3 の条件をすべて満たせば自動修復ターンを発行し、停止条件に該当すればプランノードと親プランを `blocked` に遷移させて `Decision(kind: "repair_exhausted")` を発行する。
    * `failureKind IN ("timeout", "signal", "locked_tests_touched")`（コマンドタイムアウト・シグナル終了・先行ロック済みテスト改変）: 自動修復ループは一切発火せず、即座にプランノードと親プランを `blocked` に遷移させて `Decision(kind: "repair_exhausted", reason: failureKind)` を発行する。
  * `rejected`（`awaiting_approval` の検証実行承認 `Decision` を人間が `Deny` で拒否した場合）: `VerificationRecorded(status: "rejected")` で終端させ、プランノードと親プランを `blocked` に遷移させ、採用を不許可としたまま再検証またはタスク／プラン破棄を選べる `Decision(kind: "repair_exhausted", reason: "verification_rejected")` を発行する。
  * `unmergeable`（`git merge-tree` `exit === 1`）: 自動修復は発火せず、プランノードと親プランを `blocked` にし、競合ファイル一覧付きの `Decision(kind: "repair_exhausted", reason: "merge_conflict")` を発行する。人間が「ベース同期＆競合解消を Worker に指示」を選んだ場合、不可視チェックポイント上の未コミット成果を失わず `git merge` の未コミット上書きエラーを回避するため、`Semaphore(1)` 下で以下の前処理を実行してから解消ターンを起動する。
    1. セットアップ生成物除外付きの既存 `stageCleanWorktreeTree`（[worktree.ts](../apps/server/src/git/worktree.ts#L1520)）で live worktree のツリーハッシュを計算し、`latestCheckpointRef` のツリーと異なれば新チェックポイントを先に確定する。
    2. Worker ブランチの `HEAD` を `latestCheckpointRef` のコミット SHA へ前進させ、実 `.git/worktrees/<wt>/index` も当該ツリーに同期して作業ツリーをクリーンコミット化（未コミット成果のブランチ `HEAD` 昇格）する。
    3. `git merge --no-commit --no-ff <newBaseSha>` を実行（`exit === 0` のクリーンマージまたは `exit === 1` のコンフリクトマーカー展開を正常系とし、それ以外の異常終了は `error` として停止）し、AnyProjects 管理マーカー `anyprojects-merge-parent = <newBaseSha>` を記録する。
    4. 解消ターンの終了時（および手動 `RunVerification` の `manual-<runId>` チェックポイント作成時）、チェックポイント確定前にまず競合対象だった全パス（および unmerged パス）にコンフリクトマーカー行（`^<<<<<<< ` / `^=======$` / `^>>>>>>> `）が残存していないかを機械検査する。1箇所でも残存していれば2親コミット化も `MERGE_HEAD` 清掃も行わず、即座に `Decision(kind: "repair_exhausted", reason: "merge_conflict_unresolved")` へ差し戻す。全パス解消済みを確認できた場合にのみ、`-p <HEAD> -p <newBaseSha>` の2親コミットとして不可視チェックポイントを作成し、`.git/worktrees/<wt>` の `MERGE_HEAD` / `anyprojects-merge-parent` を削除して Worker ブランチ `HEAD` と `thread_worktrees.base_commit` を新2親コミットへ前進させる。同時に、実 `.git/worktrees/<wt>/index` も `git read-tree <newTwoParentTree>`（セットアップ生成物除外状態を保持）で unmerged stage (1/2/3) エントリが一切残らないクリーン index へ完全同期する。これにより新 `baseSha` が祖先に入り、後続の Git 操作や次回の `git merge-tree` が不整合を起こさずに動作する。
  * `error`（Git 実行障害・サンドボックス構築失敗等の基盤エラー）: コード起因ではないため自動修復は一切発火せず、プランノードと親プランを `blocked` にして再検証／原因確認用の `Decision(kind: "repair_exhausted", reason: "infrastructure_error")` を発行する。
  * `interrupted`（デーモン再起動 Step 4）および Worker Turn の中断・失敗（`TurnInterrupted` / Failover 未成立の `TurnFailed`）: 検証中の `interrupted` だけでなく、プランの `running` ノードで Worker ターン自体が `cancelReason !== "superseded_by_reverification"` の `TurnInterrupted` または引き継ぎ不能な `TurnFailed` に終わった場合も、同一トランザクション内で当該プランノードと親プランを `blocked` に遷移させ、再開または破棄を選べる `Decision(kind: "repair_exhausted", reason: "turn_interrupted" | "turn_failed")` を発行する。

#### OS レベル隔離・ワークスペース依存整合・環境サニタイズ規約
1. OS サンドボックスの必須適用とデーモンローカル WS の常時トークン保護
   Worker が生成したテスト・実装コードの実行は任意コード実行と等価であり、現行のローカル WebSocket（`127.0.0.1:<port>/ws`）がトークンなしループバック接続を無条件で `local` 権限と判定する（[remote-auth.ts](../apps/server/src/ws/remote-auth.ts#L152-L197)）ままだと、`networkMode: "loopback" | "full"` のループバック通信経由でデーモン全権限を奪取され得る。これを防ぐため、以下の多層防御を常時適用する。
   * デーモンローカル WS 認証の常時必須化とプロキシ優先除外順序: 検証設定の有無にかかわらず、デーモン起動時に `apl_` プレフィックス付きの `<dataDir>/local-ws.token`（mode `0600`）を発行し、真のローカル直接 WebSocket（`127.0.0.1:<port>/ws`）接続にも専用ヘッダ `X-AnyProjects-Local-Token`（ブラウザ／Electron WebView からは `?localToken=apl_...`）の提示を常時必須とする。`tailscale serve` 等のローカルリバースプロキシ経由の接続もソケット上はループバックになるため、`classifyConnection`（[remote-auth.ts](../apps/server/src/ws/remote-auth.ts#L152-L204)）の評価順序は厳格に以下の手順とする。
     1. Step 1（既存プロキシ／リモート判定の最優先維持）: 非ループバックソケット、`X-Forwarded-*` / `Forwarded` / `Tailscale-User-*` 等のプロキシヘッダ、非ループバック `Host`、`?client=mobile`、強制リモートヘッダのいずれかに該当する接続は、たとえ有効な `localToken` が付与されていても無条件で `remote` に分類し、`apd_` デバイストークン認証を要求する（プロキシ経由の `local` 昇格を完全に遮断）。
     2. Step 2（真の直接ループバック接続の認証）: Step 1 をすべて通過した接続について、`apd_` デバイストークン（`?token=apd_...` / `Authorization: Bearer apd_...`）が明示提示されていればデバイストークン照合へ回し、そうでなければ `localToken` と `<dataDir>/local-ws.token` の定数時間一致を検査して一致時のみ `LOCAL_AUTH_CONTEXT` を返す（未提示・不一致は `4401` 拒否）。
   * サンドボックス配置の `<dataDir>` 外物理分離と `networkMode` 制御: `sandbox-exec` の規則優先順による `<dataDir>` 漏洩を防ぐため、検証サンドボックス `<sandboxDir>` は `<dataDir>` の外にある専用 `0700` ルート（`<verifyRoot>/<processScopeHash>/<runId>`）に配置し、`<dataDir>` 全体には例外なしの `(deny file-read* file-write* (subpath "<dataDir>"))` を適用する。ネットワーク規則は `networkMode` に従う。
     * `"none"`: `(deny network*)` でループバックも含め全遮断（自動実行可）。
     * `"loopback"`（既定）: 外部ネットワークへの通信を全面拒否しつつ、単体テスト用のループバックエフェメラルポート bind/connect のみを許可し、デーモンの全待受ポート（WS / E2EE / Arena Preview）への outbound connect を個別に明示拒否（＋ `local-ws.token` で二重遮断）する（自動実行・Base 追従対象）。
     * `"full"`: 都度の人間承認必須（デーモン全待受ポート・実 `$HOME` 機密パス・`<dataDir>` 拒否、書込先 `<sandboxDir>` 限定は維持）。なお `sandbox-exec` のポリシー違反に起因するプロセス異常終了が検知された場合はコード不良（`command_exit`）ではなく `status = 'error'`（`errorKind = 'sandbox_policy_violation'`）に分類し、不要な自動修復ターンを実行しない。
   * `HOME=<sandboxDir>/.home`（空ディレクトリ）、`TMPDIR=<sandboxDir>/.tmp` を設定する。Playwright 等のブラウザ検証が隔離 `HOME` 下でもホスト導入済みブラウザを参照できるよう、ホスト側に既定の Playwright キャッシュ（例: `~/Library/Caches/ms-playwright`）または `PLAYWRIGHT_BROWSERS_PATH` が存在する場合は、書き込み禁止（SBPL Read-only）のまま `PLAYWRIGHT_BROWSERS_PATH` をサンドボックス環境へ伝搬する。
   * OS サンドボックス自体が利用できない環境での承認要求（`sandbox_mode = 'human_approved_unsandboxed'`）では、ファイルシステム隔離および `local-ws.token` 読取保護が効かない高リスク実行（`riskLevel: "critical"`）であることを承認 `Decision` カードに明示警告として表示し、承認権限も `full` / `local` 限定（`supervisor` 不可・ロック画面クイック承認不可）とする。
2. 合成ツリーの Git GC 保護（不可視 Verified Ref ピン留め）
   `git merge-tree --write-tree` が生成した `mergedTreeHash` が採用待ちや `audit` 起動前に `git gc` で回収されないよう、クリーン合成成功直後に `Semaphore(1)` 下で `verifiedCommitSha = git commit-tree <mergedTreeHash> -p <baseSha> -p <checkpointCommit>` を生成して `refs/anyprojects/verified/<threadId>/<runId>` に `update-ref` ピン留めする（スレッドまたはプロジェクトがゴミ箱期限切れ・完全破棄される際に清掃）。
3. モノレポ `workspace:*` 旧コード参照の防止
   `<sandboxDir>` に `mergedTreeHash` を展開する際、元チェックアウトの `node_modules` を丸ごとシンボリックリンクしてはならない（`pnpm` の `workspace:*` 相対リンクが元チェックアウト側の旧パッケージ実体を指し、`mergedTreeHash` 上のパッケージ変更がテストされないため）。
   * パッケージマネージャのローカルストア／キャッシュを用いたオフライン再リンク（例: `pnpm install --offline --frozen-lockfile --ignore-scripts`、`--ignore-scripts` によりライフサイクルスクリプト RCE を遮断）、または外部バイナリキャッシュのみを共有しつつ全ワークスペースパッケージの `realpath` が `<sandboxDir>` 内に解決されることを検証実行前に機械検査する。
4. 機密環境変数の除去・プロセス回収・検証メディア回収
   `ANYPROJECTS_*`、`ANTHROPIC_*`、`OPENAI_*`、`GEMINI_*`、`GOOGLE_*`、`XAI_*`、`GH_TOKEN`、`GITHUB_TOKEN`、`SLACK_*`、`AWS_*`、`SSH_AUTH_SOCK` 等をすべて除去し、`process-shim`（`setsid` + lifeline pipe）によりタイムアウト・強制終了時に孫プロセスまで確実に回収する。全プロセス終了後・`<sandboxDir>` 削除直前の単一フェーズ（`passed` / `failed` / `timeout` 共通、`aborted` 時はスキップ）で、コマンド実行前マニフェストから新規・更新された対象メディアのみを [単一 `fd` 検証付き Harvester](./02-backend-and-data-spec.md#7-media-artifact-cas-と成果物メディア配信) で CAS へ退避し、`VerificationRecorded` と同一トランザクションで記録した後に `<sandboxDir>` を削除する（起動時リカバリ Step 3 でも残存 `<sandboxDir>` と未参照 staging を清掃）。
5. `logDigest` の正規化
   終了コード・失敗コマンド ID・出力末尾 16KB から ISO 時刻・経過時間・PID・`<sandboxDir>` パスをマスクした SHA-256 を `logDigest` とする。

### 2.3 Goodhart 防御（3-way ロックテスト改ざん検知）と Flaky 履歴保持

`git diff <baseSha> <mergedTreeHash>` から `TestDeltaSummary` を決定論的に抽出して `VerificationRecorded` に刻む。

* `verificationSurfaceTouched`: `boolean`（変更された検証面パス配列 `touchedSurfacePaths` を保持）
* `upstreamLockedTestsTouched`: `boolean`（`lockUpstreamTests: true` の `implement` ノードにおいて、ベース側の別箇所変更を改ざんと誤検知しないよう、同一の現在 `baseSha` と凍結済み先行 `contract` チェックポイントを `git merge-tree --write-tree` で合成した基準ツリー `expectedContractMergedTree` を算出し、`locked_test_paths_json` の各パスについて `(blobOid, mode)` が `implement` の `mergedTreeHash` と1つでも不一致の場合に `true` とする。なお `baseSha` と `contract` 自体がロック対象ファイルで競合した場合は `unmergeable` とする）
* `testFilesAdded` / `testFilesModified` / `testFilesDeleted`: `number`
* `skipMarkersAdded` / `skipMarkersRemoved`: `.skip(`, `test.todo(`, `it.todo(`, `describe.skip(`, `@pytest.mark.skip`, `@pytest.mark.xfail`, `@unittest.skip`, `@Ignore`, `@Disabled`, `#[ignore]`, `t.Skip(` の追加・削除差分
* Flaky 対策: 同一 `(mergedTreeHash, baseSha, specHash)` の再実行は上書きせず `verification_runs` に全履歴を追記し、直近履歴（例: `Pass (1/2 runs — flaky warning)`）を Evidence Card に表示する。

### 2.4 Tree-bound Adopt & PR Gate と Base 追従自動再検証

プロジェクトのリポジトリに有効な `VerificationSpec`（`commands.length > 0`）が設定されている場合、ローカルマージおよび PR 作成は以下の5条件を **すべて** 満たすときにのみ許可する（未設定リポジトリは `unconfigured` バッジ表示で従来動作を維持）。

1. ターゲット `baseSha` に合致する最新の `VerificationRun` が `status === "passed"` かつ `adoptable === true`（`requestedScope === "full_adoptable"`）であること。証拠の有効性は `baseRef` 名ではなく `baseSha`・`headTreeHash`・`mergedTreeHash`・`specHash` のハッシュ同一性で判定するため、ローカルとリモートの base SHA が一致していれば、`CompleteTurn` 後の1回の自動検証証拠でローカルマージも初回 `Create PR` もそのまま通過する。またローカル `refs/heads/<baseBranch>` を持たないリモート追跡 ref 専用構成では、`CompleteTurn` 後の自動検証自体が `thread_worktrees.base_remote_ref` を基準 `baseSha` として解決する。
2. 採用実行直前に `Semaphore(1)` 下で、チェックポイント生成と同じ `worktree_setup_script` 生成物除外規則を持つ既存 `stageCleanWorktreeTree`（[worktree.ts](../apps/server/src/git/worktree.ts#L1520)）により再計算した live worktree の現在ツリーハッシュ `liveWorktreeTreeHash` が `run.headTreeHash` と完全一致すること。検証後に Worktree が1文字でも手編集されていれば `STALE_HEAD_TREE` で拒否する。なおユーザーが Worktree を手編集した後に手動 `RunVerification` を実行した場合、アクティブターンがなく `liveWorktreeTreeHash` が `thread.latestCheckpointRef` のツリーと異なれば、`Semaphore(1)` 下で新チェックポイント `refs/anyprojects/checkpoints/<threadId>/manual-<runId>` を自動作成し、`ManualCheckpointCaptured` イベントで `thread.latestCheckpointRef` を更新してから検証を実行するため、不要なエージェントターンを実行せずに再検証・採用できる。
3. ターゲット別 Base 一致条件
   * ローカルマージ採用時: ローカル `refs/heads/<baseBranch>` が存在し、その現在 SHA `currentLocalBaseSha` が `run.baseSha` と完全一致すること（リモート追跡 ref のみの構成ではローカルマージを無効化し PR 作成のみ提供する）。
   * PR 作成・更新時: push 先リモートの `<baseBranch>` 先頭 SHA `currentRemoteBaseSha` が `run.baseSha` と完全一致すること。リモート側が進行して不一致（`STALE_REMOTE_BASE`）となった場合は、`Semaphore(1)` 下で `git fetch <remote> <baseBranch>` を実行して更新した `refs/remotes/<remote>/<baseBranch>` を `baseRef` / `baseSha` に指定した `RunVerification(baseTarget: "remote")` を実行することで、ユーザーが手動 `git pull` せずとも PR 用証拠を再取得できる。
4. `run.specHash === currentRepoSpecHash`（検証定義が変更されていないこと）。
5. `run.upstreamLockedTestsTouched === false` であること。

#### ローカルマージ採用（Write-Ahead レシート + `updateInstead` 原子的 CAS 同期）
チェックアウト中のブランチに対する `git update-ref` 単独更新は作業ツリー・index に逆差分を残すため禁止し、現行 [worktree.ts](../apps/server/src/git/worktree.ts#L2395-L2430) および [worktree.ts](../apps/server/src/git/worktree.ts#L2929-L2968) の実績ある手順を `verifiedMergedTreeHash` 固定方式へ厳格化して継承する。

```text
1. [冪等リカバリ照合] adoptionId の既存 adoptionReceipt があれば tryReadMatchingAdoptionReceipt で照合し、Git 反映済みなら即返却。
2. [Live Tree & Base 検査] Semaphore(1) 下で liveWorktreeTreeHash === run.headTreeHash かつ actualBase === run.baseSha を検証。
3. [全チェックアウト清浄性検査] git worktree list --porcelain を走査し、baseBranch をチェックアウト中の全 worktree（メイン含む）に未コミット変更がないことを確認（あれば拒否）。
4. [検証済みツリー固定コミット生成] newCommit = git commit-tree <run.mergedTreeHash> -p <run.baseSha> -p <checkpointCommit> -m <msg>
   assert(git rev-parse <newCommit>^{tree} === run.mergedTreeHash)
5. [Write-Ahead レシート記録] persistAdoptionReceipt(adoptionReceiptPath, { status: "pending", previousBaseCommit: run.baseSha, adoptedCommit: newCommit, ... })
6. [CAS + 作業ツリー原子的更新] git push --quiet --receive-pack="git -c receive.denyCurrentBranch=updateInstead receive-pack" \
     --force-with-lease=refs/heads/<baseBranch>:<run.baseSha> <checkedOutBaseWorktree ?? repoPath> <newCommit>:refs/heads/<baseBranch>
7. [確定レシート更新] persistAdoptionReceipt(..., { status: "committed" })
```

#### PR 作成・更新経路の厳格化（`apps/server/src/git/pr.ts`：ローカル Worker ブランチ不変）
`VerificationSpec` 設定済みリポジトリでの PR 作成・更新では、現行 [pr.ts](../apps/server/src/git/pr.ts#L712-L762) の `git add -A && git commit` による未コミット変更の自動取り込みを禁止する。また、Worker の Worktree でチェックアウト中のローカル `<workerBranch>` ref を直接 `mergedTreeHash` のコミットへ進めると、作業ツリー（旧 `headTreeHash`）との間に逆差分が生じ、後続ターンでベース側の他者変更を誤って消去する問題が起きるため、ローカルの `<workerBranch>` ref は一切動かさない。
1. `Semaphore(1)` 下で上記5条件（`liveWorktreeTreeHash === run.headTreeHash` および `run.baseSha === currentRemoteBaseSha` 含む）を検査する。
2. 専用不可視 ref `refs/anyprojects/pr-heads/<threadId>` を参照し、初回は `[-p <run.baseSha>, -p <checkpointCommit>]`、2回目以降の更新 push では fast-forward を維持するため前回 push 済みの `prevPrHeadSha` も親に加えた `git commit-tree <run.mergedTreeHash>` で検証済み PR コミット `verifiedPrCommit` を生成し、`refs/anyprojects/pr-heads/<threadId>` を更新した上で `git push <remote> <verifiedPrCommit>:refs/heads/<workerBranch>` でリモートへ直接 push する。
3. 初回作成と既存 PR 更新の分岐: 当該 `(threadId, repoId)` にオープン済みの PR が未登録（かつリモートにも同 head/base のオープン PR が存在しない）の初回のみ `gh pr create` を実行する。既にオープン PR が存在する2回目以降の更新では `gh pr create` を再実行せず、リモートブランチの push 更新と既存 PR 状態の取得のみで成功を返す。

#### Base 進行時の自動再検証（`adoptable` 候補限定・実行中レース追従）
複数 Worker が並列で `adoptable === true` の合格状態になった後、人間が1件目をマージ採用してローカル `<baseBranch>` が新しい `baseSha` に進んだ際、残りの採用候補が手動再検証待ちになるのを防ぐため、`decide()` は同一 `repoId` 内で以下の両タイミングで新 `baseSha` での `RUN_VERIFICATION` を重複排除・直列キューイングで自動発行する。
1. Base 更新時: 未採用の待機中スレッド（アクティブターンなし・検証未実行）のうち、直近 `VerificationRun` が `status === "passed" && adoptable === true` であったもの（`contract_partial` の `contract` ノードは採用対象ではなく、後続 `implement` 起動時点で `checkpointRef`・`verified_run_id`・`locked_test_paths_json` を不変固定するため自動再検証・修復の対象外とする）。
2. 先行再検証の遅延完了時: `RecordVerificationResult(status === "passed" && adoptable === true)` が到着した時点で、その実行中にさらに別候補が採用されて `run.baseSha !== currentLocalBaseSha`（`run.baseRef` がローカル base の場合）になっていたスレッド。
* いずれも `trustLevel === "trusted"` かつ `verificationSurfaceTouched === false` かつ OS サンドボックスが有効であることを条件とし、該当しないスレッドは自動実行せず `stale` 表示に留める。

### 2.5 異種モデル構造化レビュー `submit_review`（独立助言軸）

`role = "review"` で起動された Read-Only Worker には、内蔵 MCP ツール `submit_review` を公開する。

* 入力: `{ targetThreadId, targetTreeHash, verdict: "approve" | "request_changes" | "comment", summary, findingsJson? }`
* 記録: `ReviewVerdictRecorded` イベントとして永続化し、レビュアーのモデルファミリーと対象スレッドの `usedFamilies` から `independence: "independent" | "degraded"` を自動刻印する。
* Phase 7 での境界: `submit_review` の結果は Evidence Card 上で機械検証とは独立した第2軸として表示し、§3 の機械検証の自己修復を発火させない。

---

## 3. 有界自己修復ループ仕様（Phase 7 柱2）

### 3.1 設定と純粋状態遷移

* `projects` 設定
  * `auto_repair_enabled`: `boolean`（既定 `false`・プロジェクト単位の明示オプトイン。UI では `Verification Commands` 設定の直下に配置）
  * `max_repair_attempts`: `1 | 2 | 3`（既定 `2`、上限 `3`）
* 古い（Superseded）検証結果の無害記録ルール（レース遮断）
  検証実行中にユーザーが手動で新ターンを送信した場合などの競合を防ぐため、`RecordVerificationResult` 到着時に以下のいずれかが成り立つ場合は `verification_runs` 履歴への記録のみを行い、自動修正ターンの発行も `Decision` の発行も一切行わない。
  1. `run.checkpointRef !== thread.latestCheckpointRef`
  2. 当該スレッドにアクティブなターン（`requested | dispatched | streaming`）が存在する
  3. 当該スレッドにより新しい `startedAt` / `seq` の `VerificationRun` が既に存在する
* Coordinator 非消費遷移: 最新チェックポイントに対する `RecordVerificationResult(status === "failed" && failureKind === "command_exit")`（`errorKind === null && failedCommandId !== null && exitCode !== null && exitCode !== 0 && !upstreamLockedTestsTouched` の純粋なコマンド非0終了のみ。`timeout` / `signal` / `locked_tests_touched` や `status === "error"` の基盤障害は即 `blocked` + `Decision` へ遷移）であり、かつ §3.2 の停止条件に1つも該当しない場合、`decide()` は `coordinator_inbox` へ投入せず、同一 Worker スレッドへ `START_TURN`（`triggerKind: "verification_repair"`）を直接スケジュールする。

### 3.2 6つの厳格な即停止ガードと人間限定リセット

最新チェックポイントの `status === "failed"` 到着時に、`failureKind !== "command_exit"` であるか、または以下のいずれか1つでも真であれば自動修正ターンは発行せず、人間向け `Decision(kind: "repair_exhausted")` を発行して停止する。

1. `!project.autoRepairEnabled || thread.repairAttemptsSinceUser >= project.maxRepairAttempts`
2. `result.verificationSurfaceTouched === true`、`result.upstreamLockedTestsTouched === true`、またはスレッド／直近ターンの `trustLevel === "untrusted"`
3. 同一スレッドの直前の失敗 `VerificationRun` と `result.logDigest` が一致（同一エラーの反復）
4. 直前ターンが `TurnInterrupted` で終わっている（デーモン再起動・クラッシュ・手動停止時は絶対に自動再開しない）
5. 担当エンジンの Circuit Breaker が `open`、または検証対象のターンか最新ターンに可用性エラー（`QuotaExceededError` / `AuthExpiredError` / `ProcessCrashedError` / `TimeoutError`）がある
6. Base 進行起因の意味的競合失敗: 同一 `headTreeHash` が旧 `baseSha` では既に `passed` しており、`baseSha` 更新後の自動再検証で `failed` になった場合（Worker の worktree は旧 `baseCommit` のままで新 `baseSha` 側の変更を持たず、エラーを再現できないため）。この場合は `Decision(kind: "repair_exhausted", reason: "base_advanced_failure")` を発行し、人間が「新 `baseSha` を Worker worktree へマージ同期して修復実行」を選択したときにのみ、`Semaphore(1)` 下で §2.2 `unmergeable` と同様に `newBaseSha` を第2親に含むマージ同期と `thread_worktrees.base_commit` 更新を行った上で修復ターンを開始する。

* 人間限定のリセット規則（Coordinator `steer_worker` による上限迂回の防止）
  `repairAttemptsSinceUser` カウンタを `0` にリセットできるのは、① 認証済み人間のクライアント（Web / Mobile）から直接送信された `SendPrompt`、または ② 人間による `ResolveDecision(kind: "repair_exhausted")` の明示再開選択のみに限定する。Coordinator LLM が MCP `steer_worker` で投入するターンは `triggerKind: "coordinator_steer"` として区別し、`repairAttemptsSinceUser` をリセットしない。さらに未解決の `Decision(kind: "repair_exhausted")` が存在するスレッドへの `steer_worker` は拒否する。

---

## 4. Decision Queue と意思決定の認知圧縮（Phase 7 → Phase 7.5）

操作画面の送信確認は同じ会話のユーザー発話に限る。Decision やツール権限を解決する効果は持たず、既存の権限判定を維持する。

Desktop の「他のホスト」は承認待ち、質問、失敗、Worker 完了の順に各ホストの最優先項目を示し、同順位では新しい項目を優先する。再起動による中断は失敗として扱う。入力待ちとブロック中は一覧にだけ表示する。未購読プロジェクトの Decision、failover、Compare 完了は初版の監視対象外とする。
未読込のプロジェクトでは、信頼されていない（`untrusted`）承認依頼も通常の承認通知と同じ見出しで表示する。

### 4.1 単一 `Decision` ドメインモデルとリモート認可境界（Phase 7）

Inbox・Permission Tray・Failover バナー・Arena 選択・Context Proposal に分散していた人間の判断要求を、単一の `Decision` プロジェクションに統合する。未所属チャット（`CHAT_SCOPE = "@chats"`, DB 上 `project_id IS NULL`）の `Permission` も `threadId` 紐づけで同一テーブルに格納する。

| `DecisionKind` | 発生源 | 典型的な選択肢 | リモート解決権限（`ResolveDecision`） |
| :--- | :--- | :--- | :--- |
| `plan_approval` | Coordinator `submit_plan` / `propose_plan_patch` | `Approve plan & envelope` / `Reject` | 標準エンベロープは `supervisor` 可。`extraAllowedCommands` 付きは `full` / `local` 限定 |
| `permission` | ACP 権限要求 / `untrusted` spawn・検証実行承認 | `Approve once` / `Deny` | `supervisor` 可（ただし `human_approved_unsandboxed` 検証承認は `full` / `local` 限定。集約・自動拡張禁止。`untrusted` / `verificationSurfaceTouched` / `networkMode === "full"` / `!osSandboxAvailable` はロック画面クイック承認不可） |
| `question` | Worker `finish(needs_input)` / Coordinator `escalate_decision` / ACP `elicitation/create` (`reason: "elicitation"`) | 構造化選択肢 A / B（＋任意補足メモ）、または `reason === "elicitation"` 時はスレッド内 `ElicitationPromptDock` 誘導＋`Skip question` (`decline`) | `supervisor` は事前定義 `optionId` の選択のみ可（自由記述 `responseNote` 付き、`SharedContext` 自動追記、および `hasSecretField` / `untrusted` / `dialog` Elicitation は `full` / `local` 限定。`reason === "elicitation"` のフォーム回答は `ResolveElicitation` で処理し、`ResolveDecision` は `optionId: "decline"` のみ委譲許可） |
| `adopt` | `adoptable === true` 合格完了（通常の後続 `audit` は `ReviewVerdictRecorded` 到達時、Swarm 拡張は §5.4 の統合合格時） / Arena 比較準備完了 | `Merge into <base>` / `Create PR` / `Steer` / `Discard` | `full` / `local` 限定（[remote.ts](../packages/contracts/src/remote.ts#L99-L109) の `CreatePullRequest` / `AdoptArenaWinner` と一致） |
| `repair_exhausted` | 自己修復または `INV-PLN-003` の自動差し戻しの停止 | `Steer worker` / `Escalate` / `Dismiss` | `full` / `local` 限定 |
| `failover` | `QuotaExceededError` Circuit Breaker 作動 | `Continue with <Fallback>` / `Dismiss` | `full` / `local` 限定（`AcceptFailover` と一致） |
| `context_proposal` | Worker `propose_context_update` | `Accept` / `Reject` | `full` / `local` 限定（`ReviewContextProposal` と一致） |

> サーバー側ペイロード認可（`authorizeDecisionResolution`）: `@anyprojects/contracts` の `REMOTE_COMMAND_ACCESS.ResolveDecision` では `"supervisor"` からの呼び出しを受け付けつつ、サーバー実行時にクライアント申告値ではなくサーバー上の `Decision` および紐づく `VerificationRun` / `ExecutionPlan` から決定論的に導出した `(authContext.scope, decision.kind, serverDerivedSandboxMode, hasCustomNote, hasExtraCommands)` を照合する。`serverDerivedSandboxMode === "human_approved_unsandboxed"` を含め、上記表で `full` / `local` 限定に分類されるすべての操作を `supervisor` トークンが要求した場合は、既存契約（[remote.ts](../packages/contracts/src/remote.ts#L24)）の `REMOTE_SCOPE_FORBIDDEN`（`REMOTE_SCOPE_FORBIDDEN_ERROR_CODE`）で拒否する。これにより `supervisor` 端末からホスト直接実行承認・自由テキスト注入（実質的な `SendPrompt`）・`SharedContext` 改変への権限昇格を完全に防ぐ。

すべての `Decision` レコードは以下の6要素を必須とする。
1. `question`: 1文（80文字以内目安）の明確な問い
2. `options`: `readonly DecisionOption[]`（各選択肢の結果要約とリスクレベル）
3. `recommendedOptionId`: `string | null`（`untrusted` 要求では常に `null`）
4. `evidence`: 関連する `VerificationRun`・`ReviewVerdict`・変更規模への不変参照
5. `blockingScope`: `{ blockedThreadIds: readonly string[]; blockedNodeIds: readonly string[]; continuingCount: number; impactSummary: string }`
6. `defaultOnIdle`: `"hold_blocked_continue_others"`（回答待ちの間もブロック対象外の Worker は停止させない）

### 4.2 決定論的バッチ集約と質問圧縮プロトコル（Phase 7.5）

1. Coordinator がアイドルなら、trusted の質問、起動失敗、ExecutionPlan の依存解除・最終完了は先着から500ms以内に配送する。通常の trusted 完了通知だけが実行中の兄弟実装 Worker を最古の受信から最大10秒待ち、最後の兄弟停止時に即配送する。単独なら500msとし、どちらの窓も延長しない。起動失敗は由来の信頼状態を保ち、失敗種別・終了コード・Worker ID のみを通知する。緊急の権限要求は遅延させない。
2. 重複質問の集約と原子的回答伝播: Coordinator は複数 Worker からの質問を `escalate_decision` MCP ツールで1枚の `Decision(kind: "question", blockedThreadIds: [...])` に統合できる。`ResolveDecision` 実行時、全対象 Worker へ確定選択肢プリアンブルを注入して再開し、`full` / `local` 権限かつ `recordToDecisionsDoc: true` の場合のみ `SharedContext.decisions` に追記する。

---

## 5. 静的 Execution Plan とマルチエンジン・ガードレール付き Swarm

人間向けの依頼台帳には `WorkRequest`、実行単位には `ExecutionPlan` を使う。独立した `Swarm` 集約は設けない。PR-1 の実装対象は通常の監査の差し戻しと再監査である。以下の Swarm 拡張は承認済みの仕様であり、自動監査と有界差し戻しは PR-2、スコープ検査と自動統合は PR-3、`hold` と進捗表示は PR-4 で導入する。

### 5.1 構造制約（「デバッグ不要・デッドロック不能な浅いプラン」の強制）

Coordinator が発行できる `ExecutionPlan` は、人間が一目で把握でき TLA+ で全状態検査可能な **浅い静的プラン** に制限する。`decide()` は `submit_plan` / `propose_plan_patch` 時に以下を機械検証し、1つでも違反すれば即拒否する。

* 検証可能 Git リポジトリ限定＆`contract` コマンド存在検査（デッドロック防止）: プラン内の全ノードは `repoId !== null` かつ有効な `VerificationSpec`（`commands.length > 0`）が設定済みの接続中 Git リポジトリを対象としなければならない。Non-Git Workspace や `VerificationSpec` 未設定リポジトリを含む場合は `PLAN_REQUIRES_VERIFIABLE_REPO` で拒否する。さらにテンプレート種別（`custom` を含む）にかかわらず、`stage === "contract"` のノードを1件でも含むプランでは、対象リポジトリの `VerificationSpec` に `stages` が `"contract"` を含むコマンドが1件以上定義されていなければ `CONTRACT_STAGE_REQUIRES_VERIFICATION_COMMAND` で登録・パッチを即拒否する。
* Coordinator が記述するノードは `1 <= nodes.length <= 8`（`MAX_PLAN_NODES = 8`）とする。合成後も最長依存パスは `MAX_PLAN_DEPTH = 3` を超えない。
* Swarm 拡張では最大6件の並列 `implement` シャードを扱う。`implement` に `review?: { maxRounds?: number }` を指定すると、サーバーはそのノードだけを親とする `audit` を1件ずつ決定論的に合成する。`maxRounds` は既定2回、上限3回とする。手動 `audit` は記述枠に数え、合成分は最大6件、合計は最大14件とする。例えば先行 `contract` 1件とレビュー付き `implement` 6件なら、記述は7件、合成後は13件となる。
* Swarm 拡張では登録・パッチ時に並列 `implement` 間の `scopeHints` の重複を拒否する。各シャードの検証完了時にも実際の変更パスを宣言と照合する。範囲外の変更があれば自動差し戻しも統合も行わず停止する。
* 非巡回（DAG）・単階層・単一リポジトリ＆単一先行チェックポイント継承（Phase 7.5 制約）
  * Worker ノードからの再帰的サブプラン生成は不可。
  * Cross-Repo 連動プラン（Phase 8 `AC-802`）および多段ツリー合成（Phase 8 `AC-801`）導入前の Phase 7.5 では、同一プラン内の全ノード（または `dependsOn` で結ばれる全連結成分）は同一の `repoId` を共有し、かつ各ノードが `dependsOn` に指定できる先行ノードは最大1件とする（異なる `repoId` 間の `dependsOn` は `CROSS_REPO_DEPENDENCY_UNSUPPORTED_IN_V1` で拒否）。
* ステージ種別（`PlanNodeStage`）と完了バリア条件
  1. `contract`（任意・先頭段）: 共有型・インターフェース・先行テスト定義を作成して編集コミット／チェックポイントを生成する Worker。完了バリアは `VerificationRun(status === "passed", requestedScope IN ("contract_partial", "full_adoptable"))`。
  2. `implement`（中核段・並列 Fan-out 可）: 先行 `contract` の検証済みチェックポイント（先行なしならリポジトリの `baseBranch`）から分岐して実装する Worker。完了バリアは `VerificationRun(status === "passed", adoptable === true)`。
  3. `audit`（任意・終端段） 先行 `implement` の全 `authorFamilies` と異なるモデルファミリーの読み取り専用 `review` Worker が、単親では `mergedTreeHash`、Phase 8 の手動 fan-in では合格した `IntegrationTrain` の `combinedTreeHash` を監査する。対象ツリーの `approve` でのみ `verified` に進む。

### 5.2 組み込みプランテンプレートと職務分離（Goodhart の構造的解消）

1. `parallel_implement`: 複数 `implement` ノード並列 → 各ノードの `adoptable === true` Evidence 合格。
2. `contract_separated`（職務分離テンプレート）
   * Step 1 (`contract`): エンジン A（例: Claude Fable）がインターフェースとテストケースのみを先行作成。`stages` に `"contract"` を含む検証コマンド（型検査・lint 等。該当コマンドが未指定のリポジトリでは `contract_separated` 登録を拒否）の Pass と 1段 `merge-tree` クリーン合成を確認する。さらに `base..contractCheckpoint` で追加・変更されたテストファイル（`testFileGlobs` 一致）の明示パス集合を `locked_test_paths_json` としてノードに不変記録し、追加・変更されたテストファイルが 0 件だった場合はバリアを開かず `Decision` で人間に確認を求める。後続起動後は当該 `contract` ノードの `checkpointRef` と `locked_test_paths_json` を凍結し、再検証・修復の対象外とする。
   * Step 2 (`implement`): Step 1 の凍結チェックポイントから分岐し、エンジン B（例: OpenAI Codex）が実装を担当。`lockUpstreamTests: true` により Step 1 の `locked_test_paths_json` に含まれるファイルの変更・削除・リネームを1件でも検知した場合は `upstreamLockedTestsTouched = true` として即 `failed` とし、全 `verifyCommands`（新規テスト含む）の `adoptable === true` 合格を要求する。
   * Step 3 (`audit`): エンジン C（例: Gemini Carbon）が Step 2 の `mergedTreeHash` を独立監査し、`submit_review` を記録する。

### 5.3 権限エンベロープ（`PermissionEnvelope`）の1回承認

macOS の `request_privileged_command` は毎回人が判断する。`PermissionEnvelope`、`extraAllowedCommands`、自動許可モード、Compare、一括許可・一括拒否では解決できない。既存の ACP `Permission.privileged` に対する一括拒否の扱いは変わらない。許可した root コマンドは作業領域外にも影響し得る。入力の再照合だけで実行時までの不変性は保証できない。

* エンベロープの構成要素
  * `allowedRepoIds`: 対象リポジトリ集合
  * `allowWorktreeMutations`: 各 Worker の割り当て Worktree 内に閉じたファイル編集の許可（`true`）
  * `allowedVerificationSpecHashes`: 自動実行を許可する各リポジトリの現在 `specHash`
  * `extraAllowedCommands`: Worktree 内で追加許可する構造化コマンド規則 `readonly { executable: string; argsPrefix: readonly string[] }[]`（`local` / `full` 承認時のみ設定可）
* 厳格なトークン照合規則（シェル注入・切り詰め迂回の防止）
  * `extraAllowedCommands` の照合には 500文字で切り詰められた表示用 `inputSummary`（[session-manager.ts](../apps/server/src/runtime/session-manager.ts#L435-L446)）を決して使用せず、ACP `request_permission` の切り詰め前の生入力（`rawInput`）を使用する。
  * 入力が単一コマンド実行として厳密にトークン分解でき、シェル複合・展開メタ文字（`;`, `&`, `|`, `` ` ``, `$(`, `>`, `<`, `\n`, `\r`）を一切含まず、`executable` 完全一致かつ引数配列の先頭要素群が `argsPrefix` とトークン単位で完全一致する場合のみ自動通過とする。解析不能な入力やメタ文字を含む入力は必ずエンベロープ外と判定し、個別の `Decision(kind: "permission")` へ回す。
* 動作と権限境界
  * 人間が `Decision(kind: "plan_approval")` を1回承認すると、そのプランに属する `trusted` ノードのエンベロープ内操作は自動通過し、エンベロープ逸脱操作のみが個別 `Decision(kind: "permission")` として浮上する。
  * `untrusted` トリガー起因のターンからは `PermissionEnvelope` による自動通過を一切有効化せず、個別の承認を必須とする。

### 5.4 Verified Barrier スケジューリングと 4点サマリ UI

* Pure Orchestrator 主導のステージ別起動元解決と自動進行
  先行ノードが §5.1 のステージ別完了バリアを満たした時点で、`decide()` は Coordinator LLM ターンを消費せず、後続ノードのステージに応じて以下の `fromCommit` で Worktree と `START_TURN` Outbox を直接発行する。
  * `contract` ノード（先行依存なし）: リポジトリの `baseBranch` 現在 SHA。
  * `implement` ノード: 先行 `contract` ノードがある場合はその検証合格した `checkpointRef` コミット SHA、先行依存がない場合は `baseBranch` 現在 SHA。
  * `audit` ノードは単親なら `adoptable === true` の `VerificationRun` が生成した `mergedTreeHash`、fan-in なら合格した `IntegrationTrain` の `combinedTreeHash` に対応する合成コミット SHA を使う。採用候補のツリーを detached の読み取り専用 Worktree に展開する。
  * 障害や検証拒否で親プランも `blocked` に遷移した場合、人間が対応する `Decision` で再検証・修復再開を選んだときにノードは `verifying`（または `running`）へ復帰し、親プランは `running` へ復帰する（`execution_plans.status` は `verifying` を持たず、配下ノードが `running` または `verifying` の間は `running` を維持する）。破棄を選んだときは `cancelled` へ終端遷移する。
* UI の4点サマリ原則: 画面には複雑な DAG 図を常時出さず、① Goal（目的1行）、② Progress（現在ステージ & `Verified X / Y`）、③ Blockers（停止理由または自律稼働中表示）、④ Next Decision（最優先判断1件）の4点のみを常時表示する（グラフは `Inspect plan` 展開時のみ）。

#### 通常の監査での差し戻しと再開

1. `ReviewVerdictRecorded(verdict === "request_changes")` で当該 `audit` を `blocked` にする。監査 Worker の完了後もこの状態を保つ。差し戻し済みの Worker や交代した旧 Worker からの遅延判定は拒否する。並行シャードを止めず、親 Plan は `running` を維持する。`completed` からの差し戻しは §2.2 の未決期間に限る。
2. 人間が `Steer implement worker`（`ResolveDecision` の `steer`）または `SendPrompt` で上流の `implement` に修正を指示し、当該ノードを `running` に戻す。`steer` を選択した場合はその場で判断を解決し、直接の `SendPrompt` では未決の判断に修正指示だけを残す。修正で `headTreeHash` が変わったチェックポイントの `VerificationRecorded(adoptable: true)` で旧ツリーの未決 `adopt` を `superseded` にする。fan-in では全親の検証合格を待ち、修正したメンバーを含む `IntegrationTrain` を再実行する。
3. 単親の再検証または fan-in の統合検証に合格したら、新しい合成コミットから `audit` を自動起動して `running` に戻す。`maxConcurrentWorkers` の上限では `ready` で待ち、枠が空き次第起動する。新しい対象への `approve` で `audit` は `verified` になり、全有効ノードが検証済みで検証中の処理がなければ Plan は `completed` になる。

障害や中断による `blocked` は差し戻し待ちと区別する。現在の監査 Worker が対象ツリーを差し戻していなければ、人間が `SendPrompt` または `ResolveDecision` で同じ Worker を再開すると `audit` は `running` に戻り、そのツリーへの `approve` を受け付ける。最後の障害が解消した時点で、差し戻し待ちの `audit` が残っていても親 Plan は `running` に戻る。

#### Swarm 拡張の自動差し戻しと停止条件（`INV-PLN-003`）

独立監査が `request_changes` を返すたびに、却下した `headTreeHash` を当該ループの `rejectedHeadTreeHashes[]` に記録する。次の差し戻しを予約できる場合だけ `reviewRepairRemaining` を1減らし、担当 Worker の修正、機械再検証、独立再監査の順に進める。次のいずれかに該当したら直ちに当該処理を `blocked` にし、`Decision(kind: "repair_exhausted")` を1件だけ発行する。

1. 修正後の `headTreeHash` が `rejectedHeadTreeHashes[]` のいずれかと一致する。同じツリーの再提出と `A -> B -> A` の振動を含む。
2. スレッドまたはターンが `untrusted` になった、`verificationSurfaceGlobs` に一致する変更があった（`INV-EVD-004`）、または先行ノードがロックしたテストを改変した。
3. 異なるモデルファミリーの独立レビュアーを確保できない（`NO_INDEPENDENT_REVIEWER` または `independence !== "independent"`）。
4. 差し戻しが必要な時点で `reviewRepairRemaining === 0` である。
5. デーモン再起動や人間による中断で `TurnInterrupted` が発生した、または回復不能な `TurnFailed` が発生した。中断したターンは自動再送しない。Plan の保留はこの停止条件に含めない。

ローカル `baseSha` だけが進み、シャードの `headTreeHash` が不変で、新しい `baseSha` での `git merge-tree` と検証コマンドがすべて合格した場合に限り、既存の独立 `approve` を引き継ぐ。最大6シャードの LLM 再監査を避けつつ、採用には新しい合成ツリーの検証結果を使う。

#### Swarm 拡張の統合、通知、人間による保留

* 自動処理中の中間完了や差し戻しは Plan と Evidence のイベント履歴にだけ記録する。`coordinator_inbox` に積まず、OS/Push 通知とシャード別の中間 `adopt` を抑止する。統合完了または停止時に限り、同じ `decide()` 内で終端通知と該当する `Decision` を発行する。
* 全シャードが独立 `approve` と `full_adoptable` 合格の両方を得たら、チェックポイント群を固定し、`IntegrationTrain` で1段ずつ `merge-tree` と機械検証を自動実行する。統合用の LLM 監査は追加しない。全段合格後に人間向けの最終 `adopt` を1件だけ発行する。
* ローカルまたは E2EE・直接接続の `full` 接続から `SetExecutionPlanHold` で Plan を保留できる。実行中のターン、検証、`IntegrationTrain` は最後まで処理し、結果を記録する。保留中は新規ノードの起動、修正ターンの送信、手動・自動の統合キューへの追加を待つ。完了・取消時は保留を解除する。
* 保留中は別シャードが停止していても、機械修復の対象となる検証 ID を保存する。人間が修正を始めた場合や後続の検証がある場合は、古い予約だけを解除する。Plan が再び稼働可能になり、保留が解除されて空き枠ができたら、対象と §3 の条件を再確認する。条件を満たせば一度だけ送信し、その時点で回数を消費する。条件から外れた場合は `repair_exhausted` で停止する。
* 停止条件に該当しない差し戻しは、保留中も1回分を予約し、親を `ready`、合成監査を `pending`、Plan を `running` に保つ。権限や判断、返信の待ちと失敗の表示を優先する。それ以外は処理中の依頼を `running` とし、静止して他の判断待ちがなければ `waiting_on_user`（`held`）にする。稼働中の Plan がある依頼は閉じられない。`hold: false` で待機ノードの起動と全監査合格後の自動統合を同じ `decide()` 内で再評価する。

---

## 6. データモデル・イベント・MCP・WebSocket 契約

### 6.1 SQLite スキーマ拡張と既存 DB マイグレーション（`main.db` DDL）

#### `turns` テーブル再構築マイグレーション規約
既存 `turns.trigger_kind` には SQLite の列挙 `CHECK` 制約（[schema.ts](../apps/server/src/db/schema.ts#L156)）が存在し `ALTER TABLE` では更新できないため、起動時マイグレーション（[chat-migration.ts](../apps/server/src/db/chat-migration.ts) と同方式）で以下を実行する。
1. `PRAGMA foreign_keys = OFF` の下でトランザクションを開始。
2. `trigger_kind IN ('user', 'inbox', 'handover', 'subscription', 'finish_nudge', 'verification_repair', 'coordinator_steer')` を持つ `turns_v7` を作成し、既存全行をコピーして `DROP TABLE turns` → `ALTER TABLE turns_v7 RENAME TO turns` → インデックス再作成を実行。
3. `PRAGMA foreign_key_check` が 0 件であることを検証してからコミットし、`PRAGMA foreign_keys = ON` に戻す。

#### 新規列・新規テーブル DDL

```sql
-- 既存テーブル列追加（冪等マイグレーション）
ALTER TABLE projects ADD COLUMN auto_repair_enabled INTEGER NOT NULL DEFAULT 0;
ALTER TABLE projects ADD COLUMN max_repair_attempts INTEGER NOT NULL DEFAULT 2
  CHECK (max_repair_attempts BETWEEN 1 AND 3);
ALTER TABLE threads ADD COLUMN repair_attempts_since_user INTEGER NOT NULL DEFAULT 0;
ALTER TABLE threads ADD COLUMN pending_verification_turn_id TEXT;
ALTER TABLE threads ADD COLUMN plan_id TEXT;
ALTER TABLE threads ADD COLUMN plan_node_id TEXT;

-- 9. Phase 7: Repository Verification Specs & Immutable Evidence Ledger
CREATE TABLE repository_verification_specs (
  repo_id TEXT PRIMARY KEY REFERENCES project_repositories(id),
  project_id TEXT NOT NULL REFERENCES projects(id),
  commands_json TEXT NOT NULL DEFAULT '[]',
  surface_globs_json TEXT NOT NULL,
  test_globs_json TEXT NOT NULL,
  spec_hash TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE verification_runs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  repo_id TEXT NOT NULL REFERENCES project_repositories(id),
  thread_id TEXT NOT NULL REFERENCES threads(id),
  turn_id TEXT REFERENCES turns(id),
  checkpoint_ref TEXT NOT NULL,
  base_ref TEXT, -- 'refs/heads/<branch>' or 'refs/remotes/<remote>/<branch>'
  base_sha TEXT, -- NULL while status = 'queued' (resolved by VerificationStarted before Git merge-tree)
  head_tree_hash TEXT, -- NULL while status = 'queued'
  merged_tree_hash TEXT, -- NULL until clean merge-tree succeeds
  verified_commit_sha TEXT, -- Pinned at refs/anyprojects/verified/<threadId>/<runId> to prevent git gc
  spec_hash TEXT NOT NULL,
  requested_scope TEXT NOT NULL CHECK (requested_scope IN ('contract_partial', 'full_adoptable')),
  adoptable INTEGER NOT NULL DEFAULT 0 CHECK (adoptable IN (0, 1)),
  executed_command_ids_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL CHECK (status IN (
    'queued', 'awaiting_approval', 'running', 'passed', 'failed', 'rejected', 'unmergeable', 'error', 'interrupted'
  )),
  failure_kind TEXT CHECK (failure_kind IN ('command_exit', 'timeout', 'signal', 'locked_tests_touched')),
  exit_code INTEGER,
  failed_command_id TEXT,
  error_kind TEXT,
  log_blob_sha256 TEXT REFERENCES blobs(sha256),
  log_digest TEXT,
  surface_touched INTEGER NOT NULL DEFAULT 0,
  upstream_locked_tests_touched INTEGER NOT NULL DEFAULT 0,
  touched_surface_paths_json TEXT NOT NULL DEFAULT '[]',
  test_delta_json TEXT NOT NULL DEFAULT '{}',
  conflicting_files_json TEXT NOT NULL DEFAULT '[]',
  sandbox_mode TEXT CHECK (sandbox_mode IN ('os_sandbox', 'human_approved_unsandboxed')),
  env_fingerprint TEXT,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  CHECK (
    status NOT IN ('passed', 'failed', 'unmergeable')
    OR (base_sha IS NOT NULL AND head_tree_hash IS NOT NULL)
  ),
  CHECK (
    adoptable = 0
    OR (status = 'passed' AND requested_scope = 'full_adoptable' AND merged_tree_hash IS NOT NULL AND upstream_locked_tests_touched = 0)
  )
);
CREATE INDEX idx_verification_runs_thread ON verification_runs(thread_id, started_at DESC);
CREATE INDEX idx_verification_runs_tree ON verification_runs(repo_id, merged_tree_hash, spec_hash, adoptable);

CREATE TABLE review_verdicts (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  repo_id TEXT REFERENCES project_repositories(id),
  reviewer_thread_id TEXT NOT NULL REFERENCES threads(id),
  target_thread_id TEXT NOT NULL REFERENCES threads(id),
  target_tree_hash TEXT NOT NULL,
  verdict TEXT NOT NULL CHECK (verdict IN ('approve', 'request_changes', 'comment')),
  independence TEXT NOT NULL CHECK (independence IN ('independent', 'degraded')),
  reviewer_family TEXT NOT NULL,
  summary TEXT NOT NULL,
  findings_json TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_review_verdicts_target ON review_verdicts(target_thread_id, target_tree_hash);

-- 10. Phase 7 / 7.5: Unified Decision Queue (@chats NULL project_id 対応) & Static Execution Plans
CREATE TABLE decisions (
  id TEXT PRIMARY KEY,
  project_id TEXT REFERENCES projects(id), -- NULL when scope is @chats (unfiled chat)
  thread_id TEXT REFERENCES threads(id),
  kind TEXT NOT NULL CHECK (kind IN (
    'plan_approval', 'permission', 'question', 'adopt',
    'repair_exhausted', 'failover', 'context_proposal'
  )),
  status TEXT NOT NULL CHECK (status IN ('pending', 'resolved', 'superseded', 'expired')),
  trust_level TEXT NOT NULL DEFAULT 'trusted' CHECK (trust_level IN ('trusted', 'untrusted')),
  source_ref_id TEXT NOT NULL, -- permissionId / verificationRunId / threadId / arenaId / planId / proposalId
  question TEXT NOT NULL,
  options_json TEXT NOT NULL,
  recommended_option_id TEXT,
  evidence_json TEXT,
  blocking_scope_json TEXT NOT NULL,
  default_on_idle TEXT NOT NULL DEFAULT 'hold_blocked_continue_others',
  chosen_option_id TEXT,
  response_note TEXT,
  created_at INTEGER NOT NULL,
  resolved_at INTEGER,
  CHECK (project_id IS NOT NULL OR (kind = 'permission' AND thread_id IS NOT NULL))
);
CREATE INDEX idx_decisions_project_pending ON decisions(project_id, status, created_at);
CREATE INDEX idx_decisions_thread_pending ON decisions(thread_id, status, created_at);

CREATE TABLE execution_plans (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  coordinator_thread_id TEXT NOT NULL REFERENCES threads(id),
  title TEXT NOT NULL,
  goal TEXT NOT NULL,
  template TEXT NOT NULL CHECK (template IN ('custom', 'parallel_implement', 'contract_separated')),
  status TEXT NOT NULL CHECK (status IN (
    'awaiting_approval', 'running', 'blocked', 'completed', 'cancelled'
  )),
  permission_envelope_json TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE execution_plan_nodes (
  plan_id TEXT NOT NULL REFERENCES execution_plans(id),
  node_id TEXT NOT NULL,
  stage TEXT NOT NULL CHECK (stage IN ('contract', 'implement', 'audit')),
  title TEXT NOT NULL,
  prompt TEXT NOT NULL,
  repo_id TEXT NOT NULL REFERENCES project_repositories(id),
  depends_on_json TEXT NOT NULL DEFAULT '[]',
  scope_hints_json TEXT NOT NULL DEFAULT '[]',
  lock_upstream_tests INTEGER NOT NULL DEFAULT 0,
  locked_test_paths_json TEXT NOT NULL DEFAULT '[]',
  requested_slot TEXT,
  assigned_thread_id TEXT REFERENCES threads(id),
  status TEXT NOT NULL CHECK (status IN (
    'pending', 'ready', 'running', 'verifying', 'verified', 'blocked', 'failed', 'cancelled'
  )),
  verified_run_id TEXT REFERENCES verification_runs(id),
  PRIMARY KEY (plan_id, node_id)
);

-- Phase 7 記録専用（Phase 8 の推薦還流の原資）
CREATE TABLE routing_outcomes (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  repo_id TEXT,
  thread_id TEXT NOT NULL REFERENCES threads(id),
  slot TEXT NOT NULL,
  profile_id TEXT NOT NULL,
  engine TEXT NOT NULL,
  family TEXT NOT NULL,
  first_pass_verified INTEGER,
  repair_attempts INTEGER NOT NULL DEFAULT 0,
  final_verified INTEGER,
  adopted INTEGER NOT NULL DEFAULT 0,
  arena_group_id TEXT,
  recorded_at INTEGER NOT NULL,
  -- v24 で追加（02 章「モデルごとの Routing 実績」）
  actual_model TEXT,
  actual_effort TEXT,
  review_reject_count INTEGER NOT NULL DEFAULT 0
);
```

### 6.2 `@anyprojects/contracts` イベント・Outbox・起動時7ステップリカバリ連動

* 新規 AggregateKind: `"verification" | "decision" | "plan"`
* 新規 OutboxEffectType: `RUN_VERIFICATION`（`idempotencyClass: "at-most-once"`）
* 起動時リカバリ（[recovery.ts](../apps/server/src/orchestrator/recovery.ts)）との厳密連動
  * Step 3（清掃）: `<dataDir>` 外の専用検証ルート `<verifyRoot>/<processScopeHash>/*` に残存する一時サンドボックスディレクトリを削除する。
  * Step 4（中断確定）: `turns` の `TurnInterrupted` 確定と併せて、`verification_runs.status IN ('queued', 'awaiting_approval', 'running')` をすべて `VerificationInterrupted` イベントで `interrupted` に確定し、`at-most-once` の `RUN_VERIFICATION` Outbox を `abandoned` に遷移させる。同時に、中断されたターンまたは検証に紐づく `status IN ('running', 'verifying')` の `execution_plan_nodes` と、それを含む `status = 'running'` の `execution_plans` を同一トランザクション内で `blocked` に遷移させ、再開または再検証を選べる `Decision` を発行する。
  * Step 5（未決承認失効）: `permissions` の `PermissionExpired` と同一トランザクション内で、`kind = 'permission'`（ACP 権限要求および中断された `verification_runs` の実行承認要求）の `status = 'pending'` な `decisions` 全件に対して `DecisionInvalidated(reason: "daemon_restart")` を発行し、`status = 'expired'` に遷移させる。これにより解決不能なゴースト承認カードが `Next Decision` に残ることを防ぐ。
* 新規 Domain Events（すべて `eventVersion: 1`）
  * `RepositoryVerificationSpecUpdated` / `RepositoryBaseAdvanced`（ランタイムが採用完了時・定期／要求時の ref 観測から `ObserveRepositoryBase` 内部コマンド経由で記録し、純粋 `decide()` が Git I/O なしで `currentLocalBaseSha` の進行と自動再検証を判定できるようにする）
  * `ManualCheckpointCaptured`
  * `VerificationQueued` / `VerificationStarted` / `VerificationApprovalRequested` / `VerificationRecorded` / `VerificationInterrupted`
  * `ReviewVerdictRecorded`
  * `RepairTurnScheduled` / `RepairLoopHalted`
  * `DecisionUpserted` / `DecisionResolved` / `DecisionInvalidated`
  * `ExecutionPlanSubmitted` / `ExecutionPlanApproved` / `ExecutionPlanNodeUpdated` / `ExecutionPlanPatched`
  * `RoutingOutcomeRecorded`
* 新規 Client Commands
  * `UpdateRepositoryVerificationSpec`（`REMOTE_COMMAND_ACCESS = "full"`）
  * `RunVerification`（`REMOTE_COMMAND_ACCESS = "full"`）
  * `ResolveDecision`（`REMOTE_COMMAND_ACCESS = "supervisor"` ＋ §4.1 の `authorizeDecisionResolution` ペイロード検査必須）

### 6.3 内蔵 MCP 追加ツール仕様（フラット JSON スキーマ準拠）

全4エンジン互換の浅い JSON Object 規約（[03-acp-mcp-protocol-spec.md](./03-acp-mcp-protocol-spec.md#21-接続と認可の仕組み)）を維持し、すべて 2秒以内に非ブロッキング応答する。

| ロール | ツール名 | 主な引数 | 動作 |
| :--- | :--- | :--- | :--- |
| Coordinator | `submit_plan` | `{ title, goal, template?, nodesJson, allowedRepoIds? }` | §5.1 の全制約（検証可能 Git リポ限定・`MAX_PLAN_NODES=8`・単一先行依存・DAG）を検査して登録し、`Decision(kind: "plan_approval")` を発行 |
| Coordinator | `propose_plan_patch` | `{ planId, expectedRevision, reason, addNodesJson?, cancelNodeIds? }` | 実行中プランへの変更差分を `Decision(kind: "plan_approval")` として提案 |
| Coordinator | `escalate_decision` | `{ question, optionsJson, recommendedOptionId?, blockedThreadIds }` | 複数 Worker の重複質問や方針分岐を1枚の構造化 `Decision(kind: "question")` に圧縮して提出 |
| Worker (`role="review"`) | `submit_review` | `{ targetThreadId, targetTreeHash, verdict, summary, findingsJson? }` | 指定 `targetThreadId`・`targetTreeHash` に束縛された構造化レビュー Verdict を記録 |

### 6.4 WebSocket `ProjectionOp` と Web / Mobile Evidence & Decision Card

* 追加 `ProjectionOp`
  * `{ op: "verificationSpec.upserted", spec }`
  * `{ op: "verificationRun.upserted", run }`
  * `{ op: "reviewVerdict.recorded", verdict }`
  * `{ op: "decision.upserted", decision }`
  * `{ op: "plan.upserted", plan, nodes }`
* 1画面 Evidence & Decision Card（Web & Mobile 共通）
  * 1枚のカードに ① 合否・スコープバッジ（`Verified (Full)` / `Contract Verified (Partial — Not Adoptable)` / `Stale` / `Failed` / `Unmergeable` / `Unverifiable`）、② 束縛ハッシュ（`baseSha` + `mergedTreeHash`）、③ テスト差分警告（`Surface Modified` / `Locked Test Touched` / `Tests Deleted` / `Skip Added`）、④ 独立レビュー Verdict、⑤ ブロック範囲と推奨アクションを集約して表示する。
  * Mobile Push 通知ペイロードに `riskLevel` を追加し、フィルタに `decision_requested` と `verification_ready` を追加する。`untrusted`・`verificationSurfaceTouched === true`・`networkMode === "full"`・`!osSandboxAvailable`（`riskLevel` が `"high"` または `"critical"`）のいずれかに該当する `Decision` にはロック画面クイック承認カテゴリを付与せず、[push-client.ts](../apps/mobile/src/push-client.ts#L69-L78) でもブロックする。

---

## 7. 4層形式検証ハーネス拡張計画（`verification/`）

1. Layer 1 (`depgraph`)
   * `VerificationRunner`（子プロセス・OS サンドボックス・Git I/O）が `apps/server/src/orchestrator/` から一切 import されないこと、`@anyprojects/contracts` が外部ランタイム非依存であることを検査する。
2. Layer 2 (`verification/tla/`)：新規2モデル（各 500 状態以内・`NoDeadlock` 有効）
   * `verification-adopt-gate/VerificationAdoptGate.tla`
     * モデル化要素: Turn 状態（`streaming` 中の `finish` claim → `CompleteTurn(endCheckpointRef)` でのみ検証起動）、`requestedScope`（`contract_partial` vs `full_adoptable`）と `adoptable`、検証実行中のユーザー新ターン割込（古い run の遅延完了）、検証後の live worktree 未コミット直接編集（`liveWorktreeTree /= headTree`）、ベース進行、有界自己修復、クラッシュ＆Step 4/5 リカバリ。
     * 検査性質
       * `NoVerificationBeforeTurnComplete`: `turnStatus = "streaming"` 中に `RUN_VERIFICATION` が決して起動しないこと。
       * `NoAdoptWithoutFullFreshMatchingEvidence`: `status = "passed" /\ adoptable = TRUE /\ headTree = liveWorktreeTree /\ base = currentBase /\ spec = currentSpec` 以外でのマージ／PR 採用が到達不能であり、PR 作成後の追加ターン・再検証でも先行ベース更新が消失しないこと。
       * `SupersededVerificationNeverTriggersRepair`: 古い checkpoint に対する遅延失敗結果がアクティブターンや新 checkpoint に対して修復ターンを発火しないこと。
       * `NoGhostPermissionDecisionAfterRecovery`: リカバリ完了後に `expired` Permission を指す `pending` Decision が 0 件であること。
   * `execution-plan-barrier/ExecutionPlanBarrier.tla`
     * 検査性質: `DownstreamNeverStartsBeforeUpstreamStageVerified`、`NonBlockedBranchesContinueDuringDecision`、`RunningOrVerifyingCrashAndRejectionTransitionToBlocked`（`running` 中のクラッシュ・ターン失敗・検証承認拒否・`audit` 実行中および完了後の Base 追従再監査と旧 `adopt` 失効の遷移網羅）、`BlockedNodeRecoversOrCancelsViaDecision`（`blocked` からのノード `verifying` / `running`・プラン `running` 復帰と `cancelled` 遷移）、`AuditRejectWaitsForReverification` と `AuditRestartRequiresVerifiedFix`（通常監査の差し戻し、未修正での Base 追従時の待機、上流修正の再検証後の旧判断失効と再監査）、`CrashOrRejectTransitionValid`（採用判断が未決の間の承認撤回と障害停止の区別）、`NoDeadlock`（検証可能リポ制約により全ノードが終端到達可能）。
3. Layer 3 (`verification/lean/`)：新規 `EvidenceAndDecisionSafety.lean`（`sorry`・カスタム公理ゼロ）
   * `adopt_requires_full_scope_and_live_tree_match`: `canAdopt` 成功から `run.adoptable = true ∧ run.headTreeHash = some liveWorktreeTreeHash ∧ run.mergedTreeHash = some targetTree ∧ ¬isStale run current` を導出する定理。
   * `repair_fuel_strictly_decreasing_and_race_free`: 最新 checkpoint 一致・アクティブターン不在時のみ遷移し、試行燃料が単調減少、同一 `logDigest`・`surfaceTouched`・`untrusted` で即停止する定理。
   * `supervisor_cannot_escalate_via_decision`: `authorizeDecisionResolution` において `scope = .supervisor` が `human_approved_unsandboxed` 検証承認・自由記述注入・`SharedContext` 更新・`adopt`・`extraAllowedCommands` を決して通過させない定理。
   * `static_plan_acyclic_single_parent_and_bounded`: `validateExecutionPlan` 通過プランの非巡回・深さ3以内・ノード8以内・単一先行継承定理。
4. Layer 4 (`verification/bombadil/`)
   * `contract_partial`・`stale`・`failed`・`unmergeable`・`unverifiable` のいずれの状態でも `Adopt` / `Create PR` ボタンが `disabled` であり続けること、およびプラン実行中に4点サマリが常に描画されることを Chromium 上で検査する。

---

## 8. 段階的実装ロードマップ・受入基準・既存コード接続マップ

### 8.1 フェーズ構成と受入基準（Acceptance Criteria）

#### Phase 7：Evidence Plane + 有界自己修復 + `Decision` 型基盤（「1つの成果を信頼して1タップ採用できる」）
* `AC-701`（Turn 完了境界発火と証拠束縛による採用制限）: `finish(done)` 呼出時点では検証が走らず `CompleteTurn(endCheckpointRef)` 確定後にのみ検証が起動する。テスト失敗のまま `finish(done)` した Worker や `contract_partial` のみのツリーでは、マージおよび PR 作成が拒否される。
* `AC-702`（Live Worktree 再計算・Stale 失効・`updateInstead` 原子的採用・PR 不可視 Head・Base 自動追従）: 検証合格後に Worktree のファイルを1文字でも未コミット編集するか、`baseBranch` が進行するか、`VerificationSpec` が変わると即座に採用が拒否される。チェックアウト中の `<baseBranch>` への採用で作業ツリーと index が逆差分なく原子的に同期され、クラッシュ再試行時も `adoptionReceipt` で冪等復旧し、他の待機中・再検証実行中の `trusted` 候補も新 `baseSha` へ漏れなく自動追従する。PR 作成時はローカル Worker ブランチ ref を動かさず `refs/anyprojects/pr-heads/<threadId>` 経由で検証済みツリーのみを push し、「base 進行 → PR 作成 → 追加ターン → 再検証」で base 側の変更が消失しない。
* `AC-703`（OS サンドボックス隔離・モノレポ検証面ガード・人間限定リセット自己修復）: 検証プロセスが `sandbox-exec`（既定 `networkMode: "loopback"` での外部通信遮断＋デーモン全待受ポートへの outbound 拒否、`networkMode: "none"` 指定時のループバック含む全ネットワーク遮断、デーモンローカル WS `0600` トークン保護、隔離 `HOME`、`<dataDir>` 物理分離遮断）と独立ワークスペース依存解決の下で実行され、サンドボックス内からデーモン WS へ接続できない。子パッケージ `apps/*/package.json` や `vite.config.*` の改変でも `verificationSurfaceTouched = true` で停止し、Git 等の基盤エラー（`status = 'error'`）や遅延失敗結果では修復が誤って起動せず、Coordinator の `steer_worker` では修復上限カウンタがリセットされない。
* `AC-704`（`@chats` 互換・Remote `supervisor` 境界・プロキシ `localToken` 非昇格・再起動失効）: 未所属チャット `@chats` の権限要求も `decisions` に保存・解決でき、再起動時は失効 `Permission` と同時に `expired` になる。`supervisor` トークンからの `human_approved_unsandboxed` 検証承認・自由記述付き `question` 回答・`adopt` 解決が `REMOTE_SCOPE_FORBIDDEN` で拒否され、プロキシヘッダ付き接続で有効な `localToken` を提示しても `local` に昇格せず `remote` として扱われる。
* `AC-705`（旧 DB マイグレーション & 4層形式検証）: Phase 6 スキーマの既存 `main.db` から `turns` 再構築マイグレーションが外部キー違反ゼロで完了し、`VerificationAdoptGate.tla`・`EvidenceAndDecisionSafety.lean`・Bombadil 仕様を含む `pnpm check` が警告ゼロで通過する。

#### Phase 7.5：Decision Compression Inbox + 静的 Execution Plan v1（「途中の進行管理と細切れ割り込みから解放される」）
* `AC-751`（質問圧縮と回答伝播）: 並列 Worker 2体が同一の仕様未決事項で `needs_input` になった際、`escalate_decision` により1枚の `Decision` カードに集約され、人間の1回の選択で両 Worker が再開しブロック外の他 Worker は停止せず完走する。
* `AC-752`（静的プラン・権限エンベロープ・Verified Barrier）: `contract_separated` テンプレートの3ノードプランで、検証未設定リポや複数先行依存は登録時に拒否され、有効なプランは1回承認でエンベロープ内操作が割り込みゼロで進行し、Step 1 (`contract_partial`) → Step 2 (`full_adoptable`, `lockUpstreamTests` 保護) → Step 3 (`audit`) が Coordinator ターン消費なしで自律進行する。
* `AC-753`（4点サマリ UI & TLA+ バリア検証）: Web / Mobile 双方でプラン進行中が4点サマリ（Goal / Progress / Blockers / Next Decision）のみで把握でき、`ExecutionPlanBarrier.tla` を含む `pnpm check` が警告ゼロで通過する。

#### Phase 8：Verified Fan-in 拡張（「複数成果物の統合と経験的最適化」）
* `AC-801`（Ephemeral Integration Train & プラン複数依存 Fan-in 解禁）: 同一リポジトリで個別 `full_adoptable` 合格済みの複数 Worker チェックポイントを `git merge-tree` で多段合成し、合成ツリーに対して再度 `full_adoptable` 検証が合格したときのみ統合 PR / 一括マージおよび複数依存 `audit` ノードを解禁する。
* `AC-802`（Cross-Repo 連動プラン）: `ExecutionPlan` ノードの複数 `repoId` 指定により、API リポの `contract` 合格をバリアとして Web / API 両リポの `implement` を並列実行し、連動 PR セットを生成する。
* `AC-803`（Outcome-fed Routing 推薦）: 十分な標本数が蓄積されたスロットに対して、`routing_outcomes` から交絡を分離した実績スコアを算出し、人間承認付きのプリセット推薦として提示する。
  * Project Settings は、スロットごとに直近 50 件の実績を、プロファイルと実際に動いたモデルの世代別に表示する。検証 1 回を 1 件とし、修復後の再検証も数える。`firstPassRate`、`passRate`、`cleanReviewRate` の分母は `finalVerified` が確定した件数で、未確定だけなら `null` にする。初回以外の検証は `firstPassVerified` が `null` なので、初回合格には数えない。`cleanReviewRate` は `request_changes` が記録されていない割合で、レビューを受けたことは示さない。
  * 推薦の計算に使う世代を `isCurrentGeneration` とし、画面では「現行世代」と「旧世代」に分ける。判定には直近 50 件より前の実績も使う。
* `AC-804`（Red→Green バグ再現証明 & Non-Git マニフェスト整合）: バグ修正タスクで「同一再現テストが `baseSha` で Fail し `mergedTreeHash` で Pass した」ことを刻む Red→Green 証拠種別、および Non-Git Workspace 専用の別ラベル（SHA-256 マニフェスト束縛）検証を追加する。

#### Phase 9：Media Artifact 基盤（「生成メディア・Playwright 失敗録画・リモート閲覧を一気通貫で確認できる」）
* `AC-901`（Phase 9A：単一 `fd` Harvester・CAS クォータ/GC・検証メディア原子記録）: シンボリックリンク差し替え・ハードリンク（`nlink > 1`）・ディレクトリ脱出・偽装拡張子が `openVerifiedArtifact` + Magic Byte 検査で拒否され、検証前にコミットされた画像は `INV-MED-002` マニフェスト比較で除外され、Playwright 失敗録画が `<sandboxDir>` 削除後も `VerificationRecorded` と同一トランザクションで再生可能に残る。5 GiB クォータ超過時は Lease / 配信中ファイルを保護したまま `MediaArtifactsEvicted` で安全に退避される。
* `AC-902`（Phase 9A：トランスポート強制分離・Direct HTTP `Range`・Web 3画面統合）: `deliveryTransport === "e2ee"` 接続からの `media.issueTicket` がサーバー側で `FORBIDDEN` 拒否され、プロキシヘッダ付き接続での `local` チケット利用も拒否される。ローカル（Electron `file://` 含む）および直接リモート接続では `/media/:id` が `206 Partial Content` でシーク再生でき、端末失効・Archive/Trash 移動・デーモン終了時に進行中ストリームが即時切断される。Timeline・EvidenceCard・DiffViewer（Git Blob OID 固定 Before/After）で表示でき、`untrusted` メディアは明示クリックまで通信ゼロを維持する。
* `AC-903`（Phase 9B：Mobile E2EE 32 KiB チャンク配信 & RAM-only 破棄）: `ap-e2ee-v1` 上の `32 KiB` チャンク転送が `64 KiB` バックプレッシャー閾値と協調して会話ストリームを阻害せず、LAN ⇄ Tunnel 経路切替時も取得済み `byteOffset` から再開して `sha256` 一致後に再生でき、ホスト切替・端末失効・バックグラウンド遷移で全 `Blob URL` が即時 `revokeObjectURL` される。
* `AC-904`（Phase 9C：OS サンドボックス隔離 `ffmpeg` WebM→MP4 変換）: iOS クライアントからの WebM 再生要求時に、ネットワーク遮断・`<dataDir>` / `$HOME` 読取禁止の専用 `sandbox-exec` + `process-shim` 下で単一入力ファイルのみを H.264 MP4 へ single-flight 変換キャッシュでき、`ffmpeg` 未導入環境ではエラーなく `transcode_unavailable` 案内へフォールバックする。

### 8.2 既存コードベースへの接続マップ

| 変更領域 | 接続先ファイル | 主な変更内容 |
| :--- | :--- | :--- |
| Contracts & Remote Scope | [domain.ts](../packages/contracts/src/domain.ts), [commands.ts](../packages/contracts/src/commands.ts), [events.ts](../packages/contracts/src/events.ts), [protocol.ts](../packages/contracts/src/protocol.ts), [remote.ts](../packages/contracts/src/remote.ts) | `VerificationSpec` / `VerificationRun` (`requestedScope` & `adoptable`) / `Decision` / `ExecutionPlan` 型、`REMOTE_COMMAND_ACCESS` と `authorizeDecisionResolution` 追加 |
| Pure Orchestrator & Recovery | [state-machine.ts](../apps/server/src/orchestrator/state-machine.ts), [recovery.ts](../apps/server/src/orchestrator/recovery.ts) | `RecordWorkerFinished` の `pendingVerificationTurnId` 記録、`CompleteTurn` からの `RUN_VERIFICATION` 発行、遅延 run レース遮断、Base 進行時の自動再検証、Step 3/4/5 リカバリ失効連動 |
| SQLite Schema & Migration | [schema.ts](../apps/server/src/db/schema.ts), [chat-migration.ts](../apps/server/src/db/chat-migration.ts), [main-db.ts](../apps/server/src/db/main-db.ts), [event-sink.ts](../apps/server/src/db/event-sink.ts) | `turns` CHECK 制約再構築マイグレーション、`@chats` NULL `project_id` 対応 `decisions` 含む新規7テーブルと原子的プロジェクション更新 |
| Git, PR & Sandbox Verification | [checkpoint.ts](../apps/server/src/git/checkpoint.ts), [worktree.ts](../apps/server/src/git/worktree.ts), [pr.ts](../apps/server/src/git/pr.ts), `apps/server/src/verification/runner.ts`（新設） | 1段 `git merge-tree`（`exit 0/1/>1` 分離）、live worktree ツリー再計算、Write-Ahead レシート + `updateInstead` 原子的 CAS 採用、PR 自動未コミット取り込み廃止、`sandbox-exec` + `process-shim` 隔離実行 |
| MCP Catalog & Server | [mcp-catalog.ts](../apps/mcp-bridge/src/mcp-catalog.ts), [uds-mcp-server.ts](../apps/server/src/mcp/uds-mcp-server.ts) | `submit_plan`, `propose_plan_patch`, `escalate_decision`, `submit_review` の追加とロール認可 |
| Prompt Composer | [composer.ts](../apps/server/src/prompt/composer.ts) | `verification_repair` プリアンブルおよび `Decision` 解決伝播プリアンブルの純粋合成 |
| Local WS Auth & Transport | [remote-auth.ts](../apps/server/src/ws/remote-auth.ts), [gateway.ts](../apps/server/src/ws/gateway.ts), [preload.ts](../apps/desktop/src/preload.ts), [ws-client.ts](../apps/web/src/ws-client.ts) | `<dataDir>/local-ws.token` (`apl_`, `0600`) 発行・配布と、デバイストークン照合より先行するローカル WS 定数時間認証 |
| Web & Mobile UI | [store.ts](../apps/web/src/store.ts), [InspectorInboxPanel.tsx](../apps/web/src/components/InspectorInboxPanel.tsx), [ArenaDecision.tsx](../apps/web/src/components/ArenaDecision.tsx), [DiffViewer.tsx](../apps/web/src/components/DiffViewer.tsx), [push-dispatcher.ts](../apps/server/src/remote/push-dispatcher.ts), [push-client.ts](../apps/mobile/src/push-client.ts) | `Decision` キュー統合表示、1画面 Evidence Card（Partial/Full 区別）、4点 Plan サマリ、`riskLevel` 連動ロック画面承認抑止 |
| 4-Layer Verification | [verification/tla/](../verification/tla/README.md), [verification/lean/](../verification/lean/README.md), [verification/bombadil/web.spec.ts](../verification/bombadil/web.spec.ts) | `VerificationAdoptGate.tla`, `ExecutionPlanBarrier.tla`, `EvidenceAndDecisionSafety.lean`, Bombadil Adopt Gate & 4点サマリ検査 |

Worker の完了・検証・採用が重なる場合は採用通知を優先する。競合と単発の失敗は無音で表示する。配送済みの blocked が Coordinator のターン完了時にも未解決で、実行中のターンや保留中の Decision がなければ、回答が必要な質問に昇格する。
