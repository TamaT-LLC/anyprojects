# 08 グループと Project のライフサイクル

[English](./en/08-group-and-project-lifecycle-spec.md) · [仕様索引](./README.md)

本書は AnyProjects の設計上の契約を定める。PR-0 と PR-S3-0 でそれぞれ仕様と形式検証を先に確定する。各段階の導入順は §4 に従う。

## 1. 構成と不変条件

### 1.1 任意の親と完了できる Project（INV-GRP-001）

画面では `RepoGroup` を「グループ」（英語では Group）と呼ぶ。この任意の親が管理するのは共有資産と上限であり、独自の Goal、Task Board、実行用ワークスペースは持たない。同じ資産を使える案件だけをまとめる。たとえば同じ製品の「請求画面の更新」と「検索の高速化」は別々の Project として開始し、先に終わった方だけを閉じられる。グループをまたいで NDA 対象の資産を共有しない。

**1 Project = 1 専属 Project Coordinator = 1 Goal = 1 Task Board = 1 Space の部屋 = 1 WS 購読**。Tasks、Worker、Compare、実行履歴、権限要求と Decision は Project に属する。Host が同時に購読する Project は 1 件まで。親を開いても子の購読を増やさない。`projects.repo_group_id IS NULL` は「未所属」（Ungrouped）。既存の全行をそのまま扱い、従来の作成・実行・購読・権限と並び順を変えない。既存テーブルは再構築しない。

Group Home はグループとポートフォリオの軽量なメタデータと `project_intakes` の投影を使い、子 Project のメッセージストリームを購読しない。Stage 2 の Group Coordinator のストリームを配信するのは、人間がそのグループのルートスレッドを開いている間またはそこに発話するときだけとする。開いただけでは Coordinator は起動しない。

```mermaid
flowchart TD
  H[Human] --> G[Group Home]
  G -->|Stage 1 + 2| Q[EnqueueProjectIntake]
  H -->|Stage 2| C[Group Coordinator]
  C -->|1 hop| Q
  Q --> A[P1 Project Coordinator]
  Q --> B[P2 Project Coordinator]
  A --> W1[P1 Workers]
  B --> W2[P2 Workers]
  A -.->|Decision| H
  B -.->|Decision| H
  DB[(SQLite)] -->|0 tokens| G
```

### 1.2 資産の継承と固定（INV-GRP-002）

| 対象 | グループの正本 | Project での扱い |
| --- | --- | --- |
| Git とローカルフォルダ | 接続先、種別、既定ブランチ、主リポジトリ、setup/copy スクリプトとコピー対象 | 作成時に新しい ID で `project_repositories` と実行設定に複製する。元の ID は `group_repo_id` に残す |
| 検証 | 接続先別の既定 `VerificationSpec` | 新しい repo ID に対応する `repository_verification_specs` を作り、正規化した内容から `specHash` を確定する |
| Routing / Account | エンジン、経路、アカウント参照の既定値 | 作成時の値を固定し、秘密値は複製しない。権限は §1.5 に従う |
| Shared Context | `architecture` と `discoveries` | 所属中は同じ版を参照する。`goal` と `decisions` は各 Project 専用 |

作成時は親の版と所属を再照合し、複製、専属 Coordinator、最初の Intake を一括確定する。後から既定を変更しても既存のスナップショットや進行中の `ExecutionPlan` の `specHash` は変えない。編集時の「グループの既定値も更新」（Also update Group default）は初期状態でオフ。オンのときだけ親の版を照合して同時更新する。進行中の Plan に紐づく仕様は上書きせず、変更には新しい版と再検証を要する。

既存 Project の所属変更は実行中の処理と未配達の指示がない時に行う。パスの一致だけで資産や Context を公開しない。元のスナップショットと固有文書を保持し、親との対応を明示的に確認する。離脱時は参照を切り、古いセッションに親の文書を再注入しない。共有文書は版ごとに差分同期し、書き換え時は全置換する。`discoveries` は要求時のみ取得する。

### 1.3 一文での起票と非割り込み配送（INV-GRP-003）

1. Group Home で宛先を選ばずに一文を送ると新規起票を依頼できる。宛先を選ぶとその Project に届ける。ID の採番前に以下の手順で配送全体を照合する。新規起票の初回受理時だけ、先頭の空行を除いた最初の行から変更可能な表示名を付け、ダイアログを挟まず Project を作る。
2. 新規配送では全宛先の所属・稼働状態・Coordinator・出所を検査し、[06 §3.3](./06-global-home-and-portfolio-plane-spec.md) の宛先別の検査と `EnqueueProjectIntake` を適用する。グループの受理記録、必要な Project 作成、`project_intakes`、即時配達分の `user_message`（`coordinator_inbox`）、必要な燃料補充を同一トランザクションで確定する。
3. `SendPrompt` や `CancelTurn` は呼ばない。実行中の自律ターンはそのまま完了させる。`_pendingNotifications`、通常の会話、自律 Inbox に本文も要約も混ぜない。待機中の Coordinator がターン境界で配達可能な行（§1.7）を `created_at ASC, id ASC` の先頭から配達する。同時刻の ID は受理順で採番する。
4. `StartIntakeTurn` で専用ターン、ユーザーの全文、Inbox 配達済み記録と `delivered_turn_id` を原子的に確定する。区切りを含め 32,768 文字以内の FIFO 先頭部分だけを取り出し、残りを次の境界まで保つ。単体で上限を超す入力は受理前に拒否する。再起動時は配達可能な未配達分を再評価し、配達後に中断したターンは自動再送しない。

未決の Decision がある間は自律起動とクローズを禁止する。Project Coordinator が待機状態に戻ったターン境界では、カードからの返信を含む人間の Intake を配達できる。配達だけで Decision を解決したり権限を付与したりしない。

ライブ配送カードは SQLite の状態を 0 トークンで投影する。配達可能で配達先ターンが未確定なら未配達とする。予約中と取消済みは区別する。配達後は紐づくターンと作業を追跡し、人間の判断待ちを通常の進捗より優先して表示する。対象の作業が終わって初めて完了とする。基本経路は `pending → running → waiting_on_user → completed`。判断が不要なら待機を省き、回答後は実行に戻れる。未読の返信抜粋と Project Coordinator 直通の返信欄を表示する。失敗・中断を成功扱いせず、対象の履歴に案内する。

#### グループ配送の受理記録

同じ Host 内で Group Home と Group Coordinator からの配送を `dispatchId` ごとに直列化する。認可（§1.5）と入力検査を行い、重複宛先は `DUPLICATE_INTAKE_TARGET` で拒否する。Project ID の採番、エイリアスの解決、`(dispatchId, projectId)` ごとの照合より先に、純粋関数 `decide()` が `dispatchId` だけをキーにグループの受理記録を引く。`commandId` が変わっても以下の依頼内容を照合する。

| 記録項目 | 初回受理時の値 |
| --- | --- |
| グループと種別 | 元の `repoGroupId` と、新規起票 `create` または既存宛先 `existing`。Stage 3 の分割配送では宛先ごとに種別を記録する |
| 指定宛先と本文 | `create` は空の宛先集合と入力文のハッシュ。`existing` は Project ID と本文ハッシュの組を Project ID 順に並べる。分割配送の新規起票分は採番前の ID に代えて原文範囲と本文ハッシュを組にする。06 §3.3 と同じくエスケープ解除前の送信文字列をそのまま SHA-256 でハッシュ化する |
| Stage 3 の予約条件 | 宛先ごとに UTF-16 原文範囲、`after` の先行集合、`release_gate` を記録する。新規起票も含め、採番前に同じ発話内の原文範囲で各宛先を識別し、先行集合を原文順に正規化する。省略時は依存なし、ゲートは `landed` とする |
| 出所 | サーバーが確認した `originKind` と `originMessageId`。許容される NULL も区別する |
| 結果 | 新規起票分の Project と Coordinator の ID、および各宛先の Project ID と Intake ID。分割時は原文範囲との対応を残す。採番結果は依頼内容と分けて記録する |

- 依頼内容が一致すれば保存した結果を返す。Project の作成、イベント発行、キュー投入、燃料補充は繰り返さない。`after` や `release_gate` だけの変更を含め、依頼内容が 1 項目でも異なれば `INVALID_STATE`（`details.reason = "DISPATCH_ID_CONFLICT"`）で全件を拒否し、追加宛先だけに配送することもない。同じ ID でグループ配送と Global Home を切り替えた場合も同じ競合とする。宛先別の記録だけが存在する ID は Global Home 経由として扱う。
- 初回受理時に ID と上表の値を含む版付きイベント `RepoGroupDispatchAccepted` を `event_log`（§2.3）に 1 件記録する。本文は含めない。再起動時はコマンド受付前にこのイベントを `seq` 順に再生し、予約条件を含む初回の依頼内容と結果を `OrchestratorState.groupDispatchReceipts` に復元する。旧版の予約条件は省略時の値に変換する。06 の宛先別の記録も `project_intakes` から復元する。解禁・取消後も再送は初回の条件と照合する。所属が変わっても元のグループと結果を保持する。確定前に異常終了すれば記録も副作用も残らない。

#### Stage 3 の配送と受理記録の照会

- **配送 MCP** は再送でも受理記録を引く前に §1.5 を検査する。記録がなければ、現在の人間発話に紐づく認可済みのターンだけが MCP で新規配送できる。[02 §1.3](./02-backend-and-data-spec.md) に従い再起動で中断されたターンを再送せず、新しいターンに元の `originMessageId` を引き継がせない。
- **確定後に応答を失った場合**は、元の Host の Group Home から人間が読み取り専用の WS 照会を行う。再接続後は §3.1 の配送カードからも `dispatchId` を得られる。サーバーは照会権限を確認してからこの ID で復元済みの受理記録を引き、§1.5 の閲覧権限を再確認する。照会に添えた依頼と初回の記録を、`repoGroupId`、`originKind`、`originMessageId` を含む上表の全依頼項目で照合する。出所の根拠は保存済みの記録とし、実行中のターンは要求しない。一致すれば初回の ID だけを返し、不一致なら `DISPATCH_ID_CONFLICT` とする。
- 記録がない場合も閲覧権限がない場合も「受理記録なし」で照会を終える。照会から配送処理に移らず、どの結果でも起票、イベント発行、Inbox 投入、燃料補充、LLM 起動を行わない。

### 1.4 一方向の Group Coordinator（INV-GRP-004）

[06 §1.2 と §6.3](./06-global-home-and-portfolio-plane-spec.md) の `INV-PRI-001` の適用範囲を明確にする。NDA の異なるグループを見渡す `@global` は常に 0 トークン。Stage 2 で人間が単一のグループを選び、明示的に発話した時だけ、そのグループ専用の Group Coordinator を起動できる。通常の一文起票やカード返信では起動しない。

- 取り次ぎは Group Coordinator から Project Coordinator への最大 1 ホップ。Group Coordinator に `spawn_worker`、Arena 起動、コード変更を許すツールを渡さない。実装は必ず Project に帰属する。
- 完了、質問、権限要求、Decision、Subscription、クローズから Group Coordinator を起こす経路は 0 本。Project から人間に直接提示する。カードの描画や既読化で LLM は起動しない。
- Project の自律ターン燃料をリセットできるのは人間起点のターンと、そのターン中に受理した新規配送だけ。サーバーが起点を検証し、受理時に宛先ごとに一度だけ補充する。後続の配達、Inbox、Subscription、再接続では補充しない。

分割時は共通の前置き、宛先に該当するユーザー原文の範囲、担当境界の見出しを必須とする。たとえば「担当は X。Y と Z は別の Project に配送済み」と記す。サーバーが UTF-16 のオフセットを検証して人間の元のメッセージから該当範囲を切り出し、他の Project の作業は担当名だけを示す。共有を明示していない他案件の本文は含めない。曖昧な範囲や重複は人間に確認し、全件の検証後に一括確定する。

### 1.5 信頼とリモート権限（INV-GRP-005）

| 経路 | 許可条件と拒否時の動作 |
| --- | --- |
| Group Coordinator の台帳参照 | 同じグループの有効な Project に限り、状態の列挙値、件数、人間が確定した安全なタイトルだけを返す。外部由来・出所不明のタイトルは `untrusted` として伏せる。抜粋、質問、ログ、パス、自由記述を返さない |
| 配送 MCP | `trustLevel === "trusted"`、信頼済みの台帳、同一グループの有効な宛先を要求する。専用スレッドの現在のターンが `triggerKind === "user"` かつ `dispatched` / `streaming` で、指定の発話がそのターンの人間発話と一致することも検証する。欠落または `untrusted` なら `forbidden`。受信側の粘着 `untrusted` は維持する |
| 受理記録の照会（§1.3） | `local` / `full` の人間に限る。元のグループと全宛先の閲覧権限を再確認する。権限外の記録の有無も明かさない。`supervisor` は `REMOTE_SCOPE_FORBIDDEN`。MCP には公開しない |
| 作成・所属変更・設定・配送・クローズ・昇格 | `local` または `full` に限る。`supervisor` は `REMOTE_SCOPE_FORBIDDEN`。サーバーがコマンド受付と確定の両方で検査する |
| `supervisor` の表示 | 親子ともに `active` の Project に付随するグループの最小メタデータだけを返す。初期表示、差分、再接続のすべてで `archived` / `trashed` を件数やタイトルからも除く |
| 権限の継承 | グループの上限と Project の要求の共通部分に限る。未承認フォルダの `sharedWrite` は無効。ロールによる拒否を優先し、特権操作は毎回人間が個別承認する。`untrusted` に自動承認を与えない |

`REMOTE_COMMAND_ACCESS` では `CreateRepoGroup`、`CreateRepoGroupFromProject`、`UpdateRepoGroup`、`AssignProjectRepoGroup`、`EnqueueProjectIntake`、`CloseProject` を `"full"` に設定する。`ManageLibraryItem` も `target.kind === "repo_group"` の場合に `"full"` を維持する。実行できるのは `local` または `full` のみとし、`supervisor` は副作用の発生前に `REMOTE_SCOPE_FORBIDDEN` で拒否する。

外部通知を含む Project の原文を、兄弟への信頼済み指示に転用してはならない。人間向け投影と MCP の入力を分離し、`untrusted` 由来の Shared Context 提案は人間の精査を経るまで共有しない。

### 1.6 Worker 予算、競合と完了（INV-GRP-006）

同一グループの全 Project について、稼働中と起動予約済みの Worker を重複なく数える。Compare の候補と再試行も含め、追加分との合計が `maxConcurrentWorkers` 以下のときだけ枠を確保する。Project 側の上限も守る。予約と集計は同じ直列化区間で行い、終了または起動失敗時に一度だけ解放する。上限超過時は待機し、使用数未満への設定変更は拒否する。

同じグループの異なる Project が同じ物理リポジトリを変更した場合、作成時に複製した ID ではなく正規のリポジトリ識別子で照合する。固定チェックポイント間の正規化済み変更パス集合に共通要素が 1 件でもあれば、双方の自動採用・自動リベースを止め、対象と根拠を示す競合 Decision を人間に渡す。解決後は最新の基準で再検証する。

**クローズの確定手順**

1. 配達可能な未配達 Intake、クローズを阻む予約（§1.7）、未完了の `WorkRequest`、稼働中またはキューに残るスレッド（予約プロンプトを含む）、未決 Decision・権限要求、未完了の検証、PR 監視がすべて 0 件であることを確認する。残っていれば種類と件数を表示する。
2. 継続中の Subscription は停止対象として明示し、停止に同意しない場合は閉じない。任意で Project の `decisions` からグループの `architecture` へ昇格する差分を提案する。人間が 1 クリックで採用した時だけ対象セクションを CAS 更新する。Undo も適用後の版を照合する。
3. コマンドキューで配送・起動・クローズを直列化し、同じ書き込みトランザクション内で所属、版、全阻害条件を再検査する。新着が先なら閉じず、クローズが先なら新着を拒否する。版の競合時は変更をロールバックして再表示する。
4. Subscription を無効化し、選択した昇格と Project・終了済み Worker・Arena のアーカイブを一括確定する。遅れて届いた起動通知も有効状態を再確認する。履歴とグループ資産を保持し、兄弟は稼働を続ける。

### 1.7 Stage 3 ②-A 先行作業を条件とする予約配送（INV-GRP-003〜006）

**一括受理と配達順**

1. 同じグループで、同じ `trusted` の人間発話（`originMessageId`）から、新規起票を含む全宛先の UTF-16 原文範囲と `after` を一括登録する。§1.4〜1.5 に従い、同じ一括依頼内で先行 Intake を特定し、依存関係が有向非巡回グラフ（DAG）になることを検査する。自己参照、循環、存在しない参照、別グループ・別発話への参照があれば起票も含め全件を確定前に拒否する。§1.3 の再送照合には原文範囲、正規化した依存関係と解禁条件も含める。
2. 依存なしは `ready`、依存ありは `held` とする。`held` を `coordinator_inbox` に入れない。配達時は未配達の `ready` と `released` だけを受理順に並べる。古い予約があっても同じ Project の通常配送は進む。解禁前に始まったターンは中断しない。
3. 後続を持つ先行 Intake の手前でバッチを切り、先頭に来たら `StartIntakeTurn` で単独配達する。配達ターンから対象の `WorkRequest` を一意にたどれる場合だけ、`WorkRequest.closure.outcome`（`completed` / `cancelled` / `failed`）を決済に使う。`chat_only`、`unrouted`、結果の欠落、`reopen` で変わるカード表示は成功の根拠にしない。

**決済と解禁**

受理時に先行 Intake ごとの `release_gate` を固定する。既定は `landed`。明示指定時だけ `work_completed` を許す。次の順で判定し、`settled_outcome` と `settled_at` を一度だけ確定する。再開や再送で決済を覆さない。

| 先行 Project と作業の状態 | 決済 |
| --- | --- |
| 決済までに一度でも外部入力などで `untrusted` になった | `blocked_untrusted`。着地しても人間の確認が必要 |
| `closure.outcome` が `failed` または `cancelled` | それぞれ `failed` または `cancelled` |
| `completed` で、コード変更のない調査または `work_completed` | `succeeded` |
| `completed` で Git の変更を伴い、`landed` を要求 | 対象の `PullRequestMerged` または当該変更を含む既定ブランチの前進を確認した時点で `succeeded` |
| それ以外（未マージの worktree だけで完了した場合を含む） | 未決済。証拠の到着または人間の判断を待つ |

- 先行 Intake がすべて `trusted` のまま各条件を満たし、全件が `succeeded` になった時だけ自動解禁する。純粋な `Orchestrator` が記録済みの事実から判断し、最後の決済、対象の `held → released`、Inbox への 1 回の投入を同一トランザクションで確定する。Git の観測と DB 書き込みは判断の外で行う。
- 条件がそろわない予約は `held` に保つ。先行作業中も、失敗・取消・信頼未確認の場合も、次の両操作を選べる。人間がカードの「今すぐ送る（手動解禁）」を 1 クリックすると、`released` への更新と Inbox への 1 回の投入を同時に確定する。「予約を取り消す」を選ぶと `cancelled` になる。両操作は `local` / `full` 限定で、`supervisor` は `REMOTE_SCOPE_FORBIDDEN`。確定時に権限・所属・予約状態を再検査し、競合しても一度しか遷移させない。後から全先行が成功しても取消済みの予約は復活させず、手動解禁済みの行を再投入しない。
- 自動・手動とも中継 LLM は 0 トークン。後続の本文は初回受理時に固定した `trusted` な人間の原文スライスだけとし、先行の出力や要約を加えない。§1.4 の担当境界は本文と分けて扱う。燃料補充は初回受理時の 1 回に限る。
- `CloseProject` は、対象 Project 宛ての `held` または対象 Project の未決済 Intake を先行条件とする `held` が 1 件でも残る間は拒否する。解禁・取消後も §1.6 の全条件を再検査する。

## 2. SQLite スキーマと無停止移行（DB v30・v31）

### 2.1 追加テーブル

v29 からの移行では外部キーを有効にし、以下の DDL、§2.2 の列追加と索引、版更新を同一トランザクションで実行する。時刻は Unix ミリ秒、ID は既存と同じ文字列とする。

06 §4.1 を経由せず v29 から直接移行する場合も、書き込みトランザクションの冒頭で、v30 の DDL や版更新より先に次の検査を行う。

- アーカイブやゴミ箱を含む全行に対して `SELECT 1 FROM projects WHERE id = '@global'` を実行する。該当行があればロールバックし、復旧手順を添えた `Phase10MigrationError` でデーモンの起動を停止する。既存 Project の ID を自動で変更・転用しない。移行後はグループからの起票を含むすべての Project 作成経路で、イベント発行前に `GLOBAL_SCOPE`（`@global`）と `CHAT_SCOPE`（`@chats`）を `INVALID_STATE` で拒否する。
- `project_intakes` が既に存在する場合は `SELECT 1 FROM project_intakes WHERE id IS NULL LIMIT 1` を実行する。該当行があればロールバックし、復旧手順を示して起動を停止する。代替 ID は採番しない。

`project_intakes` の ID 列は 06 §4.1 と同じ `id TEXT PRIMARY KEY` に揃える。通常の rowid テーブルではこの宣言だけで NULL を排除できない。すべての書き込みで ID が NULL でないことを事前に検査し、両経路で以下の挿入・更新トリガーを共通に設ける。

```sql
CREATE TABLE IF NOT EXISTS repo_groups (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  library_status TEXT NOT NULL DEFAULT 'active'
    CHECK (library_status IN ('active','archived','trashed')),
  library_changed_at INTEGER NOT NULL DEFAULT 0,
  library_version INTEGER NOT NULL DEFAULT 0,
  max_concurrent_workers INTEGER NOT NULL DEFAULT 4 CHECK (max_concurrent_workers >= 1),
  permission_mode TEXT NOT NULL DEFAULT 'standard'
    CHECK (permission_mode IN ('standard','auto_worktree','auto_trusted')),
  default_coordinator_engine TEXT NOT NULL,
  default_worker_engine TEXT NOT NULL,
  routing_preset TEXT NOT NULL DEFAULT 'balanced'
    CHECK (routing_preset IN ('balanced','speed','quality')),
  slot_profile_overrides_json TEXT,
  slot_route_overrides_json TEXT,
  engine_account_overrides_json TEXT,
  worktree_setup_script TEXT,
  worktree_copy_paths TEXT NOT NULL DEFAULT '[]',
  coordinator_thread_id TEXT UNIQUE REFERENCES threads(id),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS repo_group_repositories (
  id TEXT PRIMARY KEY NOT NULL,
  repo_group_id TEXT NOT NULL REFERENCES repo_groups(id),
  root_path TEXT NOT NULL,
  checkout_identity TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('git','folder')),
  default_base_branch TEXT NOT NULL,
  is_primary INTEGER NOT NULL DEFAULT 0 CHECK (is_primary IN (0,1)),
  shared_write INTEGER NOT NULL DEFAULT 0 CHECK (shared_write IN (0,1)),
  verification_spec_json TEXT,
  UNIQUE (repo_group_id, root_path)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_group_primary_repo
  ON repo_group_repositories(repo_group_id) WHERE is_primary = 1;

CREATE TABLE IF NOT EXISTS repo_group_context_docs (
  repo_group_id TEXT NOT NULL REFERENCES repo_groups(id),
  doc_name TEXT NOT NULL CHECK (doc_name IN ('architecture','discoveries')),
  version INTEGER NOT NULL DEFAULT 1,
  last_rewrite_version INTEGER NOT NULL DEFAULT 0,
  sections_json TEXT NOT NULL DEFAULT '[]',
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (repo_group_id, doc_name)
);

CREATE TABLE IF NOT EXISTS repo_group_context_entries (
  id TEXT PRIMARY KEY NOT NULL,
  repo_group_id TEXT NOT NULL,
  doc_name TEXT NOT NULL,
  author_role TEXT NOT NULL,
  source_project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
  source_thread_id TEXT REFERENCES threads(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','retired')),
  retired_reason TEXT,
  absorbed_into TEXT,
  version_added INTEGER NOT NULL,
  retired_at_version INTEGER,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (repo_group_id, doc_name)
    REFERENCES repo_group_context_docs(repo_group_id, doc_name)
);
CREATE INDEX IF NOT EXISTS idx_group_context_version
  ON repo_group_context_entries(repo_group_id, doc_name, version_added, created_at);

CREATE TABLE IF NOT EXISTS project_intakes (
  id TEXT PRIMARY KEY,
  dispatch_id TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id),
  coordinator_thread_id TEXT NOT NULL REFERENCES threads(id),
  wire_body_sha256 TEXT NOT NULL,
  body_text TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  delivered_turn_id TEXT REFERENCES turns(id),
  origin_kind TEXT CHECK (origin_kind IN ('human_direct','group_coordinator')),
  origin_message_id TEXT,
  UNIQUE (dispatch_id, project_id)
);
CREATE TRIGGER IF NOT EXISTS project_intakes_require_id_insert
  BEFORE INSERT ON project_intakes WHEN NEW.id IS NULL
BEGIN
  SELECT RAISE(ABORT, 'MISSING_INTAKE_ID');
END;
CREATE TRIGGER IF NOT EXISTS project_intakes_require_id_update
  BEFORE UPDATE OF id ON project_intakes WHEN NEW.id IS NULL
BEGIN
  SELECT RAISE(ABORT, 'MISSING_INTAKE_ID');
END;
CREATE INDEX IF NOT EXISTS idx_project_intakes_project_created
  ON project_intakes(project_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_project_intakes_fifo
  ON project_intakes(project_id, created_at, id) WHERE delivered_turn_id IS NULL;
```

### 2.2 既存テーブルと再実行

`ensureColumnsIdempotent` で列の存在を調べ、不足分だけを追加する。[06 §4.1](./06-global-home-and-portfolio-plane-spec.md) の形の `project_intakes` が先に存在する場合も、出所列を同じ手順で補う。

```ts
ensureColumnsIdempotent(db, "projects", [
  ["repo_group_id", "TEXT REFERENCES repo_groups(id) ON DELETE SET NULL"],
]);
ensureColumnsIdempotent(db, "project_repositories", [
  ["group_repo_id", "TEXT REFERENCES repo_group_repositories(id) ON DELETE SET NULL"],
]);
ensureColumnsIdempotent(db, "project_intakes", [
  ["origin_kind", "TEXT CHECK (origin_kind IN ('human_direct','group_coordinator'))"],
  ["origin_message_id", "TEXT"],
]);
```

```sql
CREATE INDEX IF NOT EXISTS idx_projects_group ON projects(repo_group_id);
CREATE INDEX IF NOT EXISTS idx_project_repositories_group_repo
  ON project_repositories(group_repo_id);
PRAGMA user_version = 30;
```

既存行の追加列はすべて NULL。全行の書き戻し、テーブル再構築、同期 VACUUM を行わない。新規作成、v29 からの直接移行、06 §4.1 からの移行と各再実行で、`PRAGMA table_info(project_intakes)` の全項目（`notnull` と `pk` を含む）、索引、外部キー、トリガーを照合する。失敗時は版も含めて戻す。親の設定や台帳を編集するたびに `repo_groups.version` を進める。接続先があれば主リポジトリは必ず 1 件とする。JSON は確定前に既存の契約で検証する。setup/copy のコマンドはセットアップスクリプトに、コピー対象の許可リストは `worktree_copy_paths` に保存する。実行前にサーバーがコピー元とコピー先の権限を再確認する。

- `group_repo_id` は出所の参照。親子の所属一致をサーバーで確認する。親の接続先を削除しても子の実行設定と検証仕様を消さない。グループのアーカイブだけで子を自動的に未所属にしない。
- グループの Context の版は Project 文書の版とは独立して照合する。昇格時の差分と Undo 用の逆差分をキュレーション記録に保存する。
- Stage 1 から `origin_kind` と `origin_message_id` を NULL 許容で確保する。直接入力は `human_direct`、メッセージが未作成なら ID は NULL。Stage 2 の `group_coordinator` には元の人間のメッセージ ID を必須とし、同一グループ・起動中のターンとの対応を受理時に検証する。NULL を信頼や燃料補充の根拠にしない。出所はサーバーが記録する。
- `coordinator_thread_id` は `project_intakes` では宛先、`repo_groups` では Stage 2 専用スレッドを指す。後者は Stage 1 で NULL。既存の `threads` 制約に合わせ、Stage 2 では保存上 `role='chat'`、`project_id IS NULL`、`read_only=1` とし、親との一意な紐付けで識別する。通常の `@chats`、移動、汎用 Chat の権限経路から除外し、専用の MCP 許可リストだけを使う。Stage 2 で DDL の変更は不要。

### 2.3 イベントの帰属

`event_log.project_id` は `TEXT NOT NULL` で、`projects` への外部キー制約はない。コマンドの受付経路にかかわらず、イベントごとに帰属先を決める。

| ドメインイベント | `event_log.project_id` の値 | 再起動時に復元する内容 |
| --- | --- | --- |
| `RepoGroupCreated`、`RepoGroupUpdated`、`RepoGroupContextUpdated` | `'@global'`（`GLOBAL_SCOPE`）。ペイロードでグループを識別 | グループ台帳、設定、Shared Context とその版 |
| `RepoGroupDispatchAccepted` | `'@global'` | §1.3 の受理記録を `dispatchId` ごとに再生し、宛先別の原文範囲、`after`、`release_gate` と採番結果を復元 |
| `ProjectGroupAssigned`、`ProjectClosed` | 対象の Project ID | 所属とアーカイブ状態 |
| `WorkRequestUpserted`（PR-S3-1 で `outcome` を追加） | 作業を持つ Project ID | `work_requests.data_json` から `closure.outcome` を含む最新版を復元。旧版の結果欠落を成功扱いしない |
| `ProjectIntakeEnqueued` | 各宛先の Project ID | `project_intakes` の原文、出所、依存先 ID、ゲート、予約・配達状態。初回 `held` には Inbox 項目を作らない |
| `ProjectIntakeSettled` | 先行 Intake の Project ID | 当該 Intake の `settled_outcome` と `settled_at`。作業の再開後も確定値を維持 |
| `ProjectIntakeReleased`（自動・手動）と `InboxItemEnqueued` | 後続 Intake の Project ID | `released` と同じ Intake ID の Inbox 項目を照合。解禁理由はイベントに残し、配達済みの行は再投入しない |
| `ProjectIntakeReservationCancelled` | 後続 Intake の Project ID | `cancelled` を維持し、Inbox 投入と以後の解禁対象から除外 |

PR-S3-2 では決済・解禁・予約取消のイベントを追加する。イベントと台帳の更新は §1.7 の単位で同時に確定する。再起動時は §1.3 の再生と、`project_intakes`、`coordinator_inbox`、作業台帳の読み込みをコマンド受付前に終える。旧版のイベントは版ごとに変換する。復元だけで解禁コマンドを再発行したり、燃料を補充したりしない。

`@global` に帰属してもペイロードをそのまま一斉配信しない。§1.5 の閲覧制限と §1.1 の購読範囲を適用してから投影を配信する。

### 2.4 Stage 3 の無停止移行（DB v31）

v30 から同一書き込みトランザクションで不足する NULL 許容列だけを追加し、最後に版を進める。新規 DB も同じ手順を通す。テーブル再構築と既存行の書き戻しは行わない。

```ts
ensureColumnsIdempotent(db, "project_intakes", [
  ["hold_status", "TEXT CHECK (hold_status IN ('ready','held','released','cancelled'))"],
  ["after_intake_ids_json", "TEXT"],
  ["release_gate", "TEXT CHECK (release_gate IN ('landed','work_completed'))"],
  ["settled_outcome", "TEXT CHECK (settled_outcome IN ('succeeded','failed','cancelled','blocked_untrusted'))"],
  ["settled_at", "INTEGER"],
]);
```

```sql
PRAGMA user_version = 31;
```

既存行の `hold_status IS NULL` は即時配達の `ready` と同じ扱いとし、配達済みの行は再送しない。`after_intake_ids_json` は検証済みの先行 Intake ID 配列。`settled_at` は決済時刻（Unix ミリ秒）で、未決済なら結果とともに NULL。失敗時は版も戻し、再実行時に列や配送を重複させない。

## 3. 画面と操作

### 3.1 LeftSidebar と Group Home

幅 252px の LeftSidebar に折りたためるグループ見出しを置く。見出し名で Group Home を開き、開閉ボタンは `aria-expanded` を更新する。Project 行の字下げは未所属と同じに保つ。折りたたんでも選択、購読、実行を変えない。

Group Home には一文入力、既存の宛先選択、ライブ配送カードを置く。カードのキーは `(dispatchId, projectId)`。再接続時は同じカードを更新する。許可された人間だけに対象 Project の最新の未読返信を短く表示し、本文は Project で開く。抜粋は `@global` に送らない。返信は宛先を固定した新規 Intake とし、Group Coordinator を経ずに 1 ホップで届く。クローズ済みの宛先には送信させない。

### 3.2 Space View とモバイル

[07 §2・§4](./07-space-view-spec.md) に従い、部屋の名札にグループのバッジを添える。所属・表示順・折りたたみはスロット計算の入力に加えない。残る Project ID と机の番号を先に確保し、新規 ID にだけ空き番号を割り当てる。`INV-SPC-001` に従い、決裁は Host、Project、Thread、購読世代を照合したドロワーで行う。フロアには決裁ボタンを置かない。

モバイルでは一覧からグループを選び、1 列のカードで宛先と状態を確認する。返信欄の直上に宛先を残し、IME 変換中には送信しない。再同期中は送信を止め、下書きを宛先別に保持する。`supervisor` には §1.5 のメタデータだけを表示し、入力欄や変更操作を出さない。

### 3.3 Stage 3 ① 会話内の配送カードと相談

- Group Coordinator の会話では、元の人間発話（`originMessageId`）直下に §3.1 と同じキーで配送カードを固定する。進捗、要対応、完了、予約状態を台帳から 0 トークンで投影し、再接続時も同じ位置で更新する（Zero-Flicker）。画面固定の「要対応・最新完了」ストリップを索引とし、直近 40 件に元発話がない依頼も載せる。
- 終端カードの「結果をもとに相談」（Consult with result）を押すと、§1.5 の安全な Project 名、終端結果の列挙値、マージを確認した PR の番号や検証済みの着地 SHA だけを構造化して入力欄の下書きに挿入する。未信頼の自由記述を含めない。人間が確認して送信した時だけ、通常の `triggerKind === "user"` の新しい発話となる。
- Project から Group Coordinator への起動経路は 0 本のまま保つ。子 Project の自由記述は LLM の再開用 Context にも入れない。人間の UTF-16 原文を必要とする §1.4〜1.5 に従い、完了時に自動で相談を始める方式（②-B）は採用しない。`supervisor` には会話、カード、索引、相談・予約操作を初期表示、差分、再接続のいずれでも配信・表示しない。

## 4. 段階導入と検証

| 段階 | 変更範囲 | 受け入れ条件 |
| --- | --- | --- |
| PR-0 | 本仕様、TLA+、Lean 4 | 生成差分ゼロ。検査条件を崩した負例が失敗する |
| Stage 1 / PR-1 | DB v30、グループ化、継承作成、配送、予算、競合 Decision、クローズのサーバー処理 | 移行の再実行、再送、再起動、同時到着、予約の競合、権限拒否と未所属の互換性を検査する |
| Stage 1 / PR-2 | サイドバー、Group Home、Space、モバイル、グループの Shared Context、完了と昇格 UI | CAS と Undo、直通返信、再接続、表示制限を確認する。日英 × 3 画面幅で Bombadil を実行する |
| Stage 2 / PR-3 | 任意の Group Coordinator と Project 編成 MCP | 発話の起点、担当範囲の分割、ツール制限、逆方向の起動が 0 件であることを検査する |
| Stage 3 / PR-S3-0 | 日英正本、TLA+、Lean 4 | 生成差分ゼロ。誤解禁、手動操作の欠落と本文混入を変異検査で検出する |
| Stage 3 / PR-S3-1 | `WorkRequest.closure.outcome`、① Group Coordinator の会話で元の人間発話直下に固定する配送カード、要対応・最新完了ストリップ、「結果をもとに相談」で下書きに構造化参照を挿入する UI | 直近 40 件の範囲外、再接続、逆方向起動ゼロ、自由記述の除外と人間による送信を確認する |
| Stage 3 / PR-S3-2 | DB v31 無停止移行、②-A のサーバー処理。`after` DAG 検証、受理記録の照会、単独配達、`landed` / `untrusted` の決済、同一トランザクションでの自動解禁、手動解禁・取消 | 旧行互換、移行再実行、再起動、複数先行、手動操作と遅延決済の競合、クローズ阻害を検査する |
| Stage 3 / PR-S3-3 | Group Coordinator MCP の `after` 付き一括分割予約、Group Home の保留カード操作 | 権限拒否と一連の配送を日英 × 3 画面幅で Bombadil 検証する |

**PR-1 の回帰検査**

- `D → [P1]` の受理後に `D → [P1, P2]` を再送する。別のケースでは最初に 2 件を受理してから宛先を減らす。どちらも新規 Intake を書き込まず `DISPATCH_ID_CONFLICT` を返す。宛先と本文の組の順序だけを変えた場合は元の結果を返す。
- 宛先未指定の起票で応答を失い、再起動後に同じ `dispatchId` と新しい `commandId` で再送する。元の ID が返り、Project、Coordinator、Intake、Inbox 項目が各 1 件のまま、燃料の再補充もないことを確認する。
- 既存 Project の `@global` 衝突や既存 Intake の NULL ID で版を進めず移行を中止する。移行成功後も予約 ID による Project 作成と、Intake ID が NULL になる挿入・更新を拒否する。

**PR-S3-2 の回帰検査**

- 新規起票を含む予約の確定直後に応答を失い、再起動で元のターンが `TurnInterrupted` になった状態を作る。`local` / `full` の人間が §1.3 の照会で元の依頼を指定すると、手動解禁・取消後も初回の ID が返る。同じ `dispatchId` で `after` だけ、または `release_gate` だけを変えると、どちらも `DISPATCH_ID_CONFLICT` になる。
- 未受理の ID を照会しても新規配送されず、`supervisor` には照会を許さない。記録の有無を問わず、中断したターンや、元の `originMessageId` を指定した別ターンからの配送 MCP は `forbidden` とする。いずれも起票・再投入・燃料補充・起動がないことを確認する。

[GroupProjectIntake](../verification/tla/group-project-intake/GroupProjectIntake.tla) は 2 件の Project の配送順、予約解禁、起動、燃料とクローズを有限範囲で検査する。[GroupStage3Baton](../verification/tla/group-stage3-baton/GroupStage3Baton.tla) は先行 2 件の決済と手動操作の競合を検査する。[GroupIsolationAndDispatch](../verification/lean/GroupIsolationAndDispatch.lean) は出所、表示、権限継承、合計予算、競合判定、全先行の解禁条件、原文の保全、FIFO とクローズ条件を証明する。SQL の原子性、実際の認証や画面挙動は後続 PR で検査する。
