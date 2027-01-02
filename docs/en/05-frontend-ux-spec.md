# Conversation and right pane

The composer groups attachments, model and permissions, and Send or Stop. Permissions show their scope (Project or Thread). Inherited permissions show Project. Read-only threads cannot change permissions. Reasoning effort is available in the model picker.

Press ⌘K or Ctrl+K or tap Quick actions to open Decisions, Evidence, Shared Context, Task Board, Subscriptions, settings or Remote Access. Type / to browse commands. In Coordinator and Worker threads, choosing /compare or /arena opens Compare.

Blocking requests use amber and suggestions use a neutral tone. Expand asynchronous questions to answer them. Evidence lets you choose a target and inspect the plan, verification results, changes and formal verification in order. Work opens Evidence on mobile. Use the gear for management views. Subscriptions lists existing watches before the collapsed manual setup form.

In Coordinator and Worker threads, confirming `/compare` with **Send** or, on desktop, Enter opens Compare with any prompt following the command prefilled. The built-in option takes precedence over matching engine commands regardless of case. Review actions without a target thread open the Task Board. Formal verification loads when first expanded in Evidence or when opened through a direct verification link.

## Hold and resume a plan

The request strip, expanded request list and right-pane plan cards show “Approved 3/6 · Rounds 1/2”. Count verified and total generated audits excluding cancelled ones. Show the largest number of rounds used by a single shard and the largest per-shard limit. Narrow rows keep the approval count and offer the details in a tooltip.

Choose “Hold at next boundary” to see “Stopping at next boundary” while work drains and “Paused at boundary” once it stops. Choose “Resume” at either point. A blocked plan also allows clearing the hold. When Evidence has two or more approvals or change requests in total, show each verdict, model family, short target tree hash and summary in chronological order.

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

## Annotate an image

Open a saved image in a conversation, Evidence or Compare and choose **Annotate**. Click or tap to place a point. Drag more than 4 CSS pixels to draw a rectangle. A gesture cannot start in the margins. Dragging beyond the image stops at its edge. Comment on each numbered pin, add optional notes, remove individual pins or clear all annotations. Arrow keys move the cursor while editing. Escape cancels a drag or leaves the focused field.

Each host keeps drafts for the 16 most recently edited images in memory. **Insert into composer** appends Markdown with the path, resolution, first 12 characters of the saved image’s SHA-256, pin types, percentages and pixel coordinates from the top left, and comments. Rectangles also include width and height. The image closes and focus returns to the composer. The Coordinator targets the most recently updated open request associated with the Worker.

In Compare, choose **Annotate** on an image preview. Pins stay aligned when the scale changes. **Send to Worker** delivers feedback to that candidate. For a running or queued Worker, **Send next** reserves the free slot. Direct delivery is unavailable for read-only or archived Workers, pending approvals or questions, and occupied slots. Acknowledgement clears only unchanged drafts. Annotations are unavailable in supervisor and text-only modes and for unrevealed, evicted or failed images.
