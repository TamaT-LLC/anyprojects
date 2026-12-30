[English](../arena-and-failover.md) | 日本語

# Arena のプレビュー、要約、採用判断とフェイルオーバー

## 開始と再開

- Compare の `[data-arena-worker-id]` 内の `[data-thread-startup]` と要約で「ロック待ち」「セットアップ実行中」「起動失敗」を確認する。セットアップ非ゼロ終了時は「セットアップ失敗」と終了コードが表示され、Worker が実行を続けることを確認する。
- 入力欄の「Compare」（`button[aria-label="Compare approaches"]`）を開く。現在の依頼文がダイアログにコピーされる。文面を編集し、異なるエンジンを2〜4個選び、Web プレビューを依頼するか決める。1個では「比較を開始」は無効になる。キャンセル時は下書きが残り、送信成功時は同じ内容の下書きだけが消える。`/arena` も引き続き使える。
- 「プロジェクトの進捗」、「受信トレイ」、「Tasks」または `section[aria-label="Arenas"] button[data-arena-item]` から比較を開く。終了した比較はサイドバーの「過去の比較」にまとまる。サイドバーの項目は `[data-arena-item]` で特定する。
- 「過去の比較」で、採用済み・破棄済みの比較を `button[data-trash-past-arena]` からゴミ箱に移す。プロジェクト内の過去の比較を一括で移すには、`button[data-clear-past-arenas]` を選んで確定する。30 日間はゴミ箱から「過去の比較」に復元できる。「完全に削除」を確定すると、その時点で復元できなくなる。
- `main[data-arena-view]` で選択中の比較を特定する。依頼には共通の基点コミットと Context のバージョンが表示される。「チャットに戻る」で比較を離れる。候補ごとに専用の会話へのリンクがあり、会話からは「比較に戻る」で復帰できる。

## 結果の比較

「隔離ワークスペース（Git なし）」を選び、回答・HTML・添付を比較する。完了した候補で `[data-arena-adopt]` → 「この結果を採用」を確定し、Git の適用方法が表示されないことを確認する。

1. 検証環境の `arena-seed-01`（「カンファレンスの日程」）には完了済みの Worker が2つある。マークアップと差分には同じ[独立したサンプルページ](../../bombadil/fixtures/arena)を使う。プレビューサーバーは製品版と共通で、候補ごとにエージェント CLI や開発サーバーは起動しない。
2. `article[data-arena-worker-id]` を `.ap-arena[data-mode="preview"]` 内で確認する。表示中の HTML ページはそれぞれ専用の `iframe[sandbox="allow-scripts"][referrerpolicy="no-referrer"]` を持ち、画像/SVG・動画（`[data-preview-video]`）・音声（`[data-preview-audio]`）・遅延ロードの 3D モデル `.glb`/`.gltf`（`[data-preview-model]`）・Mermaid 図（`[data-preview-diagram]`）・Markdown（`[data-preview-markdown]`）・CSV/TSV 表（`[data-preview-table]`）・構造化データ（`[data-preview-data]`）・MCP 成果物フォールバック（`[data-preview-artifacts]`）・候補チャット返信フォールバック（`[data-preview-chat-output]`）は `<iframe>` を使わず SolidJS DOM で直接描画する。A で講演を保存し、B の状態が独立していることを確認する。「スクロール同期」を切り替え、ページやスクロール可能なプレビューをスクロールして相対位置を比べる。「モバイル・390px」、「デスクトップ・1280px」、「ペインに合わせる」を試す。表示を切り替えても操作状態は残る。候補を識別する属性は `[data-arena-worker-id]`。
3. 作業領域が幅756px未満なら `fieldset[aria-label="Switch version"]` で候補を切り替える。広い場合は拡大でき、3〜4候補なら「左の候補」と「右の候補」を選べる。反対側の候補を選ぶと左右が入れ替わる。
4. 「要約」には Worker の報告、クリック可能なファイルプレビュー付きのチャット回答（`[data-arena-chat-response]`）、次の作業、添付された MCP の HTML/メディア成果物、警告、最新ターンに記録した確認コマンド、ファイル総数が含まれる。完了したコマンドには「実行済み」と表示される。出力は別途確認する。「コード」で Worker ごとの差分を開く。現在の表示は `.ap-arena[data-mode]` で識別する。
5. ワークスペースのプレビューファイルも MCP 成果物もなければ先に要約を読む。「プレビューを設定」で Worker 宛ての未送信の下書きを用意できる。ローカルサーバーを指定できるのは利用者だけで、外部アドレス、予約ポート、認証情報は使えない。リモート接続では認証済み WebSocket 経由で検証済みの `srcdoc`・`dataUrl`・UTF-8 `text` プレビューを配信する。新たなポートは開かず、ローカルサーバー URL の手動指定も受け付けない。

## 確定とキャンセル

- `button[data-arena-adopt]` で Worker の要約と「採用方法」の選択欄があるダイアログを開く。キャンセルまたは Escape で操作が送信されないことを確認する。隔離された検証環境では `button[data-confirm-arena="adopt"]` で確定すると `arenas_adopted` が増え、採用した候補の article に `data-arena-winner="true"` が付く。対象が変更された場合や古い場合は確定できない。「Arena を破棄」には専用の `button[data-confirm-arena="discard"]` がある。採用、確定、採用結果、破棄を順に確認するときは `[data-arena-adopt]`、`[data-confirm-arena="adopt"]`、`[data-arena-winner="true"]`、`[data-confirm-arena="discard"]` を使う。
- 比較を閉じる、プロジェクトを切り替える、接続を切る操作で以前のプレビューセッションが解放されることを確認する。サーバーとクライアントのテストでは購読範囲、セッションの入れ替え、遅延応答、タイムアウトも検査する。
- Chromium の仕様で次の項目を検査する。`exercisesArenaSplitView`、`exercisesLivePreview`、`previewFramesAreIsolated`、`exercisesArenaConfirmation`、`exercisesArenaAdoption`

## 利用上限

- 検証環境では Grok が上限に達し、Codex への引き継ぎが保留になっている。「受信トレイ」で `[data-failover-action="accept"]` と `[data-failover-action="dismiss"]` を調べ、判断後に対応する提案と保留マークが消えることを確認する。両方の操作に共通する属性は `[data-failover-action]`。
- 「左サイドバー下部 → 使用量」（`button[aria-label^="Engine usage"]`）には控えめな点が固定順で4つ並ぶ（`[data-usage-dot]`）。エンジンが上限に達した場合、過負荷の場合、残量が20%以下の場合に限り見出しが1件出る。押すと `dialog[aria-label="Engine usage"]` が開く（デスクトップはポップオーバー、モバイルは下部シート）。固定順の `[data-usage-engine]` カード、プロバイダーが報告した残量バー（`% left`）、展開できる AnyProjects のローカル使用量の行がある。左サイドバーを閉じると `WorkspaceHeader` に小さな `Engine usage` ボタンが `Toggle projects` の隣に現れる。
- 接続先ホストの認証状態を設定と各使用量カードの `[data-auth-state]` に表示する。未導入・要ログイン・認証済み・再認証が必要・確認不能の5状態がある。「プロファイルの保存先」を開くとパス（`[data-auth-profile]`）と再作成時の保持条件を確認できる。案内に従って接続先で CLI を操作後、「使用量と認証状態を再確認」（`[data-refresh-engine-usage]`）を押す。ホストを切り替えると前の結果は消える。
- Claude・Codex・Grok の `[data-engine-accounts]` で `[data-engine-account-select]` を1回押すと、ホスト全体の使用アカウントが切り替わる。選択中は `aria-pressed=true`。「アカウントを追加」(`[data-engine-account-add]`) から `[data-engine-account-label-input]` に表示名を入力して追加し、ログインする。追加したアカウントは名前変更 (`[data-engine-account-rename]`) と確認付き削除 (`[data-engine-account-delete]`) ができる。Antigravity はログアウトしてから再度ログインする。ローカルの履歴はアカウント間で共有する。
- **プロジェクト設定 → プロバイダーアカウント**（`section[data-project-engine-accounts="true"]`）の `select[data-project-engine-account]` で Claude・Codex・Grok ごとにホストに従う（空文字）、既定（`default`）、追加アカウントを選ぶ。固定先を削除すると選択欄に未登録と表示され、警告内の「固定を解除」（`button[data-clear-project-engine-account]`）を1回押すとホストの選択に従う。編集権限がなければ選択欄とボタンは無効になる。
- 使用量の各エンジンのカードでログイン（`[data-engine-login]`）し、実行先と要求元を確認してリンクを開くかコピーする。Claude と Antigravity は専用欄（`[data-login-input]`）から一度送信する（`[data-login-submit]`）。Grok はブラウザでの承認だけで完了する。Codex のコード（`[data-login-code]`）をコピー（`[data-login-copy-code]`）して使うのは自分で開始したログインに限り、他者と共有しない。
- Codex は開始時に既存の認証情報が消え、取り消しても戻らない。要ログイン以外では開始前に確認する。終了まで新しい Codex ターンは待機する。取消は `[data-login-cancel]`、各エンジンのログアウト（`[data-engine-logout]`）は確認後に実行する。旧デーモンが未対応の操作は表示しない。
- ModelPicker はエンジンタブの下に選択中の使用量の要約（`.ap-model-usage-strip`）を1行で表示する。モデル専用の利用枠か横断検索の行には `.ap-model-quota` を付ける（`<span>` を使い、`<small>` は使わない）。
- 「設定と状態 → 一般」には `[aria-label="Auto-failover"]`、折りたたんだ Worktree セットアップスクリプト、稼働状況（`[data-circuit-engine]` と `[data-circuit-state]`）、同じダイアログを開く `Open usage & quotas` ボタンがある。保存した振り分け設定は今後の割り当てに適用される。
- 設定の `[data-slot-route-row="visual"]` は UI とレイアウト、`[data-slot-route-row="perf"]` は性能改善の担当を表示する。プリセットでは前者に Codex または Claude、後者に Gemini Neon を優先する。
- 「設定と状態 → 一般 → Routing の実績」（`[data-routing-scoreboard]`）は、直近の Worker の実績をスロット（`[data-routing-slot]`）とモデルの世代（`[data-routing-generation="current"]` または `"previous"`）ごとに表示する。率は `[data-routing-metric]` に出る。`[data-routing-empty]` は記録がまだないことを示し、`[data-refresh-routing-outcomes]` で再取得する。

## 画像へのフィードバック

候補の `[data-arena-worker-id]` 内で画像プレビューの `[data-image-annotate]` を選び、矩形を描く。`[data-image-actual]` を2回切り替え、矩形がずれないことを確認する。`[data-image-send]` でその候補だけに送信する。実行中にも試して「次に送る」を確認する。supervisor 接続では注釈操作を表示しない。Web のビルド後、`node apps/web/test/image-feedback.chrome.mjs` で日英を検証する。
