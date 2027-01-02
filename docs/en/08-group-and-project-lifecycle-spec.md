# 08 Group and Project lifecycle

[日本語](../08-group-and-project-lifecycle-spec.md) · [Specification index](./README.md)

This document defines the design contract for AnyProjects. PR-0 and PR-S3-0 establish the specification and formal checks for their respective stages. Section 4 defines the rollout order.

## 1. Architecture and invariants

### 1.1 Optional parent and closable Project (INV-GRP-001)

The UI calls a `RepoGroup` a Group (グループ in Japanese). This optional parent holds shared assets and limits. It has no Goal, Task Board or execution workspace of its own. Group only work that can share those assets. For example, a billing redesign and a search performance improvement for one product can start as separate Projects. Close whichever finishes first. Never share assets covered by an NDA across Groups.

**1 Project = 1 dedicated Project Coordinator = 1 Goal = 1 Task Board = 1 Space room = 1 WS subscription**. Tasks, Workers, Compare, execution history, permissions and Decisions belong to a Project. Each Host subscribes to at most one Project at a time. Opening the parent adds no child subscriptions. `projects.repo_group_id IS NULL` means Ungrouped. All existing rows retain their creation, execution, subscription, permission and ordering behavior. No existing table is rebuilt.

Group Home reads lightweight Group and portfolio metadata and a projection of `project_intakes`. It subscribes to no child Project message streams. In Stage 2, stream the Group Coordinator thread only while the user has that Group’s root thread open or is addressing it. Opening the thread alone never wakes the Coordinator.

```mermaid
flowchart TD
  H[Human] --> G[Group Home]
  G -->|Stage 1 + 2| Q[EnqueueProjectIntake]
  H -->|Stage 2| C[Group Coordinator]
  C -->|1 hop| Q
  Q --> A[P1 Project Coordinator]
  Q --> B[P2 Project Coordinator]
  A --> W1[P1 Workers]
  B --> W2[P2 Workers]
  A -.->|Decision| H
  B -.->|Decision| H
  DB[(SQLite)] -->|0 tokens| G
```

### 1.2 Inheritance and snapshots (INV-GRP-002)

| Asset | Group authority | Project behavior |
| --- | --- | --- |
| Git and local folders | Roots, kinds, base branches, primary repository, setup/copy scripts and copy paths | Copy into `project_repositories` with fresh IDs and into execution settings at creation. Keep the source ID in `group_repo_id` |
| Verification | Default `VerificationSpec` per root | Create `repository_verification_specs` for the new repo IDs and compute `specHash` from canonical content |
| Routing / Account | Default engines, routes and account references | Freeze values at creation without copying secrets. Apply §1.5 to permissions |
| Shared Context | `architecture` and `discoveries` | Reference the live version while attached. Each Project owns its `goal` and `decisions` |

Recheck the parent revision and membership at creation. Commit the copies, dedicated Coordinator and first intake together. Later edits to defaults leave existing snapshots and in-flight `ExecutionPlan` bindings to `specHash` intact. “Also update Group default” starts unchecked. Only a checked edit compares the Group revision and writes both changes atomically. Changes to a spec bound to a running Plan require a new revision and reverification without overwriting that binding.

Change membership of an existing Project only with no active operations or undelivered requests. Matching paths alone never publish assets or Context. Preserve the snapshot and private documents and explicitly confirm mappings to the parent. Detaching cuts references and prevents reinjection of parent documents into old sessions. Sync shared documents by version delta and replace them on rewrite. Fetch `discoveries` only on request.

### 1.3 One-sentence creation and non-interrupting delivery (INV-GRP-003)

1. In Group Home, a sentence without a target requests a new Project. Selecting a Project addresses it directly. Check the whole dispatch as described below before allocating an ID. Only on first acceptance derive an editable title from the first nonempty line and create the Project without a dialog.
2. For a new dispatch, verify membership, active status, Coordinator and provenance for every target. Follow [06 §3.3](./06-global-home-and-portfolio-plane-spec.md) for per-recipient checks and `EnqueueProjectIntake`. Commit the Group receipt, any Project creation, `project_intakes`, `user_message` entries in `coordinator_inbox` for immediate delivery and any fuel reset in one transaction.
3. Never invoke `SendPrompt` or `CancelTurn`. Let an active autonomous turn finish. Keep text and summaries out of `_pendingNotifications`, normal conversations and autonomous Inbox delivery. At a turn boundary the idle Coordinator selects the first eligible row (§1.7) in `created_at ASC, id ASC` order. Allocate equal-timestamp IDs in acceptance order.
4. In `StartIntakeTurn`, atomically commit the dedicated turn, full user message, Inbox delivery and `delivered_turn_id`. Consume only a FIFO prefix fitting 32,768 characters including separators. Retain the rest until the next boundary. Reject oversized individual inputs before acceptance. On restart reconsider eligible undelivered rows and never automatically resend an interrupted turn after delivery.

An open Decision blocks autonomous wakeups and closure. At an idle turn boundary the Project Coordinator can still receive a human intake, including a card reply. Delivery alone never resolves a Decision or grants permission.

Live Dispatch Cards project SQLite state at zero tokens. An eligible row without a delivery turn is pending. Distinguish held and cancelled reservations. Once delivered, follow the linked turn and its work, showing requests for human input before ordinary progress. Mark completion only after the corresponding work finishes. The usual path is `pending → running → waiting_on_user → completed`. Skip waiting when no decision is needed and allow execution to resume after a reply. Show an unread reply excerpt and an input addressed directly to the Project Coordinator. Show failures and interruptions distinctly and link to the target history.

#### Group dispatch receipts

Serialize dispatches from Group Home and the Group Coordinator by `dispatchId` within the Host. After authorization (§1.5) and input validation, reject duplicate recipients with `DUPLICATE_INTAKE_TARGET`. Before allocating a Project ID, resolving aliases or checking any `(dispatchId, projectId)` pair, the pure `decide()` compares the following request fields against the Group receipt keyed solely by `dispatchId`, even if `commandId` changes.

| Receipt field | Value on first acceptance |
| --- | --- |
| Group and mode | Original `repoGroupId` and `create` or `existing`. Record the mode per target for Stage 3 split dispatch |
| Requested targets and text | For `create`, an empty target set and the prompt hash. For `existing`, pairs of Project ID and body hash sorted by Project ID. For each new Project in a split dispatch, pair its source span with its body hash before assigning an ID. Hash the exact wire text before unescaping with SHA-256 as in 06 §3.3 |
| Stage 3 reservation terms | Record the UTF-16 source span, `after` predecessor set and `release_gate` per target. Identify each target, including new Projects, by its span in the same message before allocating IDs. Normalize the predecessor set in source order. Default to no dependencies and `landed` |
| Provenance | Server-verified `originKind` and `originMessageId`, including NULL where allowed |
| Result | Project and Coordinator IDs for new Projects and the accepted Project and Intake IDs for each target. Retain the mapping to source spans for split dispatch. Keep generated IDs separate from the request |

- An exact match returns the stored result without creating a Project, emitting new events, queuing work or refilling fuel. A change to any request field, even just `after` or `release_gate`, rejects the whole batch with `INVALID_STATE` and `details.reason = "DISPATCH_ID_CONFLICT"`. Never deliver just the added recipients. The same conflict applies when switching between Group dispatch and Global Home under one ID. A recipient receipt without a Group receipt belongs to the Global Home route.
- On first acceptance record one versioned `RepoGroupDispatchAccepted` event with the ID and receipt above in `event_log` (§2.3). Omit raw text. Before accepting commands after restart, replay these events in `seq` order into `OrchestratorState.groupDispatchReceipts`, restoring the original request, reservation terms and result. Apply the defaults to older receipts. Also restore the per-target receipts in 06 from `project_intakes`. Compare retries against the original terms even after release or cancellation. Preserve the original Group and result through membership changes. A crash before commit leaves no receipt or effects.

#### Stage 3 dispatch and receipt lookup

- **Dispatch MCP** checks §1.5 before looking up a receipt, including on retries. If no receipt exists, only an authorized turn bound to the current human message may dispatch through MCP. Under [02 §1.3](./02-backend-and-data-spec.md), never resend a turn interrupted by restart or let a new turn reuse the original `originMessageId`.
- **If the acknowledgement is lost after commit**, a human can use a read-only WS query in Group Home on the original Host. After reconnecting, the client can also recover `dispatchId` from the §3.1 card. The server checks the caller’s scope, looks up the restored receipt by that ID and rechecks read access under §1.5. Compare the submitted request against all original request fields above, including `repoGroupId`, `originKind` and `originMessageId`. The stored receipt establishes provenance without a live turn. Return only the original IDs on a match and `DISPATCH_ID_CONFLICT` on a mismatch.
- For both missing and inaccessible receipts, return “no receipt” and stop. No lookup result can trigger dispatch, Project creation, event emission, Inbox insertion, a fuel reset or an LLM wakeup.

### 1.4 One-way Group Coordinator (INV-GRP-004)

This clarifies the scope of `INV-PRI-001` in [06 §1.2 and §6.3](./06-global-home-and-portfolio-plane-spec.md). The cross-NDA view `@global` always costs zero tokens. In Stage 2 only an explicit human prompt within one selected Group can wake its optional Group Coordinator. Ordinary one-sentence creation and card replies bypass it.

- Allow at most one forward hop from Group Coordinator to Project Coordinator. Give the Group Coordinator no `spawn_worker`, Arena launch or code mutation tools. Every implementation belongs to a Project.
- Completion, questions, permissions, Decisions, Subscriptions and closure have zero wakeup edges to the Group Coordinator. Present requests directly from Project to human. Rendering or reading cards invokes no LLM.
- Only human-originated turns and new dispatches accepted during such turns may reset Project autonomous fuel. The server verifies provenance and refills once per target at acceptance. Later delivery, Inbox events, Subscriptions and reconnects never refill it.

Each split requires a shared preamble, the target’s verbatim user span and an explicit scope header such as “Your scope is X. Y and Z are dispatched to sibling Projects.” The server slices the original human message using validated UTF-16 offsets and identifies sibling work by scope name alone. Exclude other Projects’ text unless explicitly shared. Ask the human about ambiguous or overlapping spans and commit the batch only after validating all targets.

### 1.5 Trust and remote scope (INV-GRP-005)

| Path | Conditions and rejection behavior |
| --- | --- |
| Group Coordinator ledger reads | Return only status enums, counts and safe human-confirmed titles for active Projects in the same Group. Treat external titles and titles of unknown origin as `untrusted` and omit them. Omit excerpts, questions, logs, paths and free text |
| Dispatch MCP | Require `trustLevel === "trusted"`, trusted ledger provenance and an active target in the same Group. Verify that the current turn in its dedicated thread has `triggerKind === "user"` and status `dispatched` or `streaming`, and that the message matches the human prompt for that turn. Missing or `untrusted` inputs yield `forbidden`. Preserve sticky `untrusted` at the recipient |
| Receipt lookup (§1.3) | Only humans with `local` or `full` access. Recheck read access to the original Group and every recipient. Never disclose even the existence of inaccessible receipts. Reject `supervisor` with `REMOTE_SCOPE_FORBIDDEN`. Do not expose this query through MCP |
| Creation, membership, settings, dispatch, closure and promotion | Require `local` or `full`. Return `REMOTE_SCOPE_FORBIDDEN` to `supervisor`. The server checks at command admission and commit |
| `supervisor` view | Return only minimal Group metadata attached to Projects where both parent and child are `active`. Exclude `archived` / `trashed` rows even from counts and titles on snapshots, deltas and reconnects |
| Inheritance | Intersect the Group ceiling with Project requests. Disable `sharedWrite` on unapproved folders. Role denials take precedence. Privileged operations require individual human approval every time. Never auto-approve an `untrusted` operation |

In `REMOTE_COMMAND_ACCESS`, set `CreateRepoGroup`, `CreateRepoGroupFromProject`, `UpdateRepoGroup`, `AssignProjectRepoGroup`, `EnqueueProjectIntake` and `CloseProject` to `"full"`. Keep `ManageLibraryItem` at `"full"` for `target.kind === "repo_group"` as well. Only `local` or `full` may issue these commands. Reject `supervisor` with `REMOTE_SCOPE_FORBIDDEN` before any side effects.

Never turn raw Project text containing external notifications into trusted instructions for a sibling. Separate human projections from MCP inputs. Withhold Shared Context proposals derived from `untrusted` sources until a human reviews them.

### 1.6 Worker budget, conflicts and completion (INV-GRP-006)

Count active and reserved Workers once across all Projects in a Group. Include Compare candidates and retries. Reserve capacity only if the sum including the new batch is at most `maxConcurrentWorkers`. Also enforce Project limits. Count and reserve in one serialized operation. Release once on termination or failed launch. Wait when capacity is exhausted and reject reductions below current usage.

When different Projects in the same Group modify one physical repository, compare canonical repository identities independently of copied row IDs. If normalized changed paths at pinned checkpoints intersect at even one file, stop automatic adoption and rebasing on both sides. Send the human a conflict Decision identifying the targets and evidence. Reverify against the current base after resolution.

**Close procedure**

1. Require zero eligible undelivered intakes, blocking reservations (§1.7), open `WorkRequest` records, active or queued threads (including reserved prompts), pending Decisions or permissions, outstanding verifications and PR watches. Show remaining blockers by kind and count.
2. List standing Subscriptions to disable and leave the Project open if the human declines. Optionally propose a diff promoting Project `decisions` into Group `architecture`. Only one-click human acceptance permits a section-level CAS. Undo also checks the post-application revision.
3. Serialize dispatch, launch and closure through the command queue. Recheck membership, versions and all blockers in the same write transaction. An intake committed first prevents closure. Closure committed first rejects the intake. Roll back and refresh on revision conflicts.
4. Atomically disable Subscriptions, apply selected promotions and archive the Project, finished Workers and Arenas. Recheck active status on late wakeups. Preserve history and Group assets while siblings continue working.

### 1.7 Stage 3 ②-A Dispatch after prerequisites (INV-GRP-003–006)

**Batch acceptance and delivery order**

1. Register UTF-16 source spans and `after` dependencies for all targets, including new Projects, in one batch from the same `trusted` human message (`originMessageId`) in one Group. Under §1.4–1.5, resolve predecessor intakes within that batch and verify a directed acyclic graph (DAG). Reject the entire batch before commit, including Project creation, for self-references, cycles, missing references or references across Groups or messages. Include spans, normalized dependencies and gates in the retry comparison in §1.3.
2. Set intakes without dependencies to `ready` and those with dependencies to `held`. Keep `held` out of `coordinator_inbox`. Order only undelivered `ready` and `released` rows by acceptance. A prior reservation cannot block ordinary delivery to the same Project. Release leaves running turns uninterrupted.
3. End a batch before any intake with successors. When it reaches the head, deliver it alone via `StartIntakeTurn`. Use `WorkRequest.closure.outcome` (`completed` / `cancelled` / `failed`) for settlement only if the delivery turn identifies a unique `WorkRequest`. Neither `chat_only`, `unrouted`, a missing outcome nor a card state subject to `reopen` establishes success.

**Settlement and release**

Fix each predecessor intake’s `release_gate` at acceptance. Default to `landed` and allow `work_completed` only when explicitly selected. Apply the following rules in order. Record `settled_outcome` and `settled_at` once. Reopening or retrying never reverses settlement.

| Predecessor Project and work | Settlement |
| --- | --- |
| The Project became `untrusted` at any point through settlement, including via external input | `blocked_untrusted`. Human confirmation is required even after landing |
| `closure.outcome` is `failed` or `cancelled` | `failed` or `cancelled`, respectively |
| `completed` with research requiring no code changes or with `work_completed` | `succeeded` |
| `completed` with Git changes and the `landed` gate | `succeeded` upon observing the corresponding `PullRequestMerged` or a default branch advance containing those changes |
| All other cases, including closure with changes only in an unmerged worktree | Unsettled pending evidence or a human decision |

- Release automatically only when all predecessors have settled as `succeeded`, remained `trusted` and met their gates. The pure `Orchestrator` decides from recorded facts. Commit that settlement, each eligible `held → released` transition and a single Inbox insertion per release in one transaction. Keep Git observation and database writes outside the decision function.
- Leave other reservations `held`. Both actions are available during predecessor work and after failure, cancellation or a trust block. One human click on “Send now (manual release)” commits `released` and one Inbox entry in the same transaction. “Cancel reservation” sets `cancelled`. Both require `local` or `full`. Reject `supervisor` with `REMOTE_SCOPE_FORBIDDEN`. Recheck authorization, membership and hold status at commit to allow just one transition even under races. Later success of all predecessors cannot revive a cancelled reservation or enqueue a manually released intake again.
- Both release paths use zero relay LLM tokens. The successor body consists only of the `trusted` human source slice fixed at first acceptance. Exclude predecessor outputs and summaries. Keep the scope header in §1.4 separate from the body. Refill fuel only once at first acceptance.
- Reject `CloseProject` while a `held` intake targets the Project or any `held` intake depends on an unsettled intake in that Project. Recheck all of §1.6 after release or cancellation.

## 2. SQLite schema and online migration (DB v30 and v31)

### 2.1 New tables

Enable foreign keys for the migration from v29. Run the DDL below, the additions and indexes in §2.2 and the version update in one transaction. Use Unix milliseconds and the existing string ID format.

Before any v30 DDL or version change, run the following checks in that write transaction, including a direct upgrade from v29 that never ran 06 §4.1.

- Run `SELECT 1 FROM projects WHERE id = '@global'` across all library states. On a match, roll back, raise `Phase10MigrationError` with recovery instructions and stop daemon startup. Never silently rename or reuse the Project. After migration every Project creation path, including Group creation of a child, must reject `GLOBAL_SCOPE` (`@global`) and `CHAT_SCOPE` (`@chats`) with `INVALID_STATE` before emitting events.
- If `project_intakes` already exists, run `SELECT 1 FROM project_intakes WHERE id IS NULL LIMIT 1`. On a match, abort startup and roll back with recovery instructions. Never invent replacement IDs.

Keep `id TEXT PRIMARY KEY` on `project_intakes` as in 06 §4.1. This rowid table allows NULL in that declaration. Validate a non-NULL ID before every write and install the same insert and update triggers below on both migration paths.

```sql
CREATE TABLE IF NOT EXISTS repo_groups (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  library_status TEXT NOT NULL DEFAULT 'active'
    CHECK (library_status IN ('active','archived','trashed')),
  library_changed_at INTEGER NOT NULL DEFAULT 0,
  library_version INTEGER NOT NULL DEFAULT 0,
  max_concurrent_workers INTEGER NOT NULL DEFAULT 4 CHECK (max_concurrent_workers >= 1),
  permission_mode TEXT NOT NULL DEFAULT 'standard'
    CHECK (permission_mode IN ('standard','auto_worktree','auto_trusted')),
  default_coordinator_engine TEXT NOT NULL,
  default_worker_engine TEXT NOT NULL,
  routing_preset TEXT NOT NULL DEFAULT 'balanced'
    CHECK (routing_preset IN ('balanced','speed','quality')),
  slot_profile_overrides_json TEXT,
  slot_route_overrides_json TEXT,
  engine_account_overrides_json TEXT,
  worktree_setup_script TEXT,
  worktree_copy_paths TEXT NOT NULL DEFAULT '[]',
  coordinator_thread_id TEXT UNIQUE REFERENCES threads(id),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS repo_group_repositories (
  id TEXT PRIMARY KEY NOT NULL,
  repo_group_id TEXT NOT NULL REFERENCES repo_groups(id),
  root_path TEXT NOT NULL,
  checkout_identity TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('git','folder')),
  default_base_branch TEXT NOT NULL,
  is_primary INTEGER NOT NULL DEFAULT 0 CHECK (is_primary IN (0,1)),
  shared_write INTEGER NOT NULL DEFAULT 0 CHECK (shared_write IN (0,1)),
  verification_spec_json TEXT,
  UNIQUE (repo_group_id, root_path)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_group_primary_repo
  ON repo_group_repositories(repo_group_id) WHERE is_primary = 1;

CREATE TABLE IF NOT EXISTS repo_group_context_docs (
  repo_group_id TEXT NOT NULL REFERENCES repo_groups(id),
  doc_name TEXT NOT NULL CHECK (doc_name IN ('architecture','discoveries')),
  version INTEGER NOT NULL DEFAULT 1,
  last_rewrite_version INTEGER NOT NULL DEFAULT 0,
  sections_json TEXT NOT NULL DEFAULT '[]',
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (repo_group_id, doc_name)
);

CREATE TABLE IF NOT EXISTS repo_group_context_entries (
  id TEXT PRIMARY KEY NOT NULL,
  repo_group_id TEXT NOT NULL,
  doc_name TEXT NOT NULL,
  author_role TEXT NOT NULL,
  source_project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
  source_thread_id TEXT REFERENCES threads(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','retired')),
  retired_reason TEXT,
  absorbed_into TEXT,
  version_added INTEGER NOT NULL,
  retired_at_version INTEGER,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (repo_group_id, doc_name)
    REFERENCES repo_group_context_docs(repo_group_id, doc_name)
);
CREATE INDEX IF NOT EXISTS idx_group_context_version
  ON repo_group_context_entries(repo_group_id, doc_name, version_added, created_at);

CREATE TABLE IF NOT EXISTS project_intakes (
  id TEXT PRIMARY KEY,
  dispatch_id TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id),
  coordinator_thread_id TEXT NOT NULL REFERENCES threads(id),
  wire_body_sha256 TEXT NOT NULL,
  body_text TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  delivered_turn_id TEXT REFERENCES turns(id),
  origin_kind TEXT CHECK (origin_kind IN ('human_direct','group_coordinator')),
  origin_message_id TEXT,
  UNIQUE (dispatch_id, project_id)
);
CREATE TRIGGER IF NOT EXISTS project_intakes_require_id_insert
  BEFORE INSERT ON project_intakes WHEN NEW.id IS NULL
BEGIN
  SELECT RAISE(ABORT, 'MISSING_INTAKE_ID');
END;
CREATE TRIGGER IF NOT EXISTS project_intakes_require_id_update
  BEFORE UPDATE OF id ON project_intakes WHEN NEW.id IS NULL
BEGIN
  SELECT RAISE(ABORT, 'MISSING_INTAKE_ID');
END;
CREATE INDEX IF NOT EXISTS idx_project_intakes_project_created
  ON project_intakes(project_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_project_intakes_fifo
  ON project_intakes(project_id, created_at, id) WHERE delivered_turn_id IS NULL;
```

### 2.2 Existing tables and repeatability

Use `ensureColumnsIdempotent` to inspect columns and add only missing ones. This also adds provenance to any existing `project_intakes` table in the shape specified by [06 §4.1](./06-global-home-and-portfolio-plane-spec.md).

```ts
ensureColumnsIdempotent(db, "projects", [
  ["repo_group_id", "TEXT REFERENCES repo_groups(id) ON DELETE SET NULL"],
]);
ensureColumnsIdempotent(db, "project_repositories", [
  ["group_repo_id", "TEXT REFERENCES repo_group_repositories(id) ON DELETE SET NULL"],
]);
ensureColumnsIdempotent(db, "project_intakes", [
  ["origin_kind", "TEXT CHECK (origin_kind IN ('human_direct','group_coordinator'))"],
  ["origin_message_id", "TEXT"],
]);
```

```sql
CREATE INDEX IF NOT EXISTS idx_projects_group ON projects(repo_group_id);
CREATE INDEX IF NOT EXISTS idx_project_repositories_group_repo
  ON project_repositories(group_repo_id);
PRAGMA user_version = 30;
```

All new columns on existing rows remain NULL. Avoid bulk rewrites, table rebuilds and synchronous VACUUM. Compare all fields of `PRAGMA table_info(project_intakes)` (including `notnull` and `pk`), indexes, foreign keys and triggers across fresh creation, direct v29 upgrade, upgrade from 06 §4.1 and repeats of each. Roll back the version on failure too. Advance `repo_groups.version` on every settings or catalog edit. Require exactly one primary when roots exist. Validate JSON against existing contracts before commit. Store setup/copy commands in the setup script and the copy allowlist in `worktree_copy_paths`. The server rechecks source and destination access before execution.

- `group_repo_id` records provenance. The server checks matching membership. Removing a parent root preserves child execution settings and verification specs. Archiving a Group alone does not detach children.
- Compare Group Context revisions independently of Project document revisions. Store the promotion diff and its inverse with the curation record for Undo.
- Stage 1 reserves nullable `origin_kind` and `origin_message_id`. Direct input uses `human_direct` with a NULL ID when no message exists yet. Stage 2 requires the original human message ID for `group_coordinator` and validates the same Group and active triggering turn at acceptance. NULL never establishes trust or a fuel refill. The server records provenance.
- `coordinator_thread_id` identifies the recipient in `project_intakes` and the dedicated Stage 2 thread in `repo_groups`. The latter stays NULL in Stage 1. To satisfy existing `threads` constraints, Stage 2 stores it with `role='chat'`, `project_id IS NULL` and `read_only=1`, identifying it by its unique parent binding. Exclude it from normal `@chats`, moves and generic Chat authorization paths. Use only its dedicated MCP allowlist. Stage 2 needs no DDL changes.

### 2.3 Event attribution

`event_log.project_id` is `TEXT NOT NULL` with no foreign key to `projects`. Attribute each event independently of the command’s entry point.

| Domain events | Value of `event_log.project_id` | State restored on restart |
| --- | --- | --- |
| `RepoGroupCreated`, `RepoGroupUpdated`, `RepoGroupContextUpdated` | `'@global'` (`GLOBAL_SCOPE`). Identify the Group in the payload | Group catalog, settings, Shared Context and revisions |
| `RepoGroupDispatchAccepted` | `'@global'` | Replay the §1.3 receipt by `dispatchId` to recover each source span, `after`, `release_gate` and assigned IDs |
| `ProjectGroupAssigned`, `ProjectClosed` | The target Project ID | Membership and archive status |
| `WorkRequestUpserted` (PR-S3-1 adds `outcome`) | The Project ID owning the work | Restore the latest revision including `closure.outcome` from `work_requests.data_json`. Missing legacy outcomes never imply success |
| `ProjectIntakeEnqueued` | Each recipient Project ID | Original text, provenance, predecessor IDs, gate, hold and delivery status from `project_intakes`. An initially `held` intake has no Inbox entry |
| `ProjectIntakeSettled` | The predecessor intake’s Project ID | Its `settled_outcome` and `settled_at`, which persist even if work reopens |
| `ProjectIntakeReleased` (automatic or manual) and `InboxItemEnqueued` | The successor intake’s Project ID | Match `released` to the Inbox entry with the same intake ID. Keep the release reason in the event and never requeue a delivered row |
| `ProjectIntakeReservationCancelled` | The successor intake’s Project ID | Preserve `cancelled` and exclude the intake from Inbox insertion and future release |

PR-S3-2 adds the settlement, release and reservation cancellation events. Commit events and ledger updates atomically as specified in §1.7. Before accepting commands on restart, complete the §1.3 replay and load `project_intakes`, `coordinator_inbox` and the work ledger. Upcast older events by version. Recovery alone never reissues release commands or refills fuel.

Attribution to `@global` never authorizes broadcasting raw payloads. Apply the visibility rules in §1.5 and the subscription boundaries in §1.1 before sending a projection.

### 2.4 Stage 3 online migration (DB v31)

From v30, add only missing nullable columns and advance the version last in the same write transaction. Follow the same steps for a fresh database. Avoid table rebuilds and rewrites of existing rows.

```ts
ensureColumnsIdempotent(db, "project_intakes", [
  ["hold_status", "TEXT CHECK (hold_status IN ('ready','held','released','cancelled'))"],
  ["after_intake_ids_json", "TEXT"],
  ["release_gate", "TEXT CHECK (release_gate IN ('landed','work_completed'))"],
  ["settled_outcome", "TEXT CHECK (settled_outcome IN ('succeeded','failed','cancelled','blocked_untrusted'))"],
  ["settled_at", "INTEGER"],
]);
```

```sql
PRAGMA user_version = 31;
```

Treat legacy `hold_status IS NULL` as immediately eligible (`ready`). Never resend delivered rows. Store a validated array of predecessor intake IDs in `after_intake_ids_json`. The settlement time `settled_at` uses Unix milliseconds and stays NULL alongside the outcome until settlement. Roll back the version on failure. Repeating the migration must duplicate neither columns nor deliveries.

## 3. Interface and interactions

### 3.1 LeftSidebar and Group Home

Place collapsible Group headings in the 252px LeftSidebar. The name opens Group Home and the disclosure button updates `aria-expanded`. Keep Project rows at the same indentation as Ungrouped. Collapsing preserves selection, subscription and execution.

Group Home offers one-sentence input, existing target selection and Live Dispatch Cards. Key each card by `(dispatchId, projectId)` and update it in place on reconnect. Show only authorized humans a short excerpt of the latest unread reply for the target Project. Open the full text in that Project. Never send excerpts to `@global`. A reply creates a new intake bound to that target and reaches it in one hop, bypassing the Group Coordinator. Disable sending to closed targets.

### 3.2 Space View and mobile

Following [07 §2 and §4](./07-space-view-spec.md), add a Group badge to the room label. Exclude membership, display order and collapse state from slot calculations. Reserve surviving Project IDs and desk slots first, then allocate free slots only to new IDs. Under `INV-SPC-001`, resolve Decisions in the drawer after checking Host, Project, Thread and subscription generation. Keep approval buttons off the floor.

On mobile select a Group from the list and check target and status in a single column of cards. Keep the target above the reply input and suppress sending during IME composition. Disable sending during resynchronization and preserve drafts per target. Show `supervisor` only the metadata in §1.5 and omit inputs and mutations.

### 3.3 Stage 3 ① Inline dispatch cards and consultation

- Pin each dispatch card directly below the original human message (`originMessageId`) in the Group Coordinator conversation, keyed as in §3.1. Show progress, requests for action, completion and hold status directly from the ledger at zero tokens. Update in place even on reconnect (Zero-Flicker). A fixed “Needs attention and recent completions” strip indexes requests even when the original message falls outside the latest 40 messages.
- “Consult with result” on a terminal card inserts a structured draft into the composer. Include only the safe Project name from §1.5, terminal outcome enum and verified identifiers such as a merged PR number or landing SHA. Exclude untrusted free text. Only after the human reviews and sends it does the draft become a new ordinary `triggerKind === "user"` message.
- Keep zero wakeup edges from Project to Group Coordinator. Exclude child Project free text from LLM rehydration Context as well. Automatic consultation on completion (②-B) violates the human UTF-16 source requirement in §1.4–1.5. Never send or display the conversation, cards, strip, consultation or reservation controls to `supervisor` on initial load, deltas or reconnect.

## 4. Rollout and verification

| Stage | Scope | Acceptance criteria |
| --- | --- | --- |
| PR-0 | This specification, TLA+ and Lean 4 | Zero artifact drift. Negative cases fail when a guard is weakened |
| Stage 1 / PR-1 | DB v30, grouping, inherited creation, dispatch, budget, conflict Decisions and server-side closure | Test repeated migration, retries, restart, concurrent arrivals, competing reservations, authorization failures and Ungrouped compatibility |
| Stage 1 / PR-2 | Sidebar, Group Home, Space, mobile, Group Shared Context, closure and promotion UI | Verify CAS and Undo, direct replies, reconnects and visibility. Run Bombadil in both languages at three widths |
| Stage 2 / PR-3 | Optional Group Coordinator and Project orchestration MCP | Check prompt origin, scope slicing, tool restrictions and zero reverse wakeups |
| Stage 3 / PR-S3-0 | Bilingual specification, TLA+ and Lean 4 | Zero artifact drift. Mutations detect premature release, missing manual actions and text injection |
| Stage 3 / PR-S3-1 | `WorkRequest.closure.outcome`, ① inline cards beneath the original human messages in the Group Coordinator conversation, the needs attention and recent completions strip and a “Consult with result” button that inserts structured references into a draft | Check requests outside the 40-message window, reconnects, zero reverse wakeups, free-text exclusion and human submission |
| Stage 3 / PR-S3-2 | Online DB v31 migration and ②-A backend. Validate the `after` DAG, support receipt lookup, deliver predecessors alone, settle under `landed` / `untrusted` rules, release automatically in the same transaction and support manual release and cancellation | Check legacy rows, repeat migration, restart, multiple predecessors, races between manual actions and late settlement, and closure blockers |
| Stage 3 / PR-S3-3 | Group Coordinator MCP batch split reservations with `after` and held card controls in Group Home | Verify scope denial and end-to-end delivery with Bombadil in both languages at three widths |

**PR-1 regression cases**

- After accepting `D → [P1]`, retry `D → [P1, P2]`. Test removal in a separate case starting with both targets. Both changes must return `DISPATCH_ID_CONFLICT` without writing any new Intake. Reordering unchanged pairs alone must return the original result.
- Lose the acknowledgement for a targetless creation, restart and retry the same `dispatchId` with a new `commandId`. Require the original IDs, exactly one Project, Coordinator, Intake and Inbox entry, and no second fuel reset.
- Verify that an existing `@global` Project or a pre-existing NULL intake ID stops migration without advancing the version. After successful migration, reject reserved Project IDs and both insertion and update of NULL intake IDs.

**PR-S3-2 regression cases**

- Lose the acknowledgement immediately after committing a reservation that creates a Project. Restart so the original turn ends with `TurnInterrupted`. A human with `local` or `full` access must recover the original IDs through the §1.3 lookup with the original request, even after manual release or cancellation. With the same `dispatchId`, changing only `after` or only `release_gate` must yield `DISPATCH_ID_CONFLICT`.
- Looking up an unaccepted ID must never dispatch new work. Deny lookup to `supervisor`. With or without a receipt, dispatch MCP must return `forbidden` both for the interrupted turn and for a different turn presenting the original `originMessageId`. Check that none of these cases creates a Project, requeues work, refills fuel or wakes a Coordinator.

[GroupProjectIntake](../../verification/tla/group-project-intake/GroupProjectIntake.tla) checks bounded delivery order, reservation release, wakeups, fuel and closure for two Projects. [GroupStage3Baton](../../verification/tla/group-stage3-baton/GroupStage3Baton.tla) checks races between two predecessor settlements and manual actions. [GroupIsolationAndDispatch](../../verification/lean/GroupIsolationAndDispatch.lean) proves provenance, visibility, inheritance, aggregate budget, conflicts, gates across all predecessors, source preservation, FIFO and closure predicates. Later PRs test SQL atomicity, real authentication and UI behavior.
