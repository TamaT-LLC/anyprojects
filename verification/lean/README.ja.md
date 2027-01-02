[English](./README.md) | 日本語

# Layer 3: Lean 4 & Statechart 定理証明

`anyprojects` の中核不変条件のうち、テストケースの網羅だけでは取りこぼす任意の入力・任意の文字列長・任意の履歴組み合わせに対する数学的性質を Lean 4 (`v4.34.1`, スタンドアロン・標準ライブラリのみ) で形式証明し、`tools/statechart/statechart` と `verify-lean.mjs` により証明の完結性（Closed proof）・公理健全性・宣言網羅性・成果物ゼロドリフトを機械監査する層。

- `lakefile.toml` / `lakefile.lean` は置かず、`.lake/` を生成しないスタンドアロン構成。
- 許可する公理は Lean 標準 3 公理 (`propext`, `Quot.sound`, `Classical.choice`) のみ。`sorry` (`sorryAx`)・`native_decide` (`Lean.ofReduceBool` / `Lean.ofReduceNat` / `Lean.trustCompiler`)・カスタム `axiom` は一切禁止。

---

## 実行コマンド

```bash
# ゼロドリフト検証（既定・CI ゲート）
STATECHART_MISE_DATA_DIR="$HOME/.cache/anyprojects-statechart-mise/lean" pnpm verify:lean

# 証明図・レポート（out/*/lemmas.mmd, proof.mmd, report.md）を再生成
STATECHART_MISE_DATA_DIR="$HOME/.cache/anyprojects-statechart-mise/lean" pnpm verify:lean:write
```

> `STATECHART_MISE_DATA_DIR` を TLA+ (`.../tla`) と分離することで、並列実行時の初回 `mise install` 競合を防止する。

---

## モジュール・定理一覧

### 1. `StreamSyncInvariants.lean` (`out/stream-sync/`)

対象: `apps/web/src/store.ts` (`computeStreamAppend`, `onStream`, `applyOp("message.completed")`) および `docs/04-frontend-sync-and-roadmap.md` (§1.1, §2.1)。

| 定理名                                      | 区分                         | 証明内容                                                                                                                            |
| :------------------------------------------ | :--------------------------- | :---------------------------------------------------------------------------------------------------------------------------------- |
| `StreamSync.streamSync_invariants`          | Primary (`out/stream-sync/`) | 下記 4 つの主要ストリーム同期不変条件を統合したマスター定理                                                                         |
| `StreamSync.applyStream_preserves_prefix`   | Primary 配下                 | `ValidServerChunk` 前提の下、任意フレーム適用後も `clientBuffer` は `serverBuffer` の prefix を保持する                             |
| `StreamSync.applyStream_idempotent`         | Primary 配下                 | 受信済み範囲 (`off + chunk.length ≤ msg.text.length`) のチャンク再適用は `msg.text` を不変に保つ                                    |
| `StreamSync.applyStream_noop_when_complete` | Primary 配下                 | `status = complete` 確定後の任意 `stream` フレームは `msg.text` を一切変更しない                                                    |
| `StreamSync.completed_exact_match`          | Primary 配下                 | `IsPrefix client server ∧ client.length = server.length → client = server`（ゼロ置換 `message.completed { id, len }` の数学的根拠） |
| `StreamSync.applyStream_twice_eq`           | Auxiliary 監査               | 任意の `(off, chunk)` を 2 回連続適用しても 1 回適用と結果が完全一致する                                                            |
| `StreamSync.applyStream_resubscribe_on_gap` | Auxiliary 監査               | `streaming` 中のフォワードギャップ (`off > have`) は `.resubscribe` を返し本文を破壊しない                                          |

### 2. `TurnContractAndSafety.lean` (`out/turn-contract/`)

対象: `apps/server/src/orchestrator/state-machine.ts`, `apps/server/src/orchestrator/recovery.ts`, `packages/contracts/src/{domain,events}.ts`, `docs/01-product-spec.md` (§2.1, §3.4), `docs/03-acp-mcp-protocol-spec.md` (§2.2, §3.1)。

| 定理名                                                 | 区分                           | 証明内容                                                                                                   |
| :----------------------------------------------------- | :----------------------------- | :--------------------------------------------------------------------------------------------------------- |
| `TurnContract.turnContractAndSafety_invariants`        | Primary (`out/turn-contract/`) | 下記 6 つのターン契約・安全境界不変条件を統合したマスター定理                                              |
| `TurnContract.terminal_turn_irreversible`              | Primary 配下                   | 終端状態 (`completed`, `failed`, `interrupted`) からの正当な 1 ステップ遷移は存在しない                    |
| `TurnContract.startTurn_always_atMostOnce`             | Primary 配下                   | `START_TURN` Outbox エフェクトは常に `at-most-once` であり、決して `idempotent` に分類されない             |
| `TurnContract.safeMode_monotone`                       | Primary 配下                   | 固定評価時刻・ウィンドウ下で閾値到達後にクラッシュ履歴を追加しても Safe Mode は解除されない                |
| `TurnContract.untrusted_spawn_requires_approval`       | Primary 配下                   | `untrusted` トリガーはどのロールでも `spawn_worker` を `autoAllow` できない                                |
| `TurnContract.coordinator_readonly_denies_mutations`   | Primary 配下                   | Coordinator は任意の信頼レベルで `write` / `edit` / `bash` を機械的に `deny` される                        |
| `TurnContract.chat_cannot_spawn` | Primary 配下 | Chat はどの信頼レベルでも `spawn_worker` を実行できない |
| `TurnContract.terminal_turn_no_multistep`              | Auxiliary 監査                 | 終端状態からの任意ステップ遷移 (`TurnReach`) は元の終端状態に留まり続ける                                  |
| `TurnContract.startTurn_never_resumed_on_recovery`     | Auxiliary 監査                 | Safe Mode の有無にかかわらず `START_TURN` は起動時リカバリで再開対象にならない                             |
| `TurnContract.safeMode_monotone_record`                | Auxiliary 監査                 | 既定閾値 (`3`)・既定ウィンドウ (`300000ms`) での異常終了追記 (`existing ++ [now]`) は Safe Mode を維持する |
| `TurnContract.coordinator_untrusted_spawn_waits_human` | Auxiliary 監査                 | Coordinator の `untrusted` ターンからの `spawn_worker` は厳密に `requireHumanApproval` を返す              |

### 3. `CircuitBreakerAndArena.lean` (`out/circuit-arena/`)

対象: `docs/01-product-spec.md` (§2.3, §2.5)、`packages/contracts/src/{engines,domain}.ts`、`apps/server/src/mcp/uds-mcp-server.ts` (`handleForkArena`)。

| 定理名                                                   | 区分                           | 証明内容                                                                                                                        |
| :------------------------------------------------------- | :----------------------------- | :------------------------------------------------------------------------------------------------------------------------------ |
| `CircuitArena.circuitBreakerAndArena_invariants`         | Primary (`out/circuit-arena/`) | 下記 6 つの Circuit Breaker・Quota フェイルオーバー・Arena 公平性/勝者採用不変条件を統合したマスター定理                        |
| `CircuitArena.open_circuit_blocks_dispatch`              | Primary 配下                   | サーキット状態が `open` のエンジンへは `canDispatch` が常に `false` となり絶対にディスパッチされない                            |
| `CircuitArena.failover_never_selects_failed_or_open`     | Primary 配下                   | `selectFailoverTarget` は失敗元エンジン自身および非 `closed`（`open` / `half_open`）のエンジンを絶対に選択しない                |
| `CircuitArena.selectFailoverTarget_satisfies_candidate`  | Primary 配下                   | `selectFailoverTarget` が `some target` を返すとき `isFailoverCandidate` が真であることを示す配列走査補題                       |
| `CircuitArena.all_open_returns_none`                     | Primary 配下                   | 全エンジンが非 `closed` のとき `selectFailoverTarget` は必ず `none` を返し、人間エスカレーションを強制し連鎖クォータ枯渇を防ぐ  |
| `CircuitArena.arena_fairness_shared_snapshot`            | Primary 配下                   | `ValidArena` を満たす Arena 内の任意の 2 Worker は同一の `(repoId, baseCommit, contextVersion)` スナップショットを共有する              |
| `CircuitArena.adopt_produces_unique_winner`              | Primary 配下                   | 参加 Worker の勝者採用により `status = adopted`・`winnerId = some chosenId` が確定し、非勝者全員が `archived`・勝者が `winner` になる |
| `CircuitArena.adopted_arena_irreversible`                | Primary 配下                   | `status = adopted` 確定後の `adoptWinner` は任意の候補 ID に対して必ず `none` を返し、勝者差し替え・二重採用を許さない          |
| `CircuitArena.tripCircuit_blocks_and_excludes_failed`    | Auxiliary 監査                 | `QuotaExceededError` による `tripCircuit` 後は失敗元へのディスパッチが遮断され、選択されたフェイルオーバー先は元の状態でも `closed` である |
| `CircuitArena.spawnArena_valid`                          | Auxiliary 監査                 | `spawnArena` が構成する Arena は任意の参加者リストに対して常に `ValidArena`（同一スナップショット共有）を満たす                 |
| `CircuitArena.adoptWinner_succeeds_for_participant`      | Auxiliary 監査                 | `running` / `comparing` 状態の Arena で参加 Worker を指定した `adoptWinner` は必ず `some next` で成功する（非空性保証）         |
| `CircuitArena.adoptWinner_preserves_validArena`          | Auxiliary 監査                 | `adoptWinner` は Worker 状態のみを更新し、`ValidArena`（固定スナップショット不変条件）を保持する                                |
| `CircuitArena.adoptWinner_twice_fails`                   | Auxiliary 監査                 | 1 回目の `adoptWinner` 成功後、2 回目の `adoptWinner` 呼び出しは任意の候補 ID に対して常に `none` を返す                        |

### 4. `EvidenceAndDecisionSafety.lean` (`out/evidence-decision/`)

対象: `docs/05-evidence-and-decision-plane-spec.md` (§1.2, §2.2–§2.4, §3, §4.1, §5, §7 `AC-705`)。

| 定理名                                                       | 区分                             | 証明内容                                                                                                                                    |
| :----------------------------------------------------------- | :------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------ |
| `EvidenceDecision.evidenceAndDecisionSafety_invariants`      | Primary (`out/evidence-decision/`) | 既存の中核不変条件と承認済み Plan の独立監査（`INV-PLN-003`）を統合する                                                                                 |
| `EvidenceDecision.adopt_requires_full_scope_and_live_tree_match` | Primary 配下                 | `canAdopt run ctx = true` から `status = passed`・`requestedScope = fullAdoptable`・`adoptable = true`・`liveWorktreeTreeHash` / `baseSha` / `specHash` / `mergedTreeHash` 一致・`isStale = false` を導出 |
| `EvidenceDecision.repair_fuel_strictly_decreasing_and_race_free` | Primary 配下                 | `stepRepair` は最新 `latestCheckpointRef` 一致かつ `hasActiveTurn = false` 時のみ遷移し `repairFuel` を狭義単調減少させ、古い checkpoint・アクティブターン・`verificationSurfaceTouched`・`upstreamLockedTestsTouched`・`untrusted`・`lastTurnInterrupted`・`circuitOpenOrUnavailable`・`failedAfterBaseAdvance`・`commandExit` 以外の失敗・同一 `logDigest`・上限到達で即 `none` 停止 |
| `EvidenceDecision.supervisor_cannot_escalate_via_decision`   | Primary 配下                     | `authorizeDecisionResolution .supervisor ctx` は `humanApprovedUnsandboxed`・自由記述 `hasCustomNote`・`recordsToSharedContext`・`hasExtraCommands`・`adopt`・`repairExhausted`・`failover`・`contextProposal` をすべて `false` で拒否 |
| `EvidenceDecision.static_plan_acyclic_single_parent_and_bounded` | Primary 配下                 | `validateExecutionPlan` 通過プランは `1 ≤ nodes.length ≤ 8`・単一先行親 (`dependsOn.length ≤ 1`)・単一リポジトリ一致・深さ `≤ 3`・非巡回 (`¬ DependsPlus nodes x x`) を満たす |
| `EvidenceDecision.review_fuel_decreases` | Primary 配下 | 差し戻しごとに残り回数が厳密に減り、却下した head が履歴に加わる |
| `EvidenceDecision.review_stops_on_guard` | Primary 配下 | 未信頼、独立性欠如、検証面またはロック済みテストの変更、中断、実行中、却下済み head、残り 0 回のいずれでも即座に `none` を返す |
| `EvidenceDecision.review_trace_bounded` | Primary 配下 | 人間の再開を含まない任意の列で、実際の自動差し戻し回数は初期予算以下となる。差し戻した head は重複せず、開始前の却下履歴とも重ならない。 |
| `EvidenceDecision.review_increase_requires_human` | Primary 配下 | 回数が増えた任意の区間には必ず `full` の人間の再開が含まれる。ローカル所有者を `full` として扱い、`supervisor` は補充できない。 |
| `EvidenceDecision.carry_requires_independent_approval` | Primary 配下 | Base 進行後の承認継承には head・仕様の一致、採用可能な再検証結果、信頼済みの独立承認、検証面とロック済みテストの不変が必要 |
| `EvidenceDecision.contractPartial_never_adoptable`           | Auxiliary 監査                   | `computeAdoptable` は `contractPartial` スコープに対して常に `false` を返す                                                                |

### 5. `VerifiedFanInAndRouting.lean` (`out/fanin-routing/`)

対象: `docs/05-evidence-and-decision-plane-spec.md` (§5, §7, `AC-801`–`AC-804`)、`packages/contracts/src/{evidence,routing}.ts`。

| 定理名 | 区分 | 証明内容 |
| :--- | :--- | :--- |
| `VerifiedFanIn.verifiedFanInAndRouting_invariants` | Primary (`out/fanin-routing/`) | 下記 4 つの Phase 8 Verified Fan-In・Integration Train・Red->Green・Non-Git マニフェスト不変条件を統合したマスター定理 |
| `VerifiedFanIn.v2_plan_acyclic_bounded_and_fanin_gated` | Primary 配下 + Auxiliary 監査 | `validatePlanV2` 通過プランは `1 ≤ nodes.length ≤ 8`・深さ `≤ 3`・非巡回 (`¬ DependsPlus nodes x x`) であり、複数親 (`dependsOn.length > 1`) は同一リポジトリの `implement` 親のみを参照する `audit` ノードに限定される |
| `VerifiedFanIn.integration_train_adopt_requires_combined_verification_and_live_trees` | Primary 配下 + Auxiliary 監査 | `canAdoptIntegrationTrain` 通過は全メンバーの `full_adoptable` 合格・`liveWorktreeTreeHash` 一致・現在 `baseSha`/`specHash` 一致、かつ合成ツリーの `full_adoptable` 合格を必須要求する |
| `VerifiedFanIn.red_green_requires_base_fail_and_merged_pass` | Primary 配下 + Auxiliary 監査 | `isRedGreenProofSatisfied` は `baseSha` 上での非 0 `redExitCode` と `mergedTreeHash` 上での `greenExitCode = 0` を必須とし、`redExitCode = some 0` では決して成立しない |
| `VerifiedFanIn.non_git_manifest_never_enables_git_adopt` | Primary 配下 + Auxiliary 監査 | Non-Git マニフェスト検証では `canAdoptGitForWorkspaceRun` が常に `false` となり、`isManifestStale` は `liveManifest ≠ recordedManifest` と同値である |

### 6. `MediaDeliveryAndProvenance.lean` (`out/media-delivery/`)

対象: `docs/02-backend-and-data-spec.md` (§7)、`docs/04-frontend-sync-and-roadmap.md` (§1.2, §2.1)、`docs/05-evidence-and-decision-plane-spec.md` (`INV-MED-001`–`003`, `AC-901`–`904`)、`packages/contracts/src/media.ts`。

| 定理名 | 区分 | 証明内容 |
| :--- | :--- | :--- |
| `MediaDelivery.mediaDeliveryAndProvenance_invariants` | Primary (`out/media-delivery/`) | 下記 5 つの Phase 9 Media Delivery・Provenance・CAS Unlink 不変条件を統合したマスター定理 |
| `MediaDelivery.e2ee_never_issues_plaintext_ticket` | Primary 配下 + Auxiliary 監査 | `INV-MED-001`: `deliveryTransport = .e2ee` 接続に対して `issueMediaTicket` は常に `.errorForbidden` を返し、平文 HTTP チケットを一切発行しない |
| `MediaDelivery.local_ticket_rejected_when_proxied` | Primary 配下 + Auxiliary 監査 | `classifyConnection reqMeta ≠ .local`（プロキシヘッダ・非ループバック `Host` 等）の HTTP 要求では `.local` チケットが常に拒否される |
| `MediaDelivery.proxied_connection_classified_remote` | Primary 配下 + Auxiliary 監査 | `hasProxyHeaders = true` の接続は常に `.remote` に分類される |
| `MediaDelivery.harvest_excludes_preexisting_unchanged` | Primary 配下 + Auxiliary 監査 | `INV-MED-002`: `harvestDelta pre post` は新規作成または事前マニフェストから `sha256` が変化したファイルのみを返し、既存未変更ファイルを除外する |
| `MediaDelivery.untrusted_media_zero_network_before_reveal` | Primary 配下 + Auxiliary 監査 | `INV-MED-003`: `trustLevel = .untrusted` かつ未開示 (`id ∉ revealedIds`) のメディアは `canAutoLoadMediaArtifact = false` かつ初期ネットワーク取得 `.none` となる |
| `MediaDelivery.cas_unlink_preserves_live_references_and_streams` | Primary 配下 + Auxiliary 監査 | `unlinkCasBlob` は Lease (`leaseCount > 0`)・アクティブ配信 (`activeStreams > 0`)・DB 参照 (`availableDbRefCount > 0`)・`MediaArtifactsEvicted` 未記録の Blob を決して削除しない |

---

### 7. `SpaceSafetyInvariants.lean` (`out/space-safety/`)

SpaceSafety.spaceSafety_invariants は URI・範囲・骨格、local 限定、固定席、ロック秘匿、決裁世代、描画停止の6補題を統合する。

- `SpaceSafety.glb_policy_rejects_any_uri_and_non_vrm`
- `SpaceSafety.avatar_cas_strictly_local_only`
- `SpaceSafety.stable_slots_preserve_active_positions` — reserve_spec と fill_spec により、旧席の衝突時も割当先の重複を防ぎ、残存 ID 間に衝突がなければ旧席を保持する。
- `SpaceSafety.folder_lock_projection_redacts_paths_and_hidden_threads`
- `SpaceSafety.drawer_action_guard_blocks_project_or_gen_mismatch`
- `SpaceSafety.render_loop_zero_fps_when_hidden_or_idle`
- `SpaceSafety.spaceSafety_invariants`

### 8. [`GroupIsolationAndDispatch.lean`](./GroupIsolationAndDispatch.lean) ([`out/group-isolation/`](./out/group-isolation/report.md))

[仕様 08](../../docs/08-group-and-project-lifecycle-spec.md) §1.4〜1.7 の `GroupIsolation` 名前空間。主定理と 10 件の個別監査を登録する。

| 定理 | 検証内容 |
| --- | --- |
| `groupIsolationAndDispatch_invariants` | 以下の 10 条件の連言 |
| `untrusted_never_dispatches_across_projects` | ターンまたは台帳が untrusted なら配送を拒否する |
| `supervisor_cannot_mutate_or_dispatch_group` | 作成・所属変更・設定・配送・クローズ・昇格・手動解禁・予約取消を拒否し、親子とも有効な行だけを返す |
| `coordinator_redacts_untrusted_titles` | Group Coordinator の台帳には選択中のグループとその Project がともに有効で、出所を確認したタイトルだけを表示する。外部由来・出所不明は untrusted と扱う |
| `inherited_permissions_never_exceed_group_or_grant_privilege` | 継承は権限を広げず、未承認フォルダへの共有書き込みと特権・untrusted の自動承認を許さない |
| `group_worker_budget_and_sibling_conflict_safety` | 任意の兄弟の稼働数と予約数の合計を守り、同一リポジトリの変更パスが重なれば人間の判断を求める |
| `automatic_release_requires_all_gates` | 先行が 1 件以上あり、全件が成功し、信頼と各解禁条件を満たす予約だけを自動解禁する |
| `untrusted_release_requires_owner_confirmation` | 未信頼または `blocked_untrusted` の先行があれば `local` / `full` の人間の確認が必要 |
| `release_preserves_human_slice_and_ignores_outputs` | 解禁時に初回受理した人間の発話 ID と UTF-16 原文を保ち、全先行の出力を任意に差し替えても解禁結果は変わらない |
| `held_intakes_do_not_block_fifo` | 予約中・取消済み・別宛先の行を飛ばし、最初の `ready` または `released` を取り出す |
| `held_blocks_target_and_unsettled_predecessor_close` | 予約によるクローズ阻害を、宛先または未決済の先行 Project に限る |

PR-S3-0 は設計上の証明である。グループ、原文範囲と依存 DAG の検証、先行一覧の完全性、決済までの信頼履歴、着地の証拠、受理順の未配達台帳を前提とする。実際の入力検査、Git の観測と永続化は後続 PR で検査する。

PR-0 の前提は認証済みの入力、正規化したリポジトリとパス、全 Project を含む直列化された予約処理である。実際の認証、文字列の出所判定、排他処理は後続の実装側で検査する。

## 監査アーキテクチャ (`verify-lean.mjs`)

1. 初回逐次＋残り並列実行: 最初の `statechart` ターゲットを逐次完了させて `mise install` の競合を防ぎ、残りのターゲットと Lean 環境監査を並列実行する。
2. Statechart による証明完結性・公理検証: すべての Primary / Auxiliary ターゲットで `report.md` の判定行が `Clean. Closed proof` で始まること、`facts.json` にエラー・`sorry`・非標準公理が 0 件であることを検査する。
3. 構文レベルの全宣言突合 (`stripLeanCommentsAndStrings` + Unicode/ギユメ対応パーサー)
   - ネストした `/- ... -/`・`--`・文字列/文字リテラルを改行位置を保持したまま除去し、Unicode 識別子およびギユメ `«...»` を含む全宣言を抽出する。
   - 任意の `axiom` 宣言を即座に拒否し、すべての `theorem` / `lemma` を `{line}:{leaf}` キーで `facts.json` の `decls` と 1 対 1 突合する。
4. Lean 4 コンパイラ環境監査 (`lean --run`)
   - 各 `.lean` ファイルを Lean 4.34.1 フロントエンドで展開し、`privateEnv.constants.foldStage2` の全ローカル定数（主要定理から未参照の `def` / `abbrev` / `instance` / `opaque` や無名 `example` を含む）に対して `Expr.hasSorry`・`collectAxioms`・`uses 'sorry'` 警告を全件検査する。
5. コミット成果物制限: `out/<id>/` にコミットするのは `{lemmas.mmd, proof.mmd, report.md}` の 3 ファイルのみ。`facts.json` は一時ディレクトリで監査後に破棄し、`--check` で余分なファイル混入や 1 文字ドリフトを即座にエラーにする。

---

## 実装コード・仕様書との対応と前提条件・実装ギャップ

> 既存プロダクトコードは無改変とし、形式証明の前提条件と現行実装の差分を以下に明記する。

### 1. `StreamSyncInvariants.lean` と現行実装 (`apps/web/src/store.ts`)

1. 前提条件 `ValidServerChunk`（サーバー不変条件 I2/I5）
   - `applyStream_preserves_prefix` は、サーバーが送出するすべての `(off, chunk)` が単調追記バッファ `server` の正確な部分列 `(server.drop off).take chunk.length = chunk` であることを前提とする。
   - 現行の `computeStreamAppend` (`apps/web/src/store.ts:86-103`) は重複部分の文字列一致を再検査せず `chunkText.slice(have - off)` を追記するため、サーバー側が過去オフセットを書き換えるバグを起こした場合はクライアント側だけでは検知できない。
2. 非負オフセット前提 (`off : Nat`)
   - Lean モデルでは `off : Nat` により非負を型レベルで強制している。
   - TypeScript 実装の `computeStreamAppend` (`apps/web/src/store.ts:88`) は `off: number` であり、`off < 0` に対する明示的なランタイム検証（ガード）は存在しない（負値が来た場合は `have - off > have` となり `slice` がエラーを出さずに空文字を返す）。
3. 非表示タブバッファ (`hiddenStreamBuffer`) でのロジック重複
   - `onStream` (`apps/web/src/store.ts:544-559`) は `isDocumentHidden()` が真のとき `computeStreamAppend` を直接呼ばず、同等のオフセット計算・スライス処理をインラインで再実装している。`onDelta` が `flushHiddenBuffer()` を先頭で呼ぶことで `message.completed` 時の長さ一致を維持している。
4. ゼロ置換 `message.completed` の長さのみ照合
   - `applyOp("message.completed")` (`apps/web/src/store.ts:335-351`) は `existing.text.length === op.len` のみで一致判定を行う。この安全性は `completed_exact_match` により「`client` が `server` の prefix である」前提（`ValidServerChunk` + `snapshot`/`stream.reset` の整合）に厳密に依存する。

### 2. `TurnContractAndSafety.lean` と現行実装・設計仕様

1. Turn 遷移検証の適用境界 (`apps/server/src/orchestrator/state-machine.ts`)
   - `ALLOWED_TURN_TRANSITIONS` (`state-machine.ts:56-65`) は `decide()` 内の `assertTurnTransition` により強制される。
   - 一方、純粋リデューサ `applyEventToState` (`state-machine.ts:216-310`) 自体は遷移可否を再検証せず `TurnDispatched` / `TurnStreaming` 等をそのまま適用するため、イベントログの不変条件は「全イベントが `decide()` 経由で生成される」前提に依存する。
2. Outbox `START_TURN` の DB スキーマ制約 (`apps/server/src/db/schema.ts`)
   - TypeScript の判別共用体 `OutboxEffect` (`packages/contracts/src/events.ts:228-274`) および `decide()` (`state-machine.ts:735-746`) では `START_TURN` が常に `at-most-once` として型制約されている。
   - 一方、SQLite DDL (`outbox` テーブル) は `idempotency_class IN ('idempotent', 'at-most-once')` のみを制約し、`(effect_type = 'START_TURN' AND idempotency_class = 'idempotent')` を SQL レベルで禁止する複合 `CHECK` 制約は持たない（アプリ層の型安全性に依存）。なお、`abandonProcessingAtMostOnceOutbox` (`apps/server/src/db/main-db.ts:753-763`) は `pending` と `processing` の双方を `abandoned` に更新し、`listResumableIdempotentOutbox` (`main-db.ts:734-744`) は `idempotent` のみを抽出するため、リカバリ経路の挙動はモデルと一致している。
3. `CrashLoopDetector` の時刻単調性前提 (`apps/server/src/orchestrator/recovery.ts`)
   - `safeMode_monotone` は固定評価時刻 `now` および非負 `Nat` 演算の下での単調性を証明している。
   - 実コード (`recovery.ts:97-113`) は `ts >= cutoff && ts <= now` で未来時刻も除外するため、OS の壁時計 (`Date.now()`) が NTP 補正等で大きく逆行した場合、直前のクラッシュ記録が `ts <= now` で除外されて一時的に Safe Mode が解除される可能性がある。
4. Coordinator Read-Only 防御および `untrusted` `spawn_worker` の承認必須条件（設計仕様モデルに対する証明）
   - `untrusted_spawn_requires_approval`・`coordinator_untrusted_spawn_waits_human`・`coordinator_readonly_denies_mutations` は Phase 3 / Phase 5 設計仕様（`docs/01-product-spec.md` §2.1, §3.4 および `docs/03-acp-mcp-protocol-spec.md` §2.2, §3.1）に対する先行形式証明である。
   - 実装側では `mcp-catalog.ts` のロール別ツールと `uds-mcp-server.ts` の実行時判定を使う。Chat からの Worker 起動拒否を信頼レベルごとに証明する。実際の接続、所属変更時のトークン失効、ファイル操作の範囲はこの証明の対象外。

### 3. `CircuitBreakerAndArena.lean` と現行実装・設計仕様

1. Engine Circuit Breaker & Quota Failover（設計仕様モデルに対する証明）
   - `open_circuit_blocks_dispatch`・`failover_never_selects_failed_or_open`・`all_open_returns_none`・`tripCircuit_blocks_and_excludes_failed` は Phase 4 設計仕様（`docs/01-product-spec.md` §2.5）に対する先行形式証明である。
   - 現行コードには `EngineId` / `EngineErrorKind`（`QuotaExceededError`）の型定義（`packages/contracts/src/engines.ts:1-18`）およびプロジェクト単位の `autoFailoverEnabled` フラグ（既定 `false`、`packages/contracts/src/domain.ts:62`・`apps/server/src/db/schema.ts:53`）が実装済みだが、エンジン単位 Circuit Breaker 状態機械（`closed` / `open` / `half_open`）と `selectFailoverTarget` / Handoff Packet 生成ランタイムは Phase 4 で実装予定（未実装ギャップ）。
2. Arena 公平性前提 `ValidArena` と現行 `handleForkArena` のギャップ (`apps/server/src/mcp/uds-mcp-server.ts:673-740`)
   - `arena_fairness_shared_snapshot` は、Arena 起動時に解決・固定された単一の `(baseCommit, contextVersion, taskPrompt)` スナップショットを全 Worker へ渡す前提 `ValidArena`（`spawnArena_valid` で構成可能）の下で公平性を証明している。
   - 現行 Phase 3 の `handleForkArena`（`uds-mcp-server.ts:703-736`）は共通の `arenaGroupId` と `baseBranch` を渡してエンジンごとに `SpawnWorkerFromMcp` を逐次 enqueue するのみで、起動前の `baseCommit` SHA および `SharedContext` バージョンの事前固定（スナップショットピン留め）は未実装である。ループ実行中にベースブランチや Shared Context が更新された場合、Worker 間で前提スナップショットがずれる実装ギャップがあるため、Phase 4 で `baseCommit` / `contextVersion` の事前解決・固定が必要。
3. Arena 単一勝者採用 (`adoptWinner`) の不可逆性（設計仕様モデルに対する証明）
   - `adopt_produces_unique_winner`・`adopted_arena_irreversible`・`adoptWinner_twice_fails` は `docs/01-product-spec.md` §2.3 の採用アクション仕様に対する先行形式証明である。
   - 現行コードには `threads.arena_group_id` / `tasks.arena_group_id` の永続化（`apps/server/src/db/schema.ts:75,203`）までが存在し、Split Diff View からの勝者確定（マージ/PR 作成・敗者 Worktree/Thread の `archived` 化・二重採用拒否）を扱う Arena 状態テーブルおよび `adoptWinner` ハンドラは Phase 4 で実装予定（未実装ギャップ）。なお、本モデルは `adoptWinner` による原子的状態遷移を仮定しているため、実実装でも SQLite トランザクション／直列化 `CommandQueue` 経由で `status IN ('running', 'comparing')` の原子的検証と `archived` 一括遷移を強制する必要がある。
