# 07 Space View 設計仕様書

[English](./en/07-space-view-spec.md) · [仕様索引](./README.md)

## 1. 目的と境界（INV-SPC-005）

AnyProjects の Space は、全アクティブ Project の作業と判断待ちを等角投影のオフィスで見渡す画面である。左サイドバー上端の固定ナビから全体を開き、Project ヘッダの Focus in Space から対象の部屋に寄る。新たなエージェントを起動せず、既存の状態から純粋関数で配置を求める。

1 Host = 1 WebSocket = 1 active project subscription を守る。ランドマークは既存の `<aside>` 2個（#ap-left、#ap-right）に限る。フロアの入力は Host ごとの projects、threadSummaries、repositorySummaries、arenaSummaries、folderLocks に限る。単一 Project の onSnapshot は横断カタログを保持し、その repositories、threads、arenas をフロアに流用しない。

## 2. 空間への対応（INV-SPC-007）

Project Room の並び順は 2D と 3D で共通の番号で決める。3D はその番号を常に4列の固定グリッドに配置する。2D は番号順に、床の幅だけで列数が決まる均等なグリッド（1〜4列）に並べる。2D では縦スクロールバーの幅を常に確保し、その出入りで列数を変えない。番号の割り当てでは、前回の slots を次の投影に渡し、残る ID の位置を先に確保してから新規 ID を入力順で最小の空き番号へ割り当てる。部屋と部屋内の机に同じ規則を使う。注意が必要な部屋は琥珀色のビーコンを灯す。注意の変化や隣の Worker のアーカイブで詰め直さない。

中央の Command Desk は Coordinator 専用とする。git の Worktree Desk は Worker ごとに設ける。レビュー担当（role: review）の reviewOf を reviewOfThreadId として投影し、対象の隣に置く。例えば Codex の横に Claude を置く。running / ready の ArenaGroup は Compare Booth に候補を順に並べ、通常席と二重表示しない。YOU はフォーカス中の部屋に移動し、その部屋で選択した机に立つ。

3D では未選択でも先頭の部屋に YOU が立つ。矢印キーで部屋や通路を歩き、部屋や担当者を再選択するとその位置に戻る。

## 3. Folder Studio と同期（INV-SPC-006）

SessionManager の FolderTurnLocks は rootPath ごとに書き手を1人に直列化する。主 repoId、sharedWrite: true、additionalWriteRepoIds による書込先すべてを対象にする。folder ごとに LOCKED (1 writer) ランプと待機ソファを表示する。A を保持しながら B を待つ場合は両方に状態を反映する。

WsGateway は初回・再接続・ロックまたは可視範囲変更時に space.folderLocks の {epoch, revision, byRepoId} を全量送信する。DB と event_log には書き込まない。接続で確定した epoch が変われば空に戻し、同一 epoch の新しい revision のみ全置換する。旧接続のフレームは破棄する。実パスと非表示・アーカイブ済みの登録を除外し、不可視の保持者は held: true、ownerThreadId: null とする。待機列も可視 ID に絞り、supervisor には held のみを送る。

threadSummaries は任意の repoId、additionalWriteRepoIds、arenaGroupId、reviewOfThreadId、modelFamily、executionModel を持つ。横断フレームに任意の repositorySummaries と arenaSummaries を追加する。実パス・プロンプトを含めず、旧送信元での欠落は空の初期値で扱う。

## 4. Thread ドロワー（INV-SPC-001）

部屋・人物の選択で `<main data-space-view="true">` を維持し、HostRuntime を targetProjectId に切り替える。RightInspector（#ap-right、asides[1]）の Thread タブでライブ本文、正規の PermissionCard、SecretInputBroker、質問回答を扱う。Open full thread の1クリックで自由入力と InteractiveSurface を使える通常画面へ移る。フロア上の Approve / Deny ボタンは常に0個とする。

要求ごとに latestReqGen を増やし、旧カードを外す。loadedProjectId と targetProjectId、activeSubGen と latestReqGen がそれぞれ一致するまで決裁を無効にする。実行直前にもカードの Host、Project、Thread、購読世代を照合する。A₁ → B₂ → A₃ では A₁ の遅延応答も古いクリックも破棄する。

スレッドをスクロールしても、ドロワーの上端にナビゲーションとスレッド名、下端に短文返信欄が残る。
判断ボタンを表示する高さが足りない場合は、上下の固定を解除する。
短文返信 `[data-space-reply-input]` は全画面と下書きを共有し、再同期中も入力とフォーカスを保つ。デスクトップでは Enter で送信し、Shift+Enter で改行する。タッチ端末やモバイルでは Enter で改行する。送信するには **送信** をタップするか、⌘+Enter または Ctrl+Enter を押す。IME 変換中は Enter で送信しない。添付や Chat 以外の / コマンドは全画面で扱う。送信、停止 `[data-space-reply-stop]`、再開 `[data-space-reply-resume]` は同期後のみ実行できる。停止は表示中の最新ターンに限り、再開は再起動で中断された待機中の Worker に限る。

2D と 3D の Compare ブース `[data-space-booth-id]` を選ぶと候補のモデル、状態、競合を確認できる。部屋の同期後に「Compare を開く」`[data-space-open-compare]` を選ぶ。ここから Compare またはドロワーから全画面へ移った場合だけ、「Space に戻る」`[data-focus-in-space]` で選択、ドロワー、2D のスクロール位置または 3D の YOU 座標・カメラ中心・倍率を新しい購読世代で復元する。Host や移動先を変えると記憶を破棄する。

3D で人物や机を選ぶと、倍率を保ち、必要な分だけ視点を移す。人物、机・ブース、床の順に立体判定する。ブース本体で候補一覧を開き、同期済みの候補からも「Compare を開く」を使える。

空き床・通路・空席をクリックすると YOU だけが最長 1.5 秒で移動する。移動中は行き先の情報を表示し、購読世代とドロワーは維持する。部屋は名札か Dock の Enter で開く。ホイールはカーソル、ピンチは指の中点を基準に拡大縮小する。ドラッグやピンチの終了、操作のキャンセルでは歩かない。ホバーだけでは描画を再開しない。OS の動きの軽減が有効なら移動と視点変更は即時になり、Host ごとに未設定の場合は Eco、それ以外の環境では Live が初期値になる。

## 5. アバターと描画予算（INV-SPC-003、INV-SPC-008）

ドラッグ＆ドロップ枠は Claude / anthropic、Codex / openai、Gemini / google、Grok / xai、YOU / you の5つ。個別モデル指定、ファミリー枠（欠落時は engine と model から推定）、同梱の自作ローポリ人型 GLB の順に解決する。同梱 .vrma は typing、hand_raise、walk、celebrate、idle の5種。

Live は前面の入力動作、レビューの頷き、挙手、歩行、祝福、カメラ移動・ズームを24〜30 FPSで再生する。着席時は SpringBone を休止し CPU を1 ms/frame 未満にする。全員 idle で操作・遷移がなければ0 FPS。ヘッダで Eco にすると running でも静止着席と CSS バッジを使い、1.5秒の状態遷移、カメラ操作、YOU の歩行を最大30 FPSで描画する。キーを離すと歩行を止め、短押しの一歩や他の動作が残っていなければ即座に0 FPSに戻る。

setTimeout / setInterval は使わず rAF(now) の時刻差で駆動する。非表示・document.hidden では即0 FPSとしテクスチャを保持する。離脱、Host 切替、webglcontextlost では dispose() で GPU 資源を解放し、表示継続時は2Dへ退避する。

antialias: false、面積制限付き DPR ≤ 1.5、アセット GPU メモリ < 36 MiB を守る。OffscreenCanvas で512×512以内に縮小し ImageBitmap.close() を呼ぶ。独立 VRM 間で BufferGeometry と Texture を参照カウント共有する。YOU、選択、要対応、稼働中、フォーカス部屋、残りの順に最大10体を割り当て、11体目以降はモデル色のインスタンス化オーブにする。

## 6. バイナリ検査と保存（INV-SPC-002、INV-SPC-004）

登録・削除・割当・生バイナリ取得は authContext.mode === "local" に限定する。リモート Desktop は同梱素体、Mobile Companion は2Dを使う。full を含め Tailscale / E2EE で生 VRM を転送しない。

サーバーは GLB 2.0 の magic、全長、4バイト境界、先頭 JSON（厳密 UTF-8、4 MiB、深さ64まで）、バッファがあれば必須の単一 BIN を検査する。重複チャンク、余剰バイト、外部・相対・data:・blob: を含む全 uri、通常の GLB を拒否する。VRM 1.0 の VRMC_vrm または 0.x の VRM で hips と head が別々の有効ノードを参照することを要求する。

bufferView と accessor の参照・範囲・ストライドを検査する。プリミティブは512個までとし、各プリミティブと全体の頂点数をそれぞれ30万以下に制限する。全体では同じ POSITION アクセサ番号を一度だけ数える。関節は各 skin と全体でそれぞれ256個までとし、skin 内の重複は禁止する。複数の skin で共有する関節ノード番号は一度だけ数える。画像・テクスチャは各64個、PNG / JPEG の各辺は4096までとし、疎アクセサは拒否する。

extensionsRequired、extensionsUsed、全階層の extensions に許可する拡張は次の15種に限る。`VRM`, `VRMC_vrm`, `VRMC_springBone`, `VRMC_materials_mtoon`, `VRMC_materials_hdr_emissiveMultiplier`, `VRMC_node_constraint`, `KHR_materials_unlit`, `KHR_materials_emissive_strength`, `KHR_texture_transform`, `KHR_materials_ior`, `KHR_materials_specular`, `KHR_materials_transmission`, `KHR_materials_volume`, `KHR_materials_clearcoat`, `KHR_materials_sheen`。

描画時も Three.js LoadingManager で外部 URI を既定拒否する。

検査後に `<dataDir>/avatars/<sha256>.bin` へ原子的に保存する（ディレクトリ0700、ファイル0600、O_NOFOLLOW）。1件50 MiB、総量500 MiB、20件以内とし未参照のみを回収する。SQLite v27 の avatar_assets と avatar_slots で管理し、event_log にバイナリを入れない。

## 7. 検証と導入順

Layer 1 は depgraph でブラウザ境界を守る。Layer 2 は space-subscription-and-lock-sync で購読・ロック・描画の有限遷移を検査する。Layer 3 は SpaceSafetyInvariants.lean で6つの抽象契約を証明する。Layer 4 は UI 導入時に Bombadil で aside 数、フロアの決裁禁止、世代切替、非表示時の停止を検査する。

第1波（PR-1）は本仕様、純粋契約、形式検証を導入する。第2波は PR-2A（横断配信とロック）と PR-2B（CAS と同梱資産）を並行実装する。第3波の PR-3 で2Dとドロワーを接続し、第4波で3Dと省電力を検証する。

PR-3 は日英 UI と Feature Map、Live / Eco 切替、Bombadil の `spaceShellAndDrawerIntegrity` と `exercisesSpaceView` を含む。PR-4 は Three.js と @pixiv/three-vrm を動的 import() し、初期バンドル増分を0 KBに保つ。Electron の file:// と Mobile ビルドを確認し、共有ローダ、LOD、5枠とモデル別の設定を導入する。

## YOU と Context Dock

矢印キーで歩くか、入室直後や名札・ヘッダーの操作後に N（次）または Shift+N（前）を押す。2D と 3D で共通の順序を使う。まず人の入力が必要な特権、承認、質問・操作画面・Worker 以外の入力待ちを順に巡る。次に確認が必要な Worker の入力待ち、ブロック・失敗・再起動中断を巡る。対象が解決したら直前の位置から続ける。再起動中断でもビーコンが点灯し、アバターを優先表示する。2D では対象の名札にフォーカスする。移動だけでは購読も `data-space-request-generation` も変わらない。

Context Dock の `[data-space-dock-open]` または Enter で、現在の位置と倍率を保って担当者か部屋を開く。部屋では `[data-space-roster-thread]` から担当者を選ぶ。同じ対象で再度 Enter を押すと返信欄、入力できなければドロワー本体にフォーカスする。「次の要対応を開く」は購読も切り替える。決裁後に自動で次へ進まない。同期後に停止理由、Markdown 本文、折りたたんだ思考と連続する完了ツールを表示する。変更は `[data-space-open-changes]` から確認する。

近接の開始距離は 2.6 × scale、解除距離は 3.0 × scale とし、別の担当者が 0.35 以上近づいたときに切り替える。名札は選択、近接、要対応、エラー、部屋、実行中、その他、YOU の順で重なりを解消する。順番待ちと完了は静止し、完了直後の 1.5 秒だけ祝福する。

### 3D の配置と状態表示

16 × 12 の部屋を間隔 1.5 で共通の床に載せ、左壁と奥壁に出入口を設ける。段上の Command Desk、仕切り付きの Worktree、ベンチ付きの Folder Studio を区別する。レビュー席と対象席は床の帯で結び、書き込み中のスタジオにはバーを出す。Compare は候補数に応じて1〜6面のモニターを置き、採用待ちなら緑の見出しを点灯する。採用待ちだけでは要対応巡回に加えない。

色は UI トークンから取得する。モデル別の色は Eco の球体に限る。部屋の縁は静かなときに暗く、稼働時に明るくなり、要対応やエラーではビーコンも点灯する。席の外輪は選択、中輪は近接、内輪は状態を示す。頭上には要対応の標識、エラーの感嘆符、実行中の点、完了の横棒を表示する。選択、近接、状態の更新では家具を再生成しない。

ローカルのアバター設定ではカード全体で .vrm を受け付ける。モデル ID は空白を除いて重複を取り除いた候補から選ぶか直接入力する。ライブラリはファイルの使用先を表示し、削除時に解除する枠とモデルを明示する。

### 部屋の検索と完了席

フロアで `/` を押すか、検索ボタン `[data-space-open-directory]` を選ぶ。
3D では「検索 · /」（読み上げ名は「部屋・担当者を検索…」）、2D では「部屋・担当者を検索… · /」と表示する。
現在の Host の部屋、担当者、Compare を名前、ブランチ、役割、モデル、状態で検索できる。`[data-space-directory-filter]` で要対応、採用待ち、競合、ロック待ちに絞る。「位置を見る」`[data-space-directory-locate]` は購読世代を変えず、2D では対象にフォーカスし、3D では YOU と視点を移す。3D の Compare はブース脇に移動し、棚の担当者には位置操作を表示しない。検索欄ではタイトルの完全一致、前方一致、部分一致を順に優先し、上下キーで選んだ対象を更新後も ID で保持する。Enter または行 `[data-space-directory-open]` で開き、Shift+Enter で位置を見る。

複数の部屋があるときは「全部屋」`[data-space-all-rooms]` または Shift+Home で 3D のカメラだけを全室に合わせる。
YOU が画面の端を越えると、カメラは全室表示を解除して YOU を追う。
Home で選択中の部屋に戻る。部屋には実行中と要対応の件数を表示し、どちらもなければ待機中とする。担当者の中断、ブロック中、要確認、エラーを区別する。

ドロワーの `[data-space-back-to-roster]` で部屋の一覧の元の担当者へ戻る。初回同期時は会話の下の判断待ち領域 `[data-space-decision-zone]` の先頭、判断待ちがなければ会話末尾を表示する。再同期で位置をリセットしない。次の要対応を開いてもフォーカスはドロワーに残る。詳細からの復帰時はドロワーの開閉と 2D の絞り込み、棚の開閉をスクロール位置より先に復元する。

2D の部屋ごとに実行中と要対応の件数を表示する。`[data-space-2d-filter]` の初期値は「すべて」。「稼働・要対応」でも Command Desk、選択中の担当者、YOU、要対応、ロック待ち、完了直後の担当者、Compare は残る。N と Shift+N で要対応の席に移る。

待機・完了した Chat は「完了・チャット」`[data-space-shelved]` にまとめる。机・スタジオ・ブースが計 8 を超える場合、競合のない完了 Worker を優先し、更新の古い順に棚に移す。レビューの組、スタジオ、比較候補、要対応、ロック関係者、選択中の既存席を保つ。ほかの席が空いても棚の Worker は戻さない。部屋の一覧や検索で棚の担当者を開いても机は増えず、稼働や要対応で復席する。

同期後のドロワーは Compare、変更、全画面の操作を横に並べる。`[data-space-related-thread]` から同じ部屋の可視のレビュー相手、ロック保持者と待機者、競合相手、Coordinator に移れる。非公開の保持者には「別の担当者が書き込み中」とだけ表示する。

2D は方眼の床に部屋を区画した平面図で表示し、検索と絞り込みを上部に固定する。部屋は表示幅だけで列数が決まる均等な格子（最大4列）に並べ、机や担当者が増減しても隣室の行と列を変えない。部屋番号の下に Command Desk、机、フォルダのスタジオ、Compare、棚を順に置き、要対応のある部屋は扉が灯る。担当者は椅子の色と背もたれで状態を示し、タスク名を太字で、エンジンと役割を小さく添える。レビュー席は対象の机から配線でつなぎ、ロック待ちの担当者は待機ソファに座る。空の Command Desk は省き、表示対象のない部屋には待機状態を示す。Compare は退避棚の上に置く。詳細から戻ると、閉じていた棚は閉じたままにし、選択中の担当者が新しい棚に移っていればその棚を開く。

両表示ともブランチ名が空の机はブランチ札を省く。2D の机には部屋番号と席番号をつないだ番号（例: `01.03`）を常に表示する。3D では机の当たり判定を維持し、下部の操作バー `[data-space-hud]` が折り返すと実測した高さに合わせて名札の表示範囲を調整する。ヘッダーのアバター設定は3Dでのみ表示する。

## 表示メニュー

Space ヘッダーの「表示」を開くと Live / Eco を切り替えられる。ローカルでは 3D / 2D を選択でき、3D のときだけアバター設定も表示する。スレッドを選択すると右ペインにスレッドのタブが加わる。
