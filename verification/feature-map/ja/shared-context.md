[English](../shared-context.md) | 日本語

# Shared Context と自律実行の制御

## 機能の詳細

- 「プロジェクトの Context を検索」では、英字の大小と Unicode の文字幅を正規化して、全4分類の公開済み見出しと本文を検索する。結果を選ぶと節やメモにフォーカスする。Escape はペインを閉じる前に検索を解除する。下書きと未処理の提案は含めない。

- 「Context を整理」（`[data-curate-context-trigger]`）は Coordinator にユーザーの依頼を送る。有効な決定が8件以上、または4,000文字を超えると整理を勧める。発見は明示的に取得したときだけ参照する。
- 「更新の提案」には保留中の整理案1件（`[data-curation-proposal-id]`、`data-curation-proposal-status="pending"`）も含む。設計の差分と退役理由を確認し、「一括採用」（`[data-accept-curation]`）で全件を反映するか「却下」（`[data-reject-curation]`）する。修正案を提出すると保留中の案を差し替える。対象外の節を編集しても採用できる。
- 「退役済み (N)」（`[data-toggle-retired-entries]`）で検索対象外の決定・発見を確認できる。「元に戻す」（`[data-revert-curation]`）で直近の整理を取り消せる。対象の節を上書きした後は取り消せない。検証環境では `curation-seed` で一連の操作を試せる。
- `context-proposals-queue` は Worker の保留中の `shared_context_proposals` を `<section aria-label="Worker Proposals Queue">` 内に表示する。`"Accept"` と `"Reject"` のボタン（`ReviewContextProposal`）で確認を終えた項目は `"Reviewed Proposals"` に移る。
- `context-goal-editor` は利用者が管理する正本の `goal` 文書と `"Edit Goal"` → `"Save Goal"` のインラインフォーム（`textbox` の `"Goal Heading"`、`textbox` の `"Goal Document Body"`）を表示し、`UpdateGoalDocument` を送る。
- `context-architecture-sections` は構造化した `architecture` の各節を表示し、バージョンを使って楽観的に競合を検出する（`expectedVersion`）。その場で `"Edit"` → `"Save Section"` と編集するか、`"+ Section"` で追加する。どちらも `ReplaceContextSection` を使う。
- `context-append-logs` は `decisions` と `discoveries` を追記専用の時系列ログとして表示する。各項目には `authorRole`、`sourceThreadId`、`versionAdded` がある。インラインフォーム（`textbox` の `"Context Entry Title"`、`textbox` の `"Context Entry Body"`、`"Append Entry"`）は `AppendContextEntry` を送る。
- `context-rule-promotion`: 信頼済みのユーザーのメッセージと完了した返信にある「案件ルールに追加」（`button[data-promote-context-rule]`）で `[data-rule-draft]` を開く。`[data-rule-destination="decisions" | "architecture"]` で保存先を選び、必要なら `[data-rule-section]` でセクションを選ぶ。`[data-rule-title]` と `[data-rule-body]` を編集し、`[data-save-rule]` で保存する。別のメッセージを追加すると、開いている下書きの末尾に追記する。`supervisor`、未所属のチャット、外部起因のターン、受信中のメッセージ、全文を確認できていないメッセージには表示しない。
- `context-instruction-files`: 「ルールファイル・Skills 適用状況」（`details[data-instruction-files]`）を開くと `requestProjectInstructions` を送る。各行は `[data-instruction-repo]`、`[data-instruction-file]`、`[data-skill-root]` で特定する。エンジンのバッジは `[data-engine]` と `data-support="native" | "conditional" | "none"` を持つ。`conditional` は、`CLAUDE.md` か未確認のリンクのため、読み込まれないことがあるもの。`[data-refresh-instructions]` で再確認する。開いたまま再接続したときは自動で確認し直す。`supervisor` には表示しない。
- `coordinator-inbox-and-autonomous-guard` は `inboxPendingCount` のバッジを Coordinator の会話と中央のヘッダーに表示する。`"Autonomous Loop Paused"` バナー（`div[role="status"][aria-label="Autonomous Loop Paused"]`）と `"Resume Autonomous Loop"` ボタン（`ResumeAutonomousLoop`）は `autonomousPaused === true` のときに表示する。

## 利用者の操作手順

1. 「Context」またはタイトルの下のプロジェクト目標を押す。「更新の提案」で提案を開く。「受信トレイ」の提案操作からは一覧を直接開ける。
2. `"Worker Proposals Queue"` の保留中のカードを確認し、`"Accept"`（対象文書へ反映して `overallVersion` を増やす）または `"Reject"` を押す。
3. `"Context Document Selector"` のボタン（`Goal`、`Architecture`、`Decisions`、`Discoveries`）で SQLite を正本とする各文書を確認・編集する。
4. Coordinator が `maxAutonomousTurns` に達したら中央ペインの `"Autonomous Loop Paused"` バナーを確認し、`"Resume Autonomous Loop"` で続行する。

## 検証環境での操作手順

- 前提条件
  - `verification/bombadil/harness-server.mjs` に接続し、`proj-harness-01` を選択しておく。
  - 初期データの `sharedContext`（`overallVersion: 2`）には `goal` のバージョン1、`architecture` のバージョン1（`#sync-spine`）、`decisions` の項目 `entry-dec-01`、`discoveries` の項目 `entry-disc-01`、保留中の Worker 提案2件（`prop-seed-01`、`prop-seed-02`）が含まれる。
- シナリオ1: Worker の提案を確認する
  1. 「Context」を開いて「更新の提案」を展開する。
  2. `"Accept"` または `"Reject"` を `section[aria-label="Worker Proposals Queue"]` 内で押す。提案の特定と状態の確認に使う属性は `[data-proposal-id]`、`data-proposal-status`。
  3. `harness-server.mjs` が `context_proposals_reviewed` を増やし、`context.proposalUpserted`（採用時は `context.entryAppended`／`context.docUpdated` も）を配信することを確認する。カードは `"Reviewed Proposals"` に移る（`data-proposal-status="accepted" | "rejected"`）。
- シナリオ2: 決定事項や発見事項を追記する
  1. `"Decisions"` または `"Discoveries"` を `fieldset[aria-label="Context Document Selector"]` 内で押す。文書を特定する属性は `[data-context-doc]`。
  2. `input[aria-label="Context Entry Title"]` と `textarea[aria-label="Context Entry Body"]` を入力して `"Append Entry"` を押す。
  3. `harness-server.mjs` が `context_entries_appended` を増やして `context.entryAppended` を配信し、新しい `article[data-context-entry-id]` が表示されることを確認する。項目を特定する属性は `[data-context-entry-id]`。
- シナリオ3: メッセージを案件ルールとして保存する
  1. 完了したメッセージの `[data-promote-context-rule]` を押す。「Context」が開き、`[data-rule-draft]` にフォーカスが移る。
  2. 「決定事項」を選んだまま `[data-save-rule]` を押す。
  3. `harness-server.mjs` が `context_entries_appended` を増やし、新しい `article[data-context-entry-id]` が表示されて下書きが閉じることを確認する。

## 不変条件と注意点

- Bombadil の検査項目: `exercisesSharedContextProposals`、`permissionButtonsSymmetric`、`threePaneShellIntegrity`、`noNaNOrUndefinedText`、`noConsoleErrors`、`noUncaughtExceptions`。
- 提案専用のボタン名: 提案には `"Accept"` と `"Reject"` を使い、`"Approve"`／`"Deny"` は使わない。これにより承認トレイのボタン数の一致（`permissionButtonsSymmetric`）をツール実行の承認だけに限定する。
- 楽観ロック: `ReplaceContextSection` は常にストアの最新の `archDoc.version` を `expectedVersion` として送る。古いバージョンを編集した場合はサーバーが `VERSION_CONFLICT` を返し、正本の節を保護する。
- 提案の確認の冪等性: 探索で処理済み提案の `"Accept"`／`"Reject"` が連打されても、`harness-server.mjs` は同じ結果を返す。
