[English](./en/01-product-spec.md) | 日本語

# 01. プロダクト・機能・UI 仕様書

## 1. プロダクト概要

**AnyProjects** は、開発者がローカル環境に導入・サブスクリプション認証済みの複数のコーディングエージェント（Claude Code / OpenAI Codex / Google Antigravity / xAI Grok Build）を ACP (Agent Client Protocol) 経由で束ね、単一のプロジェクト空間で協調稼働させるローカルファーストの Control Plane である。

* CLI コマンド名: `anyprojects`（短縮エイリアス: `anyp`）
* ターゲット OS: macOS ファースト（`launchd` 常駐デーモン + Electron デスクトップシェル + Web UI）

---

## 2. コア機能仕様

### 2.1 異種混合 Coordinator × Worker オーケストレーション
* Chat は単独で開始でき、所属先は最大1件の Project とする。各 Project は任意の数の Chat とリポジトリ、1つの継続的な Coordinator Thread を持つ。タスクと Shared Context は Project に属する。
* Chat は会話ごとの作業フォルダでファイルを編集できる。所属中はプロジェクトの共有情報やリポジトリの概要を参照できる。Worker の起動とタスク管理は Coordinator が担当する。
* リポジトリの接続があれば1件を既定とする。Coordinator は既定に追従し、各 Worker は作成時に選んだ1件または Git なしの Workspace に固定する。複数のリポジトリにまたがる作業は対象ごとに Worker を分け、Coordinator が結果を取りまとめる。
* Coordinator の責務: ユーザーとの対話、要件のスコープ分解、適切なエンジンを選んだ Worker の並列起動（`spawn_worker` / `fork_arena`）、Worker 成果物の検収、Shared Context の更新のみを行う。**自らリポジトリのコードを編集してはならない。**
* Worker の責務: 割り当てられた Git Worktree または専用の作業ディレクトリで実装・テスト・調査を遂行し、完了・ブロック・質問時に必ず内蔵 MCP の `finish` ツールを呼び出して構造化レポートを返す。
* エンジン適材適所編成: Project のデフォルト設定に加え、タスク単位でエンジン・モデル・Effort を指定可能（例: Coordinator = Claude Fable、全体調査 Worker = Grok Build、並列実装 Worker = Codex、クロスレビュー Worker = Antigravity）。

### 2.2 `/btw`（脇道タスクの非ブロッキング即時切り出し）
Coordinator と議論中に思いついた別件の修正や調査を、Coordinator の文脈や推論ターンを一切ブロックせずに切り出す機能。

* 起動フロー
  1. ユーザーが Composer から `/btw [--engine <id>] [--from <workerId>] <指示>` を送信する。
  2. Server は Coordinator の LLM ターンを回さず、`BtwRequested` コマンドから直接 Worker を起動する。入力欄で接続先または Workspace を選ぶ。
  3. Coordinator の `coordinator_inbox` には `wakes: false` の `btw_spawned` アイテムのみを記録する（Coordinator を待機から起こさず、次回ターン時に「裏で `/btw` が走っている」事実だけをプリアンブルで共有する）。
* ブランチ起点ルール
  * Git を使う場合は選択したリポジトリのローカル base branch が指す現在の commit SHA（ネットワーク `git fetch` は行わない）。
  * `--from <workerId>` では元の Worker のリポジトリを引き継ぎ、そのチェックポイントまたは Worktree の起点から分岐する。Workspace はこの指定に使えない。
  * メインチェックアウトの未コミット変更は含めない。
* UI 表現と通知
  * Coordinator チャットのタイムラインには会話メッセージではなくコンパクトな `btwChip`（ステータスバッジと、クリックで該当 Worker を開くリンク）のみを表示する。
  * `/btw` Worker の完了・質問は OS ネイティブ通知および Task Board でユーザーへ直接通知する。
* Read-Only バリアント（`/ask` または `/btw --read-only`）: 選択した作業先でファイル変更を許可しない。通常の Git 参照は新しい Worktree を作成せず、Git の履歴から分岐するときは読み取り専用の detached HEAD を使う。

### 2.3 `/fork` と Arena（Best-of-N 異種エンジン同時比較）
同じ前提条件から複数のアプローチや異なるエンジンを競わせ、実際の成果物や作業結果を見比べて採用する案を決める機能。

* 単一 `/fork` は元の会話の対象を引き継ぐ。Git ありでは指定したターン境界の Git Checkpoint Ref と会話時点（`fork_from_seq`）から新しい Worker Thread + Worktree を分岐する。Workspace では会話を引き継ぎ、ファイルは複製しない。同種エンジンかつ `caps.fork === true` の場合は ACP `session/fork` を fast path として利用し、異種エンジンまたは `fork` 非対応エンジン（Grok 等）では決定的 Rehydration を用いる。
* Arena 実行（`fork_arena`）
  * 1つの Arena につき1件の接続先を選ぶ。異なるリポジトリのチェックポイントは使わない。Git の接続が0件の場合は比較・採用を開始できない。
  * 2〜4個のエンジン（例: `["claude", "codex"]`）に対し、① 同一 `baseCommit`（Checkpoint Ref）、② 同一タスクプロンプト、③ 同一 `SharedContext` バージョンを渡して並列実行する（公平性の3条件）。
  * Worktree セットアップフック: Worktree には `.env` や `node_modules` が引き継がれないため、Project 設定で `worktreeSetupScript`（例: `.env` シンボリックリンク作成、`pnpm install --offline` 等）を定義でき、Worktree 作成直後に自動実行する。
  * 比較を開始するときは会話の Compare から依頼と2〜4個のエンジンを選ぶ。Web 変更のプレビューを依頼する場合、全候補のプロンプトに同じ条件を加える。送信前は編集・キャンセルできる。`/arena` で明示的に指定したプロンプトはそのまま渡す。
  * Compare の権限モードは `auto_trusted` が初期値。候補ごとに承認・拒否でき、信頼済みの要求は比較画面で一括承認できる。プロジェクトの既定値を使うか、`standard`、`auto_worktree` も選べる。
  * 特権コマンドを検出すると、Compare を含むすべてのモードで個別承認を求める。ローカルまたはフルアクセスの端末で入力全文を確認して、今回だけ承認できる。監督者は承認トレイで拒否できる。開始後の強制停止はできない。検出対象は ACP の要求に現れるコマンドに限られ、スクリプト内部や動的に組み立てた操作は見逃す場合がある。
  * 比較・採用は [成果物の比較](#35-arena-での成果物の比較) で行う。採用時は勝者ブランチをベースにマージするか PR を作成し、他の候補をアーカイブして Worktree を片付ける。

### 2.4 Reminders（スレッドの一時保留と再浮上）
* 進行中または確認待ちの Worker スレッドに対し、日時または相対時間（例: 2時間後、翌朝 9:00）を指定して `reminded` 状態へ退避できる。
* 左ペインのアクティブ一覧から隠れて Reminders セクションに移り、指定時刻（スリープ復帰時は wall-clock 経過を再評価）になると OS 通知とともに `coordinator_inbox` へ再通知される。

### 2.5 クォータ枯渇 Handoff（エンジン間フェイルオーバー）
* 特定エンジンがレートリミット上限（`QuotaExceededError`）に達した場合、エンジン単位の Circuit Breaker を開いて同一エンジンの他 Worker への連鎖リトライを止める。
* 平時に Worker が記録している `checkpoint` と最新の Git Checkpoint Ref から、旧エンジンの追加 LLM 呼び出しなしで Handoff Packet を決定的に組み立てる。
* 既定動作は UI 上での「ワンクリック引き継ぎ提案」（例: 「Claude の利用枠上限に達しました。現在の Worktree と進捗を引き継いで Codex で続行しますか？」）とし、完全自動フェイルオーバーは Project ごとの明示オプトイン設定とする（エンジン間の権限・課金モデル差を尊重するため）。

### 2.6 Shared Context と Shared Task Board
* Shared Context
  * プロジェクト内でスレッドをまたいで共有する構造化ドキュメント（`goal`, `architecture`, `decisions`, `discoveries`）。
  * SQLite を正本としてバージョン管理し、全エージェントのターン開始時に差分を自動で注入するため、途中でエンジンを切り替えても前提知識が失われない。
  * 必要時はワンクリックでリポジトリ内の `docs/` 等へ一方向エクスポート（PR 用ファイル出力）が可能。
* Shared Task Board
  * プロジェクト内の全タスク（`queued` / `in_progress` / `review` / `merged` / `cancelled`）をカンバンおよびリスト形式で可視化。
  * 各カードに担当エンジンアイコン、進捗要約（最新 `checkpoint`）、他 Worker との未コミット込みファイル競合バッジを表示する。担当スレッドの差分と PR 作成画面を開くことができ、承認依頼は Inbox にまとめる。

### 2.7 Subscriptions（外部イベント駆動の自律トリガー）
スターターレシピを選び、設定を確認してから作成する。Cron にはプリセットと即時実行（`Run now`）がある。ローカルの Cron は既定で信頼済みとして扱う。

* 対応ソース
  1. `github_pr`: 指定リポジトリの新規 PR / レビューコメント検知（`gh` CLI ポーリング）
  2. `github_ci`: PR または対象ブランチの CI 失敗検知
  3. `slack`: Slack Socket Mode による指定チャンネルのメンション・バグ報告監視
  4. `cron`: 標準5フィールド cron 式による定期メンテナンス（Gardening / リグレッション監査）
* Untrusted 実行の承認制限
  * 外部入力（PR コメント・Slack メッセージ等）から起動したターンはすべて `trust_level = "untrusted"` としてマークする。
  * `untrusted` 起因のターンでは、Coordinator による `spawn_worker` の実行およびファイル変更・外部通信を伴う Permission は自動承認せず、**必ず人間の明示的な承認を経る**（プロンプトインジェクション経由の RCE 防止）。

### 2.8 Mobile Companion（iOS / Android E2EE シェル）
スマートフォン（iOS / Android Capacitor 薄型シェル）からローカル稼働中の Mac デーモンへ安全に接続し、外出先から承認・指示・監視を行う機能。

* 3経路トランスポート（既定はすべて OFF）
  1. LAN Direct (mDNS): 同一ローカルネットワーク上の直接 WebSocket 接続（macOS `dns-sd` による `_anyprojects._tcp` 広告。TXT レコードに秘密情報や個人情報は含めない）。
  2. Tailscale: Tailnet 上の `tailscale serve` (`wss://`) 経路。
  3. Cloudflare Tunnel: `cloudflared` による外部公開経路（一時 URL を発行する Quick Tunnel と、独自ドメインに固定する Named Tunnel を選択可能）。
* エンドツーエンド暗号化（`ap-e2ee-v1`）と5分間ワンタイム QR ペアリング
  * 「Settings & status → Remote access」の「Pair Mobile App (QR)」から、5分間有効なワンタイムの `MobilePairingTicketQrPayload`（`anyprojects://pair?p=<base64url>`）を発行する。
  * クライアントとサーバーは P-256 ECDH + ECDSA（ホスト識別鍵ピン留め）と HKDF-SHA256・AES-256-GCM によりトランスポート層とは独立した E2EE チャネルを確立し、1回限りのチケット消費後は端末固有の P-256 デバイス鍵（`authMethod: "e2ee_key"`）で再認証する。
  * Paired Devices では `E2EE Key` と従来の `Token` を区別して表示し、公開鍵フィンガープリント確認と即時失効（WS・Push 両方を遮断）が行える。
* Mac スリープ抑止ポリシー（`caffeinate`）
  * リモート利用時の応答性を保つため、Mac Sleep Policy を `ac_only`（AC 電源接続時のみスリープ抑止・推奨）、`always`（バッテリー時も含め常時抑止）、`off`（ターン実行中のみ `-i`）から選択できる。
* モバイル UX・RAM-only 保護・Push 通知
  * `Full` スコープ接続時は `@chats` / Global Home を1タップで行き来できる Chat-First、Supervisor スコープ接続時は Global Home（Global Decision Inbox 最優先表示、[06-global-home-and-portfolio-plane-spec.md](./06-global-home-and-portfolio-plane-spec.md#21-ナビゲーション位置づけdesktop--mobile-companion)）を自動表示し、迅速かつ誤承認のない横断承認フローを提供する。
  * モバイルシェル上では会話・共有情報・PR の下書きや生トークンを `localStorage` / `sessionStorage` に保存せず、すべて RAM のみに保持する。
  * Push 通知はステートレス中継（`services/push-relay`）経由で配信し、プライバシーモード（`summary` / `redacted`）およびイベント種別フィルタ（`untrusted_approval` / `permission_requested` / `worker_finished` / `worker_failed` / `quota_failover` / `reminder_triggered` / `conflict_detected`）を端末単位で設定できる。`untrusted` 権限要求はロック画面からのクイック承認を許可しない。

---

## 3. 会話を中心にしたプロジェクト画面

### Desktop でホストを切り替える

左下のホスト名から接続先を管理する。「接続」は表示を保ったまま監視を始め、「表示」は対象の画面を開く。ローカル 1 台と SSH・WebSocket 合計 4 台まで同時に接続できる。上限に達したら切断する相手を選ぶ。表示中のリモートを切断するとローカルに戻る。次回起動時はローカルと前回表示したリモートだけを接続する。

複数接続時はヘッダー、入力欄、承認カードでホスト名を確認できる。同名の場合は接続方法と接続先を併記する。「他のホスト」の行を選んでから対象の画面で承認・回答する。切替時は未送信の添付、Worker 作成フォーム、通常の質問への回答をメモリに保持する。新規プロジェクト作成ダイアログの入力、スクロール位置、展開状態はリセットされる。

### 3.1 作業を始める

1. 初回は「Message」欄からそのまま送信する。「New chat」は未所属の下書きを開く。送信するまでは履歴に行を作らない。初回の発話の先頭行を整形し、長い場合は末尾の「…」を含めて56文字までをタイトルにする。
2. 「Add to project」で所属先を選ぶ。「New project」では会話名を初期値にして名前を編集できる。既存プロジェクトの「New chat」からは、そのプロジェクト内で別の会話を始められる。
3. 「Move chat」から他のプロジェクトへ移すか、未所属に戻す。サイドバーでチャットをドラッグしても移動できる。移動できるのは、その会話に進行中のターンや未解決の承認・引き継ぎがなく、元のプロジェクトの Worker が作業を終えたとき。
4. 移動後も同じ履歴とファイルを開ける。未所属から追加した場合はそれまでの会話を引き継ぐ。プロジェクトを離れる場合は新しいセッションに切り替え、離脱前の発話やツール履歴を自動で渡さない。ファイルは引き続き同じ場所にあるため、機密情報を含むファイルは移動前に内容を確認する。

プロジェクトから始める場合は「New project」で名前だけを入力するか、「Local repository path」にデーモンの動作するマシン上の Git リポジトリを指定する。指定時はフォルダ名をプロジェクト名の初期値にする。作成後は Coordinator に進む。

「Settings → Repositories」で接続、既定の変更、切断ができる。最初に接続した1件が既定になる。既定を切断すると残りから1件を選び、最後の1件を切断すると Workspace に戻る。Coordinator の実行中は既定を変更できない。実行中、待機中、承認待ち、比較中の Worker が使うリポジトリは作業の終了後に切断する。切断してもファイルと履歴は残る。同じプロジェクトで元のパスにある同じチェックアウトを再接続すると、その Worker を再開できる。別のクローンに差し替えた場合や、旧バージョンで登録したため実体を確認できない場合は新規接続として扱い、元の Worker は切断状態で残す。

Coordinator の初回の例文は下書きに入り、ユーザーが送信するまで作業を開始しない。入力欄の「Commands」から `/btw`、`/ask`、`/fork`、`/arena` を選べる。エンジンの選択、モデルと推論強度の変更、実行中ターンの停止も入力欄にまとめる。

#### チャットとプロジェクトの整理

サイドバーで項目の「…」を開く。「Rename」で名前を編集し、「Archive」で履歴を保ったまま一覧から隠す。「Move to trash」は確認後にゴミ箱へ移す。サイドバー下部の「Archive」と「Trash」から「Restore」で一覧へ戻せる。アーカイブに期限はない。ゴミ箱は移動時から30日間復元でき、期限を過ぎるとアプリの一覧と復元対象から外れる。

プロジェクトのアーカイブは所属するチャットや Worker もまとめて隠す。プロジェクトをゴミ箱に移す場合は、次のどちらかを選ぶ。

- 「Keep chats」が初期選択。チャットを未所属へ移す。履歴やファイル、個別のアーカイブ状態と復元期限は保つ。後でプロジェクトを復元しても所属は戻らない。
- 「Move chats to trash too」を選ぶと、チャットをプロジェクトに所属させたまま一緒に隠す。プロジェクトを復元すると、各チャットは元の状態で表示される。先にゴミ箱へ移したチャットの復元期限は延びない。

どちらの場合も、ローカルリポジトリ、ブランチ、作業ツリー、作業ファイルはそのまま残る。実行中・起動待ち・承認待ちの作業がある場合は、作業を終えてから整理する。Worker の「Archived」は従来の実行管理に使う。

### 3.2 戻ってきたときに見るもの

| 場所 | 表示と操作 |
| --- | --- |
| プロジェクト名の下 | 共有目標の見出しから Context の Goal を開く。Goal、Architecture、Decisions、Discoveries を横断検索して該当箇所に移動できる。未承認の提案は「Suggested updates」で個別に確認する。 |
| Coordinator の会話の末尾 | 「Progress」で進行中・待機中・レビュー中・完了を確認する。タスクに割り当てられた Worker と Arena 候補は単独作業として重複集計しない。行を選ぶと担当スレッドやタスク一覧に移動する。 |
| 入力欄の上 | Coordinator では次の操作を一つ提示する。承認、利用枠の引き継ぎ、入力が必要な会話、比較、変更レビュー、共有情報の提案の順に優先する。Chat と個別 Worker では、開いている会話に関わる承認と引き継ぎを案内する。 |
| Inbox | 人による承認、エンジン引き継ぎ、入力待ち、比較、タスクのレビュー、共有情報への提案をまとめる。Coordinator 内部の `coordinator_inbox` は件数に含めない。承認時は操作の意味、出所、対象の会話、実際の入力を見せる。外部入力は個別に承認する。一括承認は信頼済みの依頼に限り、全件拒否は外部入力を含む。 |
| 左の Chats と Projects | 未所属と所属中のチャット、Coordinator、個別 Worker、比較、リマインダー、アーカイブを切り替える。採用済み・破棄済みの比較は「Past comparisons」にまとめる。Worker からはヘッダーの戻るボタンで Coordinator に戻れる。 |

### 3.3 作業の確認と実行管理

* Tasks はリストとカンバンを切り替えられる。進行中・選択待ちの Arena は比較単位で1件と数える。各案の状態を調べるときは「Individual tasks」を開く。タスクの依頼は Coordinator の下書きを用意し、既存の下書きがあれば保持する。手動で作成した Worker は自動でタスクにはならない。
* Changes で Workspace の Worker を選ぶと作業要約と次の作業を表示し、Git 差分と PR 操作は表示しない。ローカル画面では初回利用時に作成される保存先のパスを案内する。接続済みの Worker は自身のリポジトリとベースブランチを使う。
* Changes では要約、次の作業、競合と変更範囲を先に確認し、必要なファイルを選んで差分を開く。進捗行の「Changes」から、会話の購読先を変えずに別の Worker の変更を確認できる。対象の選択、競合、差分、PR の作成先と下書きを同じスレッドに揃える。
* 「Settings & status」を開くと、「General」でエンジンや作業環境、「Subscriptions」で外部イベントと定期実行、「Remote access」で3経路（LAN Direct / Tailscale / Cloudflare Tunnel）・Mac スリープポリシー・QR モバイルペアリング・ペアリング済み端末やホストの更新操作を管理できる。Remote Supervisor の操作範囲は `@anyprojects/contracts` に従う。
* 右ペインの「Verify」でリポジトリと Worker の Worktree を切り替え、Depgraph、TLA+、Lean 4、Bombadil と UI Map を確認できる。SVG の状態遷移図や証明木は拡大・移動できる。

### 3.4 レイアウトと入力の保持

デスクトップでは左のナビゲーションと会話を表示し、詳細パネルは必要なときに右側に開く。幅 1059px 以下では会話を全幅にし、左右のパネルを一度に片方だけ重ねて表示する。閉じるボタンまたは Escape で戻る。会話をさかのぼっている間は新着で末尾へ移動せず、「Latest」から追従を再開できる。

同一ターンで連続して完了したツール操作は1行にまとめ、開くと各操作の入力が読める。実行中、失敗、中止、メッセージ、別のターンの境界をまたいでまとめない。

同じタブで再読み込みした際は、選択中のプロジェクトとスレッド、会話・共有情報・PR 等の下書きを復元する。ペアリングトークンを保存しない。

### 3.5 Arena での成果物の比較

1. Comparisons、進捗行、タスク、または Inbox から比較を開く。依頼文を展開すると共通の開始コミットと共有情報のバージョンを確認できる。
2. Preview では実際の静的な成果物を表示する。2案は横並びで、3〜4案は左右の見出しから表示対象を選ぶ。比較領域が 756px 未満のときは A〜D のボタンで1案ずつ切り替える。ページの幅をペインに合わせるか、デスクトップ幅（1280px）とモバイル幅（390px）に固定できる。管理下のインタラクティブなページ同士では、文書の縦方向のスクロール率を同期できる。クリックや入力、ページ内の独立したスクロール領域は同期しない。
   モバイルやリモートでも、追加ポートを開かずに隔離した HTML や画像を表示する。「Local app」はローカル接続専用。
3. Web 成果物がない場合、採用・破棄後は Summary を先に表示する。完了報告、未確認事項、直近ターンのチェックコマンドと実行状態、変更規模を読む。`Ran` はツール実行の完了を表し、テスト結果の判定は行わない。Code と会話へのリンクから詳細を調べられる。
4. ローカルで「Set up a preview」を開くと、各案の会話にプレビュー依頼を下書きできる。既存の静的ビルド、単独で動く `preview.html`、または `preview.png` が利用できる。すでに手元で動かしているアプリは「Local app」に信頼できるループバック URL を明示的に入力する。認証、外部通信、ストレージ等が必要なページは正常に動作しないことがある。比較画面からビルドや開発サーバーを自動起動しない。
5. Choose で選択した案の要約と注意点、適用先と他案の扱いを確認する。変更や実行状態が更新されたら内容を再確認する。マージ・PR 作成・全案破棄はそれぞれ最後に明示的に確定する。各案の会話から「Back to comparison」で戻れる。

### 3.6 成果物メディア（画像・動画・音声）の確認

エージェントが生成した画像・動画・音声、および独立検証（Playwright 等）が記録したスクリーンショット・失敗録画は、検証用サンドボックスの削除や Worktree の整理後も不変の Media Artifact として以下の3箇所から確認できる。

1. 会話タイムライン: Worker が `attach_artifact` で添付したメディアをターン末尾の Media Strip（画像の寸法固定サムネイルと `<video controls playsinline>` プレイヤー）として表示し、画像クリックで拡大 Lightbox を開く。Markdown 本文中の `![alt](path)` は同一ターンに登録された相対パスと一致する場合のみインライン表示し、外部 URL への自動リクエストは行わない。
2. Evidence カード: 検証結果（`VerificationRun` および Phase 8 `AC-804` の Non-Git Workspace 検証 Run）のログ要約の直上に Captured Media を表示し、Playwright 等の失敗録画やスクリーンショットをその場で再生・拡大できる。
3. Changes（差分レビュー）: Git 差分に含まれるバイナリ画像・動画（SVG を除く）は、一覧取得時点の Git Blob スナップショットに固定した Before / After プレビュー（新規追加・削除時は片側のみ、Git LFS ポインタは LFS 案内）として表示する。
4. リモート閲覧と Untrusted 保護
   * ローカル接続および直接認証リモート（`tailscale serve` 等）では短命チケット付きの HTTP `Range` ストリーミングでシーク再生し、Mobile Companion 等の `ap-e2ee-v1` 接続では E2EE チャネル上のチャンク転送と RAM-only `Blob URL`（端末失効・ホスト切替・バックグラウンド遷移時に即時破棄）で再生する。iOS 端末からの WebM 再生時は、ホスト Mac 上の隔離 `ffmpeg` が利用可能であればオンデマンド H.264 変換キャッシュを返し、未導入時はデスクトップ閲覧または導入案内を表示する。
   * `trust_level = "untrusted"` 起因のメディアは自動取得・自動デコードを一切行わず、ユーザーの明示クリック後に初めて読み込みを開始する。保存容量上限（既定 5 GiB）超過で退避済みの動画は壊れたリンクではなく「保存容量上限により退避済み」と表示する。

### 3.7 チャットの HTML プレビュー

`present_html` の結果は会話中の独立したカードで、最初はソースを表示する。コピーと拡大ができ、未信頼の入力には警告を添える。Markdown の HTML コードブロックはコード表示に限定する。

検証済みの macOS Desktop では WebRTC などによる外部送信の可能性を示し、「プレビューを表示」を押したカードだけを実行する。許可は保存しない。通常のブラウザ、Windows・Linux Desktop、Android、iOS、旧版の main、サンドボックス無効時、URL または文書の基底 URL にトークンが残る場合はソース表示に限定する。

## ユーザー発話の添付

新規チャットと既存の Chat・Coordinator・Worker では、ファイル選択、ファイルのドロップ、入力欄への貼り付けで画像や一般ファイルを追加できる。モバイルではファイル選択を使う。1 回の送信につき最大 10 件、合計 50 MiB、画像 15 MiB、一般ファイル 20 MiB。転送完了後は添付だけでも送信できる。一般ファイルと SVG はダウンロード用のチップとして表示する。複数案件への一括指示とスラッシュコマンドによる別タスク作成は対象外。
