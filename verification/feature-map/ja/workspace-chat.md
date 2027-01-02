[English](../workspace-chat.md) | 日本語

# チャットとストリーミング履歴

## 機能の詳細

- Coordinator または Worker の終了したターンで `button[data-fork-from-turn]` を押す。既定エンジンを確認し、任意のタイトルを入力して「このターンから分岐」を確定する。`main[data-thread-id]` が新しい Worker に切り替わり、元スレッドも開けることを確認する。チャットと supervisor ではボタンを表示しない。
- 設定の `#project-worktree-copy-paths` に相対パスを1行ずつ入力する。`../bad` で保存が無効になることを確認する。有効なパスを保存して再読み込みし、空行と重複が除かれていることを確認する。
- 実行中の `[data-send-mode="queue"]` から送信し、`[data-queued-next-prompt="true"]` の「編集」「取消」と、停止後の「今すぐ送信」を確認する。Coordinator の自律ターン中も保留した予約を「今すぐ送信」できる。Worker の起動状態は `[data-thread-startup]` に表示する。
- Coordinator の入力欄の上にある `[data-request-strip]` は未完了の依頼だけを優先順に3行まで表示する。`[data-request-all]` で全件、`[data-request-closed]` で完了履歴を開く。モバイルでは `[data-request-summary]` に未完了の件数だけを表示し、タップで `[data-request-dialog]` を開く。未完了が0件なら一覧も要約も表示しない。
- プロジェクトに完了済みの依頼があるときは、Coordinator・Worker・Chat のいずれからも ⌘K / Ctrl+K の「完了済みの依頼 (N)」で Coordinator の `[data-request-dialog]` を開ける。`[data-request-id]` の行で「返信」を選ぶ。未完了が0件なら `[data-request-target]` のチップだけが表示され、押すと返信先を解除できる。`[data-request-toggle]` で閉じる・再開、`[data-request-jump]` で起点発話や最新報告に移動する。起点の `[data-request-status]` と次の操作の `[data-action-request]` で所属を確認する。PR リンクは現行の監視世代と一致する PR を開く。複数の監視が有効な場合は表示しない。
- 未読行は `[data-unread]`、折りたたんだプロジェクトの未読件数は `[data-project-unread]` で確認する。件数を押すと最初の未読スレッドが開く。履歴を遡っているときは `[data-unread-jump]` で下端へ移動できる。最初の新着を示す `[data-unread-divider]` は送信またはスレッド切り替えまで残る。
- 初回起動時または「新規チャット」を選んだ後に `main [data-welcome="true"] textarea[aria-label="Message"]` へ入力できる。最初の送信で履歴が作成される。選択中の会話は `main[data-thread-id]` で識別する。
- 「新規プロジェクト」は名前だけで作成できる。フォルダごとに「リポジトリを追加」と「このフォルダを追加」を使い、「メインに設定」で Git リポジトリまたはローカルフォルダを既定にする。Worker はローカルフォルダを直接編集し、証拠タブにはパスとマニフェストの検証結果を表示する。例文は下書きに入る。目標を保存して「この目標を計画」で並行作業を依頼できる。
- 全メッセージに `data-message-id`、`data-message-role`、`data-message-status` が付く。同じターン内で連続して完了したツールは展開可能な1行にまとめる。失敗、実行中、キャンセルのツールは個別に残す。権限があれば実行中に「ターンの停止」を使える。中断した空のメッセージは表示しない。中断、失敗、空のまま完了したターンには `button[data-turn-resume-button]` または `button[data-turn-retry-button]` のある復旧用バナーをその場に表示する。完了した Worker は `button[data-archive-worker]` で個別に、`button[data-cleanup-completed-workers]` でまとめてアーカイブできる。再起動で中断した待機中のスレッドには `"Interrupted"` を表示し、`"Idle"` とは区別する。発言を特定する属性は `[data-message-id]`。
- 「プロジェクトの進捗」には開いている依頼に属さない実行中、待機中、対応が必要な作業が表示される。完了した依頼の Worker や Compare が再び動いた場合もここで確認できる。該当項目がなくなれば進行中の Arena の比較ボタンだけが残る。作業を選ぶとその会話を開き、「変更」ならその場で確認できる。Arena は「Compare」から開く。チャット内に表示する進行中の比較は入力欄の上の操作を含めて最大2件。「Tasks ですべての比較を表示」で一覧全体を開ける。
- 「受信トレイ」はプロジェクト内で人の判断を待つ件数を Coordinator の処理待ち件数とは独立して数える。メインの入力欄では一度に1つだけ操作を提案する。優先順位は承認、利用上限、入力、比較、作業のレビュー、更新の提案の順。

## 利用者の操作手順

Desktop では `[data-desktop-host-switcher]` から `[data-desktop-hosts-dialog]` を開く。「接続」で表示を維持し、「表示」で切り替える。ローカル 1 台とリモート 4 台まで。複数接続時のみ左ペインの `section[data-host-attention-list]` と `.ap-host-label[data-host-id]`、入力欄の `aria-describedby`、承認カードのホスト名を確認する。他ホストの承認待ち・質問・失敗・Worker 完了は行を選んで対象ホストで確認する。未接続の通知は自動接続しない。

切替後も未送信の添付、Worker フォーム、通常の質問の入力を確認できる。新規プロジェクト作成ダイアログの入力、スクロール位置、展開状態はリセットされる。初版は未購読プロジェクトの Decision、failover、Compare 完了を監視しない。
未読込のプロジェクトでは、信頼されていない（`untrusted`）承認依頼も通常の承認通知と同じ見出しで表示する。

1. `/` を開いて未所属の下書きを作る。「プロジェクトの切り替え」でサイドバーを開く。
2. 「メッセージ」に入力する。デスクトップでは Enter で送信し、Shift+Enter で改行する。タッチ端末やモバイルでは Enter で改行する。送信するには **送信** をタップするか、⌘+Enter または Ctrl+Enter を押す。IME 変換中は Enter で送信しない。モバイルではスラッシュコマンドの候補が出ていても Enter で改行し、候補はタップして選ぶ。
3. 配信中に上へスクロールする。「最新」を選ぶか末尾までスクロールして自動追従を再開するまで、読んでいる位置を維持する。
4. 「プロジェクトに追加」で対象を選び、「チャットを追加」を押す。履歴を確認して Coordinator を開き、下書きを入力する。変更の確認対象を切り替えても下書きと `main[data-thread-id]` は変わらない。
5. Worker 一覧の「新規 Worker」から `#new-worker-title` を入力して会話を追加する。`[data-worker-count]` の件数が `section[aria-label="Workers"]` 内の Worker 行数と一致し、新しい会話にフォーカスが移る。
6. プロジェクトを切り替え、同じタブで再読み込みする。保存した選択と下書きが復元され、購読が安定することを確認する。古いスナップショットが届いても前のプロジェクトには戻らない。

## グループとプロジェクトの完了

1. **グループを作成**、またはプロジェクトのメニューから **このプロジェクトからグループを作成** を選ぶ。作業と配達が終わったら **所属グループを変更** できる。設定の **グループの既定値も更新** は初期状態でオフ。グループはアーカイブやゴミ箱から復元できる。
2. `[data-group-toggle]` で開閉し、選択中のスレッドと購読が変わらず `aria-expanded` が切り替わることを確認する。`[data-open-group]` で開くか、**+** で新規起票欄に移動する。Space では `[data-space-group]` が変わっても机とスロットの位置を保つ。
3. 一文で新規起票する。既存の宛先を選ぶと配達待ちになる。タッチ端末やモバイルでは Group Coordinator への相談、新規起票、直接返信の各欄で Enter による改行を確認する。**送信** をタップするか、⌘+Enter または Ctrl+Enter で送信する。モバイルでは各返信欄の直上の宛先、宛先を切り替えたときの下書き、IME 変換中と再同期中の Enter を確認する。失敗・中断のカードから履歴を開く。未読抜粋は閲覧権限がある場合だけ表示し、supervisor には有効なグループ名だけを表示する。
4. **グループの共有資産** を開いて Shared Context を編集する。発見事項は明示的に読み込む。**プロジェクトを完了** で `[data-blocker]` の残件を確認し、購読ごとに停止に同意する。追加差分を確認し `[data-close-confirm]` で確定する。元に戻すときは反映後の版を照合し、プロジェクトはアーカイブしたままにする。
5. `[data-group-talk]` で **グループの Coordinator に相談** を開く。初回の `[data-group-send]` で専用の会話が始まる。実行中だけ表示される `[data-group-stop]` で停止し、途中までの返信を残したまま次の発話を送れることを確認する。応答が始まる前に失敗した場合も、会話を開き直すと `[data-group-turn-failed]` に失敗の通知が表示される。会話を閉じると配信が止まり、子の購読は変わらない。完了提案は `[data-group-review-close]` で確認画面を開き、人間が確定する。supervisor には会話と提案を表示しない。
6. 人間の発話 `[data-group-message]` 直下の配送カード `[data-inline-key]` は、再接続しても同じ位置で更新される。`[data-dispatch-history]` で履歴に移り、返信は宛先の Coordinator に直接届く。`[data-dispatch-close]` で完了条件を確認する。**要対応・最新完了** `[data-group-strip]` には、直近 40 件から外れた依頼も `[data-strip-key]` で表示する。失敗、取消、中断、結果不明は成功と区別する。
7. 終端項目の **結果をもとに相談** `[data-group-consult]` は、確認済みのプロジェクト名（未確認なら伏せ字）、結果、マージ確認済みの PR 番号、検証済みの着地 SHA だけを `[data-group-draft]` に追記する。抜粋は含めない。送信するまでグループの Coordinator は起動しない。supervisor には会話・カード・索引・相談操作を配信しない。
8. **保留中（先行待ち）** `[data-intake-hold="held"]` で先行プロジェクト `[data-intake-predecessor]`、作業完了後または着地後の条件 `[data-intake-gate]` と結果 `[data-intake-outcome]` を確認する。先行作業の失敗・取消・未信頼に加え、先行条件を確認できない場合 `[data-intake-warning="unavailable"]` と、全件成功後も保留が続く場合 `[data-intake-warning="review"]` はホームと索引の上位に表示する。参照できない先行の名前や本文は表示しない。
9. ホーム・会話・索引で **今すぐ送る（手動解禁）** `[data-intake-release]` または **予約を取り消す** `[data-intake-cancel]` を選ぶ。先行作業中も選択できる。送信中は同じ予約の操作をすべて無効にする。**予約取消済み** `[data-intake-hold="cancelled"]` では未配達表示と返信欄が消え、索引に結果が残る。
10. 完了条件の `[data-blocker="heldIntakes"]` はこのプロジェクト宛ての保留件数、`[data-blocker="dependentReservations"]` はこのプロジェクトの未確定の作業結果を待つ後続予約の件数を示す。どちらかが残る間は完了できない。
11. 起票や直通返信の応答を失うと、再同期後に `requestGroupDispatchReceipt` で受理記録を照会する。受理済みなら下書きを消し、未受理なら同じ配送 ID で人間が再送できる。競合時はエラーを表示する。自動再送はしない。
12. Bombadil は日英の各 3 画面幅で Space から Studio を開き、実行中のターンを停止して完了提案を確認する。`groupDispatchIntegrity` で配送キー、発話直下の位置、要対応の優先、状態、履歴、返信先と下書きを検査する。`exercisesReservations` は会話内での手動解禁と索引での取消、`exercisesGroupHome` はさらに範囲外の結果の下書きへの追加を要求する。別接続の `supervisorIsolation` で会話・カード・索引・予約操作の非表示を確認し、スタブで詳細・操作・受理照会の送信も検出する。

## HTML の確認

1. `[data-html-artifact]` でソースと未信頼時の警告を確認する。「HTML をコピー」と「大きく表示」は実行許可を与えない。
2. 検証済み macOS Desktop では WebRTC の注意を読み、`button[data-html-start]` で1件だけ起動する。拡大中も同じ iframe を保つ。「再読み込み」で再生成し、「ソース」または「停止」で破棄する。
3. 3件目を起動すると最初の1件が停止する。画面外に出たカードは戻っても再起動しない。通常のブラウザ、Windows・Linux Desktop、旧 main、Android、iOS、トークン残存時はソースのみ。Markdown の HTML は実行できない。

## 会話中の操作画面

Inbox の「操作待ちの画面」には各スレッドの操作画面ごとに未送信の最新版だけが並ぶ。「会話で開く」で元のカードに移動する。送信すると一覧から消え、新しい版が届くと再び表示される。アーカイブやゴミ箱の中は集計しない。 `[data-interactive-inbox] [data-locate-surface]` → `[data-html-artifact-id]`.

1. `[data-interactive]` の `[data-open-surface]` を押す。`source-only` では `[data-surface-pane]` にソースが表示され、送信できないことを確認する。
2. 対応する Desktop で `[data-surface-start]` を押して入力する。1059 px をまたいで幅を変え、iframe と contentWindow が同一であることを確認する。ホスト切替時は未保存の警告と停止を確認する。
3. `[data-surface-review]` で全項目と値を確認する。送信は `[data-surface-submit]` だけで行う。実行中・旧版・未信頼・supervisor では送信できず、送信済みの版は明示的な再送信が必要なことを確認する。

## チャットの移動

1. 未所属のチャットで返信を受け取った後に「プロジェクトに追加 → 新規プロジェクト」を選ぶ。先頭行から提案された名前を編集し、「作成して移動」を選ぶ。
2. プロジェクトに別のチャットを作り、「チャットを移動 → プロジェクトから外す → 削除」を選ぶ。別の端末で重複がないことを確認する。
3. `[data-chat-item="true"]` を既存のプロジェクトにドロップする。再読み込みして選択と履歴を確認する。ローカルサーバーでは「受信トレイ → チャットファイル」に同じフォルダが表示されることを確認する。
4. Bombadil は `exercisesUnfiledChat` と `exercisesAddChatToProject` で両方の操作を試す。`chatsAreUniqueAndSeparateFromWorkers` で重複と Worker 欄へのチャットの混入を検出する。

## Coordinator への引き継ぎ

1. プロジェクト内の Chat で `button[data-handoff-chat="true"]` を押す。確認なしで送信され、`main[data-thread-id]` が Coordinator に切り替わることを確認する。
2. 未所属の Chat で同じボタンを押す。`[data-handoff-menu="true"]` は Escape または外側のクリックで閉じる。`button[data-handoff-target-project]` を押すと移動・送信・画面切替が一度に行われる。
3. プロジェクトが0件でも `button[data-handoff-new-project="true"]` から Chat のタイトルで作成し、Coordinator を開ける。実行中のユーザーターンがあれば送信予約になり、予約済みなら未所属のままエラーが表示される。

## アーカイブとゴミ箱

1. チャットまたはプロジェクトの操作を開く。名前変更では空白だけの名前を拒否し、日本語の名前は再接続後も残る。
2. 待機中の項目をアーカイブし、「アーカイブ」から復元する。履歴が残り、項目に重複がないことを確認する。実行中はアーカイブできない。
3. 「ゴミ箱に移動」をキャンセルして変更がないことを確認する。テスト用の項目で確定し、ゴミ箱で期限を確認して復元する。
4. プロジェクト削除時の両方の選択肢を試す。残したチャットは未所属になり、一緒にゴミ箱へ移したチャットはプロジェクトの復元時に所属が戻る。どちらでもローカルのリポジトリとファイルは残る。
5. `libraryActionsAreSafe` は Worker にチャット用メニューがなく、削除時にはどちらか片方を選ぶ2つの選択肢と保持期間の説明があり、ファイルが残ることを確認する。
6. アーカイブ済みの Worker は、個別に（`button[data-trash-archived-worker]`）または一括で（`button[data-clear-archived-workers]`）ゴミ箱に移せる。ゴミ箱から復元すると元のアーカイブ一覧に戻り、「完全に削除」を確定すると復元できなくなる。

## リポジトリの接続

1. 名前だけでプロジェクトを作成し、Coordinator と Git なしの Worker を確認する。
2. 設定の `section[aria-label="Repositories"]` でリポジトリを2件接続する。「メインに設定」を使い、既定の接続先が1件だけであることを確認する。
3. 新規 Worker で既定以外の作業先を選ぶ。別の Worker には「ワークスペース・Git なし」を指定し、Git 差分と PR 操作がないことを確認する。
4. 対象の接続解除を確定する。元のパスに同じチェックアウトを再接続した場合だけ送信を再開できる。別のクローンや識別情報がない旧接続では再開できない。ワークスペースの Worker は引き続き利用できる。
5. 新規 Worker と `/ASK` の下書きで同じリポジトリを選ぶ。最後のリポジトリを切断し、両方でワークスペースを選び直す。完了後、変更には要約が表示され、Git 操作は表示されない。
6. 切断済みの Worker では通常の送信と `/fork` が無効になる。`/btw` と `/ask` ではワークスペース、`/arena` では接続中の別のリポジトリを指定できる。元の作業先は変わらない。再接続し、サイドバーとヘッダーの「接続解除済みのリポジトリ」が元の名前に戻り、送信できることを確認する。
7. `#new-worker-title` に Worker の件名を入力し、プロジェクトを切り替えてから戻る。読み込み中は追加ボタンと Enter が無効になる。完了後、下書き、既定のリポジトリ、隔離 Worktree の選択を確認する。

## 検証環境での操作手順

- 前提条件
  - 単一オリジンの検証用サーバー（`harness-server.mjs`）が稼働し、初期プロジェクトが `proj-harness-01`、会話が `thread-coord-01` である。
  - 接続バッジは `WebSocket: connected` を示す。
- シナリオ1: 依頼の送信と Markdown のストリーミング
  1. `textbox`（`main textarea`）を探し、有効であることを確認する。
  2. 依頼文を入力して `input` イベントを発火し、`button` の `"Send"` を押す。
  3. `[data-message-role="user"]` のカードが ID ごとに1回だけ現れることを確認する。`[data-message-role="assistant"]` のカードに本文が順次届き、最後に `streaming` バッジと `"Stop Turn"` が消える。
  4. 安全な `http://` の Markdown リンクは `<a href="http://...">` として描画され、`[click](javascript:alert(1))` はプレーンテキストになり、`<a href="javascript:...">` 要素が1つもないことを確認する。
- シナリオ2: ターンのキャンセル
  1. 配信中に `button` の `"Stop Turn"` が表示されている間に `"Stop Turn"` を押す。
  2. コマンドエラーがなく、5秒以内にターンが終了して `streaming` バッジと `"Stop Turn"` が消えることを確認する。

## 不変条件と注意点

- Bombadil の検査項目: `threePaneShellIntegrity`、`workerCountsMatchSidebar`、`noJavascriptLinks`、`noDuplicateMessageIds`、`noNaNOrUndefinedText`、`streamingTurnConverges`、`connectionConvergesToConnected`、`reachesConnectedWorkspaceShell`、`exercisesPromptAndStreaming`。
- 先行表示と統合の不変条件: クライアントが `userMessageId`（ULID）を生成してカードを先に挿入する。サーバーから `message.started` が同じ `id` で届くと `store.ts` がその場で統合するため、`noDuplicateMessageIds` に違反しない。
- 完了時のちらつき防止: `message.completed` は UTF-16 の長さ `len` を含む。`existing.text.length === op.len` なら `store.ts` は `status` だけを切り替えて `text` を書き換えない。長さが異なる場合は `requestBody` を送る。
- 有界スナップショットと過去履歴の遡り読込: スナップショットはスレッドごとに末尾 80 件と `timelinePagination` を返す。サーバー側に古い履歴が残る場合は `button[data-load-older-history="true"]`（または上端付近へのスクロール）から `requestTimelinePage` で遡り取得し、`scrollHeight` 差分でスクロール位置を維持する。取得失敗時は `[data-older-history-error="true"]` と `button[data-retry-older-history="true"]` を表示する。
- ファイル参照はファイル名と行範囲を示すチップ1個で表示する。プロジェクト内のローカル接続と E2EE の Full 端末は、タップすると同期完了後にコードと行番号を表示し、指定行を強調する。ダイアログでパスをコピーでき、解決済みの GitHub リンクも開ける。
- 単体 Chat や閲覧専用の接続では、チップから GitHub を開くか、リンクがない場合はパスを表示してコピーする。ブラウザで `file:` に移動しない。
- XSS 対策: `parseInlineMarkdown` は `https://`、`http://`、`mailto:` だけを許可する。`javascript:`、`vbscript:`、`data:text/html` のリンクはすべてプレーンテキストのまま表示する。
- 再読み込みと初期表示の待ち時間: 初回移動または `Reload` の直後は WebSocket が `connecting` から `connected` に移る。操作候補には `[1, "Wait"]` を `weighted([...])` 内に残し、接続の成立を `always(now(...).implies(eventually(...).within(5, "seconds")))` で確認する。

## 画像とファイルの送信

1. `button[aria-label="Attach files"]` で新規チャットと既存の Coordinator・Worker の会話に複数ファイルを添付する。幅390pxでチップと削除ボタンが収まることを確認する。
2. デスクトップの履歴にファイルをドロップし、入力欄に画像を貼り付ける。プレーンテキストは本文に入る。SVG に画像プレビューは付かない。
3. `button[aria-label^="Remove "]` で1件削除する。アップロード後に本文を空にして **送信** で残りを送る。デスクトップでは Enter でも送信できる。再読み込みし、`[data-message-role="user"]` 内で画像と一般ファイルのチップを確認する。
4. 11件の選択または合計50 MiB を超える選択で入力欄にエラーが出る。監督者モードでは添付できない。

- 背景起動の入力は `details[data-background-trigger]` に折りたたむ。展開すると原文を確認できる。

### 静かな背景確認

連続した silent ターンは閉じた `details[data-silent-turn-group="true"]` にまとめる。1件なら要約があれば表示する。開くと入力・ツール・返答を確認できる。**これは知らせてほしかった**（`[data-flag-silent-turn]`）は各ターン1回。直近50件の背景ターンで2件の希望が集まると briefing への変更を提案する。新規 Cron では「プロジェクトかリポジトリに変更があるときだけ起動（変更なしなら 0 トークン）」を選べる。

## 入力とクイック操作

`[data-next-action-card]` は `.ap-composer` の直前に最大 1 件。権限表示を押して `select[data-permission-mode-select]` の適用範囲を確認する。⌘K / Ctrl+K と `[data-open-command-palette]` の両方から Shared Context、Task Board、Compare を開く。/compare と /arena の候補でも同じダイアログを確認する。

## `/btw` などのスラッシュコマンドとリマインダー

### 機能の詳細

- `slash-command-composer` は入力欄のコマンドを純粋なパーサー（`apps/web/src/slash-commands.ts`）で判定する。対象は `/btw [--engine <id>] [--read-only] [--from <threadId>] <prompt>`、`/ask [--engine <id>] <question>`（読み取り専用の別名）、`/fork [--engine <id>] [title]`、`/arena <engine1,engine2,...> <prompt>`。入力欄の上に候補を表示する（`section[aria-label="Slash Command Hints"]`）。
- `btw-timeline-chips` は Coordinator の履歴に、並行して進めた作業の完了を小さな `btwChip` ボタン（`button[data-btw-chip-id]`）で表示する。`/btw` マーク、`EngineBadge`、任意の `read-only` バッジ、リアルタイムの `ThreadStatusDot` と状態表示、件名を含む。Coordinator を起動したり待たせたりせず、1クリックで作成した Worker の会話に移れる。
- `worker-remind-later` は Worker の会話で `section[aria-label="Remind Later"]` を `RightInspector` に表示する。プリセット（`+15m`、`+1h`、`Tomorrow 9:00`）を選ぶと `ScheduleReminder` を送信する。
- `reminders-sidebar-section` は `reminded` の Worker を稼働中の一覧から専用の `section[aria-label="Reminders"]` に移す。`LeftSidebar` には予定時刻、任意のメモ、会話へのリンク、`"Wake"`（`CancelReminder`）ボタンが表示される。

### 利用者の操作手順

1. Coordinator の入力欄で「コマンド」を開いてスラッシュコマンド（`/btw`、`/ask`、`/fork`、`/arena`）を選ぶか、`/btw --engine codex --read-only Check token expiry` と入力して **送信** を押す。デスクトップでは `Enter` でも送信できる。
2. Coordinator のターンが始まらず履歴に小さな `btwChip` カードが現れることを確認する。クリックして `/btw` の Worker の会話を開く。
3. `LeftSidebar` で任意の Worker を選び、`RightInspector` の「受信トレイ」で `+15m`、`+1h`、`Tomorrow 9:00` のいずれかを `"Remind Later"` から選ぶ。
4. Worker が `Workers` から `Reminders` に移ったことを `LeftSidebar` で確認し、`"Wake"` で直ちに稼働中の一覧へ戻す。

### 検証環境での操作手順

- 前提条件
  - `verification/bombadil/harness-server.mjs` に接続し、`proj-harness-01` を選択しておく。
  - 初期データの `thread-reminded-01`（`"Worker — Deferred Audit"`、`status: reminded`）が `section[aria-label="Reminders"]` にある。
- シナリオ1: `/btw` と `/ask` を並行して依頼する
  1. `/btw --engine codex --read-only Check Phase 4 chip rendering` を `main textarea` に入力し、`"Send"` を押す。
  2. `harness-server.mjs` が `btw_spawned` を増やし、Coordinator のターンを作らずに `thread.upserted` と `btw.spawned` を配信することを確認する。Coordinator の履歴の `button[data-btw-chip-id]` には `data-btw-readonly="true"` が付く。
- シナリオ2: リマインダーの解除と再設定
  1. プロジェクト一覧が閉じていれば開く。`[data-reminder-thread="thread-reminded-01"]` を `section[aria-label="Reminders"]` 内で探し、`button[data-reminder-wake]` を押す。
  2. `harness-server.mjs` が `reminders_cancelled` を増やし、`thread.upserted` を `status: "idle"` で配信すると、会話が稼働中の一覧に戻ることを確認する。
  3. Worker の「受信トレイ」で `button[data-remind-preset="15m"]` を押し、`reminders_scheduled` が増えて Worker が `Reminders` に再表示されることを確認する。

### 不変条件と注意点

- Bombadil の検査項目: `exercisesBtwSlashCommand`、`exercisesReminders`、`threePaneShellIntegrity`、`noDuplicateMessageIds`、`noNaNOrUndefinedText`、`noConsoleErrors`、`noUncaughtExceptions`。
- `/btw` では Coordinator を起動しない。`BtwRequested` は Coordinator のターンを開始せず、履歴に `user` の発言も挿入しない。追加するのは `btwChip` だけである。
- 時刻の表示: `formatReminderTime` は `null` や `NaN` の場合に `"Scheduled"` を返し、`noNaNOrUndefinedText` の違反を防ぐ。
- 構文エラーの表示: 不正なコマンドは入力欄の近くにヒント（`[data-slash-error="true"]`）を表示し、サーバーの `command.error` バナーは出さない。
- Coordinator と Worker では、`/compare` を**送信** で確定すると Compare が開く。デスクトップでは Enter でも確定できる。コマンドの後に入力した依頼文は Compare に引き継ぐ。大文字と小文字だけが異なる同名のエンジンコマンドも組み込み候補に統合する。レビュー対象のスレッドが未指定の場合は Task Board を開く。

## 保存済み画像

`[data-media-preview-trigger]` を開いて `[data-image-annotate]` を選ぶ。`[data-image-layer]` をタップし、ドラッグする。`[data-image-pin]` の番号を確認し、コメント入力、個別削除、両方の入力欄で左右キーを試す。`[data-image-insert]` で入力欄のフォーカスと Coordinator の返信先を確認する。開き直して `[data-image-send]` を押し、送信確定で送ったピンが消えることを確認する。
