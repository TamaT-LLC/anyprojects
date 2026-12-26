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
- `[data-space-motion-mode]` で **Live**（既定）か **Eco** を選ぶ。押されたボタンが現在のモードを示し、ブラウザのセッション内で Host ごとに保持する。2D フロアではどちらのモードでも完了を一時表示する。

## スレッドを確認する

`[data-space-thread-id]` を選ぶと `#ap-right #tab-thread` が開く。`[data-space-drawer-syncing]` の表示中は決裁できない。同期後は `[data-space-thread-drawer]` で直近のメッセージとツール呼び出し、権限の承認待ち、特権コマンドの個別確認、エージェントの質問を確認できる。自由入力や対話画面は **スレッドを全画面で開く**（`[data-space-open-full-thread]`）から使う。**チャットに戻る**（`[data-exit-space]`）やサイドバーの移動でも Space を終了する。

## 検証する

`spaceShellAndDrawerIntegrity` で左右のサイドバー、フロア上の決裁ボタンが 0 個であること、決裁可能なドロワーの対象の一致を確認する。`exercisesSpaceView` でモード切替、エージェント選択、同じスレッドへの復帰を確認する。検証用データには Release planning の部屋、notes フォルダ、初期の Compare が含まれる。
