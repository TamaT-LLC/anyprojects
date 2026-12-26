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
- `[data-space-motion-mode]` で **Live**（既定）か **Eco** を選ぶ。押されたボタンが現在のモードを示し、ブラウザのセッション内で Host ごとに保持する。2D フロアではどちらのモードでも完了表示を維持する。

## スレッドを確認する

`[data-space-thread-id]` を選ぶと `#ap-right #tab-thread` が開く。`[data-space-drawer-syncing]` の表示中は決裁できない。同期後は `[data-space-thread-drawer]` で直近のメッセージとツール呼び出し、権限の承認待ち、特権コマンドの個別確認、エージェントの質問を確認できる。自由入力や対話画面は **スレッドを全画面で開く**（`[data-space-open-full-thread]`）から使う。**戻る**（`[data-exit-space]`）やサイドバーの移動でも Space を終了する。

## 検証する

`spaceShellAndDrawerIntegrity` で左右のサイドバー、フロア上の決裁ボタンが 0 個であること、決裁可能なドロワーの対象の一致を確認する。`exercisesSpaceView` でモード切替、エージェント選択、同じスレッドへの復帰を確認する。検証用データには Release planning の部屋、notes フォルダ、初期の Compare が含まれる。

## YOU と Context Dock

矢印キーで歩くか、フロアにフォーカスして N（次）または Shift+N（前）を押す。ヘッダの「要対応」でも特権、承認、質問・操作画面、エラーの順に移動できる。2D では対象の名札にフォーカスする。移動だけでは購読も `data-space-request-generation` も変わらない。

Context Dock の `[data-space-dock-open]` または Enter で、現在の位置と倍率を保って担当者か部屋を開く。部屋では `[data-space-roster-thread]` から担当者を選ぶ。同じ対象で再度 Enter を押すとドロワー本体にフォーカスする。「次の要対応を開く」は購読も切り替える。決裁後に自動で次へ進まない。同期後に停止理由、Markdown 本文、折りたたんだ思考と連続する完了ツールを表示する。変更は `[data-space-open-changes]` から確認する。

## 3D とアバターの確認

- 左と奥の出入口、レビュー席を結ぶ帯、スタジオの施錠バー、Compare の候補別モニターと採用待ちの緑の見出しを確認する。YOU を移動すると近接リングが移り、選択の外輪と頭上の状態表示は独立して残る。
- 各 `[data-space-slot]` にファイルをドロップするかアップロードボタンで選ぶ。モデル ID 欄 `input[list]` は候補と自由入力に対応する。`[data-space-asset]` の使用先または未使用表示と削除確認の対象を照合する。
