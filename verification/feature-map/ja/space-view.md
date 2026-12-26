[English](../space-view.md) | 日本語 · [機能一覧](./README.md)

# Space のフロアとスレッドドロワー

## Space を開く

サイドバー上部の **Space**（`#ap-left [data-space-nav]`）を選ぶ。バッジは対応が必要なアクティブプロジェクトの数を示す。**Space で表示**（`[data-focus-in-space]`）を押すと、現在の部屋に移動して選択中の机に **YOU** が付く。幅 1060 px 未満ではフロアが開くとサイドバーが閉じる。

## フロアを見る

- `main[data-space-view="true"] [data-space-floor]` にアクティブなプロジェクトごとの部屋が並ぶ。部屋の名前で移動する。要対応状態の変化や Worker のアーカイブの前後で `data-space-room-slot` と `data-space-desk-slot` を確認できる。
- 指揮デスクには Coordinator、Worktree の机には Worker、Compare ブースには比較候補がいる。フォルダスタジオでは `[data-space-folder-locked="true"]` が書き込み中の状態を示し、`[data-space-waiting-sofa]` に待機中のエージェントが並ぶ。
- `[data-space-motion-mode]` で **Live**（既定）か **Eco** を選ぶ。押されたボタンが現在のモードを示し、ブラウザのセッション内で Host ごとに保持する。2D フロアではどちらのモードでも完了を一時表示する。

## スレッドを確認する

`[data-space-thread-id]` を選ぶと `#ap-right #tab-thread` が開く。`[data-space-drawer-syncing]` の表示中は決裁できない。同期後は `[data-space-thread-drawer]` で直近のメッセージとツール呼び出し、権限の承認待ち、特権コマンドの個別確認、エージェントの質問を確認できる。自由入力や対話画面は **スレッドを全画面で開く**（`[data-space-open-full-thread]`）から使う。**チャットに戻る**（`[data-exit-space]`）やサイドバーの移動でも Space を終了する。

## 検証する

`spaceShellAndDrawerIntegrity` で左右のサイドバー、フロア上の決裁ボタンが 0 個であること、決裁可能なドロワーの対象の一致を確認する。`exercisesSpaceView` でモード切替、エージェント選択、同じスレッドへの復帰を確認する。検証用データには Release planning の部屋、notes フォルダ、初期の Compare が含まれる。
