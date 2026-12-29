[English](../diff-and-pr.md) | 日本語

# 差分ビューア、Worktree の競合とプルリクエスト

## 機能の詳細

- プロジェクトの「証拠」タブ（`#tab-diff`）から `section[aria-label="Diff and Pull Request"]` を開く。「変更の確認対象」はメインチャットと独立して選べる。Arena の候補には比較に戻るリンクがある。
- `diff-viewer-shiki-worker` は変更ファイル（`+add / -del`、状態バッジ `A`／`M`／`D`／`R`）と統一形式の差分を、高さ `20px` の等幅フォントの行 `.ap-diff-line` で表示する。最初に装飾のない等幅テキストで行高を固定してレイアウトのずれを防ぎ、`apps/web/src/workers/shiki-worker.ts` がメインスレッドの外で Shiki の JS 正規表現エンジンを使って構文を色分けする。
- `diff-refresh` では `button` の `"Refresh Diff"` を押すか、差分キャッシュのない会話で「証拠」を開くと `{ t: "requestDiff", threadId }` を送信する。`store.state.diffs[threadId]` を更新するのは `{ t: "diff", diff }` を受け取ったときである。
- `[data-diff-scope]` で `all`、`latest_turn`、`since_last_review` を選ぶ。`aria-pressed` と無効状態を確認する。Compare では全体差分を維持する。リポジトリの切断や既定の変更後は、該当スレッドが古い応答を破棄し、新しい差分を取得できることを確認する。
- `[data-review-findings]` で指摘を展開し、`[data-reveal-finding]` からファイルと強調行 `[data-diff-revealed]` を開く。`[data-add-finding]` と `[data-add-findings]` で同じ指摘を追加しても 1 件にまとまる。レビュー対象のツリーが `since_last_review` の基点と一致するときは、ファイル名の変更後も `[data-diff-revealed="old"]` と下書きの引用が変更前の行を指すことを確認する。
- `[data-comment-line]` から `[data-line-editor]` を編集し、`[data-diff-feedback]` で一覧と補足メモを確認する。`[data-send-feedback]` で直接送信するか、`[data-insert-feedback]` で現在の入力文に追記する。Coordinator では紐づく未完了の依頼を返信先にする。
- `worktree-conflict-badges` は `LeftSidebar` に Worker の警告、受信トレイに競合の要約と `"View Diff"` ボタン、さらに `Worktree Conflict Warning` バナーを `DiffViewer` に表示する。表示条件は `conflictThreadIds` または `conflictDetails` があること。
- `create-pull-request` のインラインフォームには `textbox` の `"PR Title"`、`textbox` の `"PR Body"`、`textbox` の `"Base Branch"`、`checkbox` の `"Draft PR"`、送信用の `button[data-create-pr-button]`（`"Create PR"`）がある。`CreatePullRequest` を送信し、安全な `https?://` の `"Open PR ↗"` リンクを持つ PR カードを `pr.created` の受信時に表示する。フォームの識別には `[data-pr-form]` を使う。
- `pr-review-guide` は PR カードの `[data-open-guide]` から `requestReviewGuide` で保存済みの手順を取得する。リポジトリ、PR 番号、`headSha`、`baseSha`、`mergeBaseSha`、`baseRefName` を確認できる。生成はローカルまたはフルアクセスの端末でのみ実行できる。非対応の環境では対処方法と、取得できた場合はパス順の「変更ファイル一覧」`[data-changed-files]` を別枠で表示する。
- `evidence-card-and-gate` の `section[aria-label="Verification Evidence"]`（`[data-evidence-card]`）には、状態バッジ `[data-evidence-badge][data-evidence-status]`、検証対象の `baseSha`／`mergedTreeHash`／`headTreeHash`、`TestDeltaSummary` の警告（`[data-evidence-warning]`）、結果が安定しない件数（`[data-evidence-flaky]`）、独立した `ReviewVerdict`（`[data-evidence-verdict]`）、`button[data-run-verification]`（`"Run Verification"`）が表示される。`Create PR` は検証結果が次のいずれかなら無効（`[data-pr-evidence-blocked]`）になる。`contract_partial`、`stale`、`failed`、`unmergeable`、`awaiting_approval`、`running`、`unverifiable`。状態の確認には `[data-evidence-status]` を使う。

## 利用者の操作手順

1. 書き込み可能な Worker の実行中は「プロジェクトの進捗」で「変更」を選ぶ。完了後は「レビュー待ち」または「Tasks」で未マージの変更を確認する。クイック操作または右ペインの「証拠」からも開ける。
2. 「変更の確認対象」を選ぶ。表示中の会話は変わらない。チャットまたはプロジェクトを切り替えると確認対象はリセットされる。
3. 要約、次の作業、競合ファイルがあれば読み、変更一覧（`+add / -del`）からファイルを選んで色分けされた統一差分を確認する。`"Refresh Diff"` で最新チェックポイントの差分を再取得する。
4. 「プルリクエストの準備」を開く。`"PR Title"` と任意の `"PR Body"`、`"Base Branch"`、`"Draft PR"` を設定し、`"Create PR"` で `CreatePullRequest` を送って PR リンクを表示する。
5. 「レビューガイドを開く」を選び、未生成なら「レビューガイドを生成」を押す。変更の目的、読み順と理由、人の判断が必要な点、テスト観点、説明から漏れたファイルと理由を確認する。ファイル名から生成時の PR 差分を開く。古い本文は再生成中も失敗・中断後も読める。鮮度が未確認なら「PR を再確認」を押す。

## 検証環境での操作手順

- 前提条件
  - `verification/bombadil/harness-server.mjs` に接続し、`proj-harness-01` を選択しておく。
  - 初期データの `thread-worker-01` は Worktree `ap/verify-streaming-01` を持ち、`thread-coord-01` と `["src/auth.ts", "src/sync.ts"]` で競合している。
- シナリオ1: Shiki で色分けした差分を確認する
  1. ペインが閉じていれば `button[data-open-details]` で開く。`#tab-diff` を押し、選択中の確認対象が `[data-review-thread-id]` と一致することを確認する。
  2. `harness-server.mjs` が `{ t: "requestDiff", threadId }` を受信し、`ws_diff_requests` を増やして複数ファイル（`src/auth.ts`、`docs/phase2-notes.md`）の固定の差分を返すことを確認する。
  3. `button[data-review-file]` を開き、「指定パスの変更」領域にフォーカスして矢印キーでスクロールする。Shiki の Web Worker が色を順次適用しても `.ap-diff-line` の高さは `20px` のままで、コンソールエラーも未捕捉例外も出ないことを確認する。
- シナリオ2: プルリクエストを作成する
  1. 「プルリクエストの準備」を開き、`input[aria-label="PR Title"]` と `textarea[aria-label="PR Body"]` を入力して `"Create PR"` を押す。
  2. `harness-server.mjs` が `prs_created` を増やして `pr.created` を配信し、画面の `"Open PR ↗"` リンクの href が安全な `http(s)://` であることを確認する。
- シナリオ3 — 保存と生成時差分を確認する
  1. `thread-worker-01` の PR #42 で `[data-open-guide]`、`[data-generate-guide]` を押す。`GenerateReviewGuide` 後の `reviewGuide.changed` で本文が表示される。閉じて再度開いても生成は走らない。
  2. `[data-refresh-guide]` で古いコミットの警告を表示する。`[data-guide-file]` から `requestReviewGuideFile` を送り、削除行 181 の `[data-diff-revealed="old"]` が見えることを確認する。

- **シナリオ 4 — 長い差分のレビュー**
  1. Coordinator から `thread-worker-01` を選び、`src/auth.ts:2` の指摘を開く。個別追加と一括追加の両方を使っても 1 件になることを確認する。
  2. 「直近ターン」でファイルを開き、181 行目までスクロールして `[data-comment-line="new-181"]` を押す。コード全 200 行が描画され、入力中にフォーカスが外れないことを確認する。ファイルを閉じて開き直す。
  3. チャット入力欄に挿入し、既存の文と返信先 `request-seed` を確認する。「証拠」を再度開き、待機中の Worker に直接送信する。送信確定後に下書きが消え、仮想表示に戻ることを確認する。

## 不変条件と注意点

- Bombadil の検査項目: `exercisesDiffAndPrTab`、`reviewGuideIsConsistent`、`changesMatchReviewSelection`、`exercisesReviewAcrossThreads`、`nonAdoptableEvidenceDisablesAdoptAndPr`、`exercisesDecisionQueueAndEvidenceCard`、`noJavascriptLinks`、`noConsoleErrors`、`noUncaughtExceptions`、`noUnexpectedHttp5xx`、`threePaneShellIntegrity`、`permissionButtonsSymmetric`。
- レイアウトの安定性: Shiki のトークン受信前後とも全行に `.ap-diff-line`（`line-height: 20px; min-height: 20px`）を使う。`highlightLinesWithShiki` は入力と出力の行数を必ず一致させる。
- オフラインとテスト時の代替表示: Vitest の Node や jsdom などで `Worker` が使えない場合やエラー時は、`createShikiHighlightClient` が例外を投げず、装飾のない等幅表示に戻す。
- 安全な PR リンク: `DiffViewer` はリンクを描画する前に全 `prUrl` を `/^https?:\/\//i` で検査し、`noJavascriptLinks` を満たす。`harness-server.mjs` のスタブは初期 PR に `${origin}/example/anyprojects/pull/42`、新規 PR に `${origin}/#pr-<N>` を使い、Bombadil のクリック先を同一オリジンに限定する。

## 証拠の確認

モバイルでは「作業」、デスクトップでは `#tab-diff` を開く。対象を変えてもメインの会話は変わらない。計画があれば `[data-execution-plan-card]` を展開し、`[data-evidence-card]` と差分を同じペインで確認する。
