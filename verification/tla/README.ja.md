[English](./README.md) | 日本語

# Layer 2: TLA+ & Statechart モデル検査 (`verification/tla`)

AnyProjects の非同期オーケストレーション、Outbox 配送、障害リカバリ、WebSocket ゼロフリッカー同期、Phase 3 Coordinator Durable Inbox / Turn Scheduler プロトコルを TLA+ (TLC) で全状態網羅検査する層です。`tools/statechart/statechart` を使い、人間がレビュー可能な Mermaid 状態遷移図 (`out/chart.mmd`) と検査レポート (`out/report.md`) をゼロドリフトで維持します。

---

## 1. 検証対象モデル一覧（12 件）

| モデル                 | 仕様ファイル                                                                                   |  到達状態数 / 遷移数   |                                 状態遷移図                                 | 主な検証対象                                                                                                                                                                                                                                                                                |
| :--------------------- | :--------------------------------------------------------------------------------------------- | :--------------------: | :------------------------------------------------------------------------: | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| TurnOutboxRecovery | [`turn-outbox-recovery/TurnOutboxRecovery.tla`](./turn-outbox-recovery/TurnOutboxRecovery.tla) | 289 状態 / 690 ステップ  | [`out/chart.mmd`](./turn-outbox-recovery/out/chart.mmd) (16 状態・50 矢印) | Phase 1 ターン状態機械 (`requested -> dispatched -> streaming -> completed \| failed \| interrupted`)、`at-most-once` `START_TURN` Outbox、非同期 Permission ライフサイクル、`CancelTurn`、任意タイミング障害 (`#15` 送信前クラッシュ含む) と 7 ステップ起動時リカバリ                      |
| PrivilegedCommandLifecycle | [`privileged-command-lifecycle/PrivilegedCommandLifecycle.tla`](./privileged-command-lifecycle/PrivilegedCommandLifecycle.tla) | 171 状態 / 454 ステップ | [`out/chart.mmd`](./privileged-command-lifecycle/out/chart.mmd) (21 状態・80 矢印) | 個別承認、開始記録と起動の順序、秘密の単回送信、再送しない復旧 |
| ChatMembership | [`chat-membership/ChatMembership.tla`](./chat-membership/ChatMembership.tla) | 282 状態 / 1082 ステップ | [`out/chart.mmd`](./chat-membership/out/chart.mmd) (7 状態・14 矢印) | 初回送信、所属変更、元のセッション失効と会話履歴の保持 |
| ProjectRepositories | [`project-repositories/ProjectRepositories.tla`](./project-repositories/ProjectRepositories.tla) | 62 状態 / 222 ステップ | [`out/chart.mmd`](./project-repositories/out/chart.mmd) (9 状態・20 矢印) | 接続、切断、既定変更、Main chat と Worker の実行先の不変条件 |
| WsZeroFlickerSync  | [`ws-zero-flicker-sync/WsZeroFlickerSync.tla`](./ws-zero-flicker-sync/WsZeroFlickerSync.tla)   | 312 状態 / 969 ステップ | [`out/chart.mmd`](./ws-zero-flicker-sync/out/chart.mmd) (10 状態・26 矢印) | WebSocket サーバー不変条件 I1–I5、`prevSeq` ギャップ検知→再購読、`off > have` ストリームギャップ検知→再購読、UTF-16 オフセット冪等追記 (`computeStreamAppend`)、完了前末尾フラッシュ・完了後ストリーム遮断、切断→`stream.reset` / `snapshot` 復旧、長不一致時の `requestBody` / `body` 修復 |
| CoordinatorInboxScheduler | [`coordinator-inbox-scheduler/CoordinatorInboxScheduler.tla`](./coordinator-inbox-scheduler/CoordinatorInboxScheduler.tla) | 110 状態 / 312 ステップ | [`out/chart.mmd`](./coordinator-inbox-scheduler/out/chart.mmd) (9 状態・23 矢印) | Phase 3 Coordinator Durable Inbox (`none \| pending_wake \| pending_nowake \| delivered`) と Turn Scheduler (`idle \| running_user \| running_system`)、`running_system` 中のユーザー割込 (`session/cancel` + 配送中 inbox の `pending_wake` 再キュー + 統合ユーザーターン即起動)、`running_user` 中の後続ユーザー発話キュー、連続自律ターン上限 `MaxAutonomousTurns` による `autonomousPaused` 暴走防止と人間再開リセット、Worker `finish` 自動催促（最大 1 回 → `needs_input` エスカレーション） |
| VerificationAdoptGate | [`verification-adopt-gate/VerificationAdoptGate.tla`](./verification-adopt-gate/VerificationAdoptGate.tla) | 421 状態 / 647 ステップ | [`out/chart.mmd`](./verification-adopt-gate/out/chart.mmd) (18 状態・36 矢印) | Phase 7 Evidence Plane ゲート (`finish(done)` 申告→`CompleteTurn` 境界での `RUN_VERIFICATION` 発行、`contract_partial` vs `full_adoptable` + `adoptable` 分離、検証後 live worktree 未コミット編集・Base 進行による即時 Stale 失効と再検証、PR 作成/更新における先行 Base 進行の保持、有界自己修復ループと `surface_touched` / `same_digest` / `base_advanced` / 上限停止、ユーザー新ターン割込と superseded 遅延結果の無害記録、`turnSeq \in 1..3` による遅延結果後の修復到達性検証、デーモン異常終了時の Step 4/5 リカバリ失効) |
| ExecutionPlanBarrier | [`execution-plan-barrier/ExecutionPlanBarrier.tla`](./execution-plan-barrier/ExecutionPlanBarrier.tla) | 430 状態 / 1328 ステップ | [`out/chart.mmd`](./execution-plan-barrier/out/chart.mmd) (40 状態・116 矢印) | 単親の合成監査（`INV-PLN-003`）と、手動監査を含む静的 Execution Plan (`contract` → 並列 `impl1` / `impl2` → `audit`) と Verified Fan-In Barrier、採用前の承認撤回、差し戻し中の Base 追従と上流修正後の再監査、判断待ち中の兄弟ブランチ継続、`running`/`verifying` 中のクラッシュ・検証承認拒否による `blocked` 遷移と復帰/キャンセル、`audit` 実行中および完了後（未決 `adopt` 失効）の Base 追従再監査と遅延 `superseded_by_reverification` 中断の無害回収 |
| MediaCasLifecycle | [`media-cas-lifecycle/MediaCasLifecycle.tla`](./media-cas-lifecycle/MediaCasLifecycle.tla) | 27 状態 / 94 ステップ | [`out/chart.mmd`](./media-cas-lifecycle/out/chart.mmd) (11 状態・21 矢印) | Phase 9 Media Artifact CAS ライフサイクル (`absent` → `staging` → `published` → `evicted`)、メモリ上 Lease (`leaseCount`)・アクティブ配信ストリーム (`activeStreams`)・永続 DB 参照数 (`dbRefCount`, `availability = "available"`)・`MediaArtifactsEvicted` イベント記録 (`evictionEventRecorded`) の順序制約、重複 SHA-256 取り込み時の退避キャンセル、および起動時孤立ファイル回収・クラッシュ耐性 |
| SpaceSubscriptionAndLockSync | [SpaceSubscriptionAndLockSync.tla](./space-subscription-and-lock-sync/SpaceSubscriptionAndLockSync.tla) | 483 状態 / 4,315 ステップ | [out/chart.mmd](./space-subscription-and-lock-sync/out/chart.mmd) | Space の単一購読・ロック・描画停止 |
| GroupProjectIntake | [GroupProjectIntake.tla](./group-project-intake/GroupProjectIntake.tla) | 489 状態 / 2,163 ステップ | [out/chart.mmd](./group-project-intake/out/chart.mmd)（26 状態・79 矢印） | 非割り込み FIFO、予約と通常配送の競合、一方向の取り次ぎ、クローズと自律ターン燃料 |
| GroupStage3Baton | [GroupStage3Baton.tla](./group-stage3-baton/GroupStage3Baton.tla) | 275 状態 / 1,129 ステップ | [out/chart.mmd](./group-stage3-baton/out/chart.mmd)（13 状態・47 矢印） | 先行 2 件の決済、自動解禁、手動解禁・取消と遅れて届く成功の競合 |

いずれのモデルも到達状態数は `statechart` の上限（500 状態）以内に収めており、終端アクション `Done` に非終端状態を含めずに TLC の標準デッドロック検査 (`NoDeadlock`) を有効化しています。

---

## 2. 証明・検証された性質（Invariants / Temporal Properties）

### 2.1 `TurnOutboxRecovery`

- `TypeOK` (`INVARIANT`): 全状態変数が有限ドメイン内に収まること。
- `AtMostOncePromptDispatch` (`INVARIANT`): ACP `session/prompt` 実行回数 `promptDispatches <= 1` かつ `requested` 以前は `0`、`dispatched` / `streaming` / `completed` は必ず `1` であること。
- `NoOrphanRunningAfterRecovery` (`INVARIANT`): 7 ステップ起動時リカバリ完了後 (`recovered /\ daemonState = "running"`) に、`requested` / `dispatched` / `streaming` の孤児ターンや `pending` / `processing` の `at-most-once` Outbox が一切残存しないこと（`#15` 送信前クラッシュ窓を含む）。
- `NoPendingPermissionAfterTerminalOrRecovery` (`INVARIANT`): デーモン稼働中にターンが終端状態へ達した際、または起動時リカバリ Step 5–7 完了後に、`pending` の Permission が一切残らないこと。
- `OutboxTurnConsistent` (`INVARIANT`): `START_TURN` Outbox の状態 (`none` / `pending` / `processing` / `done` / `failed` / `abandoned`) がターン状態およびリカバリ有無と常に整合すること。
- `NoDeadlock` (TLC 標準): すべての非終端状態から必ず有効な遷移が存在すること。
- `TerminalTurnIrreversible` (`PROPERTY`, `[][...]_vars`): 一度 `completed` / `failed` / `interrupted` に到達したターンは二度と別状態へ遷移せず、`promptDispatches` も単調非減少であること。

### 2.2 `WsZeroFlickerSync`

- `TypeOK` (`INVARIANT`): サーバー・接続・クライアント状態およびテキスト列が型ドメインに収まること。
- `NoStreamBeforeStarted` (`INVARIANT`, I1): `message.started` 確定前に `stream` フレームを送出しないこと。
- `NoStreamAfterCompleted` (`INVARIANT`, I3): `message.completed` 確定後に `stream` フレームを二度と送出しないこと。
- `ClientPrefixMatchesServer` (`INVARIANT`, I2/I4/I5): 任意のタイミング（重複・重畳チャンク適用後やギャップ・切断中を含む）で、クライアント保持文字列 `cliText` がサーバー蓄積文字列の厳密な先頭一致プレフィックスであること。
- `CompletedTextExactMatch` (`INVARIANT`, I3/I5): クライアントが `completed` に確定し本文修復待ちでないとき、クライアント本文がサーバーの Durable 確定本文と 1 文字の狂いもなく一致すること。
- `NoDeadlock` (TLC 標準): 切断・ギャップ・修復待ちを含む任意の非終端状態から必ず同期完了へ進行できること。
- `ServerMonotonicProgress` (`PROPERTY`, `[][...]_vars`): サーバーの `srvSeq`・`srvLen` は単調非減少であり、`completed` 到達後は状態・本文長ともに不変であること。

### 2.3 `CoordinatorInboxScheduler`

- `TypeOK` (`INVARIANT`): Coordinator ターン状態・inbox 状態・割込/キュー状態・連続自律ターン数・一時停止状態・Worker 状態および催促回数がすべて有限ドメイン内に収まること。
- `SingleActiveCoordinatorTurn` (`INVARIANT`): Coordinator の同時稼働ターン数は常に `<= 1` であり、`idle` と稼働数 `0`、`running_user` / `running_system` と稼働数 `1` が厳密一致すること（`running_user` 中の後続ユーザー発話は二重起動せず待機キューへ積む）。
- `AutonomousTurnsBounded` (`INVARIANT`): ユーザー発話を挟まない連続自律システムターン数が常に `<= MaxAutonomousTurns` であり、`autonomousPaused` は上限到達かつ `idle`・`pending_wake` 待機時にのみ成立し、`running_user` では常にカウンタ `0`・非一時停止であること。
- `NoLostDeliveredInboxOnCancel` (`INVARIANT`): 未完了 inbox 項目はターン正常完了前に決して消失せず、`running_system` へのユーザー割込キャンセル時は配送中だった inbox 項目が必ず `pending_wake` に再キューされて直後の統合ユーザーターンへ引き継がれること。
- `WorkerNudgeAtMostOnce` (`INVARIANT`): `finish` 未呼出の Worker に対する自動催促（`finish_nudge`）は最大 1 回（`workerNudges <= 1`）に制限され、再失敗時は再催促せず `needs_input` へエスカレーションすること。
- `NoDeadlock` (TLC 標準): `autonomousPaused`・割込再キュー待ち・稼働中ターン・未完了 Worker を `Done` に一切含めず、すべての非終端状態から必ず有効な遷移が存在すること。
- `PausedRequiresHumanToResume` (`PROPERTY`, `[][...]_vars`): `autonomousPaused` 中は自律システムターンへ直接遷移できず、一時停止解除には人間による再開またはユーザーターン起動による連続カウンタ `0` リセットが必須であること。併せて、システムターン割込キャンセル時の `pending_wake` 再キューおよび Worker 催促回数の単調非減少を保証します。

### 2.4 `VerificationAdoptGate`

- `TypeOK` (`INVARIANT`): 全状態変数（ターン・チェックポイント・検証ラン・承認・証拠・自己修復・PR/採用・リカバリ）が有限ドメイン内に収まること。
- `NoVerificationBeforeTurnComplete` (`INVARIANT`): Worker が `finish(done)` を申告しても `streaming` / `finish_claimed` 中のターンに対して `RUN_VERIFICATION` が起動・完了しないこと（`CompleteTurn` 確定後のみ発行）。
- `NoAdoptWithoutFullFreshMatchingEvidence` (`INVARIANT`): ローカルマージ採用および PR 作成/更新は `status = "passed"`・`adoptable = TRUE`（`requestedScope = "full_adoptable"`）・最新チェックポイント一致・`~liveTreeDirty`・`evBase = baseSeq` の全条件を満たす場合のみ到達可能であり、PR 作成後の追加ターン・再検証でも先行 Base 進行が消失しないこと。
- `SupersededVerificationNeverTriggersRepair` (`INVARIANT`), `SupersededResultNeverStartsRepair` (`PROPERTY`), & `RepairStartsOnlyFromLatestFailure` (`PROPERTY`): 古いチェックポイントに対する遅延失敗結果やアクティブターン中の検証結果が自己修復ターンや修復カウンタ増加を発火させないこと（`turnSeq \in 1..3` で遅延 superseded 結果到達後に修復ガードがなければ発火可能な状態まで探索）。`base_advanced`（Base 進行後の再検証失敗）も即停止させます。
- `PrUpdateRequiresFreshEvidence` (`PROPERTY`, `[][...]_vars`): 幽霊フラグ `prEvidenceValid` を排し、PR の新規作成・`prBase` / `prCp` 更新のたびに `FreshFullMatchingEvidence /\ ~adopted /\ prBase' = evBase /\ prCp' = evCp` が成立することを遷移性質として直接検査します。
- `NoGhostPermissionDecisionAfterRecovery` (`INVARIANT`): デーモン異常終了後の起動時リカバリ Step 4/5 完了時に、`pending` の検証承認 Decision が一切残存しないこと（`expired` へ失効）。
- `NoDeadlock` (TLC 標準): すべての非終端状態から必ず有効な遷移が存在すること。
- モデル化上の抽象化（500 状態上限維持のため）: 検証実行中の `specHash` 変更（`specFresh`）および検証実行中の Base 進行（mid-run `AdvanceBase`）は TLA+ の 500 状態予算内に収めるためモデル外へ抽象化しており、実装上の `RecordVerificationResult` / `adoptWorktreeBranch` と Lean 4（`EvidenceAndDecisionSafety.lean` の `isStale` / `canAdopt`）およびサーバー単体・E2E テストで保証します。

### 2.5 `ExecutionPlanBarrier`

- `ReviewBatonSafety` と `ReviewBatonTransitions` は、合成監査付き Plan の承認後、1 シャードの差し戻しを残り 2 回、候補の head を A・B・C として検査する。差し戻すたびに 1 回分を消費し、同じ head や A → B → A の再提出では即停止する。Inbox と OS 通知は途中で発行せず、承認時の `adopt` または停止時の `repair_exhausted` に限って人間に通知する。
- 合成監査の `planStatus` は承認後に `running`、停止時に `blocked`、承認と再検証の完了で `completed` となる。`HumanSteerResetBaton` だけが残り回数を補充できる。人間の再開はモデル内で 1 回に限り、過去の却下履歴を保持する。停止時は判断と同時に Inbox に登録し、未信頼の自動起床は InboxScheduler が遮断する。
- `DeferBaseDuringAudit` は進行中の監査の判定を待つ。承認後は新しい Base での検証が終わるまで採用判断と完了通知を保留し、差し戻し後は修正の検証に進む。
- `BasePassed` は新しい Base での再検証合格を表す。head と仕様がともに変わらない場合だけ独立承認を引き継ぐ。信頼境界違反、非独立、検証失敗と中断は `UnsafeOrInterrupted` にまとめた。手動監査とは承認時に分岐し、合成監査では承認済みと停止済みの状態だけが終端となる。

- `TypeOK` (`INVARIANT`): `planStatus`・各ノード状態 (`contract`, `impl1`, `impl2`, `audit`)・`implHeadChanged`・`auditVerdictPending`・`adoptDecisionStatus`・`decisionPending`・`supersededCancelInflight` が有限ドメイン内に収まること。
- `DownstreamNeverStartsBeforeUpstreamStageVerified` (`INVARIANT`): `contract` が `verified` に達する前に `impl1`/`impl2` が起動せず、`impl1` と `impl2` の双方が `verified` に達する前に `audit` が起動しないこと。
- `NonBlockedBranchesContinueDuringDecision` (`INVARIANT`): `impl1` が判断待ち (`decisionPending`) の間もプラン全体や兄弟ブランチ `impl2` を停止させず、`impl2` が独立して `running` → `verifying` → `verified` へ進行できること。
- `RunningOrVerifyingCrashAndRejectionTransitionToBlocked` (`INVARIANT`) & `CrashOrRejectTransitionValid` (`PROPERTY`): `running` または `verifying` 中のノード障害・検証承認拒否時のみ当該ノードと親プランが `blocked` へ遷移すること（`superseded_by_reverification` キャンセルの遅延 `TurnInterrupted` は `blocked` にしない）。 `AuditRequestChangesAfterApproval` は `adopt` が未決の間に限り、`verified` の監査を `blocked` に、`completed` の Plan を `running` に戻す。
- `BlockedNodeRecoversOrCancelsViaDecision` (`INVARIANT`) & `BlockedExitsOnlyViaRecoveryOrCancel` (`PROPERTY`) は、人間が `SendPrompt` または `ResolveDecision` で障害ノードを復帰させるか、Plan をキャンセルすることを検査する。`PlanBlockers` は修正待ちの監査を除く。最後の障害が解消すると Plan が `running` に戻る。
- `AuditRejectWaitsForReverification`（`INVARIANT`）と `AuditRestartRequiresVerifiedFix`（`PROPERTY`）は、`AuditRequestChanges` で `audit` だけを `blocked` にして Plan は `running`、`adopt` は `pending` に保つことを検査する。`SteerImplAfterAuditReject` で人間が `impl1` に修正を指示し、`EditRejectedImpl` が差し戻し時点からの `headTreeHash` の変化を表す。`BeginVerify` を経て修正後の再検証と統合に合格した `ReverifyImplAfterAuditReject` だけが旧判断を `superseded` にして再監査する。`BaseAdvanceWhileAwaitingFix` に続く `ReverifyUnchangedImpl` では監査を再開しない。
- `NoDeadlock` (`CHECK_DEADLOCK TRUE`): 終端状態 (`completed` かつ `adoptDecisionStatus = "resolved"`、または `cancelled`) のみに `TerminalStutter` を許可し、非終端状態にデッドロックが存在しないこと。

### 2.6 `MediaCasLifecycle`

- `TypeOK` (`INVARIANT`): `casState` (`"absent" | "staging" | "published" | "evicted"`)・`leaseCount`・`activeStreams`・`dbRefCount` (`0..MaxRefs`, `MaxRefs = 2`)・`evictionEventRecorded` が有限ドメイン内に収まること。
- `ReferencedBlobNeverMissingOnDisk` (`INVARIANT`): 永続 DB 上で `availability = "available"` の参照が 1 件以上残存 (`dbRefCount > 0`) している Blob は、常にディスク上で `"published"` 状態であること。
- `LeasedOrStreamingBlobNeverUnlinked` (`INVARIANT`): メモリ上 Lease (`leaseCount > 0`) または配信ストリーム (`activeStreams > 0`) を保持中の Blob は決して `"absent"` や `"evicted"` へ遷移せず、特に配信中は常に `"published"` であること。
- `EvictionRequiresZeroActiveStreamsAndDurableEvent` (`INVARIANT`): `evictionEventRecorded = TRUE` の成立と `"evicted"` への `unlink` 完了には `activeStreams = 0`・`leaseCount = 0`・`dbRefCount = 0`・`MediaArtifactsEvicted` 永続化済みが必須であること。
- `NoDeadlock` (TLC 標準): クラッシュ後の孤立 `staging` / 未参照 `published` を含む全非終端状態から最終的に `"evicted"` へ収束でき、デッドロックが存在しないこと。
- `EvictedBlobNeverResurrected` (`PROPERTY`, `[][...]_vars`): 一度 `unlink` されて `"evicted"` へ到達した Blob 状態は不変であること。

---

### 2.7 `ProjectRepositories`

接続候補2件と Worker 1件の有限モデルで、接続があれば既定がその中の1件になること、Main chat の実行中は対象が変わらないこと、Worker が作成時の対象を維持することを検査します。切断後の Worker は同じ対象の再接続まで実行できません。Git なしの Worker は既定変更の影響を受けません。

### 2.8 `ChatMembership`

会話1件、Project 2件、Worker 1件の有限モデルを検査します。`FirstMessageCreatesChat` で下書きと初回送信を区別し、`NoForeignSession` と `NoForeignContext` でセッションと再開時の情報の所属を検査します。`MoveIsAtomic` は待機時かつ元の Project の Worker が停止中の移動に限定し、履歴の維持、セッション破棄、離脱時の文脈のリセットを検査します。

履歴は発話の出所の集合に縮約しています。実際のイベント順、ファイルの内容、MCP トークン、再接続時の購読先はモデルの対象外で、サーバーと Web のテストで確認します。

### 2.9 `PrivilegedCommandLifecycle`

1 件の要求について、承認から開始記録、起動、askpass 認証、入力送信、終了までを検査します。10 個の不変条件のうち 9 個で開始記録前の起動、二重起動、秘密の再利用や認証前の送信、別の所有者への配信、取消後の実行、再起動後の再送や未処理の残留、秘密のイベント記録を防ぎます。`TerminalIrreversible` は終端状態からの遷移を禁じます。実際の UDS とプロセスの本人確認はサーバーのテストで検査します。

所有者と別の送信者がそれぞれ入力を試みる場合を扱い、メモリ上の秘密を示すマーカーがイベントから除かれることを検査します。NOPASSWD ではソケットを閉じる前後に実行が始まり得ます。helper が未認証の場合は、トークンを初めて読む前に撤去したことを確認できたときだけ取消を確定します。実行の有無が不明な場合は中断として記録できます。

`LockUntilExit` は、強制 drain で中断を記録した後もプロセスが終了するまでホストと作業先の排他を保つことを検査します。`RetryOnlyTerminal` はロールバック後に終端記録の再試行と再起動時の復旧だけを許し、コマンドの再実行や秘密の再送を防ぎます。

### 2.10 `SpaceSubscriptionAndLockSync`

P1 → P2 → P1 の遅延受信、単一購読、カタログ保持、決裁、ロック世代と描画停止を483状態・4,315ステップで検査する。

`TypeOK`, `SingleProjectSubscription`, `CrossProjectCatalogPreservedOnProjectSnapshot`, `NoStaleCrossProjectDrawerAction`, `MonotoneLockRevisionAndEpochReset`, `ZeroFpsWhenHiddenOrStationary`, `NoDeadlock`, `NoStaleEpochLockAccepted`

### 2.11 `GroupProjectIntake`

[仕様 08](../../docs/08-group-and-project-lifecycle-spec.md) の P1 と P2 が再利用可能な Intake ID を 2 個共有し、各 Project は自律ターン 1 回分の燃料を持つ。図は P1 に絞り、検査は両方を対象とする。直接入力と人間起点の単独・同時配送を扱う。

`ASSUME Cardinality(Ids) = 2` で分割配送に使う ID を 2 個に固定し、実行中の Intake がない場合は 0 で表す。`SYMMETRY IdSymmetry` は 2 個の Intake ID の名前だけが異なる状態をまとめる。FIFO の順序と P1・P2 の区別は保つ。

- `OpenDecisionAllowsIntake` は、未決の Decision があっても待機中の Coordinator が返信を取り出せることを検査する。判断待ちの間は `BackgroundWake` と `CommitClose` を引き続き禁止する。
- `NoAutoWakeDuringOpenDecisionOrPendingIntake` は、自律ターンに入る直前に Coordinator が待機中で、未決の Decision も未配達の Intake もないことを検査する。実行中に届いた Intake でターンは中断しない。
- `IntakePreservesOpenDecision` は配達開始の前後で `workOpen` が変わらないことを検査する。返信の受け取りだけでは Decision は解決しない。
- `NoAutoTurnPreemption` は追記時のターン維持と、待機中に限った先頭 ID の取り出しを検査する。
- `OneWayNoCoordinatorPingPong` は Group Coordinator の起動を `HumanGroupPrompt` に限定する。`AutonomousFuelResetOnlyOnHumanOrigin` は燃料の増加に新規の人間起点 Intake を要求する。
- `CloseRequiresQuiescenceAndDrainedIntakes` と `CloseCommitGuard` は確定前後の待機・空キュー・阻害条件なしと、閉じた後の再開禁止を検査する。`Done` は両案件が閉じ、親が待機中の時だけ許す。

Stage 3 では、通常配送とは別に P1 の予約 ID `Reserved` を固定し、P2 の先行 Intake 1 件と同時に受理する。P2 の単独配達とターン完了を経て、成功か自動解禁を阻む結果かを判定する。

- `HeldNeverBlocksFIFO` は予約中・取消済みの ID をキューと実行中の作業から除外し、待機中に `Next` で配達可能な先頭を取り出せることを検査する。
- `ReservationChoices` は、先行作業中や P1 に実行中・未配達の Intake がある間も手動解禁と取消を選べること、P2 の配達完了後に成功とブロックの両方を観測できることを検査する。
- `decision` に直近の判断主体（`gate` / `human`）とその結果を記録する。`ReservationDelivery` はブロック決済なら `held` とキューを維持し、成功なら同時に解禁することを検査する。解禁時は手動でも古い予約を未配達分の先頭に戻し、燃料を維持する。成功とブロックの分岐を入れ替える変異で反例を確認する。
- `HeldBlocksClose` は予約中の P1 と、未決済の依存が残る間（`pendingGate`）の P2 のクローズを阻む。`ZeroReverseWakes` は人間の発話以外で親が起きた回数を 0 に保つ。

`workOpen` は未決 Decision などを代表する。配達は 1 件単位で、公平性、実 DB の排他、再起動、バッチ分割は対象外とする。

### 2.12 `GroupStage3Baton`

同じ人間発話から先行 2 件を単独配達し、後続 1 件を予約した状態から始める。Git 変更を伴う既定の `landed` を扱う。任意の長さの先行リストと明示指定の `work_completed` は Lean で扱う。 `SYMMETRY PredecessorSymmetry` は先行 ID の入れ替えだけを同一視し、信頼状態・結果・操作権限の違いを保つ。

- `ManualChoiceAvailable` は全 `held` 状態で、`local` と `full` のそれぞれが先行の決済を変えずに手動解禁と予約取消を選べるか、実際の `Next` の遷移先を検査する。先行作業中、未着地、失敗、取消、`blocked_untrusted` も含む。
- `SettlementMatchesEvidence` と `AtomicTrustedRelease` は両方の先行が信頼を保ち、完了・着地して `succeeded` になった時だけ、その遷移で自動解禁することを検査する。`AuthorizedOnce` は `supervisor` の操作と Inbox への重複投入を禁じる。
- `ObservationsAvailable` は手動操作後も観測が続き、`Tainted` から失敗・取消のどちらにも進めることを検査する。未信頼の終端結果はすべて `blocked_untrusted` が優先し、信頼を保った場合だけ `failed` / `cancelled` で決済する。
- `Finality` は後から全件が成功しても取消済みの予約が復活せず、手動解禁済みの行が再投入されないことを検査する。変異検査では先行作業中の手動操作を `Next` から外すか、取消後に自動解禁させて反例を確認する。

## 3. 実行方法

```bash
# ゼロドリフト検査（既定・読み取り専用。CI ではこちらを実行）
STATECHART_MISE_DATA_DIR="$HOME/.cache/anyprojects-statechart-mise/tla" pnpm verify:tla

# モデル変更時に out/{chart.mmd,report.md} を再生成
STATECHART_MISE_DATA_DIR="$HOME/.cache/anyprojects-statechart-mise/tla" pnpm verify:tla:write
```

### ランナー (`verification/tla/verify-tla.mjs`) の仕様

- 引数検証: `--check`（省略時の既定）または `--write` のみを受け付け、両方同時指定や不正引数は Exit 2 で直ちに終了します。
- 一時ディレクトリ隔離: `os.tmpdir()` 配下に一時ディレクトリを作成して `tools/statechart/statechart` を実行し、`finally` ブロックで必ず削除します。
- ツールチェーン分離と PATH 保護: `STATECHART_MISE_DATA_DIR` が指定されている場合は子プロセスに `MISE_DATA_DIR` / `MISE_CACHE_DIR` / `MISE_STATE_DIR` を設定し、同時に `path.dirname(process.execPath)` を `PATH` 先頭へ前置して親プロセスの `node` を見失わないようにしています（CI で Layer 3 Lean 4 と並列実行しても `mise install` が競合しません）。
- 厳格な 2 ファイル集合 & バイト一致検証: 各モデルの `out/` には `chart.mmd` と `report.md` の 2 ファイルのみをコミット対象とし、`--check` 時は余分なファイル・欠損ファイル・1 バイトの差異でも Exit 1 で失敗します。

---

## 4. 現行 Phase 1 実装との前提条件ギャップ・観測メモ

形式モデル化にあたり、実際の Phase 1 プロダクトコード（本検証では無改変）と照合して以下の前提条件・ギャップを観測しました。

1. `CompleteTurn` 時の未決 Permission 検査（`apps/server/src/orchestrator/state-machine.ts` L1218–L1245）
   - モデル `TurnOutboxRecovery` の `CompleteTurn` は `permStatus /= "pending"` を前提条件として `NoPendingPermissionAfterTerminalOrRecovery` を保証しています。
   - 現行 `decide()` では `CancelTurn`（L1166–L1188）および `FailTurn`（L1253–L1273）は未決 Permission を `PermissionCancelled` へ遷移させますが、`CompleteTurn` は未決 Permission の有無を検査・キャンセルしていません。現行 Phase 1 では ACP エージェントが未解決 `request_permission` を残したまま `session/prompt` を正常終了しないランタイム前提に依存しています。
2. `gracefulShutdown` における DB 上の未決 Permission の扱い（`apps/server/src/runtime/session-manager.ts` L210–L220）
   - `gracefulShutdown()` は ACP セッションへ `session/cancel` を送ってプロセス側の待機を解除した後、`CancelTurn` ではなく `InterruptTurn` を投入します。`state-machine.ts`（L1164–L1166）の設計上、`InterruptTurn` は `permissions` を `cancelled` にせず、次回起動時の Step 5（`ExpirePendingPermissions`）に委ねます。そのため正常終了直後の `main.db` スナップショットには一時的に `status = 'pending'` の Permission 行が残り、次回起動時に `expired` へ収束します。
3. `docs/02-backend-and-data-spec.md` §1.3 Step 4 文面と `main-db.ts` の `#15` 修正の差異
   - 設計書 `docs/02-backend-and-data-spec.md` §1.3 Step 4 は `turns.status IN ('dispatched', 'streaming')` と記載していますが、現行実装 `apps/server/src/db/main-db.ts`（`listInflightTurns` L708 / `abandonProcessingAtMostOnceOutbox` L759）は既に `requested` および Outbox `pending` を対象に含めて `#15` クラッシュ窓を塞いでいます。本モデルは実装側（`requested` + `pending` を含む）が `NoOrphanRunningAfterRecovery` の成立に必須であることを確認しています。
4. 同一 WebSocket 接続上でのストリームギャップ再購読時の `stream.reset` 送出条件（`apps/server/src/ws/gateway.ts` L633–L651）
   - モデル `WsZeroFlickerSync` の `ServerHandleResubscribe` はクライアントが `resubscribing` に遷移したら常に `stream.reset` を返す前提です。
   - 現行 `WsGateway.handleSubscribe` は `newlyAddedThread || catchUpDeltas.length > 0 || !prevProjectId` のときにのみ `stream.reset` を送出します。TCP/WS 切断後の新規再接続時は `prevProjectId === ""`（`!prevProjectId === true`）のため問題なく `stream.reset` が送られますが、切断を伴わずに同一ソケット上で `off > have` ギャップを検知して `resubscribe()` を送った場合（`apps/web/src/store.ts` L95, L570）、その間に新規 Durable Delta が無く `lastSeq === latestSeq`（`catchUpDeltas.length === 0`）だと `stream.reset` が送出されません。この場合、クライアントは `message.completed { id, len }` 到達時の長不一致検知→`requestBody`→`body` 経路で最終収束します。
5. 単一イベントループ・順序保証トランスポートへの前提（`apps/server/src/ws/gateway.ts` L505–L549）
   - I1（`message.started` が `stream` に先行）は、`handleCommittedCommand` 内の `sendFrame(deltaFrame)` が同期的に完了し、`appendStreamDelta` が後続の非同期 `setTimeout` フラッシュで `stream` を送出すること、および単一 WebSocket 接続がフレーム順序を保存することに依存しています。
