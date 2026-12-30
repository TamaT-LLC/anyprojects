[English](./en/04-frontend-sync-and-roadmap.md) | 日本語

# 04. WebSocket 同期プロトコル・SolidJS Store・実装ロードマップ

## 1. WebSocket 同期プロトコルとサーバー不変条件

デスクトップ（Electron 内 WebView）、開発時ブラウザ、Tailscale リモートクライアントは `127.0.0.1:<port>/ws` で `apps/server` と同期し、Mobile Companion アプリは同一の WebSocket RPC フレームを `ap-e2ee-v1` E2EE フレーム内にカプセル化して専用コンパニオン経路（LAN Direct / Tailscale / Cloudflare Tunnel）経由で同期する。

### 1.1 サーバー側の5つの不変条件（Invariants）
* **I1（先行確定）**: `messageId` (`mid`) はメッセージ開始時に確定させ、Durable Delta の `message.started { item }` を必ずその `mid` のどの `stream` フレームよりも先に送出する。
* **I2（Pull 型 Conflation）**: サーバーは WebSocket 接続ごとに `sentOff[mid]`（送信済み UTF-16 オフセット）を保持し、flush 時に `liveBuffer[mid].slice(sentOff[mid])` を送る。Tailscale 等の低速回線で `ws.bufferedAmount` が閾値を超えた場合は送信を見送り、次回 flush 時に自動で大きな単一スライスへ連結（conflation）する。
* **I3（完了前 Flush）**: `message.completed { id, len }` の Durable Delta を送る直前に、必ず該当 `mid` の未送信 tail を flush する。`message.completed` 送出後はその `mid` の `stream` フレームを二度と送らない。
* **I4（UTF-16 サロゲート境界保護）**: `off` および `len` は JavaScript の `string.length`（UTF-16 code units）で計測し、サロゲートペアの途中でスライスを分割しない。
* **I5（完全一致保証）**: `MessageCompleted` で `main.db` に確定保存される `text` は Ephemeral ストリームで累積された文字列と1文字の狂いもなく一致させる。

### 1.2 ワイヤフレーム定義（`@anyprojects/contracts` 準拠）

#### HTML カードの同期

`snapshot`・`threadHistory`・`delta`（`htmlArtifact.presented`）には `kind: "html" | "interactive"` のメタデータだけを含める。表示時に `requestHtmlArtifact { requestId, projectId, threadId, artifactId }` で本文を取得し、`htmlArtifact` 応答をカード内で扱う。local・直接リモート・E2EE の supervisor / full で購読と所属の一致を読み取り前後に確認し、不一致と欠損は同じ `NOT_FOUND` にする。HTTP 配信は行わない。

クライアントは本文を要求順に最大4件ずつ取得し、切断や購読プロジェクトの変更時に送信済み・待機中の要求を取り消す。サーバーは接続ごとに同時8件まで読み取り、上限を超えた有効な要求には `BUSY` を返す。カードを拡大・縮小したときや、同一のメタデータを履歴で再受信したときも、実行中の iframe を維持する。

`IsolatedHtmlFrame` は `sandbox="allow-scripts"` と先頭 CSP 付き `srcdoc` を使う。高さ報告は送信元と `origin === "null"` を確認し、毎秒4回、120〜640 px に制限する。250 ms 以内に複数の報告が届いた場合は、間隔が空いた時点で最新の高さを反映する。同時2件までで、3件目の起動時は最古のものを停止する。画面外と2回目の load でも破棄する。読み込み中だけ `sessionStorage` に ID のマーカーを置き、異常終了後は再試行を促す。

#### 操作画面と下書き

`ProjectThreadSummary.pendingInteractiveCount` と `pendingInteractive` は履歴の読込範囲に関係なく、スレッドと `surfaceId` ごとに最大の `revision` が未送信の画面を数え、一覧用のメタデータを渡す。サイドバー、プロジェクト、接続ホストで入力待ちとして扱い、一括承認から除く。提示と送信を `htmlArtifact.presented` で反映する。

`requestHtmlArtifact` の応答で操作画面の `schema` を受け取る。`requestSurfaceDraft` は全スコープ、`saveSurfaceDraft` と送信は local / full 限定。応答は `surfaceDraft`。ホスト別に400 ms 後に保存し、確認前・停止・切替前・背景化・破棄時には直ちに保存を試みる。未照合・背景中は送らず未保存状態を保持する。背景化で停止した画面は自動起動しない。旧版で未保存の変更が残った場合は、旧版と新版のどちらからも対象の版を確認して破棄できる。

`ap-chat-stage` 内の単一の iframe を1060 px 未満で全画面にする。通常の HTML と同時2件の枠を共有する。`postMessage` v1 は送信元、opaque origin、世代 token、単調増加する seq、64 KiB の上限を検査する。`resize` とその他のメッセージは別々に毎秒30件まで受け付ける。子は入力と高さの変更をそれぞれ最新値にまとめ、入力の最後の値は確認要求より先に届ける。無効な入力を受け取ると理由を表示し、有効な入力を受け取るまで確認と送信を止める。初回の `ready` と `state` で復元する。親の停止・確認ボタンを押したときは親から `ready` を送り、子が保留中の `draft` を送った後に `ready.flushSeq` で要求の `seq` を返す。500 ms 以内に一致する応答がなければ、停止は実行し、確認は開かない。`requestSubmit` は親で値を固定して確認を開くだけで、再接続や同期でも自動送信しない。

#### 未所属チャットの開始と移動

- 初回は `@chats` を購読し、下書きを表示する。`StartChat` は最初の本文、ID、エンジン設定を受け取り、`projectId` が未指定または `null` のときに未所属で開始する。成功通知を受けるまで下書きを保持する。
- `MoveChat` には移動元、会話 ID、任意の `expectedRevision` と `destination` を渡す。行き先は未所属（`unfiled`）、既存（`project`）、新規作成（`new`）の3通り。作成と移動の操作はローカルまたはリモートの `full` 権限で行う。
- `HandoffChatToCoordinator` はローカルとリモートの `full` で使える。所属済みの Chat はワンクリックで同じプロジェクトの主担当の Coordinator に送る。未所属の Chat は既存プロジェクトを選ぶか、Chat のタイトルで新規作成すると、移動と送信をまとめて保存する。予約済み、承認待ち、同期質問への回答待ちの場合は移動しない。
- `chatContextStart` 以降のユーザーとアシスタントの発話、添付名、作業フォルダ内の相対名を最大20件含める。長い会話は冒頭の依頼と直近の発話を残す。Coordinator が待機中なら即時に開始し、ユーザーターン中なら **Send Next** の1枠に予約する。自律ターンはスケジューラーが中断または延期する。成功時は、ユーザーが別の画面を選んでいなければ移動先の Coordinator を開く。同じ `commandId` の再送には元の受付結果を返す。
- 移動元と移動先の差分キャッシュを破棄し、両方の購読者を最新のスナップショットに同期する。サイドバーの一覧には全体の `threadSummaries`、本文には購読中のスレッドだけを使う。作業フォルダの親パス `localChatsPath` と `localProjectsPath` はローカル接続にだけ含める。

#### サイドバーと復元

- ローカル接続とリモートの `full` 権限でチャットとプロジェクトを整理できる。操作の確定前に切断した場合は、再接続時に一覧を取り直す。コマンドは自動再送しない。
- 変更した購読先はスナップショットで再同期する。他の購読先と差分再接続には `threadSummaries` で一覧を送る。`libraryItems` がある場合は表示中のプロジェクトとスレッドの要約、アーカイブとゴミ箱の一覧をすべて置き換える。非表示の会話本文は含めない。
- 購読先のプロジェクトを隠した場合は `redirectedFrom` に元の ID を入れ、未所属のスナップショットを送る。すでに別の購読先へ切り替えた端末は無視する。未所属へ移したチャットを開いていた場合はそのまま表示し、選択中の会話が隠れたときは新規チャットを表示する。

#### 停止済み単発 PR 監視の整理

- 一括整理では対象ごとに `PruneStoppedPrWatch`（`projectId`、`subscriptionId`）を送る。ローカルまたはリモートの `full` 権限に限る。サーバーは削除直前に監視状態と通知の処理状況を再確認する。
- 非対応のデーモンから `UNSUPPORTED_COMMAND` が返った場合は更新を案内する。個別削除の `DeleteSubscription` で再送しない。

#### モデルの選択

- 入力欄と Worker 作成フォームで、エンジンごとのモデルと推論強度を選べる。検索は全エンジンを対象にし、同名の候補はエンジン名で区別する。候補の閲覧だけでは設定を変更しない。
- `requestModelCatalog` は `requestId`、`engine`、任意の `threadId` を受け取り、要求元にだけ `modelCatalog` を返す。ローカルとリモートの `full` 権限に限る。購読範囲外のスレッドは参照しない。一覧の取得では発話やセッションを作成せず、イベントログや同期用の連番も更新しない。
- 接続中のセッションが提示するモデルを優先する。初回の Claude は別名、Codex はローカルキャッシュまたは同梱一覧、Antigravity と Grok は各 CLI の一覧を使う。候補を取得できなくても、既定値とモデル ID の手入力を利用できる。
- 初回送信では `StartChat`、保存済みの会話では `SwitchEngine`、新しい Worker では `CreateThread` に選択結果を渡す。前回の選択は会話とエンジンごとに分け、最近使ったモデルを最大6件保持する。デスクトップ版では新規チャットのプロジェクト別のモデル設定とこの履歴だけを端末に保存し、再起動時にも復元する。ブラウザー版では画面セッションを閉じると破棄する。

#### リポジトリの接続と対象指定

- `CreateProject` の `rootPath` と `repoId` は省略可能。既存クライアントのパス付き作成も引き続き受け付ける。`rootPath` を既定とし、`additionalRootPaths` を選択順に接続する。Git の接続先だけを共通のベースブランチで検証して全件を一括保存する。Git 管理外はローカルフォルダ（`kind: "folder"`）として接続し、Worker はファイルを直接編集する。同じ接続先で書き込める Worker は同時に1件で、読み取り専用 Worker は並行して参照できる。Coordinator は専用 Workspace で動作する。差分・PR は Git に限り、ローカルフォルダの検証にはマニフェストを使う。フォルダ選択用の `requestRepositoryDirectory` は作成と同じ権限で daemon 側のディレクトリを参照する。`AttachRepository`、`SetPrimaryRepository`、`DetachRepository` はローカルまたはリモートの `full` 権限で操作する。
- `repositories.changed` は `projectId` と接続中の `repositories` 全件を返す。Store はその Project の一覧だけを置換する。既定変更時の `worktree.removed` と `thread.upserted` も同じ差分内で反映する。
- `CreateThread` と `BtwRequested` では `repoId` の省略が既定、`null` が Workspace、文字列が明示選択を表す。Coordinator 作成時は `repoId` を指定できない。`--from` は Git の分岐元を必要とし、`ForkThread` は Workspace も含めて分岐元に従う。`StartArena` は Git リポジトリ1件または隔離ワークスペース（`repoId: null`、`baseCommit: ""`）で比較する。隔離時は各候補が `<dataDir>/workspaces/<projectId>/<workerThreadId>` で作業し、完了した結果を採用しても Git の検証・マージは記録しない。切断した Worker から別の接続先を指定した場合は、その接続先のブランチを起点にする。`fromSeq` を指定した比較には元の接続先が必要。

* Server -> Client（`ServerFrame`）
  * `{ t: "snapshot", epoch, seq, state }`: 初回接続・`epoch`（サーバー起動世代）不一致・大ギャップ時に送信。`better-sqlite3` の同期読み取りと同一イベントループ tick 内でメモリ上の live `stream` テキストをマージ済みの自己完結スナップショット。各アクティブスレッドのタイムラインは末尾 `DEFAULT_SNAPSHOT_TIMELINE_LIMIT`（既定 80 件）に有界化し、`timelinePagination[threadId] = { hasMore, oldestOrdinal, olderUserMessageIds?, hasMoreUserMessages? }` を加算的に付与する（`requestTimelinePage` 未対応の v0.3.2 モバイル等の旧クライアントは `timelinePagination` を無視して直近 80 件のみ表示し、軽量化の恩恵をそのまま受けられる）。進行中（`streaming`）メッセージ・実行中（`running`）ツール呼び出し・未解決（`pending`）承認/入力要求、およびそれらとウィンドウ内アイテム・検証記録が参照するターン、アクティブ Compare（Arena）スレッドの全ターンと最新ターンのツール呼び出し、ならびに各スレッドの最新ターンは必ず含める。
  * `{ t: "timelinePage", requestId, threadId, itemIds, items, turns, elicitations?, permissions?, hasMore, oldestOrdinal, error? }`: `requestTimelinePage` に対する遡り履歴ページ応答。`ordinal` 昇順のアイテムと参照ターン・関連する確定済み入力要求/権限を返し（サーバー側の `sentOff` は進めない）、購読外・非表示/アーカイブ/ゴミ箱・`@global` 等の不正要求には空配列と `error: "NOT_FOUND"` で拒否する。
  * `{ t: "routingOutcomes", requestId, projectId, summary }`: `requestRoutingOutcomes` への応答。未購読、`@global`、`@chats`、非表示のプロジェクトへの要求では `summary` を `null` にする。スナップショットと差分には実績を含めない。
  * `{ t: "delta", prevSeq, seq, ops }`: `event_log.seq` は全プロジェクト共通のグローバル連番であるため、単一 Project 購読時の欠落を正確に検知できるよう「この Project の直前 `seq`」である `prevSeq` を必ず含める。
  * `{ t: "stream", mid, off, text }`: クライアントが `liveThreads` で購読宣言している表示中スレッドの進行中メッセージにのみ配信する。非表示 Worker の稼働プレビューは 1Hz の軽量サマリ更新のみとする。
  * `{ t: "stream.reset", mid, text }`: 表示スレッド切替時や一時切断からの delta catch-up 再接続時に、進行中メッセージの最新全文を一発で同期する（複雑な途中 offset 再開分岐を持たない）。
  * `{ t: "body", mid, text }`: 万一クライアント側で `text.length !== len` が発生した際の自己修復レスポンス。
  * `{ t: "arenaPreview", requestId, arenaId, previews }` で各案の `threadId` と `kind` を返す。`site`・`image` のときはローカルでは一時 URL、リモートでは `srcdoc` または `dataUrl`、エントリファイルの相対パス `entry`、更新時刻 `modifiedAt` を含む。`unavailable` のときは `reason` で Worktree なし、ビルド待ち、成果物なし、読み取り不可、サイズ超過を区別する。
  * `{ t: "mediaTicket", requestId, url, expiresAt }` / `{ t: "mediaOpened", requestId, transferId, mimeType, totalBytes, sha256 }` / `{ t: "mediaChunk", requestId, transferId, offset, dataBase64Url, eof }` / `{ t: "mediaError", requestId, code, message }`: [Media Artifact 配信](./02-backend-and-data-spec.md#7-media-artifact-cas-と成果物メディア配信) 用の応答フレーム。スナップショット（スレッド・検証 Run ごとに直近最大 50 件、過去分はページング取得）にはサーバーが決定した `mediaDeliveryMode: "direct_http" | "e2ee_chunk"` を含め、`delta` の `ProjectionOp` として `mediaArtifact.recorded` / `mediaArtifact.evicted` を配信する。
  * `{ t: "mobile.pairingTicketIssued", commandId, qrPayload }`: `IssueMobilePairingTicket` を発行したローカル接続にのみ返すワンタイム QR ペアリング情報。
  * `{ t: "system", event }`: `DeviceTokenIssued` / `DeviceTokenRevoked` / `TailscaleStatusUpdated` / `DaemonDrainChanged` / `CompanionTransportStatusUpdated` / `CompanionRoutesUpdated` のデーモン全体イベント。
* Client -> Server（`ClientFrame`）
  * `{ t: "subscribe", projectId, epoch?, lastSeq?, liveThreads }`
  * `{ t: "requestBody", mid }`
  * `{ t: "requestTimelinePage", requestId, threadId, beforeOrdinal, limit? }`: 現在購読中の `projectId`（`@chats` を含む、`@global` は拒否）に属するアクティブかつ非表示でないスレッドについて、`ordinal < beforeOrdinal` の過去履歴を最大 `MAX_TIMELINE_PAGE_LIMIT`（200 件）まで遡り取得する（リモートの `supervisor` スコープでも購読範囲内のみ許可）。
  * `{ t: "requestRoutingOutcomes", requestId, projectId }`: 購読中のプロジェクトの Routing 実績を取得する。Project Settings を開くたび（閉じて開き直した場合も含む）、表示中に再接続したとき、更新ボタンを押したときに送る（リモートの `supervisor` スコープでも許可）。
  * `{ t: "requestArenaPreview", requestId, arenaId }` と `{ t: "releaseArenaPreview", requestId }` は一時的な要求。待ち受けポートを開くのはローカル接続だけ。遅れて届いた古い応答・解放要求は無視する。
  * `{ t: "media.issueTicket", requestId, target }`（`local` / `direct_remote` 専用、`e2ee` ではサーバー拒否）および `{ t: "media.open", requestId, artifactId, preferMp4? }` / `{ t: "media.readChunk", requestId, transferId, offset, length }` / `{ t: "media.close", transferId }`（`e2ee` チャンク転送用、リモートの `supervisor` スコープでも閲覧可）。
  * `{ t: "clientPresence", foreground }`: モバイルシェル等のフォアグラウンド／バックグラウンド状態をサーバーへ通知し、Push 配信抑止の判断に用いる。
  * `{ t: "command", commandId, payload }`（ユーザー発話時はクライアント生成の ULID をそのまま正式 `messageId` 兼冪等キーとして渡す）
* E2EE トランスポート外枠（`E2eeHandshakeFrame`）
  * `ap-e2ee-v1` 経路では平文の `ServerFrame` / `ClientFrame` を直接流さず、`e2ee.clientHello` → `e2ee.serverHello` による鍵合意後に `e2ee.box { seq, iv, ct }` で内包暗号化する。初回ペアリング時は `e2ee.auth.pair`、再接続時は `e2ee.auth.resume` を送り、サーバーが `e2ee.auth.ok` で認証結果と暗号化経路ヒント鍵（`routeHintKeyHex`）を返す。

---

## 2. SolidJS フロントエンド設計（ゼロフリッカー保証）

### Desktop の接続ごとの同期

`HostSessionPool` は接続ごとに `HostRuntime` を保持し、表示中の画面だけをマウントする。通常の Web と Mobile は単一のまま。Desktop では接続のたびに完全な snapshot を要求する。最初の既定購読を含め、`epoch` の所有者を確認するまで状態更新と操作を止める。同じ接続先を検出したら後着側を停止し、先着側の名前と再試行・切断の操作を示す。

背景では最後のプロジェクトを `liveThreads: []` と `foreground: false` で購読する。本文の補完と履歴取得は表示に戻ってから行う。転送中の添付 1 件は継続し、残りは復帰後に再開する。ホスト削除は Desktop での削除成功後に runtime を破棄してから、ホスト別の保存データとモデル設定を消去する。

### 特権コマンドの同期と入力

`privilegedCommands` の非終端一覧を操作 ID で照合する。旧サーバーでは空、`privilegedCommandsSupported` は偽とする。`privilegedCommand.upserted` は参照を維持して反映し、終端カードは閉じるか再読み込み・ホスト切替まで保持する。永続状態は `awaiting_approval`、`approved`、`started` と終端の `finished | denied | cancelled | expired | interrupted`。共有時計の残り時間が0になったら操作を止め、サーバーの確定を待つ。

前面で同期が済んだローカル接続か E2EE の full 端末のみ、デーモン発行の `command.hostId` で `privileged.request` を送れる。`approve`、`deny`、`submit`、`cancel`、`resume` は専用経路を使い、再送しない。`privileged.result` と所有者限定の `privileged.session` は到着順に依存しない。再接続・前面復帰時は対象操作を再照会する。終端更新時に所有者は `resume` で出力要約を取得する。`supervisor` と `direct_remote` は要求詳細と状態の閲覧に限る。

`starting` と `awaiting_secret` の所有者だけが取り消せる。`awaiting_secret` の入力欄は受信トレイに最大1個とし、値を読み取って直ちに空にする。破棄時も消去する。状態、下書き、未保存判定、ログ、Web Storage に含めない。`submitting`、`running`、`cancelling` は進捗だけを表示する。

### 2.1 `createStore` 状態構造と適用ルール
* 単一テキストフィールド原則: メッセージ本文は `store.items[mid].text` の1箇所のみに保持する（「ストリーミング用の一時バッファ」と「確定済みメッセージ配列」を絶対に分けない）。
* `onDelta(frame)`
  * `frame.seq <= store.seq` なら重複として破棄。
  * `frame.prevSeq !== store.seq` なら欠落（gap）と判定して `subscribe` を再送。
  * `batch(() => { applyOps(frame.ops); setStore("seq", frame.seq); })` で原子的に反映。
* `onStream(frame)`（`computeStreamAppend`）
  * `items[frame.mid]` が存在しない、または `status !== "streaming"`（既に `complete` / `interrupted`）なら即破棄。
  * `have = item.text.length` に対し、`frame.off > have` なら resubscribe、`frame.off <= have` なら重複分を切り落とした `frame.text.slice(have - frame.off)` のみを `setStore("items", frame.mid, "text", prev => prev + suffix)` で追記（完全冪等）。
* `message.completed { id, len }` 適用時
  * `items[id].text.length !== len` の場合のみ `requestBody(id)` で修復を要求。
  * 一致している通常時は **`text` に一切触れず `setStore("items", id, "status", "complete")` のみを実行**する。DOM のテキストノードが差し替わらないため、確定時の二重表示やスクロールジャンプが原理的に起きない。
* 非表示タブ最適化: `document.hidden` 中は WebSocket 受信データを plain Map に文字列連結するだけで止め、`requestAnimationFrame`（または `visibilitychange` 復帰時）に1回だけ `setStore` へ反映する。
* モバイル経路ハンドオフと RAM-only 保護: `WorkspaceWsClient.switchEndpoint()` で接続経路（`lan` / `tailscale` / `cloudflared`）を切り替える際は、`clearPendingStreams()`・差分タイマー解除・Arena プレビュー解放・再接続状態リセットを行った上で新ソケットを開き、`subscribe(epoch, lastSeq, liveThreads)` により `items[mid].text` 単一テキスト原則を保ったままゼロフリッカーで同期復帰する。`isMobileShell()` 環境では会話・共有情報・PR の下書きや生トークンをブラウザストレージに保存せず RAM のみに保持する（任意のホスト別最近使ったモデル設定 `anyprojects.mobile.models.v1:<hostId>` を除く）。
* プロジェクトの切り替えは保存した選択の復元とユーザー操作で同じ購読処理を通す。他プロジェクトの `lastSeq` は使わず、切り替え中の再接続でも新しいスナップショットを要求する。後から届いた旧プロジェクトのスナップショットで現在の選択を巻き戻さない。
* 差分レビューでは Git 接続のある対象スレッドに `requestDiff` を送り、会話の `liveThreads` はそのまま維持する。接続変更と再接続時のスナップショットのどちらでも、既定が変わった Coordinator と接続を失った Worker の古い差分を破棄する。`repoId` がない応答は取得失敗として扱い、直前に取得した差分を保持して再取得を案内する。

* Arena のプレビューは [接続中だけ有効な配信](./02-backend-and-data-spec.md#6-arena-プレビューの配信) を使う。URL はコンポーネント内だけに置き、Store や `sessionStorage` に保存しない。プレビュー応答は現在の要求と比較 ID が一致し、形式検査を通過したときだけ表示する。8秒で応答がなければ解放し、要約から作業を続けられる。
* iframe は `sandbox="allow-scripts"` と `referrerpolicy="no-referrer"` を指定し、初めて表示されるときに読み込む。表示モードやペイン幅の切り替えでは同一の iframe を維持する。同期対象は管理下のページのみ。送信元ウィンドウと不透明な Origin を確認し、0〜1 の有限なスクロール率だけを相手へ渡す。ローカルで手動で添付できるのは `localhost`、`127.0.0.1`、`[::1]` のポート付き HTTP(S) URL に限る。認証情報・クエリ・フラグメント、UI・デーモンや他案と同じポートは拒否する。
* 会話履歴のグループ化は ID、発話の境界とツール状態から計算する。メッセージ本文のコピーを作らず、ストリーム更新で表示グループを作り直さない。有界スナップショットの過去ページは `prependTimelinePage` で既存の `items[mid]`（特に `streaming` 中テキスト）や `turns` を上書きせず重複なしで先頭結合し、先頭追記時の `scrollHeight` 差分でスクロール位置を維持する。プロジェクト切替・スレッド切替・`switchEndpoint`・再スナップショット・`epoch` 変更・タイムアウト後の遅延 `timelinePage` 応答は破棄する。
* 成果物メディアの再生と RAM-only ライフサイクル
  * Direct HTTP 経路で `<video>` 視聴中に短命チケットが期限切れ（`403`）になった場合は、`currentTime` と再生状態を保持したまま新チケットを再取得して再開する。
  * E2EE 経路およびモバイルシェルでは単一の `MediaSessionManager` が `(hostId, artifactId, sha256, byteOffset)` 単位で転送を管理し、経路ハンドオフ（`switchEndpoint`）時は取得済み `byteOffset` から再開して完了時に `sha256` を照合する。RAM 上の `Blob` キャッシュには LRU 上限（画像合計 32 MiB、動画は同時 1 件・最大 48 MiB）を設け、**ホスト切替・端末失効・バックグラウンド遷移時は即座に進行中転送を中断し、`<img / video src>` を外した上で全 `URL.revokeObjectURL` を実行**する。
  * `trustLevel === "untrusted"` の成果物は全表示経路（Media Strip・Markdown・Evidence・Diff・自動プリフェッチ）共通の制御を通し、ユーザーの明示クリック前にチケット発行・`media.open`・プリフェッチ・`src`/`poster` 設定を行わない。

### 2.2 ストリーミング Markdown & Shiki レンダリング規約
* ストリーミング中と確定後で別々のレンダラに切り替えるとレイアウトシフト（高さ変動によるチラつき）が発生するため、最初から最後まで同一のブロック分割 Markdown レンダラを使用する。
* 閉じられた確定済みブロック（段落・完了したコードブロック）はメモ化して再パースせず、末尾の進行中ブロック1つだけを再パースする。
* コードブロックは等幅フォント・固定 `line-height` のプレーンテキストとして即座に高さを確定描画し、Web Worker 上の Shiki が生成したトークン色情報（CSS クラス／インラインカラー）のみを後から非同期適用する（行高が変わらないためレイアウトシフトゼロ）。
* インライン画像構文 `![alt](path)` はリンク構文より先に評価し、`(turnId, relativePath)` が当該ターンの登録済み `MediaArtifact` に一致する場合のみ `artifactId` に固定解決して `width` / `height` 付きで描画する（外部 `http(s)://` 画像の自動取得は行わずテキスト／リンク扱いに留める）。

### 2.3 言語設定と検証画面

Web、モバイル、macOS のトレイと通知は `system` を既定に OS・ブラウザーの言語に追従する。設定の「一般」で `ja` / `en` に即時切替できる。辞書のキーとプレースホルダーを日英で揃え、HTML の `lang` とデスクトップ設定を同期する。日本語でも Tasks、Task Board、Context、Shared Context の表記を保つ。

右ペインの Verify とモバイルの Work から Depgraph、TLA+、Lean 4、Bombadil と UI Map を開く。状態遷移図と証明木は SVG で描画し、拡大画面でズームとパンを提供する。

Verify は検出件数が 0 件の層も選択できる。リポジトリ表示から全層または未導入の層について、現在の件数と対象名を添えて Coordinator に読み取り専用の診断を依頼する。Worker の起動やファイル変更は人の確認を待つ。Worker 表示ではリポジトリに切り替えてから依頼する。設定から Verify を開ける。Git 未接続時は設定へ案内する。

---

## 3. 段階的実装ロードマップと完了条件（Definition of Done）

### Phase 0: 4エンジン ACP 適合性ハーネス＆ゴールデンテスト【完了】
- [x] `pnpm` モノレポ構成と `@anyprojects/contracts` / `@anyprojects/acp-adapters` 構築
- [x] トランスポート層 `_` 拡張通知フィルタ・非 JSON 行除去・未知 `_` リクエスト `-32601` 応答
- [x] `claude-agent-acp` / `codex-acp` / `agy acp` / `grok agent --no-leader stdio` 4エンジンすべての実機 `initialize` パスと `EngineCaps` ゴールデンテスト

### Phase 1: Event-Sourced Spine & 2エンジン同時開通（Claude + Codex）【完了】
- [x] ネイティブ `process-shim`（`setsid` + lifeline pipe EOF 回収）と `flock` 単一インスタンス・起動時7ステップリカバリの実装
- [x] `main.db`（全 DDL・`EventSink`・upcaster 基盤）と `journal.db`（250〜500ms UPSERT）の実装
- [x] ターン状態機械（`requested -> dispatched -> streaming -> completed | failed | interrupted`）と一時 `GIT_INDEX_FILE` による不可視 Git Checkpoint Ref の実装
- [x] Claude Code と OpenAI Codex の2エンジンで `session/new`・プロンプト送信・ストリーミング・Permission 承認/キャンセル・デーモン再起動後の状態復元をエンドツーエンドで開通
- [x] SolidJS (`apps/web`) の最小チャット＆Permission 承認 UI と WebSocket ゼロフリッカー同期の開通

### Phase 2: 4エンジン完全対応・Rehydration・Worktree 競合検知【完了】
- [x] Antigravity (`agy`) と Grok Build (`grok`) の実セッション実行・モデル指定・エラー分類の完全統合
- [x] 純粋関数 `PromptComposer` と `engine_sessions` 世代管理・Rehydration 本流パスの完成
- [x] Repo 単位 `Semaphore(1)` 付き `GitWorktreeService` と、変更ファイル交差フィルタ付き `git merge-tree --write-tree` 未コミット込み競合検知
- [x] Web Worker Shiki ベースの Diff Viewer と UI からの `gh pr create` 連携

### Phase 3: Coordinator Inbox・ロール別 MCP・Shared Context・Task Board【完了】
- [x] `stdio <-> UDS (0600)` MCP ブリッジ実装（Coordinator 11ツール ＋ Worker 4ツール、capability token 認可、auto-allow）
- [x] Coordinator 4層 Read-Only 防御（detached HEAD 専用 worktree 含む）と Worker `finish` 未呼出時の自動催促ターン
- [x] `coordinator_inbox` スケジューラ（デバウンスバッチ、System ターン中のユーザー発話自動 cancel 割り込み、自律ターン上限ガード）
- [x] SQLite 正本の Shared Context UI（`append_entry` / `replace_section` / `propose_context_update` 承認フロー）と Shared Task Board カンバン UI

### Phase 4: `/btw`・`/fork` Arena・Reminders・Quota Failover【完了】
- [x] Brief Packet による `/btw` 直接起動・`btwChip` UI・read-only 即答バリアント
- [x] Checkpoint Ref + `worktreeSetupScript` による異種エンジン同時 `/fork` Arena とプレビュー・要約・コードの比較、採用確認 UI
- [x] Reminders（wall-clock 再評価＆再浮上通知）
- [x] エンジン単位 Circuit Breaker と Handoff Packet によるワンクリック（およびオプトイン自動）フェイルオーバー

### Phase 5: Electron Thin Shell (`launchd`)・Tailscale リモート・Subscriptions【完了】
- [x] `apps/desktop`（Electron）による `ELECTRON_RUN_AS_NODE=1` `launchd` エージェント登録、トレイ常駐、OS ネイティブ通知、drain アップデート
- [x] デバイスペアリングトークン認証付き Tailscale リモート監視モード
- [x] Untrusted 実行時の人間承認付きの Subscriptions（GitHub PR/CI、Slack Socket Mode、Cron）

### Phase 6: Android & iOS E2EE Mobile Companion【進行中】
- [ ] `packages/contracts` の `ap-e2ee-v1`・3経路トランスポート・Push 登録/通知拡張と 4層検証ハーネス（Lean 4 E2EE/Push 境界証明、TLA+ 経路ハンドオフ、Bombadil モバイル・Remote Access 検証）
- [ ] `apps/server` の P-256 ECDH/ECDSA + AES-256-GCM E2EE ゲートウェイ、mDNS (`dns-sd`)、`CloudflaredService`、`CaffeinateService`、Push 配信統合
- [ ] `apps/web` の QR 生成・`MobilePlatformBridge` DI・`MobileBottomNav` / `MobileHostsSheet`・`switchEndpoint`・3経路設定 & QR ペアリング UI・RAM-only 保護
- [ ] `apps/mobile`（Capacitor iOS/Android 薄型シェル、WebCrypto + Keychain/Keystore 鍵管理、バイナリ・アイコン生成）およびステートレス `services/push-relay`

## 添付付き下書き

新規チャットはアップロード前にスレッド ID を確保し、StartChat でも同じ ID を使う。送信先変更時は待機中の添付を破棄する。プレビュー URL は削除、送信、アンマウント時に解放する。テキストと画像の両方がクリップボードにあればテキストを貼り付ける。転送に失敗したファイルはエラーを表示して待機リストから取り除き、残りを送信できる。送信済み画像の読み込みは表示領域に近づいたときに開始する。送信済みの添付は MessageItem の attachments から描画し、本文の差分ストリームには含めない。

## Lean UI の基盤

Web の色・角丸・文字は `apps/web/src/tokens.css` に集約し、`components/ui/` の Button、Card、Dialog、Field、Badge、Notice、CodeWell で共有する。特権と外部入力が重なるカードはアンバーの実線と内側の破線を併用し、出所を本文の外に表示する。緑は検証合格と正常接続に限る。

`pnpm verify` は色、任意値クラス、幅条件、CSS ファイルの追加を検査する。`tools/ui-style-baseline.json` にないファイルの許容件数はゼロ。既存の違反を減らした後は `node tools/check-ui-style.mjs --write-baseline` で上限を下げる。

Tailwind v4 の標準色は `@theme { --color-*: initial; }` で無効化した。色はトークンまたはその `color-mix()` から選ぶ。スタイル台帳の `counts` は空で、全ファイルの許容違反数はゼロ。

Shell は幅 640px 未満で狭幅レイアウト、1060px 未満で左右のパネルをドロワーにする。粗いポインターの操作領域は画面幅にかかわらず 44px 以上とする。メイン領域と Inspector はそれぞれ `workspace` コンテナを持ち、子要素は 400・600・800px を境界に切り替わる。

`pnpm verify:ui` は 1280×800、800×800、390×844 の各サイズで英語と日本語の `threePaneShellIntegrity` を検査する。

## 予約と起動状態の同期

`snapshot` と `thread.upserted` は `Thread.queuedPrompt` と `Thread.startup` を共有する。実行中の通常の `SendPrompt` は予約の永続化で `command.ack` を返す。予約中はタイムラインに発話を追加しない。上書きは拒否し、取消・編集は `ClearQueuedThreadPrompt.queuedPromptId`、手動送信は `SendPrompt.consumeQueuedPromptId` で対象を照合する。未分類の Chat（`projectId = "@chats"`）と通常のプロジェクトのどちらも、ローカルと `full` に許可し、`supervisor` からは拒否する。操作画面の送信とスラッシュ操作は予約しない。
