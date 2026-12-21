[English](../elicitation.md) | 日本語

# エージェントの質問フォーム（`AskUserQuestion`／`request_user_input`／MCP フォーム）

この対話型フォームは ACP v1 の `elicitation/create`（`mode: "form"`）に対応する。Claude Code の `AskUserQuestion`、OpenAI Codex の `request_user_input`／`request_user_input_async`、MCP サーバーからの質問を扱う。利用者と意図をすり合わせるターン（`chat`、対話型の `/btw` と `/fork` で `ExecutionPlan` に含まれないもの、`coordinator` に対する利用者の発言）が対象になる。

## 1. 質問パネル（`ElicitationPromptDock`）

`ChatTimeline.tsx` では選択中の会話に未回答の `Elicitation` が1件以上あると、入力欄の直上に `createdAt` の古い順で表示する。配信方式は `data-elicitation-delivery` 属性で確認する。

| 要素 | 安定したセレクタ・ARIA | 動作 |
| --- | --- | --- |
| 質問パネル | `section[aria-label="Agent question"][data-elicitation-dock]` | `data-elicitation-delivery="sync" \| "async"` と `data-elicitation-trust="trusted" \| "untrusted"` を公開する。`sync` の回答待ちには `[data-composer-blocked="true"]` で送信を止めるが、**ターンの停止** は引き続き使える。 |
| 設問の切り替え | `[role="tablist"][aria-label="Question steps"]`、`button[role="tab"][data-elicitation-step-tab]` | 主な設問が2つ以上ある場合に表示する。補助欄の `question_<i>_custom` と `user_note` は親の設問内に並べる。表示言語にかかわらず、`button[data-elicitation-step-tab]` を使って確認できる。 |
| 選択肢カード | `fieldset[aria-label="<Question>"] button[data-elicitation-option]` | `aria-pressed="true" \| "false"` で単一選択（`oneOf`／`enum`）と複数選択（`array`）を示す。任意のコードや抜粋は等幅の `[data-elicitation-preview="true"]` でプレビューする。表示言語にかかわらず、`button[data-elicitation-option]`、`aria-pressed` を使って確認できる。 |
| 自由記入 `"Other…"`／`"Add a note"` | `button[data-elicitation-custom-toggle]`、`input[data-elicitation-custom-input]`、`input[data-elicitation-note-input]` | Claude の `question_<i>_custom`（`custom_answer`）と Codex の `user_note` を各設問内に配置し、別タブは作らない。表示言語にかかわらず、`[data-elicitation-custom-toggle]`、`[data-elicitation-custom-input]` を使って確認できる。 |
| 基本型と秘密情報の入力 | `input[data-elicitation-input]`、`input[data-secret-field="true"]`、`button[aria-label="Show secret value" \| "Hide secret value"]` | `string`（`email`、`uri`、`date`、`date-time`）、`number`／`integer`、`boolean` に対応する。秘密情報は既定で `type="password"` とし、送信時または表示の破棄時にメモリ内の下書きを消し、`"[REDACTED]"` だけを保存する。表示言語にかかわらず、`[data-elicitation-input]`、`[data-secret-field="true"]` を使って確認できる。 |
| 信頼できない依頼と権限制限の通知 | `[data-elicitation-untrusted-warning="true"]`、`[data-elicitation-supervisor-blocked="true"]`、`[data-elicitation-countdown="true"]` | 信頼できないターンの警告、リモートの `supervisor` で自由記入・秘密情報・信頼できない依頼・ダイアログの各フォームを読み取り専用にする制限、`autoResolutionAt` までの残り時間を表示する。表示言語にかかわらず、`[data-elicitation-untrusted-warning]`、`[data-elicitation-supervisor-blocked]` を使って確認できる。 |
| パネルの操作 | `button[data-elicitation-action="accept" \| "decline" \| "cancel"]` | **送信**（`accept`、`⌘+Enter`／`Ctrl+Enter`）、**スキップ**（`decline`）、**キャンセル**（`cancel`）ができる。送信中は重複操作を防ぐ。表示言語にかかわらず、`button[data-elicitation-action]` を使って確認できる。 |

## 2. 回答結果と別の会話の質問

| 表示箇所 | 安定したセレクタ・ARIA | 動作 |
| --- | --- | --- |
| 履歴の回答カード | `[data-settled-elicitation]`（`data-elicitation-status`、`data-elicitation-delivery-status`） | 対応する `ToolCallCard` またはターン境界の下に表示する。秘密の回答は `[REDACTED]`（`[data-redacted="true"]`）で隠す。`[data-elicitation-delivery-notice="true"]` を表示するのは `deliveryStatus` が `"failed"` または `"unconfirmed"` の場合に限る。 |
| 別の会話への `NextAction` | `button.ap-approval[data-priority="question"]` | 同じプロジェクトの別の会話に未回答の質問があると入力欄の上に現れる。押すとその会話に移り、`[data-elicitation-dock]` にフォーカスする。 |
| 受信トレイの判断カード | `article[data-decision-card][data-decision-kind="question"] button[data-elicitation-jump]` | **会話で回答** で対象の `ElicitationPromptDock` に移る。**質問をスキップ**（`button[data-decision-option="decline"]`）は `ResolveElicitation(action: "decline")` に処理を委ねる。表示言語にかかわらず、`[data-decision-kind="question"] button[data-elicitation-jump]` を使って確認できる。 |
