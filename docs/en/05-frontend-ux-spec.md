# Conversation and right pane

The composer groups attachments, model and permissions, and Send or Stop. Permissions show their scope (Project or Thread). Inherited permissions show Project. Read-only threads cannot change permissions. Reasoning effort is available in the model picker.

Press ⌘K or Ctrl+K or tap Quick actions to open Decisions, Evidence, Shared Context, Task Board, Subscriptions, settings or Remote Access. Type / to browse commands. In Coordinator and Worker threads, choosing /compare or /arena opens Compare.

Blocking requests use amber and suggestions use a neutral tone. Expand asynchronous questions to answer them. Evidence lets you choose a target and inspect the plan, verification results, changes and formal verification in order. Work opens Evidence on mobile. Use the gear for management views. Subscriptions lists existing watches before the collapsed manual setup form.

In Coordinator and Worker threads, confirming `/compare` with Send or Enter opens Compare with any prompt following the command prefilled. The built-in option takes precedence over matching engine commands regardless of case. Review actions without a target thread open the Task Board. Formal verification loads when first expanded in Evidence or when opened through a direct verification link.

## Review changes and return feedback

Choose a target in Evidence. The branch panel offers All changes from the base commit, Latest turn from the most recent recorded turn start, and Since last review from the latest reviewed tree for that thread. The comparison includes uncommitted changes. Options without a recorded baseline are disabled. A missing Git tree shows a reason. Changing targets resets the scope to All changes. Disconnecting a repository or changing the Coordinator’s primary repository clears cached diffs and pending requests for affected threads. Responses from the previous repository are ignored. Only local connections and full access over E2EE can fetch diffs.

Expand the finding count to see severity, location, message and suggestion. Select a file in the current diff to open it and highlight the referenced line when present. In Since last review, when the reviewed tree matches the diff baseline, the viewer uses the original path and line number to highlight and quote the reviewed code in the draft. The original path also opens a renamed file. Reviews of older trees carry a warning. Add findings individually or together without duplicates.

Use + on an added, deleted or context line to write a comment. Deleted lines use the original line number. Editing a comment renders all rows in that file. Drafts stay in memory for the 16 most recently edited project and thread pairs across file and tab changes.

Remove unwanted items and optionally add notes. Send to Worker requires prompt permission and a writable Worker that is neither running, queued nor archived. Delivery confirmation clears the draft if it has stayed unchanged. Insert into chat remains available when direct delivery is unavailable. It appends Markdown to the current draft and focuses the composer. In a Coordinator conversation, the most recently updated open request linked to that Worker becomes the reply target.

## Send next

The accessible button name stays “Send” while its tooltip offers “Send next”. Above the composer, show “Queued next”, a preview, attachment count and reply target. Disable Edit when a draft exists. With an empty composer, Edit restores the text, attachments and reply target when it requests cancellation. Sending stays disabled until the server clears the reservation. Cancel removes only the reservation. Send now becomes available after Stop, failure or restart interruption. Send now can interrupt an autonomous Coordinator turn to deliver a held reservation.

Each Compare candidate and the Worker timeline distinguish “Waiting on lock” for Git, folders or capacity, “Running setup” for a setup script and “Launch failed” with a reason. When only the script fails, show “Setup failed” and its exit code while launch continues. Clear transient states when waiting or setup ends.

## Fork from here

With thread control and fork access, Coordinator and Worker timelines show **Fork from here** at the end of completed, failed and interrupted turns. The current engine is preselected and the title is optional. Confirm to open a new Worker with the conversation through that turn. Later messages remain available in the original thread.

In project settings, enter one relative path per line under **Worktree copy paths (Copy-on-Write)**, such as `.env.local` or `node_modules`, and save. Save an empty field to turn copying off. Only new writable Worktrees receive files. Existing files stay intact and read-only reviews receive no copies.
