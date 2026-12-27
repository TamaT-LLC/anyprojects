[English](../space-view.md) | 日本語 · [機能一覧](./README.md)

# Space のフロアとスレッドドロワー

## Space を開く

サイドバー上部の **Space**（`#ap-left [data-space-nav]`）を選ぶ。バッジは対応が必要なアクティブプロジェクトの数を示す。**Space で表示**（`[data-focus-in-space]`）を押すと、現在の部屋に移動して選択中の机に **YOU** が付く。幅 1060 px 未満ではフロアが開くとサイドバーが閉じる。

## フロアを見る

- デスクトップの既定は **3D**。`[data-space-renderer-mode]` で切り替え、`[data-space-renderer]` で現在の表示を確認する。Mobile Companion は **2D** 固定。WebGL が使えない場合は通知を閉じるか、**3D** で再試行する。
- 3D の操作パネルから部屋や担当者を選び、拡大縮小や中央への移動ができる。矢印キーで YOU を移動、Shift＋矢印キーで視点移動、＋と－で拡大縮小、Home で中央に戻る。
- ローカルで **アバター**（`[data-space-open-avatars]`）を開き、Claude、Codex、Gemini、Grok、YOU の5枠（`[data-space-slot]`）に VRM をドロップする。モデル別の指定（`[data-space-variant]`）が優先される。リモートでは同梱の素体を使う。
- `main[data-space-view="true"] [data-space-floor]` にアクティブなプロジェクトごとの部屋が並ぶ。部屋の名前で移動する。要対応状態の変化や Worker のアーカイブの前後で `data-space-room-slot` と `data-space-desk-slot` を確認できる。
- 指揮デスクには Coordinator、Worktree の机には Worker、Compare ブースには比較候補がいる。フォルダスタジオでは `[data-space-folder-locked="true"]` が書き込み中の状態を示し、`[data-space-waiting-sofa]` に待機中のエージェントが並ぶ。
- `[data-space-motion-mode]` で **Live**か **Eco** を選ぶ。押されたボタンが現在のモードを示し、ブラウザのセッション内で Host ごとに保持する。2D フロアではどちらのモードでも完了表示を維持する。

## スレッドを確認する

`[data-space-thread-id]` を選ぶと `#ap-right #tab-thread` が開く。`[data-space-drawer-syncing]` の表示中は決裁できない。同期後は `[data-space-thread-drawer]` で直近のメッセージとツール呼び出し、権限の承認待ち、特権コマンドの個別確認、エージェントの質問を確認できる。自由入力や対話画面は **スレッドを全画面で開く**（`[data-space-open-full-thread]`）から使う。**戻る**（`[data-exit-space]`）やサイドバーの移動でも Space を終了する。

短文返信 `[data-space-reply-input]` は全画面と下書きを共有し、再同期中も入力とフォーカスを保つ。Enter で送信し、Shift+Enter で改行する。IME 変換中は送信しない。添付や Chat 以外の / コマンドは全画面で扱う。送信、停止 `[data-space-reply-stop]`、再開 `[data-space-reply-resume]` は同期後のみ実行できる。停止は表示中の最新ターンに限り、再開は再起動で中断された待機中の Worker に限る。

2D と 3D の Compare ブース `[data-space-booth-id]` を選ぶと候補のモデル、状態、競合を確認できる。部屋の同期後に「Compare を開く」`[data-space-open-compare]` を選ぶ。ここから Compare またはドロワーから全画面へ移った場合だけ、「Space に戻る」`[data-focus-in-space]` で選択、ドロワー、2D のスクロール位置または 3D の YOU 座標・カメラ中心・倍率を新しい購読世代で復元する。Host や移動先を変えると記憶を破棄する。

3D で人物や机を選ぶと、倍率を保ち、必要な分だけ視点を移す。人物、机・ブース、床の順に立体判定する。ブース本体で候補一覧を開き、同期済みの候補からも「Compare を開く」を使える。

空き床・通路・空席をクリックすると YOU だけが最長 1.5 秒で移動する。移動中は行き先の情報を表示し、購読世代とドロワーは維持する。部屋は名札か Dock の Enter で開く。ホイールはカーソル、ピンチは指の中点を基準に拡大縮小する。ドラッグやピンチの終了、操作のキャンセルでは歩かない。ホバーだけでは描画を再開しない。OS の動きの軽減が有効なら移動と視点変更は即時になり、Host ごとに未設定の場合は Eco、それ以外の環境では Live が初期値になる。

## 検証する

`spaceShellAndDrawerIntegrity` で左右のサイドバー、フロア上の決裁ボタンが 0 個であること、決裁可能なドロワーの対象の一致を確認する。`exercisesSpaceView` でモード切替、エージェント選択、同じスレッドへの復帰を確認する。検証用データには Release planning の部屋、notes フォルダ、初期の Compare が含まれる。

## YOU と Context Dock

矢印キーで歩くか、入室直後や名札・ヘッダーの操作後に N（次）または Shift+N（前）を押す。2D と 3D で共通の順序を使う。まず人の入力が必要な特権、承認、質問・操作画面・Worker 以外の入力待ちを順に巡る。次に確認が必要な Worker の入力待ち、ブロック・失敗・再起動中断を巡る。対象が解決したら直前の位置から続ける。再起動中断でもビーコンが点灯し、アバターを優先表示する。2D では対象の名札にフォーカスする。移動だけでは購読も `data-space-request-generation` も変わらない。

Context Dock の `[data-space-dock-open]` または Enter で、現在の位置と倍率を保って担当者か部屋を開く。部屋では `[data-space-roster-thread]` から担当者を選ぶ。同じ対象で再度 Enter を押すと返信欄、入力できなければドロワー本体にフォーカスする。「次の要対応を開く」は購読も切り替える。決裁後に自動で次へ進まない。同期後に停止理由、Markdown 本文、折りたたんだ思考と連続する完了ツールを表示する。変更は `[data-space-open-changes]` から確認する。

## 3D とアバターの確認

- 左と奥の出入口、レビュー席を結ぶ帯、スタジオの施錠バー、Compare の候補別モニターと採用待ちの緑の見出しを確認する。YOU を移動すると近接リングが移り、選択の外輪と頭上の状態表示は独立して残る。
- 各 `[data-space-slot]` にファイルをドロップするかアップロードボタンで選ぶ。モデル ID 欄 `input[list]` は候補と自由入力に対応する。`[data-space-asset]` の使用先または未使用表示と削除確認の対象を照合する。

### 部屋の検索と完了席

フロアで `/` または「部屋・担当者を検索…」`[data-space-open-directory]` を使う。現在の Host の部屋、担当者、Compare を名前、ブランチ、役割、モデル、状態で検索できる。`[data-space-directory-filter]` で要対応、採用待ち、競合、ロック待ちに絞る。「位置を見る」`[data-space-directory-locate]` は購読世代を変えず、2D では対象にフォーカスし、3D では YOU と視点を移す。3D の Compare はブース脇に移動し、棚の担当者には位置操作を表示しない。検索欄ではタイトルの完全一致、前方一致、部分一致を順に優先し、上下キーで選んだ対象を更新後も ID で保持する。Enter または行 `[data-space-directory-open]` で開き、Shift+Enter で位置を見る。

複数の部屋があるときは「全部屋」`[data-space-all-rooms]` または Shift+Home で 3D のカメラだけを全室に合わせる。Home で選択中の部屋に戻る。部屋には実行中と要対応の件数を表示し、どちらもなければ待機中とする。担当者の中断、ブロック中、要確認、エラーを区別する。

ドロワーの `[data-space-back-to-roster]` で部屋の一覧の元の担当者へ戻る。初回同期時は会話の下の判断待ち領域 `[data-space-decision-zone]` の先頭、判断待ちがなければ会話末尾を表示する。再同期で位置をリセットしない。次の要対応を開いてもフォーカスはドロワーに残る。詳細からの復帰時はドロワーの開閉と 2D の絞り込み、棚の開閉をスクロール位置より先に復元する。

2D の部屋ごとに実行中と要対応の件数を表示する。`[data-space-2d-filter]` の初期値は「すべて」。「稼働・要対応」でも Command Desk、選択中の担当者、YOU、要対応、ロック待ち、完了直後の担当者、Compare は残る。N と Shift+N で要対応の席に移る。

待機・完了した Chat は「完了・チャット」`[data-space-shelved]` にまとめる。机・スタジオ・ブースが計 8 を超える場合、競合のない完了 Worker を優先し、更新の古い順に棚に移す。レビューの組、スタジオ、比較候補、要対応、ロック関係者、選択中の既存席を保つ。ほかの席が空いても棚の Worker は戻さない。部屋の一覧や検索で棚の担当者を開いても机は増えず、稼働や要対応で復席する。

同期後のドロワーは Compare、変更、全画面の操作を横に並べる。`[data-space-related-thread]` から同じ部屋の可視のレビュー相手、ロック保持者と待機者、競合相手、Coordinator に移れる。非公開の保持者には「別の担当者が書き込み中」とだけ表示する。
