# Workspace Chat & Streaming Timeline

## Sub-features

- 初回と **New chat** では `main [data-welcome="true"] textarea[aria-label="Message"]` に入力できる。最初の送信で履歴が作成される。選択中の会話を `main[data-thread-id]` で識別する。
- **New project** は名前のみで作成できる。**+ Add repository** でフォルダを開き、**Add this folder** で追加する。複数選択時は **Make primary** で既定を切り替えられる。作成後の例文は **Message** 欄に下書きとして入る。目標を保存すると **Plan this goal** で並列作業への分解を依頼できる。
- Every message has `data-message-id`, `data-message-role` and `data-message-status`. Consecutive completed tools in the same turn share a single expandable row. Failed, running and cancelled tools stay separate. **Stop Turn** is available during active turns with sufficient scope. Empty interrupted messages are hidden. Interrupted, failed, and empty completed turns render inline recovery banners with `button[data-turn-resume-button]` or `button[data-turn-retry-button]`. Completed workers can be archived individually via `button[data-archive-worker]` or in bulk via `button[data-cleanup-completed-workers]`. Restart-interrupted idle threads show `"Interrupted"` instead of `"Idle"`.
- **Project progress** shows work in progress, queued work, and items that need attention. When no such items remain, only active Arena comparison buttons are shown. Select a task to open its thread, **Changes** to review it in place, or **Compare** for an Arena. Chat shows up to two active comparisons, counting the action above the composer. **View all … comparisons in Tasks** opens the full queue.
- **Inbox** counts outstanding human decisions for this project independently of the coordinator's machine queue. The main composer suggests one action at a time. The priority order is approval, usage limit, input, comparison, task review, and proposed updates.

## How to get to it

1. 初回は `/` で未所属の下書きを開く。サイドバーを開くには **Toggle projects** を押す。
2. Enter text in **Message**. Shift+Enter adds a newline. Enter sends after IME composition ends.
3. Scroll up while streaming. The timeline holds the reading position until **Latest** or scrolling to the bottom resumes following.
4. **Add to project** → 既存の Project → **Add chat** を選ぶ。履歴を確認し、**Open Coordinator** で管理用の会話へ移る。下書きを入力し、進捗から変更を開いて **Review changes in** を切り替えても下書きと `main[data-thread-id]` が変わらないことを確認する。
5. Use **New worker** under Workers and add a thread. The worker count matches the rows in `section[aria-label="Workers"]` and the new conversation receives focus.
6. Switch projects and reload in the same tab. Check that the saved selection and draft return and subscriptions settle. A stale snapshot cannot switch back to the previous project.

## チャットの移動確認

1. 未所属で送信し、返信完了後に **Add to project** → **New project** を選ぶ。先頭行から提案された名前を編集し、**Create & move** で作成する。
2. プロジェクトの **New chat in …** で別のチャットを作り、**Move chat** → **Remove from project** → **Remove** を選ぶ。別の端末で開いていた場合も表示が重複しないことを確認する。
3. サイドバーの `[data-chat-item="true"]` を既存のプロジェクトにドロップする。再読み込み後も同じ会話・選択・履歴が残る。実サーバーへのローカル接続では **Inbox → Chat files** に同じフォルダが表示される。
4. Bombadil は `exercisesUnfiledChat` と `exercisesAddChatToProject` で発話と応答のある未所属・所属済みチャットを探索する。`chatsAreUniqueAndSeparateFromWorkers` で重複と Worker 欄への混入を検査する。

## アーカイブとゴミ箱

1. チャットの **Chat actions for …** またはプロジェクトの **Project actions for …** を開く。**Rename** で空白のみの名前を保存できないこと、日本語の名前で保存して再接続後も反映されることを確認する。
2. **Archive** で非表示にした項目を、サイドバー下部の **Archive** から **Restore** する。履歴が残り、一覧に項目が重複しないことを確認する。実行中は非表示の操作が無効になる。
3. **Move to trash** の確認画面をキャンセルして変更がないことを確認する。テスト用の項目で確定し、**Trash** に期限が出ること、**Restore** で元に戻ることを確認する。
4. テスト用のプロジェクトで **Keep chats** と **Move chats to trash too** の両方を試す。前者は未所属へ移り、後者はプロジェクトを復元すると所属が戻る。ローカルの Git リポジトリと作業ファイルは両方の操作で残る。
5. Bombadil の `libraryActionsAreSafe` は Worker 欄にチャット用メニューが出ないことを検査する。プロジェクトの削除確認を開いた際は、チャットの扱いが二択で片方だけ選択されていること、復元期間とファイルが残る旨の説明があることも検査する。

## リポジトリの接続確認

1. **New project** で名前だけを入力し、Coordinator と Git なしの Worker が使えることを確認する。
2. **Settings** の `section[aria-label="Repositories"]` で **Connect repository** から2件接続する。**Make primary** を選び、既定表示が1件だけであることを確認する。
3. **New worker** の **Worker target** で既定以外を指定する。**Workspace · No Git** を選んだ別の Worker には Git 差分と PR 操作を表示しない。
4. 対象を **Disconnect** して確認ダイアログで確定する。その Worker は送信できず、元のパスの同じチェックアウトを再接続すると送信できる。別のクローンへの差し替えや識別情報のない旧接続では元の Worker を再開しない。既存の Workspace の Worker には影響しない。
5. **New worker** と `/ASK` の下書きで同じ接続先を明示的に選び、最後の接続を外す。両方の下書きで **Workspace · No Git** を選び直せる。作業完了後、**Changes** に要約が表示され、Git 操作は表示されない。
6. 切断済みの Worker で通常の送信と `/fork` が無効なことを確認する。`/btw` と `/ask` は **Task target** で Workspace を選べる。別のリポジトリを接続すると、そのリポジトリを指定して `/arena` を開始できる。元の Worker の作業先は変わらない。続けて元の接続先も再接続すると、サイドバーと会話ヘッダーの両方で **Disconnected repository** が元のリポジトリ名に変わり、通常の送信を再開できる。
7. リポジトリのあるプロジェクトで **New worker** のタイトルを入力し、別プロジェクトへ移動してから戻る。読み込み中は **Add** と Enter で送信できない。読み込み後は下書きが残り、既定のリポジトリと **Isolated Git Worktree** が選択されている。

## Driving it with harness

- **Preconditions**:
  - Single-origin harness server running (`harness-server.mjs`) with initial project `proj-harness-01` and thread `thread-coord-01`.
  - Connection badge reports `WebSocket: connected`.
- **Scenario 1 — Prompt submission & Markdown streaming**:
  1. Locate `textbox` (`main textarea`) and verify it is enabled.
  2. Enter prompt text and dispatch `input`; click `button` `"Send"`.
  3. Assert a `[data-message-role="user"]` card appears once per ID and a `[data-message-role="assistant"]` card streams chunks until `streaming` badge clears and `"Stop Turn"` disappears.
  4. Verify safe `http://` Markdown links render as `<a href="http://...">` while `[click](javascript:alert(1))` renders as plain text with zero `<a href="javascript:...">` elements.
- **Scenario 2 — Turn cancellation**:
  1. While `button` `"Stop Turn"` is visible during streaming, click `"Stop Turn"`.
  2. Assert the active turn settles within 5 seconds (`streaming` badge and `"Stop Turn"` disappear) with zero command errors.

## Invariants & Gotchas

- **Bombadil properties**: `threePaneShellIntegrity`, `workerCountsMatchSidebar`, `noJavascriptLinks`, `noDuplicateMessageIds`, `noNaNOrUndefinedText`, `streamingTurnConverges`, `connectionConvergesToConnected`, `reachesConnectedWorkspaceShell`, `exercisesPromptAndStreaming`.
- **Optimistic merge invariant**: Client generates `userMessageId` (ULID) and inserts the card optimistically; when the server broadcasts `message.started` with the same `id`, `store.ts` merges in-place so `noDuplicateMessageIds` never trips.
- **Zero-flicker completion**: `message.completed` includes UTF-16 `len`. When `existing.text.length === op.len`, `store.ts` flips only `status` without rewriting `text`; otherwise it issues `requestBody`.
- **Host file references**: Markdown paths starting with `file:///` become a short file label with a host-path action. Verified project roots with an associated GitHub PR also open the default-branch copy. There is no browser `file:` navigation, upload, or daemon file read.
- **Shared Mac text snapshots**: On the Mac, select a UTF-8 file (up to 12 KiB) for a chat file reference in a registered project and explicitly choose one paired Full device. A phone can open that saved copy at the cited line over its authenticated E2EE connection. Snapshot contents and grants are RAM-only, expire after one hour or daemon restart, and support explicit revocation. There is no path-based file read or HTTP download. An open preview expires after at most five minutes; an interruption preserves only that already-visible preview for up to 30 seconds, without opening/reopening files offline. Backgrounding, closing, revocation, expiry, or unsuccessful authorization after a reconnect removes the preview.
- **XSS link guard**: `parseInlineMarkdown` only permits `https://`, `http://`, and `mailto:`. Any `javascript:`, `vbscript:`, or `data:text/html` link stays plain text.
- **Reload / mount window**: Right after initial navigation or `Reload`, WebSocket status transitions from `connecting` to `connected`. Actions keep `[1, "Wait"]` in `weighted([...])` and connection convergence uses `always(now(...).implies(eventually(...).within(5, "seconds")))`.

## 画像とファイルの送信

1. 新規チャットと既存の Coordinator・Worker で `button[aria-label="Attach files"]` から複数ファイルを選択する。390px 幅でチップと削除ボタンが画面内に収まることを確認する。
2. PC で履歴にファイルをドロップし、入力欄に画像を貼り付ける。文字列の貼り付けは本文に入る。SVG には画像プレビューが付かない。
3. `button[aria-label^="Remove "]` で個別削除し、転送完了後に本文を空にして Enter または Send で送信する。再読み込み後も `[data-message-role="user"]` 内に画像と一般ファイルのチップが表示される。
4. 11 件または合計 50 MiB 超の選択で入力欄にエラーが表示される。supervisor では操作できない。
